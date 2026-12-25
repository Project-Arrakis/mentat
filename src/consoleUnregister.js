// POST /api/consoles/:guildId/unregister (mentat#526): a console ends its own
// registration. Contract: docs/multi-tenant-design.md, "Unregister".
import { createHash, randomUUID } from "node:crypto";
import { Routes } from "discord.js";
import {
  completeUnregisterResult, forgetPendingRegistrations, getConsoleControlRegistration, getConsoleIdempotentResult, getConsoleTombstone,
  removeGuildRegistration, saveConsoleIdempotentResult
} from "./database.js";
import { consoleUrlMatches, controlError, controlUnavailable } from "./consoleControlAuth.js";
import { consoleUrlHash } from "./consoleControlSignature.js";
import { logError, logInfo } from "./logger.js";

const OPERATION = "unregister";
const LEAVE_TIMEOUT_MS = 5000;
const REASONS = ["console_disable", "switch_self_hosted", "token_rotation"];
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

const CONFLICTS = {
  console_mismatch: "This server is registered with another console.",
  idempotency_key_reused: "This Idempotency-Key was used for another request.",
  unregister_in_progress: "This server is being unregistered. Try again with the same Idempotency-Key."
};

// The parts of the body that count, or undefined if it is not valid. Anything
// else in it, such as a server id, is ignored.
function parseRequest(body) {
  const { consoleUrl, reason, leaveGuild = true } = body || {};
  const valid = typeof consoleUrl === "string" && consoleUrl !== "" && REASONS.includes(reason) && typeof leaveGuild === "boolean";
  return valid ? { consoleUrl, reason, leaveGuild } : undefined;
}

const setMembership = (body, result) => ({
  ...body, items: body.items.map((entry) => (entry.item === "bot_membership" ? { ...entry, result } : entry))
});

// The answer to a new request after the unregister: nothing is left to remove,
// and the bot is where the unregister left it.
function alreadyAbsent({ unregisterId, unregisteredAt, items }) {
  const repeat = ({ item, result }) => ({ item, result: ["skipped", "kept", "failed"].includes(result) ? result : "already_absent" });
  return { unregisterId, unregisteredAt, items: items.map(repeat) };
}

// Everything that touches the database, in one transaction: afterwards either
// all of it is stored or none. `control` is req.consoleControl, `request` comes
// from parseRequest(), `membership` is the bot_membership result to store.
// Returns { conflict } (a key of CONFLICTS) or { body, removed }; `removed` says
// that this call did it.
export function unregisterConsole(db, { control, request, idempotencyKey, membership }) {
  const { guildId, unregistered } = control;
  const requestHash = createHash("sha256").update(JSON.stringify([request.consoleUrl, request.reason, request.leaveGuild])).digest("hex");
  const stored = { guildId, idempotencyKey, operation: OPERATION, requestHash };
  let pending;

  const outcome = db.transaction(() => {
    const earlier = getConsoleIdempotentResult(db, stored);
    // A result stored before the current registration says nothing about it.
    if (earlier && (earlier.conflict || !unregistered)) return { conflict: "idempotency_key_reused" };
    // The registration, or the lack of one, must still be what was verified.
    const unchanged = unregistered
      ? getConsoleTombstone(db, guildId) !== undefined
      : getConsoleControlRegistration(db, guildId) === control.registration;
    if (!unchanged || !consoleUrlMatches(db, control, consoleUrlHash(request.consoleUrl))) return { conflict: "console_mismatch" };
    if (earlier) return { body: earlier.body };
    if (unregistered) return { body: alreadyAbsent(unregistered.result) };

    const nowMs = Date.now();
    const revoked = (present) => (present ? "revoked" : "already_absent");
    const removal = removeGuildRegistration(db, {
      guildId,
      nowMs,
      describe: (had) => ({
        unregisterId: randomUUID(),
        unregisteredAt: new Date(nowMs).toISOString(),
        items: [
          { item: "registration", result: "revoked" },
          { item: "adapter_token", result: revoked(had.adapterToken) },
          { item: "role_mapping", result: revoked(had.roles) },
          { item: "pending_sessions", result: revoked(had.pending) },
          { item: "stats_push_secret", result: revoked(had.statsPushSecret) },
          { item: "actor_signing_secret", result: "skipped" }, // does not exist yet (mentat#446)
          { item: "bot_membership", result: membership }
        ]
      })
    });
    saveConsoleIdempotentResult(db, { ...stored, statusCode: 200, body: removal.result, nowMs });
    pending = removal.pending;
    return { body: removal.result, removed: true };
  }).immediate();

  // Kept in memory, so only once the change is certain.
  if (pending) forgetPendingRegistrations(guildId, pending);
  return outcome;
}

// Not guild.leave(): that takes no signal, and discord.js would go on retrying
// long after the limit, when the server may be registered again. The race is
// still needed, because waiting out a Discord rate limit ignores the signal.
async function leaveGuild(client, guildId, timeoutMs) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error("Leaving the server took too long."));
      controller.abort();
    }, timeoutMs);
  });
  try {
    await Promise.race([client.rest.delete(Routes.userGuild(guildId), { signal: controller.signal }), timeout]);
    return "left";
  } catch (err) {
    logError("console_unregister.leave_failed", err, { guildId });
    return "failed";
  } finally {
    clearTimeout(timer);
  }
}

// `client` is the Discord client. Create the handler once per server: it knows
// which servers the bot is leaving right now.
export function createUnregisterHandler(db, { client, leaveTimeoutMs = LEAVE_TIMEOUT_MS } = {}) {
  const leaving = new Set();
  const conflict = (res, code) => controlError(res, 409, code, CONFLICTS[code]);

  return async (req, res) => {
    const { guildId } = req.consoleControl;
    const request = parseRequest(req.body);
    const idempotencyKey = req.get("Idempotency-Key") || "";
    if (!request) {
      return controlError(res, 400, "invalid_request", `consoleUrl and reason (${REASONS.join(", ")}) are required; leaveGuild must be true or false.`);
    }
    if (!IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
      return controlError(res, 400, "invalid_request", "An Idempotency-Key header of 16 to 128 letters, digits, - or _ is required.");
    }
    if (leaving.has(guildId)) return conflict(res, "unregister_in_progress");

    const guild = client?.guilds?.cache?.get(guildId);
    const absent = !guild && client?.isReady?.() === true;
    let outcome;
    try {
      // "failed" until the bot has left: after a crash in between, the record
      // must not say more than what is known.
      const membership = absent ? "already_absent" : request.leaveGuild ? "failed" : "kept";
      outcome = unregisterConsole(db, { control: req.consoleControl, request, idempotencyKey, membership });
    } catch (err) {
      logError("console_unregister.failed", err, { guildId });
      return controlUnavailable(res);
    }
    if (outcome.conflict) return conflict(res, outcome.conflict);
    let { body } = outcome;
    if (!outcome.removed) return res.json(body);

    if (guild && request.leaveGuild) {
      leaving.add(guildId);
      try {
        body = setMembership(body, await leaveGuild(client, guildId, leaveTimeoutMs));
        completeUnregisterResult(db, { guildId, idempotencyKey, body });
      } catch (err) {
        logError("console_unregister.result_not_completed", err, { guildId });
      } finally {
        leaving.delete(guildId);
      }
    }
    logInfo("console_unregister.done", { guildId, unregisterId: body.unregisterId, reason: request.reason, botMembership: body.items.at(-1).result });
    return res.json(body);
  };
}
