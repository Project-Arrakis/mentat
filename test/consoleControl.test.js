// Console control key, signature, nonce and idempotency storage (mentat#519).
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import Database from "better-sqlite3";
import express from "express";
import {
  _resetEphemeralStateForTests, consumeConsoleControlNonce, createDatabase, createPendingOwnerConfirmation,
  getConsoleControlKey, getConsoleControlRegistration, getConsoleIdempotentResult, getGuild, getPendingOwnerConfirmationStatus,
  saveConsoleIdempotentResult, upsertGuild
} from "../src/database.js";
import { captureConsoleBody, createConsoleControlAuth } from "../src/consoleControlAuth.js";
import { CONTROL_HEADERS, controlStringToSign, parseControlKey, signControlRequest } from "../src/consoleControlSignature.js";
import { resetConsoleRegistrationRateLimiterForTests } from "../src/consoleRegistrationRateLimit.js";
import { handleGuildDelete } from "../src/onboarding.js";
import { notifyOwnerOfPendingConfirmation, resolveConfirmation } from "../src/ownerConfirmation.js";
import { createSetupServer } from "../src/setupServer.js";
import { _resetKEKCacheForTests, _resetKeyCacheForTests } from "../src/secretsCrypto.js";
import { rotateKeys } from "../scripts/rotate-keys.js";
import { runRollback } from "../scripts/rollback-console-control.js";

const GOLDEN = JSON.parse(readFileSync(new URL("./fixtures/console-control-v1.json", import.meta.url), "utf8"));
const SCHEMA_V9 = readFileSync(new URL("./fixtures/schema-v9.sql", import.meta.url), "utf8");
const TABLES = ["console_control_keys", "console_control_nonces", "console_idempotency_results"];

const GUILD_A = "111111111111111111";
const GUILD_B = "222222222222222222";
const UNKNOWN_GUILD = "333333333333333333";
const KEYLESS_GUILD = "444444444444444444";
const PROXY = "proxy-value-for-tests";
const NOW = 1800000000000;
const newKey = () => randomBytes(32).toString("base64url");

function setEnv(values) {
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  _resetKeyCacheForTests();
  _resetKEKCacheForTests();
}

test.beforeEach(() => {
  _resetEphemeralStateForTests();
  resetConsoleRegistrationRateLimiterForTests({});
  setEnv({ ACP_SECRETS_KEY: "a".repeat(64), MENTAT_PROXY_SHARED_SECRET: PROXY });
});
test.after(() => setEnv({ ACP_SECRETS_KEY: undefined, MENTAT_PROXY_SHARED_SECRET: undefined }));

function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "mentat-control-"));
  return Promise.resolve(fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

async function withServer(app, fn) {
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve, reject) => server.once("listening", resolve).once("error", reject));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function captureLogs(fn) {
  const original = { log: console.log, error: console.error, warn: console.warn };
  const lines = [];
  for (const name of Object.keys(original)) console[name] = (...args) => lines.push(args.join(" "));
  try {
    await fn();
  } finally {
    Object.assign(console, original);
  }
  return lines.join("\n");
}

function register(db, guildId, controlKey, extra = {}) {
  upsertGuild(db, { guildId, guildName: "G", consoleUrl: "https://console.test", adapterToken: `token-${guildId}`, status: "active", controlKey, ...extra });
}

// No signed route ships in this step, so the tests mount the middleware the
// way the later routes will: behind the same body parser, on a :guildId route.
function signedApp(db, clock = { now: NOW }) {
  const app = express();
  app.use(express.json({ verify: captureConsoleBody }));
  app.use(express.urlencoded({ extended: true }));
  const auth = createConsoleControlAuth(db, { now: () => clock.now });
  app.all("/api/consoles/:guildId/probe", ...auth, (req, res) => res.json({ guildId: req.consoleControl.guildId }));
  return app;
}

function signedRequest(key, { guildId = GUILD_A, method = "POST", body = '{"a":1}', timestamp = String(NOW / 1000), nonce = randomBytes(16).toString("base64url"), path = `/api/consoles/${guildId}/probe` } = {}) {
  const signature = signControlRequest(parseControlKey(key), { method, path, guildId, timestamp, nonce, body });
  return {
    path,
    init: {
      method,
      body: body || undefined,
      headers: {
        ...(body ? { "content-type": "application/json" } : {}),
        "x-mentat-proxy-secret": PROXY,
        [CONTROL_HEADERS.timestamp]: timestamp,
        [CONTROL_HEADERS.nonce]: nonce,
        [CONTROL_HEADERS.signature]: signature
      }
    }
  };
}
const send = (base, { path, init }) => fetch(base + path, init);

// ── Signature format ─────────────────────────────────────────────────────

for (const vector of GOLDEN.vectors) {
  test(`golden vector: ${vector.name}`, () => {
    assert.equal(controlStringToSign(vector), vector.stringToSign);
    assert.equal(signControlRequest(Buffer.from(GOLDEN.keyHex, "hex"), vector), vector.signature);
    assert.deepEqual({ ...CONTROL_HEADERS }, GOLDEN.headers);
  });
}

test("parseControlKey accepts only canonical base64url of 32 bytes", () => {
  const key = newKey();
  assert.deepEqual(parseControlKey(key), Buffer.from(key, "base64url"));
  const nonCanonical = `${"A".repeat(42)}B`; // decodes to 32 bytes, but is not how they encode
  for (const bad of [undefined, null, 1, "", "short", `${key}=`, ` ${key}`, `${key}A`, "+".repeat(43), nonCanonical, "ab".repeat(32), randomBytes(31).toString("base64url")]) {
    assert.equal(parseControlKey(bad), null, String(bad));
  }
});

// ── Request verification ─────────────────────────────────────────────────

test("a correctly signed request is accepted, with and without a body", async () => {
  const db = createDatabase(":memory:");
  const key = newKey();
  register(db, GUILD_A, key);
  await withServer(signedApp(db), async (base) => {
    for (const options of [{}, { method: "GET", body: "" }, { method: "GET", body: "", path: `/api/consoles/${GUILD_A}/probe?x=1` }]) {
      const res = await send(base, signedRequest(key, options));
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { guildId: GUILD_A });
    }
  });
});

test("every authentication failure gets the same 401", async () => {
  const db = createDatabase(":memory:");
  const key = newKey();
  register(db, GUILD_A, key);
  register(db, GUILD_B, newKey());
  register(db, KEYLESS_GUILD, undefined); // registered before control keys existed
  const change = (fn, options) => { const request = signedRequest(key, options); fn(request); return request; };
  const header = (name, value) => change((r) => { if (value === undefined) delete r.init.headers[name]; else r.init.headers[name] = value; });
  const seconds = NOW / 1000;

  const cases = {
    "unknown guild": signedRequest(key, { guildId: UNKNOWN_GUILD }),
    "guild without a key": signedRequest(key, { guildId: KEYLESS_GUILD }),
    "a valid key of another guild": signedRequest(key, { guildId: GUILD_B }),
    "malformed guild id": signedRequest(key, { guildId: "not-a-guild" }),
    "another key": signedRequest(newKey()),
    "the all-zero key for an unknown guild": signedRequest(Buffer.alloc(32).toString("base64url"), { guildId: UNKNOWN_GUILD }),
    "changed method": change((r) => { r.init.method = "PUT"; }),
    "changed query": change((r) => { r.path += "?x=1"; }),
    "signed for another guild": change((r) => { r.path = `/api/consoles/${GUILD_B}/probe`; }),
    "changed body": change((r) => { r.init.body = '{"a":2}'; }),
    "body whitespace": change((r) => { r.init.body = '{"a": 1}'; }),
    "body added to a bodyless signature": change((r) => { r.init.body = "x"; r.init.headers["content-type"] = "text/plain"; }, { body: "" }),
    "signed body relabelled as a form": change((r) => { r.init.headers["content-type"] = "application/x-www-form-urlencoded"; }),
    "compressed body": change((r) => { r.init.body = gzipSync(r.init.body); r.init.headers["content-encoding"] = "gzip"; }),
    "changed timestamp": header(CONTROL_HEADERS.timestamp, String(seconds + 1)),
    "changed nonce": header(CONTROL_HEADERS.nonce, randomBytes(16).toString("base64url")),
    "no timestamp": header(CONTROL_HEADERS.timestamp, undefined),
    "no nonce": header(CONTROL_HEADERS.nonce, undefined),
    "no signature": header(CONTROL_HEADERS.signature, undefined),
    "too old": signedRequest(key, { timestamp: String(seconds - 121) }),
    "too new": signedRequest(key, { timestamp: String(seconds + 121) }),
    "timestamp not a number": signedRequest(key, { timestamp: "1e9" }),
    "short nonce": signedRequest(key, { nonce: "abc" })
  };
  await withServer(signedApp(db), async (base) => {
    const answers = new Set();
    for (const [name, request] of Object.entries(cases)) {
      const res = await send(base, request);
      assert.equal(res.status, 401, name);
      answers.add(await res.text());
    }
    const once = signedRequest(key);
    assert.equal((await send(base, once)).status, 200);
    const replay = await send(base, once);
    assert.equal(replay.status, 401, "replay");
    answers.add(await replay.text());
    assert.deepEqual([...answers], ['{"error":{"code":"unauthorized","message":"Unauthorized."}}']);
  });
});

test("the timestamp window is 120 seconds either way", async () => {
  const db = createDatabase(":memory:");
  const key = newKey();
  register(db, GUILD_A, key);
  await withServer(signedApp(db), async (base) => {
    for (const offset of [-120, 120]) {
      assert.equal((await send(base, signedRequest(key, { timestamp: String(NOW / 1000 + offset) }))).status, 200, String(offset));
    }
  });
});

test("a replay is refused after a restart", () => withDir(async (dir) => {
  const dbPath = join(dir, "acp.db");
  const key = newKey();
  const request = signedRequest(key);
  let db = createDatabase(dbPath);
  register(db, GUILD_A, key);
  await withServer(signedApp(db), async (base) => assert.equal((await send(base, request)).status, 200));
  db.close();
  db = createDatabase(dbPath);
  await withServer(signedApp(db), async (base) => assert.equal((await send(base, request)).status, 401));
  db.close();
}));

test("nonces are single-use per guild for ten minutes, then removed", () => {
  const db = createDatabase(":memory:");
  const use = (guildId, nowMs) => consumeConsoleControlNonce(db, { guildId, nonce: "n", nowMs });
  assert.equal(use(GUILD_A, NOW), true);
  assert.equal(use(GUILD_A, NOW + 599999), false);
  assert.equal(use(GUILD_B, NOW), true, "another guild may use the same value");
  assert.equal(use(GUILD_A, NOW + 600000), true);
  assert.equal(db.prepare("SELECT count(*) AS n FROM console_control_nonces").get().n, 1, "expired rows are removed");
});

test("the proxy secret is required, also when none is configured", async () => {
  const db = createDatabase(":memory:");
  const key = newKey();
  register(db, GUILD_A, key);
  await withServer(signedApp(db), async (base) => {
    const wrong = signedRequest(key);
    wrong.init.headers["x-mentat-proxy-secret"] = "wrong";
    assert.equal((await send(base, wrong)).status, 403);
    setEnv({ MENTAT_PROXY_SHARED_SECRET: undefined });
    assert.equal((await send(base, signedRequest(key))).status, 403);
  });
});

test("fails closed with 503 when the encryption key, the stored key or the database is unusable", async () => {
  const db = createDatabase(":memory:");
  const key = newKey();
  register(db, GUILD_A, key);
  await withServer(signedApp(db), async (base) => {
    const expect503 = async (label, guildId = GUILD_A) => {
      const res = await send(base, signedRequest(key, { guildId }));
      assert.equal(res.status, 503, label);
      assert.deepEqual(await res.json(), { error: { code: "unavailable", message: "Console control is unavailable right now." } });
    };
    setEnv({ ACP_SECRETS_KEY: undefined });
    await expect503("no encryption key");
    await expect503("no encryption key, unknown guild", UNKNOWN_GUILD);
    setEnv({ ACP_SECRETS_KEY: "not-hex" });
    await expect503("malformed encryption key");
    setEnv({ ACP_SECRETS_KEY: "b".repeat(64) });
    await expect503("key stored under a different encryption key");
    await expect503("the same, again");
    assert.equal(db.prepare("SELECT count(*) FROM secret_access_log WHERE event = 'decrypt_failed'").pluck().get(), 1, "one audit row, not one per request");
    setEnv({ ACP_SECRETS_KEY: "a".repeat(64) });
    register(db, GUILD_A, key);
    db.exec("DROP TABLE console_control_nonces");
    await expect503("nonce table missing");
    db.close();
    await expect503("database closed");
  });
});

test("a guild is limited to 10 requests a minute, and only its own requests count", async () => {
  const db = createDatabase(":memory:");
  const keyA = newKey();
  const keyB = newKey();
  register(db, GUILD_A, keyA);
  register(db, GUILD_B, keyB);
  const clock = { now: NOW };
  await withServer(signedApp(db, clock), async (base) => {
    const replayed = signedRequest(keyA);
    assert.equal((await send(base, replayed)).status, 200);
    for (let i = 0; i < 15; i += 1) {
      assert.equal((await send(base, i % 2 ? replayed : signedRequest(newKey()))).status, 401);
    }
    for (let i = 0; i < 9; i += 1) assert.equal((await send(base, signedRequest(keyA))).status, 200);
    const limited = await send(base, signedRequest(keyA));
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("retry-after"), "60");
    assert.equal((await limited.json()).error.code, "rate_limited");
    assert.equal(db.prepare("SELECT count(*) FROM console_control_nonces").pluck().get(), 10, "a limited request stores no nonce");
    assert.equal((await send(base, signedRequest(keyB, { guildId: GUILD_B }))).status, 200);
    clock.now += 60000;
    assert.equal((await send(base, signedRequest(keyA, { timestamp: String(clock.now / 1000) }))).status, 200);
  });
});

test("failed requests are limited, but can never lock out a correctly signed one", async () => {
  const db = createDatabase(":memory:");
  const key = newKey();
  register(db, GUILD_A, key);
  const logs = await captureLogs(() => withServer(signedApp(db), async (base) => {
    const bad = signedRequest(newKey(), { method: "GET", body: "" });
    for (let i = 0; i < 300; i += 1) assert.equal((await send(base, bad)).status, 401);
    assert.equal((await send(base, bad)).status, 429);
    assert.equal((await send(base, signedRequest(key))).status, 200);
  }));
  assert.equal(logs.split("console_control.rejected").length - 1, 300, "limited requests are not logged");
});

test("a guild whose key cannot be read keeps getting 503 without filling the log, and recovers by itself", async (t) => {
  const db = createDatabase(":memory:");
  const key = newKey();
  register(db, GUILD_A, key);
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const logs = await captureLogs(() => withServer(signedApp(db), async (base) => {
    setEnv({ ACP_SECRETS_KEY: "b".repeat(64) });
    for (let i = 0; i < 305; i += 1) assert.equal((await send(base, signedRequest(key))).status, 503);
    setEnv({ ACP_SECRETS_KEY: "a".repeat(64) });
    assert.equal((await send(base, signedRequest(key))).status, 503);
    t.mock.timers.tick(60000);
    assert.equal((await send(base, signedRequest(key))).status, 200);
  }));
  assert.equal(logs.split("console_control.verify_failed").length - 1, 300);
});

test("neither key, signature, nonce nor adapter token reaches a log line", async () => {
  const db = createDatabase(":memory:");
  const key = newKey();
  register(db, GUILD_A, key);
  const good = signedRequest(key);
  const bad = signedRequest(newKey());
  const logs = await captureLogs(() => withServer(signedApp(db), async (base) => {
    await send(base, good);
    await send(base, good);
    await send(base, bad);
    setEnv({ ACP_SECRETS_KEY: "b".repeat(64) });
    db.prepare("UPDATE console_control_keys SET control_key = 'enc:v1:broken'").run();
    await send(base, signedRequest(key));
  }));
  assert.match(logs, /console_control\.rejected/);
  assert.match(logs, /console_control\.verify_failed/);
  for (const { init } of [good, bad]) {
    for (const value of [init.headers[CONTROL_HEADERS.signature], init.headers[CONTROL_HEADERS.nonce]]) assert.ok(!logs.includes(value));
  }
  assert.ok(!logs.includes(key) && !logs.includes(`token-${GUILD_A}`));
});

// ── Key storage ──────────────────────────────────────────────────────────

test("the key is encrypted at rest and decrypted once, not per request", () => {
  const db = createDatabase(":memory:");
  const key = newKey();
  register(db, GUILD_A, key);
  const stored = db.prepare("SELECT control_key FROM console_control_keys").pluck().get();
  assert.match(stored, /^enc:v1:/);
  for (let i = 0; i < 5; i += 1) assert.deepEqual(getConsoleControlKey(db, GUILD_A), parseControlKey(key));
  const decrypts = db.prepare("SELECT count(*) FROM secret_access_log WHERE table_name = 'console_control_keys' AND event = 'decrypt'").pluck().get();
  assert.equal(decrypts, 1);
});

test("a new registration replaces the key; one without a key removes it; a suspension keeps it", async () => {
  const db = createDatabase(":memory:");
  const [first, second] = [newKey(), newKey()];
  register(db, GUILD_A, first);
  register(db, GUILD_B, first);
  assert.deepEqual(getConsoleControlKey(db, GUILD_A), parseControlKey(first));
  register(db, GUILD_A, second);
  assert.deepEqual(getConsoleControlKey(db, GUILD_A), parseControlKey(second));

  await handleGuildDelete(null, { id: GUILD_A, name: "G" }, db);
  assert.equal(getGuild(db, GUILD_A).status, "suspended");
  assert.deepEqual(getConsoleControlKey(db, GUILD_A), parseControlKey(second));

  register(db, GUILD_A, undefined);
  assert.deepEqual(getConsoleControlKey(db, GUILD_A), parseControlKey(second), "the same console and token, for example the setup form sent again");

  for (const changed of [{ adapterToken: "other" }, { consoleUrl: "https://other.test" }]) {
    register(db, GUILD_A, second);
    register(db, GUILD_A, undefined, changed);
    assert.equal(getConsoleControlKey(db, GUILD_A), undefined);
    assert.equal(db.prepare("SELECT count(*) FROM console_control_keys WHERE guild_id = ?").pluck().get(GUILD_A), 0);
  }
  assert.deepEqual(getConsoleControlKey(db, GUILD_B), parseControlKey(first), "the other guild is untouched");
});

test("a key that cannot be stored safely leaves the previous registration as it was", () => {
  const db = createDatabase(":memory:");
  const key = newKey();
  register(db, GUILD_A, key);
  assert.throws(() => register(db, GUILD_A, "too-short", { consoleUrl: "https://other.test" }), /malformed/);
  setEnv({ ACP_SECRETS_KEY: undefined });
  assert.throws(() => register(db, GUILD_A, newKey(), { consoleUrl: "https://other.test" }), /without encryption/);
  setEnv({ ACP_SECRETS_KEY: "a".repeat(64) });
  assert.equal(getGuild(db, GUILD_A).console_url, "https://console.test");
  assert.deepEqual(getConsoleControlKey(db, GUILD_A), parseControlKey(key));
  assert.throws(() => db.prepare("UPDATE console_control_keys SET control_key = 'plain:x'").run(), /CHECK/);
});

test("a key does not survive a registration written by older code", () => {
  const db = createDatabase(":memory:");
  for (const change of ["console_url = 'https://other.test'", "adapter_token = 'enc:v1:other'"]) {
    register(db, GUILD_A, newKey());
    assert.ok(getConsoleControlKey(db, GUILD_A));
    db.prepare(`UPDATE guilds SET ${change} WHERE guild_id = ?`).run(GUILD_A); // what the previous release does
    assert.equal(getConsoleControlKey(db, GUILD_A), undefined, change);
  }
});

test("a handler can tell that the registration changed after the request was verified", () => {
  const db = createDatabase(":memory:");
  register(db, GUILD_A, newKey());
  const verified = getConsoleControlRegistration(db, GUILD_A);
  assert.equal(getConsoleControlRegistration(db, GUILD_A), verified);
  register(db, GUILD_A, newKey());
  assert.notEqual(getConsoleControlRegistration(db, GUILD_A), verified);
  assert.equal(getConsoleControlRegistration(db, UNKNOWN_GUILD), undefined);
});

const hasAge = spawnSync("age", ["--version"]).status === 0;
test("with a KEK: the key is wrapped, survives rotation, and a failed or removing registration leaves no mismatch", { skip: !hasAge && "age is not installed" }, () => withDir((dir) => {
  const identity = join(dir, "age-identity.txt");
  execFileSync("age-keygen", ["-o", identity], { stdio: "ignore" });
  const recipient = readFileSync(identity, "utf8").match(/# public key: (\S+)/)[1];
  writeFileSync(join(dir, "plain"), randomBytes(32).toString("hex"));
  execFileSync("age", ["-r", recipient, "-o", join(dir, "kek.age"), join(dir, "plain")]);
  const saved = { ACP_KEK_FILE: process.env.ACP_KEK_FILE, ACP_AGE_IDENTITY_FILE: process.env.ACP_AGE_IDENTITY_FILE, ACP_KEK_VERSION: process.env.ACP_KEK_VERSION };
  try {
    setEnv({ ACP_SECRETS_KEY: undefined, ACP_KEK_FILE: join(dir, "kek.age"), ACP_AGE_IDENTITY_FILE: identity });
    const dbPath = join(dir, "acp.db");
    const key = newKey();
    const wrapped = (db) => db.prepare("SELECT count(*) FROM secret_keys WHERE table_name = 'console_control_keys'").pluck().get();
    let db = createDatabase(dbPath);
    register(db, GUILD_A, key);
    assert.match(db.prepare("SELECT control_key FROM console_control_keys").pluck().get(), /^enc:v2:/);
    assert.equal(wrapped(db), 1);
    db.exec("CREATE TRIGGER broken BEFORE UPDATE ON console_control_keys BEGIN SELECT RAISE(ABORT, 'disk'); END");
    assert.throws(() => register(db, GUILD_A, newKey()), /disk/);
    db.exec("DROP TRIGGER broken");
    db.close();
    db = createDatabase(dbPath);
    assert.deepEqual(getConsoleControlKey(db, GUILD_A), parseControlKey(key), "the old wrapped key is back after a failed write");
    db.close();

    const rotated = rotateKeys({ db: dbPath, dir, dryRun: false });
    assert.equal(rotated.failed, 0);
    setEnv({ ACP_KEK_FILE: rotated.newKekPath, ACP_KEK_VERSION: String(rotated.toVersion) });
    db = createDatabase(dbPath);
    assert.deepEqual(getConsoleControlKey(db, GUILD_A), parseControlKey(key));
    register(db, GUILD_A, undefined, { adapterToken: "other" });
    assert.equal(wrapped(db), 0);
    db.close();
  } finally {
    setEnv(saved);
  }
}));

// ── Idempotency storage ──────────────────────────────────────────────────

test("an idempotency key replays its result, conflicts on a different request and expires after 30 days", () => {
  const db = createDatabase(":memory:");
  const entry = { guildId: GUILD_A, idempotencyKey: "k", operation: "unregister", requestHash: "h1", nowMs: NOW };
  assert.equal(getConsoleIdempotentResult(db, entry), undefined);
  saveConsoleIdempotentResult(db, { ...entry, statusCode: 200, body: { done: true } });
  assert.deepEqual(getConsoleIdempotentResult(db, entry), { statusCode: 200, body: { done: true } });
  assert.deepEqual(getConsoleIdempotentResult(db, { ...entry, requestHash: "h2" }), { conflict: true });
  assert.deepEqual(getConsoleIdempotentResult(db, { ...entry, operation: "roles" }), { conflict: true });
  assert.equal(getConsoleIdempotentResult(db, { ...entry, guildId: GUILD_B }), undefined);
  assert.throws(() => db.transaction(() => {
    register(db, GUILD_A, undefined);
    saveConsoleIdempotentResult(db, { ...entry, statusCode: 200, body: {} });
  })(), /UNIQUE/);
  assert.equal(getGuild(db, GUILD_A), undefined, "a duplicate rolls back the change it belongs to");
  const later = NOW + 30 * 24 * 60 * 60 * 1000;
  assert.equal(getConsoleIdempotentResult(db, { ...entry, nowMs: later }), undefined);
  saveConsoleIdempotentResult(db, { ...entry, nowMs: later, statusCode: 200, body: {} });
});

// ── Registration and capabilities over HTTP ──────────────────────────────

const lookupImpl = async () => [{ address: "203.0.113.10", family: 4 }];
const discordFetch = async (url) => ({ ok: true, json: async () => (String(url).includes("/guilds") ? [{ id: GUILD_A, name: "G", owner: true }] : { id: "999999999999999999" }) });

function withSetupServer(fn) {
  return withDir((dir) => {
    const dbPath = join(dir, "acp.db");
    return withServer(createSetupServer({ dbPath, discordClientId: "c", baseUrl: "http://localhost", fetchImpl: discordFetch, lookupImpl }), (base) => fn(base, dbPath));
  });
}
const post = (url, body) => fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-mentat-proxy-secret": PROXY }, body: JSON.stringify(body) });

test("capabilities lists only what exists and says how to get a key", () => withSetupServer(async (base) => {
  const get = (headers = { "x-mentat-proxy-secret": PROXY }) => fetch(`${base}/api/consoles/capabilities`, { headers });
  const res = await get();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const control = { available: true, signature: "v1", keyDelivery: "registration", withoutKey: "register_again" };
  assert.deepEqual(await res.json(), { contract: 1, features: ["control.v1"], control });
  setEnv({ ACP_SECRETS_KEY: undefined });
  assert.deepEqual(await (await get()).json(), { contract: 1, features: [], control: { ...control, available: false } });
  assert.equal((await get({})).status, 403);
}));

test("register: an existing console upgrades by registering once more with a key", () => withSetupServer(async (base, dbPath) => {
  const registration = { guildId: GUILD_A, discordAccessToken: "t", consoleUrl: "https://console.test", adapterToken: "adapter" };
  const url = `${base}/api/consoles/register`;
  const readKey = () => { const db = createDatabase(dbPath); try { return getConsoleControlKey(db, GUILD_A); } finally { db.close(); } };

  const older = await post(url, registration);
  assert.deepEqual([older.status, await older.json()], [200, { ok: true }], "an older console is unaffected");
  assert.equal(readKey(), undefined);

  const key = newKey();
  const logs = await captureLogs(async () => {
    const upgraded = await post(url, { ...registration, controlKey: key });
    const text = await upgraded.text();
    assert.deepEqual([upgraded.status, JSON.parse(text)], [200, { ok: true, controlKeyAccepted: true }]);
    assert.ok(!text.includes(key));
  });
  assert.ok(!logs.includes(key));
  assert.deepEqual(readKey(), parseControlKey(key));

  for (const bad of ["short", null, 5]) assert.equal((await post(url, { ...registration, controlKey: bad })).status, 400);
  assert.equal((await post(url, { ...registration, adapterToken: key, controlKey: key })).status, 400, "must differ from the adapter token");
  setEnv({ ACP_SECRETS_KEY: undefined });
  assert.equal((await post(url, { ...registration, consoleUrl: "https://other.test", controlKey: newKey() })).status, 503);
  setEnv({ ACP_SECRETS_KEY: "a".repeat(64) });
  assert.deepEqual(readKey(), parseControlKey(key), "a refused registration changes nothing");
}));

test("auto-invite start accepts a key and refuses a bad or unstorable one", () => withSetupServer(async (base) => {
  const start = (extra) => post(`${base}/api/consoles/auto-invite/start`, { consoleUrl: "https://console.test", adapterToken: "adapter", ...extra });
  const accepted = await (await start({ controlKey: newKey() })).json();
  assert.equal(accepted.controlKeyAccepted, true);
  assert.deepEqual(Object.keys(await (await start({})).json()), ["state"]);
  assert.equal((await start({ controlKey: "short" })).status, 400);
  setEnv({ ACP_SECRETS_KEY: undefined });
  assert.equal((await start({ controlKey: newKey() })).status, 503);
}));

test("owner confirmation stores the key, and is not reported confirmed if it cannot", async () => {
  const db = createDatabase(":memory:");
  const key = newKey();
  const client = { guilds: { cache: new Map([[GUILD_A, { ownerId: "o" }]]) } };
  createPendingOwnerConfirmation({ confirmationId: "c", guildId: GUILD_A, guildName: "G", consoleUrl: "https://console.test", adapterToken: "adapter", controlKey: key, ownerId: "o" });
  const confirm = () => resolveConfirmation(client, db, "c", { requestingUserId: "o", action: "confirm" });

  setEnv({ ACP_SECRETS_KEY: undefined });
  await assert.rejects(confirm, /without encryption/);
  assert.deepEqual(getPendingOwnerConfirmationStatus("c"), { status: "pending" });
  assert.equal(getGuild(db, GUILD_A), undefined);

  setEnv({ ACP_SECRETS_KEY: "a".repeat(64) });
  assert.equal((await confirm()).outcome, "confirmed");
  assert.deepEqual(getConsoleControlKey(db, GUILD_A), parseControlKey(key));
  assert.deepEqual(getPendingOwnerConfirmationStatus("c"), { status: "confirmed", guildId: GUILD_A, guildName: "G" });
});

test("a declined or missed confirmation does not make the bot leave a guild that is already connected", async (t) => {
  process.env.AUTO_INVITE_OWNER_CONFIRMATION_TIMEOUT_MS = "1000";
  t.after(() => { delete process.env.AUTO_INVITE_OWNER_CONFIRMATION_TIMEOUT_MS; });
  for (const connected of [true, false]) {
    for (const how of ["deny", "timeout"]) {
      _resetEphemeralStateForTests();
      const db = createDatabase(":memory:");
      if (connected) register(db, GUILD_A, undefined);
      let left = 0;
      const client = {
        guilds: { cache: new Map([[GUILD_A, { ownerId: "o", leave: async () => { left += 1; } }]]) },
        users: { fetch: async () => ({ send: async () => {} }) }
      };
      createPendingOwnerConfirmation({ confirmationId: "c", guildId: GUILD_A, guildName: "G", consoleUrl: "https://console.test", adapterToken: "adapter", ownerId: "o" });
      if (how === "deny") {
        await resolveConfirmation(client, db, "c", { requestingUserId: "o", action: "deny" });
      } else {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        await notifyOwnerOfPendingConfirmation(client, { db, confirmationId: "c", guildId: GUILD_A, guildName: "G", consoleUrl: "https://console.test", ownerId: "o" });
        t.mock.timers.tick(1000);
        t.mock.timers.reset();
        await new Promise((resolve) => setImmediate(resolve));
      }
      assert.equal(left, connected ? 0 : 1, `${how}, connected: ${connected}`);
    }
  }
});

test("a malformed or oversized body on a console route gets a plain JSON error", () => withSetupServer(async (base) => {
  const json = { "content-type": "application/json" };
  const cases = [
    ['{"secret-looking', 400, json],
    [JSON.stringify({ a: "x".repeat(200000) }), 413, json],
    ["{}", 415, { "content-type": "application/json; charset=nope" }],
    ["{}", 415, { ...json, "content-encoding": "nope" }],
    ["not gzip", 400, { ...json, "content-encoding": "gzip" }]
  ];
  const request = (prefix, body, headers) => fetch(`${base}${prefix}/${GUILD_A}/roles`, { method: "POST", headers, body });
  for (const [body, status, headers] of cases) {
    for (const prefix of ["/api/consoles", "/API/Consoles"]) {
      const logs = await captureLogs(async () => {
        const res = await request(prefix, body, { ...headers, "x-mentat-proxy-secret": PROXY });
        assert.equal(res.status, status);
        assert.deepEqual(await res.json(), { error: { code: "invalid_request", message: "The request body could not be read." } });
      });
      assert.ok(!logs.includes("secret-looking"));
    }
  }
}));

test("the setup form sent again keeps the control key", () => withSetupServer(async (base, dbPath) => {
  const key = newKey();
  const db = createDatabase(dbPath);
  register(db, GUILD_A, key, { adapterToken: "adapter" });
  const res = await fetch(`${base}/setup/register`, {
    method: "POST", redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", "x-mentat-proxy-secret": PROXY },
    body: new URLSearchParams({ guildId: GUILD_A, consoleUrl: "https://console.test", adapterToken: "adapter", accessToken: "t" })
  });
  assert.equal(res.status, 302);
  assert.deepEqual(getConsoleControlKey(db, GUILD_A), parseControlKey(key));
  db.close();
}));

test("an unusable encryption key is logged once, not on every capabilities request", () => withSetupServer(async (base) => {
  setEnv({ ACP_SECRETS_KEY: "not-hex" });
  const logs = await captureLogs(async () => {
    for (let i = 0; i < 3; i += 1) await fetch(`${base}/api/consoles/capabilities`, { headers: { "x-mentat-proxy-secret": PROXY } });
  });
  assert.equal(logs.split("console_control.encryption_key_unusable").length - 1, 1);
}));

// ── Schema: up from v9, re-run, rollback ─────────────────────────────────

function makeV9(dbPath, version = 9) {
  const db = new Database(dbPath);
  db.exec(SCHEMA_V9);
  db.prepare("INSERT INTO guilds (guild_id, guild_name, console_url, adapter_token, status) VALUES (?, 'G', 'https://console.test', 'plain:adapter', 'active')").run(GUILD_A);
  db.prepare("INSERT INTO guild_roles (guild_id, role_type, role_id) VALUES (?, 'admin', 'r')").run(GUILD_A);
  db.prepare("UPDATE schema_version SET version = ?").run(version);
  db.close();
}
const tableNames = (db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all();
const shape = (db) => db.prepare("SELECT name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all();

for (const version of [9, 10, 11]) {
  test(`a v${version} database gains the tables, keeps its version and rows, and can be opened again`, () => withDir((dir) => {
    const dbPath = join(dir, "acp.db");
    makeV9(dbPath, version);
    const key = newKey();
    for (const run of [1, 2]) {
      const db = createDatabase(dbPath);
      for (const table of TABLES) assert.ok(tableNames(db).includes(table), table);
      assert.equal(db.prepare("SELECT version FROM schema_version").pluck().get(), version);
      assert.equal(getGuild(db, GUILD_A).adapter_token, run === 1 ? "adapter" : `token-${GUILD_A}`);
      assert.equal(db.prepare("SELECT count(*) FROM guild_roles").pluck().get(), 1);
      if (run === 1) register(db, GUILD_A, key);
      else assert.deepEqual(getConsoleControlKey(db, GUILD_A), parseControlKey(key), "a re-run keeps stored keys");
      db.close();
    }
  }));
}

test("rollback returns a v9 database to its exact previous shape, keeps guild rows and leaves a usable backup", () => withDir(async (dir) => {
  const dbPath = join(dir, "acp.db");
  makeV9(dbPath);
  let db = new Database(dbPath);
  const before = shape(db);
  db.close();
  const key = newKey();
  db = createDatabase(dbPath);
  register(db, GUILD_A, key);
  // A wrapped key of each kind: only the control key's may go.
  db.prepare("INSERT INTO key_versions (version) VALUES (1)").run();
  const wrap = db.prepare("INSERT INTO secret_keys (table_name, row_key, column_name, wrapped_dek, key_version) VALUES (?, ?, ?, 'w', 1)");
  wrap.run("guilds", GUILD_A, "adapter_token");
  wrap.run("console_control_keys", GUILD_A, "control_key");
  const migrated = shape(db);
  db.close();

  const dry = await runRollback(dbPath, { dryRun: true });
  assert.deepEqual(dry, { dryRun: true, rows: { console_control_keys: 1, console_control_nonces: 0, console_idempotency_results: 0 }, backupPath: null });
  db = new Database(dbPath);
  assert.deepEqual(shape(db), migrated, "a dry run changes nothing");
  db.close();

  const { backupPath } = await runRollback(dbPath);
  db = new Database(dbPath);
  assert.deepEqual(shape(db), before);
  assert.equal(db.prepare("SELECT version FROM schema_version").pluck().get(), 9);
  assert.deepEqual(db.prepare("SELECT table_name FROM secret_keys").pluck().all(), ["guilds"]);
  db.close();

  assert.deepEqual((await runRollback(dbPath)).rows, {}, "a second rollback has nothing to do");
  db = createDatabase(dbPath);
  assert.equal(getGuild(db, GUILD_A).adapter_token, `token-${GUILD_A}`);
  assert.equal(getConsoleControlKey(db, GUILD_A), undefined, "going forward again starts without keys");
  db.close();
  db = createDatabase(backupPath);
  assert.deepEqual(getConsoleControlKey(db, GUILD_A), parseControlKey(key), "the backup restores the keys");
  db.close();
}));

test("rollback refuses a missing file and a database that is not Mentat's", () => withDir(async (dir) => {
  await assert.rejects(runRollback(join(dir, "none.db")));
  const other = join(dir, "other.db");
  const db = new Database(other);
  db.exec("CREATE TABLE unrelated (id INTEGER)");
  db.close();
  await assert.rejects(runRollback(other), /does not look like/);
}));

test("the rollback command refuses arguments it does not know", () => withDir((dir) => {
  const dbPath = join(dir, "acp.db");
  makeV9(dbPath);
  createDatabase(dbPath).close();
  const script = new URL("../scripts/rollback-console-control.js", import.meta.url).pathname;
  for (const args of [["--db", dbPath, "--dryrun"], ["--dry-run", "--db"], ["--db", ""], ["--db="]]) {
    const run = spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env: { ...process.env, ACP_DB_PATH: dbPath } });
    assert.equal(run.status, 1, args.join(" "));
    assert.match(run.stderr, /Usage/);
  }
  assert.deepEqual(readdirSync(dir).filter((name) => name.includes("rollback")), []);
  assert.ok(existsSync(dbPath));
}));
