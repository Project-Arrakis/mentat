// PUT /api/consoles/:guildId/roles (mentat#528): a console replaces the role
// mapping of its server. Contract: docs/multi-tenant-design.md, "Role mapping".
import { Status } from "discord.js";
import { getConsoleControlRegistration } from "./database.js";
import { consoleUrlMatches, controlError, controlUnavailable } from "./consoleControlAuth.js";
import { consoleUrlHash } from "./consoleControlSignature.js";
import { findRoleTierConflict, storedRoleMappingHash, writeRoleMapping } from "./guildRoles.js";
import { logError, logInfo } from "./logger.js";
import { ROLE_TYPE_LABELS } from "./rbac.js";

const ROLE_ID_PATTERN = /^\d{17,20}$/;
const MAX_ROLES_PER_TIER = 250; // as many as a Discord server can have
const TIER_ORDER = ["observer", "moderator", "admin"];

// Returns { consoleUrl, submission } with the lists under the names guildRoles.js
// uses, or undefined if the body is not valid. All three lists are required: a
// missing one must not remove that tier. Anything else in the body, such as a
// server id, is ignored.
function parseRequest(body) {
  const { consoleUrl, playerRoleIds, moderatorRoleIds, adminRoleIds } = body || {};
  const isRoleList = (list) => Array.isArray(list) && list.length <= MAX_ROLES_PER_TIER
    && list.every((id) => typeof id === "string" && ROLE_ID_PATTERN.test(id));
  if (typeof consoleUrl !== "string" || consoleUrl === "" || ![playerRoleIds, moderatorRoleIds, adminRoleIds].every(isRoleList)) return undefined;
  return { consoleUrl, submission: { observerRoleIds: playerRoleIds, moderatorRoleIds, adminRoleIds } };
}

// The server's roles as the bot sees them now, or undefined if it cannot tell:
// not connected, not in the server, or Discord reports the server as unavailable.
// The shard counts, because isReady() stays true when the connection is lost later.
function rolesInDiscord(client, guildId) {
  const guild = client?.isReady?.() ? client.guilds.cache.get(guildId) : undefined;
  return guild?.available && guild.shard?.status === Status.Ready ? guild.roles.cache : undefined;
}

// One item per role and tier: first the mapping as it is now, then what was removed.
function describeItems({ observerRoleIds, moderatorRoleIds, adminRoleIds }, removed, discordRoles) {
  const now = { observer: observerRoleIds, moderator: moderatorRoleIds, admin: adminRoleIds };
  const items = (idsOf, resultOf) => TIER_ORDER.flatMap((tier) => [...new Set(idsOf(tier))].sort()
    .map((roleId) => ({ roleId, tier: ROLE_TYPE_LABELS[tier], result: resultOf(roleId) })));
  return [
    ...items((tier) => now[tier], (roleId) => (discordRoles && !discordRoles.has(roleId) ? "unknown_role" : "applied")),
    ...items((tier) => removed.filter((row) => row.role_type === tier).map((row) => row.role_id), () => "removed")
  ];
}

// Everything that touches the database, in one transaction. `control` is
// req.consoleControl, `request` comes from parseRequest(). Returns
// { conflict, message } with an error code, or { roleMappingHash, removed }.
export function saveConsoleRoles(db, { control, request: { consoleUrl, submission } }) {
  const { guildId, registration } = control;
  return db.transaction(() => {
    // The registration must still be the one that was verified.
    if (getConsoleControlRegistration(db, guildId) !== registration || !consoleUrlMatches(db, control, consoleUrlHash(consoleUrl))) {
      return { conflict: "console_mismatch", message: "This server is registered with another console." };
    }
    // Only within the request: what is stored now is replaced.
    const conflict = findRoleTierConflict(submission);
    if (conflict) {
      const { roleId, tierA, tierB } = conflict;
      return { conflict: "role_conflict", message: `Role ${roleId} is in more than one tier: ${ROLE_TYPE_LABELS[tierA]} and ${ROLE_TYPE_LABELS[tierB]}.` };
    }
    const removed = writeRoleMapping(db, guildId, submission);
    return { roleMappingHash: storedRoleMappingHash(db, guildId), removed };
  }).immediate();
}

// `client` is the Discord client. The bot reads the mapping from the database for
// every command, so there is nothing to refresh after a save.
export function createRolesHandler(db, { client } = {}) {
  return (req, res) => {
    const { guildId } = req.consoleControl;
    const request = parseRequest(req.body);
    if (!request) {
      return controlError(res, 400, "invalid_request",
        `consoleUrl, playerRoleIds, moderatorRoleIds and adminRoleIds are required; each list holds at most ${MAX_ROLES_PER_TIER} role ids of 17 to 20 digits, as strings.`);
    }
    // The server's own id is the @everyone role.
    const { moderatorRoleIds, adminRoleIds } = request.submission;
    if (moderatorRoleIds.includes(guildId) || adminRoleIds.includes(guildId)) {
      return controlError(res, 400, "invalid_request", "The @everyone role cannot be a moderator or admin role.");
    }
    try {
      const discordRoles = rolesInDiscord(client, guildId);
      const { conflict, message, roleMappingHash, removed } = saveConsoleRoles(db, { control: req.consoleControl, request });
      if (conflict) return controlError(res, 409, conflict, message);
      const items = describeItems(request.submission, removed, discordRoles);
      const cacheStale = discordRoles === undefined;
      logInfo("console_roles.saved", { guildId, roles: items.length - removed.length, removed: removed.length, cacheStale });
      return res.json({ roleMappingHash, items, cacheStale });
    } catch (err) {
      logError("console_roles.failed", err, { guildId });
      return controlUnavailable(res);
    }
  };
}
