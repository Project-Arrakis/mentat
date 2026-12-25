// POST /api/consoles/:guildId/unregister (mentat#526, and the points of
// mentat#525). Most tests go through the real server with Discord stubbed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import express from "express";
import {
  addGuildRole, createAutoInviteSession, createDatabase, createPendingOwnerConfirmation, getConsoleControlKey,
  getConsoleControlRegistration, getConsoleTombstone, getGuild, getGuildRoles, getGuildStatus, getPendingOwnerConfirmationStatus,
  getActiveGuildStatsAggregate, getConsoleIdempotentResult, saveConsoleIdempotentResult, setGuildStatsSharingSecret, upsertGuildStatsSnapshot,
  verifyGuildStatsPushSecret
} from "../src/database.js";
import { captureConsoleBody, createConsoleControlAuth } from "../src/consoleControlAuth.js";
import { CONTROL_HEADERS, consoleUrlHash, parseControlKey } from "../src/consoleControlSignature.js";
import { createUnregisterHandler, unregisterConsole } from "../src/consoleUnregister.js";
import { AdapterClient } from "../src/adapterClient.js";
import { createGuildConfigResolver } from "../src/guildAdapterConfig.js";
import { handleAutoInviteCallback } from "../src/autoInvite.js";
import { verifyAndRegisterConsole } from "../src/consoleRegistration.js";
import { handleGuildDelete } from "../src/onboarding.js";
import { resolveConfirmation } from "../src/ownerConfirmation.js";
import { runRollback } from "../scripts/rollback-console-control.js";
import {
  GUILD_A, GUILD_B, PROXY, UNKNOWN_GUILD, captureLogs, discordFetch, installHooks, lookupImpl, newKey, register, send, setEnv,
  signedRequest, withDir, withServer, withSetupServer
} from "./fixtures/consoleControlHarness.js";

const CONSOLE_URL = "https://console.test";
const OWNER = "999999999999999999";
const unauthorized = { error: { code: "unauthorized", message: "Unauthorized." } };
const unavailable = { error: { code: "unavailable", message: "Console control is unavailable right now." } };

installHooks(test);

const nowSeconds = () => String(Math.floor(Date.now() / 1000));

function unregisterRequest(key, { guildId = GUILD_A, idempotencyKey = randomUUID(), body = {}, rawBody, ...rest } = {}) {
  const request = signedRequest(key, {
    guildId, timestamp: nowSeconds(), path: `/api/consoles/${guildId}/unregister`,
    body: rawBody ?? JSON.stringify({ consoleUrl: CONSOLE_URL, reason: "console_disable", ...body }), ...rest
  });
  if (idempotencyKey !== null) request.init.headers["idempotency-key"] = idempotencyKey;
  return request;
}
async function answer(base, request) {
  const res = await send(base, request);
  return { status: res.status, body: await res.json(), headers: res.headers };
}
const unregister = (base, key, options) => answer(base, unregisterRequest(key, options));
const readRegistration = (base, key, guildId = GUILD_A) => answer(base, signedRequest(key, {
  guildId, method: "GET", body: "", timestamp: nowSeconds(), path: `/api/consoles/${guildId}/registration?consoleUrlHash=${consoleUrlHash(CONSOLE_URL)}`
}));

const results = (body) => Object.fromEntries(body.items.map(({ item, result }) => [item, result]));

// A Discord client that is in the given servers. discord.js forgets a server
// when Discord reports the bot as removed, here just before the request ends.
// `leave` runs first and can fail or wait.
function fakeClient(guildIds = [GUILD_A, GUILD_B], { ready = true, leave = async () => {} } = {}) {
  const left = [];
  const cache = new Map();
  for (const id of guildIds) {
    cache.set(id, { id, name: "G", ownerId: OWNER, roles: { cache: new Map() } });
  }
  const rest = {
    delete: async (route, { signal }) => {
      const id = route.replace("/users/@me/guilds/", "");
      left.push(id);
      await leave(id, signal);
      cache.delete(id);
    }
  };
  return { left, isReady: () => ready, guilds: { cache }, rest };
}

function withRegistered(fn, { client = fakeClient(), ...config } = {}) {
  return withSetupServer(async (base, dbPath) => {
    const db = createDatabase(dbPath);
    const key = newKey();
    register(db, GUILD_A, key);
    try {
      await fn({ base, db, dbPath, key, client });
    } finally {
      if (db.open) db.close();
    }
  }, { discordClient: client, ...config });
}

// Everything stored, except what every signed request writes.
const STATE_TABLES = [
  "guilds", "guild_roles", "guild_settings", "secret_keys", "console_control_keys", "console_idempotency_results",
  "console_registration_tombstones"
];
const state = (db, guildId) => Object.fromEntries(STATE_TABLES.map((table) => {
  const column = table === "secret_keys" ? "row_key" : "guild_id";
  return [table, db.prepare(`SELECT * FROM ${table} WHERE ? IS NULL OR ${column} = ? ORDER BY rowid`).all(guildId ?? null, guildId ?? null)];
}));

const pendingFor = (guildId, extra = {}) => {
  const confirmationId = randomBytes(8).toString("hex");
  createPendingOwnerConfirmation({ confirmationId, guildId, guildName: "G", consoleUrl: CONSOLE_URL, adapterToken: `token-${guildId}`, ownerId: OWNER, ...extra });
  return confirmationId;
};
const inviteWith = (adapterToken, consoleUrl = CONSOLE_URL) => {
  const inviteState = randomBytes(8).toString("hex");
  createAutoInviteSession({ state: inviteState, consoleUrl, adapterToken });
  return inviteState;
};
// Gives a server one of everything an unregister removes.
function fill(db, guildId) {
  addGuildRole(db, guildId, "admin", "700000000000000001");
  addGuildRole(db, guildId, "observer", "700000000000000002");
  addGuildRole(db, guildId, "owner", "700000000000000003");
  setGuildStatsSharingSecret(db, guildId, `stats-${guildId}`);
  db.prepare("INSERT OR IGNORE INTO key_versions (version) VALUES (1)").run();
  for (const [table, column] of [["guilds", "adapter_token"], ["guilds", "stats_push_secret"], ["console_control_keys", "control_key"]]) {
    db.prepare("INSERT INTO secret_keys (table_name, row_key, column_name, wrapped_dek, key_version) VALUES (?, ?, ?, 'w', 1)").run(table, guildId, column);
  }
  return pendingFor(guildId);
}

// ── What an unregister does ──────────────────────────────────────────────

test("unregister removes the registration and everything with it, then the bot leaves", () => {
  let duringLeave;
  let read;
  const client = fakeClient([GUILD_A], {
    leave: async () => {
      duringLeave = read();
    }
  });
  return withRegistered(async ({ base, db, key }) => {
    read = () => ({ status: getGuildStatus(db, GUILD_A), stored: state(db).console_idempotency_results.length });
    const confirmationId = fill(db, GUILD_A);
    const before = Date.now();
    const { status, body, headers } = await unregister(base, key);

    assert.equal(status, 200);
    assert.equal(headers.get("cache-control"), "no-store");
    assert.deepEqual(Object.keys(body), ["unregisterId", "unregisteredAt", "items"]);
    assert.match(body.unregisterId, /^[0-9a-f-]{36}$/);
    assert.ok(Date.parse(body.unregisteredAt) >= before - 1 && Date.parse(body.unregisteredAt) <= Date.now());
    assert.deepEqual(body.items, [
      { item: "registration", result: "revoked" },
      { item: "adapter_token", result: "revoked" },
      { item: "role_mapping", result: "revoked" },
      { item: "pending_sessions", result: "revoked" },
      { item: "stats_push_secret", result: "revoked" },
      { item: "actor_signing_secret", result: "skipped" },
      { item: "bot_membership", result: "left" }
    ]);
    assert.deepEqual(client.left, [GUILD_A]);
    assert.deepEqual(duringLeave, { status: "unregistered", stored: 1 }, "the bot leaves only after the commit");

    const guild = db.prepare("SELECT * FROM guilds WHERE guild_id = ?").get(GUILD_A);
    assert.deepEqual([guild.status, guild.console_url, guild.adapter_token, guild.stats_push_secret], ["unregistered", "", "", null]);
    assert.ok(guild.stats_sharing_opted_out_at);
    assert.deepEqual(getGuildRoles(db, GUILD_A), []);
    assert.equal(db.prepare("SELECT count(*) FROM console_control_keys").pluck().get(), 0);
    assert.equal(db.prepare("SELECT count(*) FROM secret_keys WHERE table_name IN ('guilds', 'console_control_keys')").pluck().get(), 0);
    assert.deepEqual(getPendingOwnerConfirmationStatus(confirmationId), { status: "not_found" });
    assert.deepEqual(getConsoleTombstone(db, GUILD_A).result, body, "the record holds the complete result");
  }, { client });
});

test("the old credentials stop working, and the key can only read that the server is unregistered", () => withRegistered(async ({ base, db, key }) => {
  fill(db, GUILD_A);
  assert.equal(verifyGuildStatsPushSecret(db, GUILD_A, `stats-${GUILD_A}`), true);
  const roles = (method) => fetch(`${base}/api/consoles/${GUILD_A}/roles`, {
    method, headers: { "x-mentat-proxy-secret": PROXY, authorization: `Bearer token-${GUILD_A}`, "content-type": "application/json" }, body: method === "POST" ? "{}" : undefined
  });
  assert.equal((await roles("GET")).status, 200);
  const { body } = await unregister(base, key);

  assert.deepEqual([(await roles("GET")).status, (await roles("POST")).status], [401, 401]);
  assert.equal(verifyGuildStatsPushSecret(db, GUILD_A, `stats-${GUILD_A}`), false);
  assert.equal(getConsoleControlKey(db, GUILD_A), undefined);
  assert.deepEqual((await readRegistration(base, key)).body, {
    status: "unregistered", keyMatches: false, roleMappingHash: null, updatedAt: body.unregisteredAt
  });

  // Discord reports the bot as removed: the record still counts.
  await handleGuildDelete(null, { id: GUILD_A, name: "G" }, db);
  assert.equal(getGuildStatus(db, GUILD_A), "suspended");
  assert.equal((await readRegistration(base, key)).body.status, "unregistered");
  assert.equal(results((await unregister(base, key)).body).registration, "already_absent");
}));

test("items that were not there are already_absent", () => withRegistered(async ({ base, key }) => {
  assert.deepEqual(results((await unregister(base, key)).body), {
    registration: "revoked", adapter_token: "revoked", role_mapping: "already_absent", pending_sessions: "already_absent",
    stats_push_secret: "already_absent", actor_signing_secret: "skipped", bot_membership: "left"
  });
}));

test("a suspended server, which the bot has left, can be unregistered", () => {
  const client = fakeClient([]);
  return withRegistered(async ({ base, db, key }) => {
    await handleGuildDelete(null, { id: GUILD_A, name: "G" }, db);
    const { status, body } = await unregister(base, key);
    assert.deepEqual([status, results(body).registration, results(body).bot_membership], [200, "revoked", "already_absent"]);
  }, { client });
});

test("leaveGuild false keeps the bot", () => withRegistered(async ({ base, key, client }) => {
  const { body } = await unregister(base, key, { body: { leaveGuild: false } });
  assert.deepEqual([results(body).registration, results(body).bot_membership, client.left], ["revoked", "kept", []]);
}));

test("without a usable Discord connection only the membership item fails", async () => {
  for (const client of [undefined, fakeClient([], { ready: false })]) {
    await withSetupServer(async (base, dbPath) => {
      const db = createDatabase(dbPath);
      const key = newKey();
      register(db, GUILD_A, key);
      const { status, body } = await unregister(base, key);
      assert.deepEqual([status, results(body).registration, results(body).bot_membership], [200, "revoked", "failed"]);
      db.close();
    }, { discordClient: client });
  }
});

test("an adapter token that can no longer be read is removed all the same", () => withRegistered(async ({ base, db, key }) => {
  db.prepare("UPDATE guilds SET adapter_token = 'enc:v1:broken'").run();
  db.prepare("UPDATE console_control_keys SET registration_ref = ?").run(currentRef(db));
  await captureLogs(async () => {
    assert.deepEqual([(await unregister(base, key)).status, getGuildStatus(db, GUILD_A)], [200, "unregistered"]);
  });
}));
// What database.js calls registrationRef(), for a row changed by hand.
function currentRef(db) {
  const row = db.prepare("SELECT console_url, adapter_token FROM guilds WHERE guild_id = ?").get(GUILD_A);
  return consoleUrlHash(JSON.stringify([row.console_url, row.adapter_token]));
}

test("capabilities lists unregister", () => withSetupServer(async (base) => {
  const res = await fetch(`${base}/api/consoles/capabilities`, { headers: { "x-mentat-proxy-secret": PROXY } });
  assert.ok((await res.json()).features.includes("unregister"));
}));

// ── Requests that are refused ────────────────────────────────────────────

test("a malformed request gets 400 and changes nothing", () => withRegistered(async ({ base, db, key }) => {
  const before = state(db);
  const bad = [
    { idempotencyKey: null }, { idempotencyKey: "short" }, { idempotencyKey: "a".repeat(129) }, { idempotencyKey: `${"a".repeat(20)} b` },
    { rawBody: "[]" }, { body: { consoleUrl: undefined } }, { body: { consoleUrl: 1 } }, { body: { reason: "because" } }, { body: { leaveGuild: "false" } }
  ];
  for (const options of bad) {
    const { status, body } = await unregister(base, key, options);
    assert.deepEqual([status, body.error.code], [400, "invalid_request"], JSON.stringify(options));
  }
  assert.deepEqual(state(db), before);
}));

test("each reason is accepted, and an inherited name is not one", async () => {
  for (const [reason, expected] of [["console_disable", 200], ["switch_self_hosted", 200], ["token_rotation", 200], ["toString", 400], [undefined, 400]]) {
    await withRegistered(async ({ base, key }) => {
      assert.equal((await unregister(base, key, { body: { reason } })).status, expected, reason);
    });
  }
});

test("unknown server, bad signature, stale timestamp, replay and a changed body get the same 401", () => withRegistered(async ({ base, db, key, client }) => {
  const other = newKey();
  register(db, GUILD_B, other);
  const once = unregisterRequest(other, { guildId: GUILD_B, body: { consoleUrl: "https://other.test" } });
  assert.equal((await send(base, once)).status, 409);
  const before = state(db);
  const changed = unregisterRequest(key, { body: { leaveGuild: false } });
  changed.init.body = changed.init.body.replace("false", "true");
  const cases = {
    "unknown server": unregisterRequest(key, { guildId: UNKNOWN_GUILD }),
    "another server's key": unregisterRequest(other),
    "bad signature": unregisterRequest(newKey()),
    stale: unregisterRequest(key, { timestamp: String(Number(nowSeconds()) - 300) }),
    replay: once,
    "changed body": changed
  };
  for (const [name, request] of Object.entries(cases)) {
    const { status, body } = await answer(base, request);
    assert.deepEqual([status, body], [401, unauthorized], name);
  }
  assert.deepEqual([state(db), client.left], [before, []]);
}));

test("the proxy secret is required", () => withRegistered(async ({ base, db, key }) => {
  const request = unregisterRequest(key);
  delete request.init.headers["x-mentat-proxy-secret"];
  assert.equal((await send(base, request)).status, 403);
  assert.equal(getGuildStatus(db, GUILD_A), "active");
}));

test("another console URL gets 409, before and after the unregister, and leaves the idempotency key unused", () => withRegistered(async ({ base, db, key }) => {
  const idempotencyKey = randomUUID();
  const before = state(db);
  const wrong = { idempotencyKey, body: { consoleUrl: `${CONSOLE_URL}/` } };
  const { status, body } = await unregister(base, key, wrong);
  assert.deepEqual([status, body.error.code], [409, "console_mismatch"]);
  assert.ok(!JSON.stringify(body).includes("console.test"));
  assert.deepEqual(state(db), before);
  assert.equal((await unregister(base, key, { idempotencyKey })).status, 200);
  assert.equal((await unregister(base, key, { ...wrong, idempotencyKey: randomUUID() })).body.error.code, "console_mismatch");
}));

test("the route is limited to 10 requests a minute per server", () => withRegistered(async ({ base, key }) => {
  for (let i = 0; i < 10; i += 1) assert.equal((await unregister(base, key)).status, 200);
  const { status, body, headers } = await unregister(base, key);
  assert.deepEqual([status, body.error.code], [429, "rate_limited"]);
  assert.ok(Number(headers.get("retry-after")) > 0);
}));

test("fails closed with 503 when the encryption key is missing", () => withRegistered(async ({ base, db, key, client }) => {
  const before = state(db);
  setEnv({ ACP_SECRETS_KEY: undefined });
  const { status, body } = await unregister(base, key);
  assert.deepEqual([status, body], [503, unavailable]);
  assert.deepEqual([state(db), client.left], [before, []]);
}));

// ── Idempotency and concurrency ──────────────────────────────────────────

test("the same key and body replays the stored result without doing anything again", () => withRegistered(async ({ base, db, key, client }) => {
  const idempotencyKey = randomUUID();
  const first = await unregister(base, key, { idempotencyKey });
  const before = state(db);
  const again = await unregister(base, key, { idempotencyKey });
  assert.deepEqual([again.status, again.body], [200, first.body]);
  // The same request written differently, and a server id that does not count.
  const rawBody = JSON.stringify({ leaveGuild: true, guildId: GUILD_B, reason: "console_disable", consoleUrl: CONSOLE_URL });
  assert.deepEqual((await unregister(base, key, { idempotencyKey, rawBody })).body, first.body);
  assert.deepEqual([state(db), client.left], [before, [GUILD_A]]);
}));

test("the same key with another body gets 409 idempotency_key_reused", () => withRegistered(async ({ base, key }) => {
  const idempotencyKey = randomUUID();
  assert.equal((await unregister(base, key, { idempotencyKey })).status, 200);
  for (const body of [{ leaveGuild: false }, { reason: "token_rotation" }, { consoleUrl: "https://other.test" }]) {
    const { status, body: refused } = await unregister(base, key, { idempotencyKey, body });
    assert.deepEqual([status, refused.error.code], [409, "idempotency_key_reused"], JSON.stringify(body));
  }
}));

test("a new key after success answers already_absent and says what happened to the bot", async () => {
  for (const [options, membership] of [[{}, "already_absent"], [{ body: { leaveGuild: false } }, "kept"]]) {
    await withRegistered(async ({ base, db, key, client }) => {
      const first = await unregister(base, key, options);
      const before = state(db);
      const left = [...client.left];
      const { status, body } = await unregister(base, key, { body: { reason: "token_rotation" } });
      assert.equal(status, 200);
      assert.deepEqual([body.unregisterId, body.unregisteredAt], [first.body.unregisterId, first.body.unregisteredAt]);
      assert.deepEqual(results(body), {
        registration: "already_absent", adapter_token: "already_absent", role_mapping: "already_absent", pending_sessions: "already_absent",
        stats_push_secret: "already_absent", actor_signing_secret: "skipped", bot_membership: membership
      });
      assert.deepEqual([state(db), client.left], [before, left], "the old key changes nothing any more");
    });
  }
});

test("a call while the bot is leaving gets 409 unregister_in_progress, and other servers are not held up", () => {
  let finishLeaving;
  let leaving;
  const started = new Promise((resolve) => { leaving = resolve; });
  const client = fakeClient([GUILD_A, GUILD_B], {
    leave: (id) => (id === GUILD_B ? undefined : new Promise((resolve) => { finishLeaving = resolve; leaving(); }))
  });
  return withRegistered(async ({ base, db, key }) => {
    const other = newKey();
    register(db, GUILD_B, other);
    const idempotencyKey = randomUUID();
    const first = unregister(base, key, { idempotencyKey });
    await started;
    for (const options of [{ idempotencyKey }, {}]) {
      const { status, body } = await unregister(base, key, options);
      assert.deepEqual([status, body.error.code], [409, "unregister_in_progress"]);
    }
    assert.equal((await unregister(base, other, { guildId: GUILD_B })).status, 200);
    finishLeaving();
    const done = await first;
    assert.equal(results(done.body).bot_membership, "left");
    assert.deepEqual((await unregister(base, key, { idempotencyKey })).body, done.body);
    assert.deepEqual(client.left, [GUILD_A, GUILD_B]);
  }, { client });
});

test("simultaneous calls unregister once", () => withRegistered(async ({ base, db, key, client }) => {
  const idempotencyKey = randomUUID();
  const answers = await Promise.all(Array.from({ length: 6 }, (_, i) => unregister(base, key, i % 2 ? { idempotencyKey } : {})));
  const revoked = answers.filter(({ status, body }) => status === 200 && results(body).registration === "revoked");
  const ids = new Set(answers.filter(({ status }) => status === 200).map(({ body }) => body.unregisterId));
  assert.ok(revoked.length >= 1);
  assert.equal(ids.size, 1);
  for (const { status, body } of answers) assert.ok(status === 200 || body.error.code === "unregister_in_progress", JSON.stringify(body));
  assert.deepEqual([client.left, state(db).console_registration_tombstones.length], [[GUILD_A], 1]);
}));

// ── The bot cannot leave ─────────────────────────────────────────────────

test("a failed leave marks only that item, and the stored result says so", () => {
  const client = fakeClient([GUILD_A], { leave: async () => { throw new Error("Missing Access"); } });
  return withRegistered(async ({ base, db, key }) => {
    const idempotencyKey = randomUUID();
    let first;
    const logs = await captureLogs(async () => { first = await unregister(base, key, { idempotencyKey }); });
    assert.match(logs, /console_unregister\.leave_failed/);
    assert.deepEqual([first.status, results(first.body).registration, results(first.body).bot_membership], [200, "revoked", "failed"]);
    assert.equal(getGuildStatus(db, GUILD_A), "unregistered");
    assert.deepEqual((await unregister(base, key, { idempotencyKey })).body, first.body);
    assert.equal(results((await unregister(base, key)).body).bot_membership, "failed");
    assert.deepEqual(client.left, [GUILD_A], "leaving is not tried again");
  }, { client });
});

// The route on an app of its own, for a shorter leave limit.
function unregisterApp(db, options) {
  const app = express();
  app.use(express.json({ verify: captureConsoleBody }));
  const controlAuth = createConsoleControlAuth(db);
  app.post("/api/consoles/:guildId/unregister", ...controlAuth({ allowUnregistered: true }), createUnregisterHandler(db, options));
  return app;
}

test("a leave that takes too long is reported as failed", async () => {
  const db = createDatabase(":memory:");
  const key = newKey();
  register(db, GUILD_A, key);
  let signal;
  const client = fakeClient([GUILD_A], { leave: (_id, given) => { signal = given; return new Promise(() => {}); } });
  await withServer(unregisterApp(db, { client, leaveTimeoutMs: 30 }), async (base) => {
    await captureLogs(async () => {
      const idempotencyKey = randomUUID();
      const { status, body } = await unregister(base, key, { idempotencyKey });
      assert.deepEqual([status, results(body).bot_membership], [200, "failed"]);
      assert.equal(signal.aborted, true, "the request is given up, not left waiting in a queue");
      assert.deepEqual((await unregister(base, key, { idempotencyKey })).body, body, "no longer in progress");
    });
  });
});

test("if the result cannot be completed after the leave, the caller still gets it", () => {
  let db;
  const client = fakeClient([GUILD_A], { leave: async () => { db.exec("CREATE TRIGGER fail BEFORE UPDATE ON console_idempotency_results BEGIN SELECT RAISE(ABORT, 'disk'); END"); } });
  return withRegistered(async (context) => {
    db = context.db;
    const { base, key } = context;
    const idempotencyKey = randomUUID();
    let first;
    const logs = await captureLogs(async () => { first = await unregister(base, key, { idempotencyKey }); });
    assert.match(logs, /console_unregister\.result_not_completed/);
    assert.deepEqual([first.status, results(first.body).bot_membership], [200, "left"]);
    assert.equal(results((await unregister(base, key, { idempotencyKey })).body).bot_membership, "failed", "not confirmed in the record");
    assert.equal(results(getConsoleTombstone(db, GUILD_A).result).bot_membership, "failed", "both or neither");
  }, { client });
});

// ── Crashes and failed writes ────────────────────────────────────────────

const STEPS = [
  "INSERT ON console_registration_tombstones", "DELETE ON guild_roles", "DELETE ON console_control_keys", "DELETE ON secret_keys",
  "UPDATE ON guilds", "INSERT ON console_idempotency_results"
];

test("a write that fails at any step gets 503 and leaves everything as it was, and a retry succeeds", () => withRegistered(async ({ base, db, key, client }) => {
  const confirmationId = fill(db, GUILD_A);
  upsertGuildStatsSnapshot(GUILD_A, { playersOnline: 1, spiceFields: 1, sietches: 1 });
  const before = state(db);
  const idempotencyKey = randomUUID();
  for (const step of STEPS) {
    db.exec(`CREATE TRIGGER fail AFTER ${step} BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    let failed;
    const logs = await captureLogs(async () => { failed = await unregister(base, key, { idempotencyKey }); });
    assert.deepEqual([failed.status, failed.body], [503, unavailable], step);
    assert.match(logs, /console_unregister\.failed/);
    assert.deepEqual([state(db), client.left], [before, []], step);
    assert.deepEqual(getPendingOwnerConfirmationStatus(confirmationId), { status: "pending" }, step);
    assert.deepEqual(getConsoleControlKey(db, GUILD_A), parseControlKey(key));
    db.exec("DROP TRIGGER fail");
  }
  // The commit itself fails: a constraint that is only checked then.
  db.exec(`
    CREATE TABLE parent (id INTEGER PRIMARY KEY);
    CREATE TABLE child (id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER fail AFTER INSERT ON console_idempotency_results BEGIN INSERT INTO child VALUES (1); END
  `);
  await captureLogs(async () => { assert.equal((await unregister(base, key, { idempotencyKey })).status, 503); });
  assert.deepEqual([state(db), client.left, getPendingOwnerConfirmationStatus(confirmationId).status], [before, [], "pending"], "commit");
  assert.equal(getActiveGuildStatsAggregate(db).contributing_guilds, 1, "live stats are still there");
  db.exec("DROP TRIGGER fail");
  const { status, body } = await unregister(base, key, { idempotencyKey });
  assert.deepEqual([status, results(body).registration, results(body).pending_sessions], [200, "revoked", "revoked"]);
}));

const REQUEST = { consoleUrl: CONSOLE_URL, reason: "console_disable", leaveGuild: true };
const controlOf = (db, guildId = GUILD_A) => ({ guildId, registration: getConsoleControlRegistration(db, guildId) });

test("a process killed at any step leaves the old state", { skip: process.platform === "win32" && "needs SIGKILL" }, () => withDir((dir) => {
  const dbPath = join(dir, "acp.db");
  let db = createDatabase(dbPath);
  const key = newKey();
  register(db, GUILD_A, key);
  fill(db, GUILD_A);
  const before = state(db);
  db.close();
  const url = (path) => JSON.stringify(new URL(path, import.meta.url).href);
  for (const step of STEPS) {
    const code = `
      import { createDatabase, getConsoleControlRegistration } from ${url("../src/database.js")};
      import { unregisterConsole } from ${url("../src/consoleUnregister.js")};
      const db = createDatabase(${JSON.stringify(dbPath)});
      db.function("die", () => process.kill(process.pid, "SIGKILL"));
      db.exec("CREATE TEMP TRIGGER kill AFTER ${step.replace(" ON ", " ON main.")} BEGIN SELECT die(); END");
      const control = { guildId: "${GUILD_A}", registration: getConsoleControlRegistration(db, "${GUILD_A}") };
      unregisterConsole(db, { control, request: ${JSON.stringify(REQUEST)}, idempotencyKey: "k".repeat(20), membership: "failed" });
    `;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8" });
    assert.equal(child.signal, "SIGKILL", `${step}: ${child.stderr}`);
    db = createDatabase(dbPath);
    assert.deepEqual(state(db), before, step);
    assert.deepEqual(getConsoleControlKey(db, GUILD_A), parseControlKey(key));
    db.close();
  }
}));

test("a crash between the commit and the leave leaves a complete record that says the leave is not confirmed", () => withRegistered(async ({ base, db, key, client }) => {
  const idempotencyKey = randomUUID();
  const { body: stored } = unregisterConsole(db, { control: controlOf(db), request: REQUEST, idempotencyKey, membership: "failed" });
  assert.deepEqual((await unregister(base, key, { idempotencyKey })).body, stored);
  assert.deepEqual([results(stored).registration, results(stored).bot_membership, client.left], ["revoked", "failed", []]);
}));

test("a registration that changed after the request was verified is not touched", () => {
  const db = createDatabase(":memory:");
  register(db, GUILD_A, newKey());
  const stale = controlOf(db);
  register(db, GUILD_A, newKey());
  const before = state(db);
  for (const control of [stale, { guildId: GUILD_A, unregistered: { consoleUrlHash: consoleUrlHash(CONSOLE_URL), result: { items: [] } } }]) {
    const outcome = unregisterConsole(db, { control, request: REQUEST, idempotencyKey: randomUUID(), membership: "kept" });
    assert.deepEqual(outcome, { conflict: "console_mismatch" });
  }
  assert.deepEqual(state(db), before);
});

// ── Other servers ────────────────────────────────────────────────────────

test("unregistering one server never touches another with the same console URL, whatever the body says", () => withRegistered(async ({ base, db, key, client }) => {
  const other = newKey();
  register(db, GUILD_B, other);
  fill(db, GUILD_A);
  const confirmationId = fill(db, GUILD_B);
  const invite = inviteWith(`token-${GUILD_B}`);
  const before = state(db, GUILD_B);

  const { body } = await unregister(base, key, { body: { guildId: GUILD_B, guild_id: GUILD_B } });
  assert.equal(results(body).registration, "revoked");
  assert.equal(getGuildStatus(db, GUILD_A), "unregistered");
  assert.deepEqual([state(db, GUILD_B), client.left], [before, [GUILD_A]]);
  assert.deepEqual(getPendingOwnerConfirmationStatus(confirmationId), { status: "pending" });
  assert.equal((await readRegistration(base, other, GUILD_B)).body.status, "active");
  assert.equal(verifyGuildStatsPushSecret(db, GUILD_B, `stats-${GUILD_B}`), true);
  assert.equal((await unregister(base, key, { guildId: GUILD_B })).status, 401);
  const callback = await handleAutoInviteCallback({ state: invite, error: "access_denied" });
  assert.equal(callback.reason, "denied", "the other server's invite is still there");
}));

test("servers have separate idempotency keys", () => withRegistered(async ({ base, db, key }) => {
  const other = newKey();
  register(db, GUILD_B, other);
  const idempotencyKey = randomUUID();
  const first = await unregister(base, key, { idempotencyKey });
  const second = await unregister(base, other, { guildId: GUILD_B, idempotencyKey, body: { leaveGuild: false } });
  assert.deepEqual([second.status, results(second.body).registration], [200, "revoked"]);
  assert.notEqual(first.body.unregisterId, second.body.unregisterId);
}));

// ── Registrations that are under way ─────────────────────────────────────

test("a pending owner confirmation or invite cannot register the server again", () => withRegistered(async ({ base, db, key, client }) => {
  const confirmationId = pendingFor(GUILD_A, { consoleUrl: "https://next.test", controlKey: newKey() });
  const own = inviteWith(`token-${GUILD_A}`);
  const elsewhere = inviteWith(`token-${GUILD_A}`, "https://next.test");
  assert.equal(results((await unregister(base, key, { body: { leaveGuild: false } })).body).pending_sessions, "revoked");
  assert.deepEqual(await resolveConfirmation(client, db, confirmationId, { requestingUserId: OWNER, action: "confirm" }), { outcome: "expired" });
  assert.equal(getGuildStatus(db, GUILD_A), "unregistered");
  assert.equal((await handleAutoInviteCallback({ state: own, error: "access_denied" })).reason, "expired");
  assert.equal((await handleAutoInviteCallback({ state: elsewhere, error: "access_denied" })).reason, "denied", "another console's invite");
}));

test("a confirmation answered just before is forgotten too, so a late poll does not read confirmed", () => withRegistered(async ({ base, db, key, client }) => {
  const confirmationId = pendingFor(GUILD_A, { controlKey: key });
  assert.equal((await resolveConfirmation(client, db, confirmationId, { requestingUserId: OWNER, action: "confirm" })).outcome, "confirmed");
  assert.equal(getPendingOwnerConfirmationStatus(confirmationId).status, "confirmed");
  assert.equal((await unregister(base, key)).status, 200);
  assert.equal(getPendingOwnerConfirmationStatus(confirmationId).status, "not_found");
}));

// Discord answers only when released. `asked` resolves with the first request.
function slowDiscord() {
  let release;
  let onAsked;
  const asked = new Promise((resolve) => { onAsked = resolve; });
  const released = new Promise((resolve) => { release = resolve; });
  const fetchImpl = async (url) => {
    onAsked();
    await released;
    return String(url).includes("/oauth2/token") ? { ok: true, json: async () => ({ access_token: "t" }) } : discordFetch(url);
  };
  return { fetchImpl, release, asked };
}

test("a registration that was waiting for Discord during the unregister is refused", () => withRegistered(async ({ base, db, key }) => {
  const discord = slowDiscord();
  const registering = verifyAndRegisterConsole(db, {
    guildId: GUILD_A, discordAccessToken: "t", consoleUrl: CONSOLE_URL, adapterToken: `token-${GUILD_A}`, controlKey: key
  }, { fetchImpl: discord.fetchImpl, lookupImpl });
  const inviting = handleAutoInviteCallback(
    { state: inviteWith(`token-${GUILD_A}`), code: "c", guildId: GUILD_A },
    { clientId: "c", clientSecret: "s", redirectUri: "http://localhost", fetchImpl: discord.fetchImpl }
  );
  assert.equal((await unregister(base, key)).status, 200);
  discord.release();
  const [registered, invited] = await Promise.all([registering, inviting]);
  assert.deepEqual([registered.ok, registered.reason], [false, "unregistered_meanwhile"]);
  assert.deepEqual([invited.ok, invited.reason], [false, "expired"]);
  assert.equal(getGuildStatus(db, GUILD_A), "unregistered");
}));

test("the setup form that was waiting for Discord during the unregister is refused", () => {
  const discord = slowDiscord();
  return withRegistered(async ({ base, db, key }) => {
    const submitting = fetch(`${base}/setup/register`, {
      method: "POST", redirect: "manual", headers: { "content-type": "application/json", "x-mentat-proxy-secret": PROXY },
      body: JSON.stringify({ guildId: GUILD_A, accessToken: "t", consoleUrl: CONSOLE_URL, adapterToken: `token-${GUILD_A}` })
    });
    await discord.asked;
    assert.equal((await unregister(base, key)).status, 200);
    discord.release();
    assert.equal((await submitting).status, 409);
    assert.equal(getGuildStatus(db, GUILD_A), "unregistered");
  }, { fetchImpl: discord.fetchImpl });
});

test("the register route tells a console why its registration was refused", () => {
  const discord = slowDiscord();
  return withRegistered(async ({ base, key }) => {
    const registering = fetch(`${base}/api/consoles/register`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ guildId: GUILD_A, discordAccessToken: "t", consoleUrl: CONSOLE_URL, adapterToken: `token-${GUILD_A}` })
    });
    await discord.asked;
    assert.equal((await unregister(base, key)).status, 200);
    discord.release();
    const res = await registering;
    assert.equal(res.status, 409);
    assert.match((await res.json()).error, /unregistered/);
  }, { fetchImpl: discord.fetchImpl });
});

// ── Bot requests to a console ────────────────────────────────────────────

test("a command, button or link still under way never reaches the host's own console after an unregister", () => withRegistered(async ({ base, db, key }) => {
  const adapter = { baseUrl: "https://host.test", token: "host-token", timeoutMs: 1000, paths: { logs: "/logs", "write-execute": "/w" }, methods: { logs: "POST", "write-execute": "POST" } };
  const config = { adapter };
  const asked = [];
  const fetchImpl = async (url) => { asked.push(new URL(url).host); return new Response("{}", { headers: { "content-type": "application/json" } }); };
  const adapterClient = new AdapterClient(config, { fetchImpl, getGuildConfig: createGuildConfigResolver(db, config) });
  const actor = { userId: OWNER, username: "o", guildId: GUILD_A, channelId: "c", roleIds: [] };
  await adapterClient.logs(actor, undefined, GUILD_A);
  assert.equal((await unregister(base, key, { body: { leaveGuild: false } })).status, 200);
  await assert.rejects(adapterClient.logs(actor, undefined, GUILD_A), /not connected/);
  await assert.rejects(adapterClient.writeExecute(actor, {}, GUILD_A), /not connected/);
  await handleGuildDelete(null, { id: GUILD_A, name: "G" }, db);
  await assert.rejects(adapterClient.logs(actor, undefined, GUILD_A), /not connected/, "suspended");
  assert.deepEqual(asked, ["console.test"]);
  // As before: a server that was never registered uses the host's console.
  await adapterClient.logs({ ...actor, guildId: UNKNOWN_GUILD }, undefined, UNKNOWN_GUILD);
  assert.equal(asked.at(-1), "host.test");
}));

// ── Registering again ────────────────────────────────────────────────────

test("the server can register again, which ends the old key, and unregister again", () => withRegistered(async ({ base, db, key, client }) => {
  const idempotencyKey = randomUUID();
  const first = await unregister(base, key, { idempotencyKey });
  const next = newKey();
  const result = await verifyAndRegisterConsole(db, {
    guildId: GUILD_A, discordAccessToken: "t", consoleUrl: CONSOLE_URL, adapterToken: "token-next", controlKey: next
  }, { fetchImpl: discordFetch, lookupImpl });
  assert.deepEqual(result, { ok: true });
  assert.deepEqual([getGuild(db, GUILD_A).adapter_token, getGuildRoles(db, GUILD_A)], ["token-next", []]);
  assert.deepEqual((await unregister(base, key, { idempotencyKey })).body, unauthorized, "the old key");

  // The stored result belongs to the earlier registration: it must not be read
  // as proof that this one is gone.
  const reused = await unregister(base, next, { idempotencyKey });
  assert.deepEqual([reused.status, reused.body.error.code], [409, "idempotency_key_reused"]);
  assert.equal(getGuildStatus(db, GUILD_A), "active");

  const second = await unregister(base, next);
  assert.deepEqual([second.status, results(second.body).registration, results(second.body).bot_membership], [200, "revoked", "already_absent"]);
  assert.notEqual(second.body.unregisterId, first.body.unregisterId);
  assert.equal(getConsoleTombstone(db, GUILD_A).result.unregisterId, second.body.unregisterId);
  assert.deepEqual(client.left, [GUILD_A]);
}));

test("a server registered and unregistered again while the bot was leaving keeps the newer record", () => {
  let db;
  const later = newKey();
  const client = fakeClient([GUILD_A], {
    leave: async () => {
      register(db, GUILD_A, later);
      unregisterConsole(db, { control: controlOf(db), request: REQUEST, idempotencyKey: randomUUID(), membership: "kept" });
    }
  });
  return withRegistered(async (context) => {
    db = context.db;
    const { body } = await unregister(context.base, context.key);
    assert.equal(results(body).bot_membership, "left");
    const { result, key } = getConsoleTombstone(db, GUILD_A);
    assert.deepEqual([results(result).bot_membership, key], ["kept", parseControlKey(later)]);
    assert.notEqual(result.unregisterId, body.unregisterId);
  }, { client });
});

test("Discord reporting the removal during the leave does not disturb the record", () => {
  let db;
  const client = fakeClient([GUILD_A], { leave: () => handleGuildDelete(null, { id: GUILD_A, name: "G" }, db) });
  return withRegistered(async (context) => {
    db = context.db;
    const { base, key } = context;
    const { body } = await unregister(base, key);
    assert.deepEqual([results(body).bot_membership, getGuildStatus(db, GUILD_A)], ["left", "suspended"]);
    assert.deepEqual(getConsoleTombstone(db, GUILD_A).result, body);
    assert.equal((await readRegistration(base, key)).body.status, "unregistered");
  }, { client });
});

test("only the newest 20 stored results of a server are kept", () => {
  const db = createDatabase(":memory:");
  const save = (guildId, n) => saveConsoleIdempotentResult(db, { guildId, idempotencyKey: `k${n}`, operation: "o", requestHash: "h", statusCode: 200, body: { n } });
  save(GUILD_B, 0);
  for (let n = 1; n <= 25; n += 1) save(GUILD_A, n);
  const found = (guildId, n) => getConsoleIdempotentResult(db, { guildId, idempotencyKey: `k${n}`, operation: "o", requestHash: "h" })?.body.n;
  assert.deepEqual([found(GUILD_A, 5), found(GUILD_A, 6), found(GUILD_A, 25), found(GUILD_B, 0)], [undefined, 6, 25, 0]);
});

// ── Secrets and rollback ─────────────────────────────────────────────────

test("no key, token, signature, nonce or console URL reaches a log line or an answer", () => {
  const client = fakeClient([GUILD_A], { leave: async () => { throw new Error("Missing Access"); } });
  return withRegistered(async ({ base, db, key }) => {
    fill(db, GUILD_A);
    const seen = [key, `token-${GUILD_A}`, `stats-${GUILD_A}`, "console.test", "other.test"];
    let answers = "";
    const run = async (options) => {
      const request = unregisterRequest(key, options);
      seen.push(request.init.headers[CONTROL_HEADERS.signature], request.init.headers[CONTROL_HEADERS.nonce]);
      answers += await (await send(base, request)).text();
    };
    const logs = await captureLogs(async () => {
      await run({ body: { consoleUrl: "https://other.test" } });
      await run({ body: { reason: "x" } });
      db.exec("CREATE TRIGGER fail BEFORE DELETE ON guild_roles BEGIN SELECT RAISE(ABORT, 'disk full'); END");
      await run();
      db.exec("DROP TRIGGER fail");
      const idempotencyKey = randomUUID();
      await run({ idempotencyKey });
      await run({ idempotencyKey, body: { leaveGuild: false } });
      await run();
    });
    for (const code of ["console_mismatch", "invalid_request", "unavailable", "unregisterId", "idempotency_key_reused"]) assert.ok(answers.includes(code), code);
    assert.match(logs, /console_unregister\.done/);
    for (const value of seen) assert.ok(!logs.includes(value) && !answers.includes(value), value);
    const stored = JSON.stringify(state(db).console_idempotency_results) + JSON.stringify(state(db).console_registration_tombstones);
    for (const value of seen) assert.ok(!stored.includes(value), value);
  }, { client });
});

test("the rollback script removes the records and leaves the server unregistered", () => withDir(async (dir) => {
  const dbPath = join(dir, "acp.db");
  let db = createDatabase(dbPath);
  register(db, GUILD_A, newKey());
  register(db, GUILD_B, newKey());
  unregisterConsole(db, { control: controlOf(db), request: REQUEST, idempotencyKey: randomUUID(), membership: "kept" });
  db.close();
  const { rows } = await runRollback(dbPath);
  assert.deepEqual(rows, { console_control_keys: 1, console_control_nonces: 0, console_idempotency_results: 1, console_registration_tombstones: 1 });
  db = createDatabase(dbPath);
  assert.deepEqual([getGuildStatus(db, GUILD_A), getGuild(db, GUILD_A).adapter_token, getGuildStatus(db, GUILD_B)], ["unregistered", "", "active"]);
  assert.equal(db.prepare("SELECT version FROM schema_version").pluck().get(), 9);
  db.close();
}));
