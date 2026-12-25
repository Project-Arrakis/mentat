// GET /api/consoles/:guildId/registration, the role mapping hash and the
// tombstone an unregister leaves behind (mentat#523).
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import express from "express";
import {
  addGuildRole, consumeConsoleControlNonce, createDatabase, getConsoleControlKey, getConsoleTombstone, getGuildStatus, saveConsoleTombstone
} from "../src/database.js";
import { captureConsoleBody, consoleUrlMatches, createConsoleControlAuth } from "../src/consoleControlAuth.js";
import { CONTROL_HEADERS, consoleUrlHash, parseControlKey } from "../src/consoleControlSignature.js";
import { replaceGuildRoleMapping, roleMappingHash } from "../src/guildRoles.js";
import { handleGuildDelete } from "../src/onboarding.js";
import {
  GUILD_A, GUILD_B, NOW, UNKNOWN_GUILD, captureLogs, installHooks, newKey, register, send, setEnv, signedRequest, unregister,
  withDir, withServer, withSetupServer
} from "./fixtures/consoleControlHarness.js";

const GOLDEN = JSON.parse(readFileSync(new URL("./fixtures/console-control-v1.json", import.meta.url), "utf8"));
const CONSOLE_URL = "https://console.test";
const DAY = 24 * 60 * 60 * 1000;
const EMPTY_HASH = GOLDEN.roleMappingVectors[0].roleMappingHash;

installHooks(test);

// The real server uses the real clock.
function readRequest(key, { guildId = GUILD_A, consoleUrl = CONSOLE_URL, query = `?consoleUrlHash=${consoleUrlHash(consoleUrl)}`, ...rest } = {}) {
  return signedRequest(key, {
    guildId, method: "GET", body: "", timestamp: String(Math.floor(Date.now() / 1000)),
    path: `/api/consoles/${guildId}/registration${query}`, ...rest
  });
}

async function read(base, key, options) {
  const res = await send(base, readRequest(key, options));
  return { status: res.status, body: await res.json(), headers: res.headers };
}

function withRegistered(fn, extra) {
  return withSetupServer(async (base, dbPath) => {
    const db = createDatabase(dbPath);
    const key = newKey();
    register(db, GUILD_A, key, extra);
    try {
      await fn({ base, db, key });
    } finally {
      if (db.open) db.close();
    }
  });
}

const unauthorized = { error: { code: "unauthorized", message: "Unauthorized." } };
const unavailable = { error: { code: "unavailable", message: "Console control is unavailable right now." } };

// ── Role mapping hash ────────────────────────────────────────────────────

for (const vector of GOLDEN.roleMappingVectors) {
  test(`role mapping hash: ${vector.name}`, () => {
    const before = structuredClone(vector);
    assert.equal(roleMappingHash(vector), vector.roleMappingHash);
    assert.deepEqual(vector, before, "the caller's arrays are not reordered");
    assert.equal(createHash("sha256").update(vector.canonicalJson).digest("hex"), vector.roleMappingHash);
  });
}

test("console URL hash vectors, and a missing or malformed hash never matches", () => {
  for (const vector of GOLDEN.consoleUrlVectors) assert.equal(consoleUrlHash(vector.consoleUrl), vector.consoleUrlHash);
  const db = createDatabase(":memory:");
  register(db, GUILD_A, newKey());
  const good = consoleUrlHash(CONSOLE_URL);
  assert.equal(consoleUrlMatches(db, { guildId: GUILD_A }, good), true);
  assert.equal(consoleUrlMatches(db, { guildId: GUILD_A, unregistered: { consoleUrlHash: good } }, good), true);
  for (const bad of [undefined, null, "", CONSOLE_URL, good.toUpperCase()]) {
    for (const control of [{ guildId: GUILD_A }, { guildId: UNKNOWN_GUILD }, { guildId: GUILD_A, unregistered: { consoleUrlHash: good } }]) {
      assert.equal(consoleUrlMatches(db, control, bad), false, String(bad));
    }
  }
});

// ── A registered console ─────────────────────────────────────────────────

test("a registered console reads its status, role mapping hash and last change", () => withRegistered(async ({ base, db, key }) => {
  db.prepare("UPDATE guilds SET updated_at = '2027-01-15 08:00:01' WHERE guild_id = ?").run(GUILD_A);
  const first = await read(base, key);
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, { status: "active", keyMatches: true, roleMappingHash: EMPTY_HASH, updatedAt: "2027-01-15T08:00:01.000Z" });
  assert.equal(first.headers.get("cache-control"), "no-store");

  const { playerRoleIds, moderatorRoleIds, adminRoleIds, roleMappingHash: expected } = GOLDEN.roleMappingVectors[1];
  assert.equal(replaceGuildRoleMapping(db, GUILD_A, { observerRoleIds: playerRoleIds, moderatorRoleIds, adminRoleIds }).ok, true);
  addGuildRole(db, GUILD_A, "owner", "700000000000000001"); // not part of the console's mapping
  assert.equal((await read(base, key)).body.roleMappingHash, expected);
}));

test("a server the bot was removed from reads as suspended", () => withRegistered(async ({ base, db, key }) => {
  await handleGuildDelete(null, { id: GUILD_A, name: "G" }, db);
  const { status, body } = await read(base, key);
  assert.deepEqual([status, body.status, body.keyMatches], [200, "suspended", true]);
}));

test("another console URL gets 409, a missing or repeated one 400, and neither names the registered URL", () => withRegistered(async ({ base, key }) => {
  for (const consoleUrl of ["https://other.test", `${CONSOLE_URL}/`, "HTTPS://console.test", "x"]) {
    const { status, body } = await read(base, key, { consoleUrl });
    assert.deepEqual([status, body.error.code], [409, "console_mismatch"], consoleUrl);
    assert.ok(!JSON.stringify(body).includes(CONSOLE_URL));
  }
  const hash = consoleUrlHash(CONSOLE_URL);
  for (const query of ["", "?consoleUrlHash=", "?consoleUrlHash=x", `?consoleUrlHash=${hash}&consoleUrlHash=${hash}`, `?consoleUrlHash[a]=${hash}`, `?consoleUrl=${encodeURIComponent(CONSOLE_URL)}`]) {
    const { status, body } = await read(base, key, { query });
    assert.deepEqual([status, body.error.code], [400, "invalid_request"], query);
  }
}));

test("the console URL is checked only after the signature", () => withRegistered(async ({ base }) => {
  for (const options of [{}, { consoleUrl: "https://other.test" }, { query: "" }]) {
    const { status, body } = await read(base, newKey(), options);
    assert.deepEqual([status, body], [401, unauthorized]);
  }
}));

test("unknown server, bad signature, stale timestamp, replay and a changed query all get the same 401", () => withRegistered(async ({ base, db, key }) => {
  register(db, GUILD_B, newKey());
  const once = readRequest(key);
  assert.equal((await send(base, once)).status, 200);
  const changed = readRequest(key, { consoleUrl: "https://other.test" });
  changed.path = readRequest(key).path;
  const cases = {
    "unknown server": readRequest(key, { guildId: UNKNOWN_GUILD }),
    "another server's key": readRequest(key, { guildId: GUILD_B }),
    "bad signature": readRequest(newKey()),
    stale: readRequest(key, { timestamp: String(Math.floor(Date.now() / 1000) - 300) }),
    replay: once,
    "changed query": changed
  };
  for (const [name, request] of Object.entries(cases)) {
    const res = await send(base, request);
    assert.deepEqual([res.status, await res.json()], [401, unauthorized], name);
  }
}));

test("a HEAD request needs a signature made for HEAD", () => withRegistered(async ({ base, key }) => {
  assert.equal((await send(base, readRequest(key, { method: "HEAD" }))).status, 200);
  const request = readRequest(key);
  request.init.method = "HEAD";
  assert.equal((await send(base, request)).status, 401);
}));

test("the proxy secret is required", () => withRegistered(async ({ base, key }) => {
  const request = readRequest(key);
  delete request.init.headers["x-mentat-proxy-secret"];
  assert.equal((await send(base, request)).status, 403);
}));

test("only the server in the path counts, whatever the query or body says", () => withRegistered(async ({ base, db, key }) => {
  register(db, GUILD_B, newKey());
  addGuildRole(db, GUILD_B, "admin", "900000000000000001");
  assert.equal((await read(base, key, { query: `?consoleUrlHash=${consoleUrlHash(CONSOLE_URL)}&guildId=${GUILD_B}` })).body.roleMappingHash, EMPTY_HASH);

  const { path, init } = readRequest(key, { body: JSON.stringify({ guildId: GUILD_B, consoleUrl: "https://other.test" }) });
  const answer = await new Promise((resolve, reject) => { // fetch() cannot send a GET with a body
    const req = httpRequest(base + path, { method: "GET", headers: { ...init.headers, "content-length": Buffer.byteLength(init.body) } }, (res) => {
      let text = "";
      res.on("data", (chunk) => { text += chunk; }).on("end", () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
    });
    req.on("error", reject).end(init.body);
  });
  assert.deepEqual([answer.status, answer.body.roleMappingHash], [200, EMPTY_HASH]);
}));

test("the route is limited to 10 requests a minute per server", () => withRegistered(async ({ base, key }) => {
  for (let i = 0; i < 10; i += 1) assert.equal((await read(base, key)).status, 200);
  const limited = await read(base, key);
  assert.deepEqual([limited.status, limited.body.error.code], [429, "rate_limited"]);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
}));

test("a failure after the signature check gets 503 without details", () => withRegistered(async ({ base, db, key }) => {
  db.exec("DROP TABLE guild_roles");
  let answer;
  const logs = await captureLogs(async () => { answer = await read(base, key); });
  assert.deepEqual([answer.status, answer.body], [503, unavailable]);
  assert.match(logs, /console_registration_read\.failed/);
}));

test("no key, token, signature or nonce reaches a log line or an answer", () => withRegistered(async ({ base, db, key }) => {
  const seen = [key, `token-${GUILD_A}`];
  let answers = "";
  const run = async (options) => {
    const request = readRequest(key, options);
    seen.push(request.init.headers[CONTROL_HEADERS.signature], request.init.headers[CONTROL_HEADERS.nonce]);
    answers += await (await send(base, request)).text();
  };
  const logs = await captureLogs(async () => {
    await run();
    await run({ consoleUrl: "https://other.test" });
    await run({ query: "" });
    unregister(db, GUILD_A);
    await run();
    db.exec("DROP TABLE console_registration_tombstones");
    await run();
  });
  assert.match(answers, /unregistered/);
  assert.match(answers, /unavailable/);
  for (const value of seen) assert.ok(!logs.includes(value) && !answers.includes(value));
}));

// ── After an unregister ──────────────────────────────────────────────────

test("after an unregister the same key reads the tombstone", () => withRegistered(async ({ base, db, key }) => {
  const at = Date.now();
  addGuildRole(db, GUILD_A, "admin", "900000000000000001");
  unregister(db, GUILD_A, { nowMs: at });
  const expected = { status: "unregistered", keyMatches: false, roleMappingHash: null, updatedAt: new Date(at).toISOString() };
  assert.deepEqual((await read(base, key)).body, expected);
  assert.equal((await read(base, key, { consoleUrl: "https://other.test" })).status, 409);
  assert.equal((await read(base, key, { query: "" })).status, 400);
  assert.deepEqual((await read(base, newKey())).body, unauthorized);

  // Leaving the server afterwards makes Discord report the bot as removed.
  await handleGuildDelete(null, { id: GUILD_A, name: "G" }, db);
  assert.equal(getGuildStatus(db, GUILD_A), "suspended");
  assert.deepEqual((await read(base, key)).body, expected);

  db.prepare("DELETE FROM guilds WHERE guild_id = ?").run(GUILD_A);
  assert.deepEqual((await read(base, key)).body, expected, "also when the server's row is gone");
}));

test("a new registration ends the old key's access, with or without a control key of its own", () => withRegistered(async ({ base, db, key }) => {
  for (const nextKey of [newKey(), undefined]) {
    register(db, GUILD_A, key);
    unregister(db, GUILD_A);
    assert.equal((await read(base, key)).body.status, "unregistered");
    register(db, GUILD_A, nextKey, { consoleUrl: "https://next.test" });
    assert.deepEqual((await read(base, key)).body, unauthorized);
    assert.equal(db.prepare("SELECT count(*) FROM console_registration_tombstones").pluck().get(), 0);
    if (nextKey) assert.equal((await read(base, nextKey, { consoleUrl: "https://next.test" })).body.status, "active");
  }
}));

test("a tombstone never answers for a registration written by older code", () => withRegistered(async ({ base, db, key }) => {
  unregister(db, GUILD_A);
  db.prepare("UPDATE guilds SET status = 'active', console_url = 'https://next.test', adapter_token = 'plain:x' WHERE guild_id = ?").run(GUILD_A);
  assert.ok(db.prepare("SELECT 1 FROM console_registration_tombstones").get());
  assert.deepEqual((await read(base, key)).body, unauthorized);
}));

test("a route that did not ask for it refuses an unregistered server like an unknown one", async () => {
  const db = createDatabase(":memory:");
  const key = newKey();
  register(db, GUILD_A, key);
  unregister(db, GUILD_A, { nowMs: NOW });
  const clock = { now: NOW };
  const controlAuth = createConsoleControlAuth(db, { now: () => clock.now });
  const app = express();
  app.use(express.json({ verify: captureConsoleBody }));
  app.all("/api/consoles/:guildId/probe", ...controlAuth(), (_req, res) => res.json({}));
  app.all("/api/consoles/:guildId/read", ...controlAuth({ allowUnregistered: true }), (req, res) => res.json(req.consoleControl));
  await withServer(app, async (base) => {
    const refused = await send(base, signedRequest(key));
    assert.deepEqual([refused.status, await refused.json()], [401, unauthorized]);
    const path = `/api/consoles/${GUILD_A}/read`;
    const once = signedRequest(key, { path });
    const res = await send(base, once);
    const { guildId, registration, unregistered } = await res.json();
    assert.deepEqual([guildId, registration, unregistered.result, unregistered.unregisteredAtMs], [GUILD_A, undefined, { unregisterId: "u" }, NOW]);
    assert.equal(unregistered.key, undefined, "handlers do not get the key");
    assert.equal((await send(base, once)).status, 401, "replay");
    assert.equal((await send(base, signedRequest(key, { path, timestamp: String(NOW / 1000 - 121) }))).status, 401, "stale");
    for (let i = 0; i < 9; i += 1) assert.equal((await send(base, signedRequest(key, { path }))).status, 200);
    assert.equal((await send(base, signedRequest(key, { path }))).status, 429);
    const at = (now) => { clock.now = now; return send(base, signedRequest(key, { path, timestamp: String(Math.floor(now / 1000)) })); };
    assert.equal((await at(NOW + 30 * DAY - 1)).status, 200);
    assert.equal((await at(NOW + 30 * DAY)).status, 401, "expired");
  });
});

test("a tombstone lasts 30 days, then goes together with its wrapped key", () => {
  const db = createDatabase(":memory:");
  const key = newKey();
  register(db, GUILD_A, key);
  unregister(db, GUILD_A, { nowMs: NOW });
  db.prepare("INSERT INTO key_versions (version) VALUES (1)").run();
  db.prepare("INSERT INTO secret_keys (table_name, row_key, column_name, wrapped_dek, key_version) VALUES ('console_registration_tombstones', ?, 'control_key', 'w', 1)").run(GUILD_A);
  assert.deepEqual(getConsoleTombstone(db, GUILD_A, NOW + 30 * DAY - 1).key, parseControlKey(key));
  assert.equal(getConsoleTombstone(db, GUILD_A, NOW + 30 * DAY), undefined);
  assert.equal(getConsoleTombstone(db, GUILD_B, NOW), undefined);

  consumeConsoleControlNonce(db, { guildId: GUILD_B, nonce: "n", nowMs: NOW + 30 * DAY - 1 });
  assert.equal(db.prepare("SELECT count(*) FROM console_registration_tombstones").pluck().get(), 1);
  consumeConsoleControlNonce(db, { guildId: GUILD_B, nonce: "m", nowMs: NOW + 30 * DAY });
  assert.equal(db.prepare("SELECT count(*) FROM console_registration_tombstones").pluck().get(), 0);
  assert.equal(db.prepare("SELECT count(*) FROM secret_keys").pluck().get(), 0);
});

test("an expired tombstone is also removed at the next start", () => withDir((dir) => {
  const dbPath = join(dir, "acp.db");
  let db = createDatabase(dbPath);
  for (const [guildId, nowMs] of [[GUILD_A, Date.now() - 30 * DAY], [GUILD_B, Date.now()]]) {
    register(db, guildId, newKey());
    unregister(db, guildId, { nowMs });
  }
  db.close();
  db = createDatabase(dbPath);
  assert.deepEqual(db.prepare("SELECT guild_id FROM console_registration_tombstones").pluck().all(), [GUILD_B]);
  db.close();
}));

test("a tombstone keeps the key encrypted, and neither the URL nor the token", () => {
  const db = createDatabase(":memory:");
  const key = newKey();
  register(db, GUILD_A, key);
  unregister(db, GUILD_A);
  const stored = db.prepare("SELECT * FROM console_registration_tombstones").get();
  assert.match(stored.control_key, /^enc:/);
  for (const value of [key, CONSOLE_URL, `token-${GUILD_A}`]) assert.ok(!JSON.stringify(stored).includes(value));
  assert.throws(() => db.prepare("UPDATE console_registration_tombstones SET control_key = 'plain:x'").run(), /CHECK/);
});

test("a tombstone is refused without a registered key or encryption, and the change around it is undone", () => {
  const db = createDatabase(":memory:");
  register(db, GUILD_A, undefined);
  assert.throws(() => unregister(db, GUILD_A), /no control key/);
  assert.throws(() => saveConsoleTombstone(db, { guildId: UNKNOWN_GUILD, result: {} }), /no control key/);
  const key = newKey();
  register(db, GUILD_A, key);
  assert.ok(getConsoleControlKey(db, GUILD_A)); // cached, so only the write below can fail
  setEnv({ ACP_SECRETS_KEY: undefined });
  assert.throws(() => unregister(db, GUILD_A), /without encryption/);
  setEnv({ ACP_SECRETS_KEY: "a".repeat(64) });
  assert.equal(getGuildStatus(db, GUILD_A), "active");
  assert.deepEqual(getConsoleControlKey(db, GUILD_A), parseControlKey(key));
});

test("an unreadable tombstone key gets 503, with one audit row instead of one per request", () => withRegistered(async ({ base, db, key }) => {
  unregister(db, GUILD_A);
  db.prepare("UPDATE console_registration_tombstones SET control_key = 'enc:v1:broken'").run();
  await captureLogs(async () => {
    for (let i = 0; i < 3; i += 1) {
      const { status, body } = await read(base, key);
      assert.deepEqual([status, body], [503, unavailable]);
    }
  });
  const failed = "SELECT count(*) FROM secret_access_log WHERE table_name = 'console_registration_tombstones' AND event = 'decrypt_failed'";
  assert.equal(db.prepare(failed).pluck().get(), 1);
}));

test("unregistering one server leaves another with the same console URL alone", () => withRegistered(async ({ base, db, key }) => {
  const other = newKey();
  register(db, GUILD_B, other);
  unregister(db, GUILD_A);
  assert.equal((await read(base, other, { guildId: GUILD_B })).body.status, "active");
  assert.equal((await read(base, key)).body.status, "unregistered");
  assert.deepEqual((await read(base, key, { guildId: GUILD_B, nonce: randomBytes(16).toString("base64url") })).body, unauthorized);
}));
