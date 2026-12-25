// PUT /api/consoles/:guildId/roles (mentat#528, for mentat#511). Most tests go
// through the real server with Discord stubbed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { Status } from "discord.js";
import { addGuildRole, createDatabase, getConsoleControlRegistration, getGuildRoles, getGuildStatus } from "../src/database.js";
import { isCommandAllowed } from "../src/commands.js";
import { CONTROL_HEADERS, consoleUrlHash } from "../src/consoleControlSignature.js";
import { createRolesHandler, saveConsoleRoles } from "../src/consoleRoles.js";
import { roleMappingHash } from "../src/guildRoles.js";
import { handleGuildDelete } from "../src/onboarding.js";
import {
  GUILD_A, GUILD_B, PROXY, UNKNOWN_GUILD, captureLogs, installHooks, newKey, register, send, setEnv, signedRequest, unregister,
  withSetupServer
} from "./fixtures/consoleControlHarness.js";

const GOLDEN = JSON.parse(readFileSync(new URL("./fixtures/console-control-v1.json", import.meta.url), "utf8"));
const CONSOLE_URL = "https://console.test";
const [P1, P2, M1, A1, NEW] = ["900000000000000001", "900000000000000002", "900000000000000003", "1000000000000000004", "900000000000000005"];
const EMPTY = { playerRoleIds: [], moderatorRoleIds: [], adminRoleIds: [] };
const MAPPING = { playerRoleIds: [P1, P2], moderatorRoleIds: [M1], adminRoleIds: [A1] };
const unauthorized = { error: { code: "unauthorized", message: "Unauthorized." } };
const unavailable = { error: { code: "unavailable", message: "Console control is unavailable right now." } };

installHooks(test);

const nowSeconds = () => String(Math.floor(Date.now() / 1000));

function rolesRequest(key, { guildId = GUILD_A, body = {}, rawBody, ...rest } = {}) {
  return signedRequest(key, {
    guildId, method: "PUT", timestamp: nowSeconds(), path: `/api/consoles/${guildId}/roles`,
    body: rawBody ?? JSON.stringify({ consoleUrl: CONSOLE_URL, ...EMPTY, ...body }), ...rest
  });
}
async function answer(base, request) {
  const res = await send(base, request);
  return { status: res.status, body: await res.json(), headers: res.headers };
}
const save = (base, key, body, options) => answer(base, rolesRequest(key, { body, ...options }));
const readRegistration = (base, key, guildId = GUILD_A) => answer(base, signedRequest(key, {
  guildId, method: "GET", body: "", timestamp: nowSeconds(), path: `/api/consoles/${guildId}/registration?consoleUrlHash=${consoleUrlHash(CONSOLE_URL)}`
}));

// A Discord client whose servers have these roles, and the @everyone role that
// has the server's own id.
function fakeClient(roleIds = [P1, P2, M1, A1], { ready = true, shardStatus = Status.Ready, available = true, guildIds = [GUILD_A, GUILD_B] } = {}) {
  const guild = (id) => ({ id, available, shard: { status: shardStatus }, roles: { cache: new Map([id, ...roleIds].map((roleId) => [roleId, { id: roleId }])) } });
  return { isReady: () => ready, guilds: { cache: new Map(guildIds.map((id) => [id, guild(id)])) } };
}

function withRegistered(fn, { client = fakeClient() } = {}) {
  return withSetupServer(async (base, dbPath) => {
    const db = createDatabase(dbPath);
    const key = newKey();
    register(db, GUILD_A, key);
    try {
      await fn({ base, db, key });
    } finally {
      if (db.open) db.close();
    }
  }, { discordClient: client });
}

const stored = (db, guildId = GUILD_A) => getGuildRoles(db, guildId).map((row) => `${row.role_type}:${row.role_id}`).sort();
const STORED = [`admin:${A1}`, `moderator:${M1}`, `observer:${P1}`, `observer:${P2}`];
const item = (roleId, tier, result = "applied") => ({ roleId, tier, result });

// ── Saving a mapping ─────────────────────────────────────────────────────

test("saves the mapping, answers with one item per role and the hash, and leaves everything else alone", () => withRegistered(async ({ base, db, key }) => {
  const others = () => JSON.stringify(["guilds", "guild_settings", "console_control_keys", "console_idempotency_results"].map((table) => db.prepare(`SELECT * FROM ${table}`).all()));
  const before = others();
  const { status, body, headers } = await save(base, key, { ...MAPPING, playerRoleIds: [P2, P1, P2] });
  assert.equal(status, 200);
  assert.deepEqual(body, {
    roleMappingHash: roleMappingHash(MAPPING),
    items: [item(P1, "player"), item(P2, "player"), item(M1, "moderator"), item(A1, "admin")],
    cacheStale: false
  });
  assert.equal(headers.get("cache-control"), "no-store");
  assert.deepEqual(stored(db), STORED);
  assert.equal(others(), before);
}));

for (const vector of GOLDEN.roleMappingVectors) {
  test(`the answer and the registration read have the hash of the golden vector: ${vector.name}`, () => withRegistered(async ({ base, key }) => {
    const { playerRoleIds, moderatorRoleIds, adminRoleIds } = vector;
    const { status, body } = await save(base, key, { playerRoleIds, moderatorRoleIds, adminRoleIds });
    assert.deepEqual([status, body.roleMappingHash], [200, vector.roleMappingHash]);
    assert.equal((await readRegistration(base, key)).body.roleMappingHash, vector.roleMappingHash);
  }));
}

test("replaces the whole mapping: what is left out is removed, a moved role is listed for both tiers", () => withRegistered(async ({ base, db, key }) => {
  addGuildRole(db, GUILD_A, "owner", NEW); // cannot be set by a console and grants nothing
  await save(base, key, MAPPING);
  const { body } = await save(base, key, { playerRoleIds: [P1], adminRoleIds: [M1] });
  assert.deepEqual(body.items, [
    item(P1, "player"), item(M1, "admin"), item(P2, "player", "removed"), item(M1, "moderator", "removed"), item(A1, "admin", "removed")
  ]);
  assert.deepEqual(stored(db), [`admin:${M1}`, `observer:${P1}`, `owner:${NEW}`]);

  const cleared = await save(base, key, EMPTY);
  assert.deepEqual(cleared.body, {
    roleMappingHash: roleMappingHash(EMPTY), items: [item(P1, "player", "removed"), item(M1, "admin", "removed")], cacheStale: false
  });
  assert.deepEqual(stored(db), [`owner:${NEW}`]);
}));

test("sending the same mapping again gives the same hash and removes nothing", () => withRegistered(async ({ base, db, key }) => {
  const first = await save(base, key, MAPPING);
  const rows = getGuildRoles(db, GUILD_A);
  assert.deepEqual((await save(base, key, MAPPING)).body, first.body);
  assert.deepEqual(getGuildRoles(db, GUILD_A), rows);
}));

test("the next command uses the new mapping", () => withRegistered(async ({ base, db, key }) => {
  const config = { multiTenant: true, discord: { rbac: {} } };
  const allowed = (roleId) => isCommandAllowed({ guildId: GUILD_A, user: { id: "1" }, guild: { ownerId: "2" }, member: { roles: [roleId] } }, "core:status", config, db, GUILD_A);
  assert.equal(allowed(P1), false);
  await save(base, key, MAPPING);
  assert.deepEqual([allowed(P1), allowed(NEW)], [true, false]);
  await save(base, key, { playerRoleIds: [NEW] });
  assert.deepEqual([allowed(P1), allowed(NEW)], [false, true]);
}));

// ── What Discord knows ───────────────────────────────────────────────────

test("a role Discord does not have is reported, and stored like the others", () => withRegistered(async ({ base, db, key }) => {
  const { body } = await save(base, key, { playerRoleIds: [P1, NEW] });
  assert.deepEqual(body, {
    roleMappingHash: roleMappingHash({ ...EMPTY, playerRoleIds: [P1, NEW] }), items: [item(P1, "player"), item(NEW, "player", "unknown_role")], cacheStale: false
  });
  assert.deepEqual(stored(db), [`observer:${P1}`, `observer:${NEW}`]);
  // Once it is left out it is removed, whether Discord knows it or not.
  assert.deepEqual((await save(base, key, { playerRoleIds: [P1] })).body.items, [item(P1, "player"), item(NEW, "player", "removed")]);
}));

for (const [name, client] of Object.entries({
  "no Discord client": undefined,
  "the bot has not connected yet": fakeClient([P1], { ready: false }),
  // discord.js keeps isReady() true when it loses the connection later.
  "the connection was lost": fakeClient([P1], { shardStatus: Status.Disconnected }),
  "the bot is connecting again": fakeClient([P1], { shardStatus: Status.Resuming }),
  "the bot is not in the server": fakeClient([P1], { guildIds: [GUILD_B] }),
  "Discord reports the server as unavailable": fakeClient([], { available: false })
})) {
  test(`cacheStale, and no role called unknown: ${name}`, () => withSetupServer(async (base, dbPath) => {
    const db = createDatabase(dbPath);
    const key = newKey();
    register(db, GUILD_A, key);
    const { status, body } = await save(base, key, { playerRoleIds: [P1], adminRoleIds: [NEW] });
    assert.deepEqual([status, body.cacheStale, body.items], [200, true, [item(P1, "player"), item(NEW, "admin")]]);
    assert.deepEqual(stored(db), [`admin:${NEW}`, `observer:${P1}`]);
    db.close();
  }, { discordClient: client }));
}

test("a server the bot was removed from can still save its mapping and stays suspended", () => withRegistered(async ({ base, db, key }) => {
  await handleGuildDelete(null, { id: GUILD_A, name: "G" }, db);
  const { status, body } = await save(base, key, MAPPING);
  assert.deepEqual([status, body.cacheStale, getGuildStatus(db, GUILD_A)], [200, true, "suspended"]);
  assert.deepEqual(stored(db), STORED);
}, { client: fakeClient([], { guildIds: [] }) }));

test("the @everyone role can be a player, but not a moderator or admin", () => withRegistered(async ({ base, db, key }) => {
  assert.deepEqual((await save(base, key, { playerRoleIds: [GUILD_A] })).body.items, [item(GUILD_A, "player")]);
  for (const list of ["moderatorRoleIds", "adminRoleIds"]) {
    const { status, body } = await save(base, key, { [list]: [A1, GUILD_A] });
    assert.deepEqual([status, body.error.code], [400, "invalid_request"], list);
    assert.match(body.error.message, /@everyone/);
  }
  assert.deepEqual(stored(db), [`observer:${GUILD_A}`]);
}));

// ── Refused requests ─────────────────────────────────────────────────────

// Calls the handler itself: through the server the rate limit would stop it.
function handle(db, body) {
  const result = {};
  const res = { status: (status) => { result.status = status; return res; }, json: (json) => { result.body = json; return res; } };
  createRolesHandler(db)({ body, consoleControl: { guildId: GUILD_A, registration: getConsoleControlRegistration(db, GUILD_A) } }, res);
  return result;
}

test("a malformed request gets 400 and changes nothing", () => {
  const db = createDatabase(":memory:");
  register(db, GUILD_A, newKey());
  const valid = { consoleUrl: CONSOLE_URL, ...MAPPING };
  handle(db, valid);
  assert.deepEqual(stored(db), STORED);
  const ids = (count) => Array.from({ length: count }, (_, n) => String(900000000000000000n + BigInt(n)));
  const changes = [
    { consoleUrl: undefined }, { consoleUrl: "" }, { consoleUrl: 5 }, { consoleUrl: [CONSOLE_URL] },
    { playerRoleIds: undefined }, { moderatorRoleIds: undefined }, { adminRoleIds: undefined }, { adminRoleIds: null },
    { playerRoleIds: P1 }, { playerRoleIds: { 0: P1 } }, { playerRoleIds: [Number(P1)] }, { playerRoleIds: [null] }, { playerRoleIds: [[P1]] },
    { playerRoleIds: [""] }, { playerRoleIds: ["1".repeat(16)] }, { playerRoleIds: ["1".repeat(21)] }, { playerRoleIds: [`${P1}\n`] },
    { playerRoleIds: [` ${P1}`] }, { playerRoleIds: ["\u0669".repeat(18)] }, { playerRoleIds: [P1, "x"] }, { playerRoleIds: ids(251) }
  ];
  for (const body of [undefined, null, [], {}, "x", ...changes.map((change) => ({ ...valid, ...change }))]) {
    const result = handle(db, body);
    assert.deepEqual([result.status, result.body.error?.code], [400, "invalid_request"], JSON.stringify(body)?.slice(0, 200));
  }
  assert.deepEqual(stored(db), STORED);
  handle(db, { ...valid, ...EMPTY, playerRoleIds: ids(250) });
  assert.equal(stored(db).length, 250);
});

test("a body that is not an object of lists gets 400 through the server too", () => withRegistered(async ({ base, key }) => {
  for (const rawBody of ["[]", "{}", JSON.stringify(MAPPING)]) {
    const { status, body } = await answer(base, rolesRequest(key, { rawBody }));
    assert.deepEqual([status, body.error.code], [400, "invalid_request"], rawBody);
  }
}));

test("another console URL gets 409 before anything else about the mapping, and is not named", () => withRegistered(async ({ base, db, key }) => {
  addGuildRole(db, GUILD_A, "admin", A1);
  for (const consoleUrl of ["https://other.test", `${CONSOLE_URL}/`, "HTTPS://console.test"]) {
    for (const mapping of [EMPTY, { playerRoleIds: [P1], adminRoleIds: [P1] }]) {
      const { status, body } = await save(base, key, { consoleUrl, ...mapping });
      assert.deepEqual([status, body.error.code], [409, "console_mismatch"], consoleUrl);
      assert.ok(!JSON.stringify(body).includes("console.test"));
    }
  }
  assert.deepEqual(stored(db), [`admin:${A1}`]);
}));

test("a role in more than one tier gets 409, names the role and tiers, and changes nothing", () => withRegistered(async ({ base, db, key }) => {
  await save(base, key, MAPPING);
  const pairs = [[["playerRoleIds", "adminRoleIds"], /admin and player/], [["playerRoleIds", "moderatorRoleIds"], /moderator and player/], [["moderatorRoleIds", "adminRoleIds"], /admin and moderator/]];
  for (const [[first, second], tiers] of pairs) {
    const { status, body } = await save(base, key, { [first]: [NEW, P1], [second]: [P1] });
    assert.deepEqual([status, body.error.code], [409, "role_conflict"]);
    assert.match(body.error.message, tiers);
    assert.ok(body.error.message.includes(P1));
  }
  assert.deepEqual(stored(db), STORED);
}));

test("roles stored in two tiers by older code are no conflict: the request replaces them", () => withRegistered(async ({ base, db, key }) => {
  addGuildRole(db, GUILD_A, "admin", P1);
  addGuildRole(db, GUILD_A, "observer", P1);
  const { status, body } = await save(base, key, { moderatorRoleIds: [M1] });
  assert.deepEqual([status, body.items], [200, [item(M1, "moderator"), item(P1, "player", "removed"), item(P1, "admin", "removed")]]);
  assert.deepEqual(stored(db), [`moderator:${M1}`]);
}));

test("unknown or unregistered server, another server's key, bad signature, stale, replay and a changed body all get the same 401", () => withRegistered(async ({ base, db, key }) => {
  const goneKey = newKey();
  register(db, GUILD_B, goneKey);
  unregister(db, GUILD_B);
  const once = rolesRequest(key, { body: MAPPING });
  assert.equal((await send(base, once)).status, 200);
  const changed = rolesRequest(key, { body: EMPTY });
  changed.init.body = rolesRequest(key, { body: { adminRoleIds: [NEW] } }).init.body;
  const otherMethod = rolesRequest(key, { method: "POST" });
  otherMethod.init.method = "PUT";
  const cases = {
    "unknown server": rolesRequest(key, { guildId: UNKNOWN_GUILD }),
    "unregistered server": rolesRequest(goneKey, { guildId: GUILD_B }),
    "another server's key": rolesRequest(goneKey),
    "bad signature": rolesRequest(newKey()),
    stale: rolesRequest(key, { timestamp: String(Number(nowSeconds()) - 300) }),
    replay: once,
    "changed body": changed,
    "signed for another method": otherMethod
  };
  for (const [name, request] of Object.entries(cases)) {
    const { status, body } = await answer(base, request);
    assert.deepEqual([status, body], [401, unauthorized], name);
  }
  assert.deepEqual([stored(db), stored(db, GUILD_B)], [STORED, []]);
}));

test("without the proxy secret the request is refused", () => withRegistered(async ({ base, db, key }) => {
  const request = rolesRequest(key, { body: MAPPING });
  delete request.init.headers["x-mentat-proxy-secret"];
  assert.equal((await send(base, request)).status, 403);
  assert.deepEqual(stored(db), []);
}));

test("shares the limit of 10 signed requests a minute", () => withRegistered(async ({ base, db, key }) => {
  for (let n = 0; n < 5; n += 1) {
    assert.equal((await readRegistration(base, key)).status, 200);
    assert.equal((await save(base, key, MAPPING)).status, 200);
  }
  const { status, body, headers } = await save(base, key, EMPTY);
  assert.deepEqual([status, body.error.code], [429, "rate_limited"]);
  assert.ok(Number(headers.get("retry-after")) > 0);
  assert.deepEqual(stored(db), STORED);
}));

// ── Isolation, failures, older consoles ──────────────────────────────────

test("only the server in the path changes, also when both share a console URL", () => withRegistered(async ({ base, db, key }) => {
  register(db, GUILD_B, newKey());
  addGuildRole(db, GUILD_B, "admin", P1);
  assert.equal((await save(base, key, { ...MAPPING, guildId: GUILD_B, guild_id: GUILD_B })).status, 200);
  assert.deepEqual([stored(db), stored(db, GUILD_B)], [STORED, [`admin:${P1}`]]);
}));

test("a write that fails at any step gets 503 and leaves the old mapping", () => withRegistered(async ({ base, db, key }) => {
  await save(base, key, { playerRoleIds: [P1, P2] });
  const before = getGuildRoles(db, GUILD_A);
  for (const when of [`DELETE ON guild_roles WHEN old.role_id = '${P2}'`, `INSERT ON guild_roles WHEN new.role_id = '${M1}'`, `INSERT ON guild_roles WHEN new.role_id = '${A1}'`]) {
    db.exec(`CREATE TRIGGER fail BEFORE ${when} BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    let result;
    const logs = await captureLogs(async () => { result = await save(base, key, { moderatorRoleIds: [M1], adminRoleIds: [A1] }); });
    db.exec("DROP TRIGGER fail");
    assert.deepEqual([result.status, result.body], [503, unavailable], when);
    assert.match(logs, /console_roles\.failed/);
    assert.doesNotMatch(logs, /console_roles\.saved/);
    assert.deepEqual(getGuildRoles(db, GUILD_A), before);
  }
}));

test("without a usable encryption key the answer is 503 and nothing changes", () => withRegistered(async ({ base, db, key }) => {
  const request = rolesRequest(key, { body: MAPPING });
  setEnv({ ACP_SECRETS_KEY: undefined });
  const { status, body } = await answer(base, request);
  assert.deepEqual([status, body, stored(db)], [503, unavailable, []]);
}));

test("a registration that changed since the request was verified is not touched", () => {
  const db = createDatabase(":memory:");
  register(db, GUILD_A, newKey());
  const control = { guildId: GUILD_A, registration: getConsoleControlRegistration(db, GUILD_A) };
  const request = { consoleUrl: CONSOLE_URL, submission: { observerRoleIds: [P1], moderatorRoleIds: [], adminRoleIds: [] } };
  register(db, GUILD_A, newKey(), { adapterToken: "another" }); // the same URL, so only the reference tells
  assert.equal(saveConsoleRoles(db, { control, request }).conflict, "console_mismatch");
  unregister(db, GUILD_A);
  assert.equal(saveConsoleRoles(db, { control, request }).conflict, "console_mismatch");
  assert.deepEqual(stored(db), []);
});

test("the older request with the adapter token still works, and both change the same mapping", () => withRegistered(async ({ base, db, key }) => {
  const post = (body) => fetch(`${base}/api/consoles/${GUILD_A}/roles`, {
    method: "POST", body: JSON.stringify(body),
    headers: { "content-type": "application/json", authorization: `Bearer token-${GUILD_A}`, "x-mentat-proxy-secret": PROXY }
  });
  await save(base, key, MAPPING);
  const res = await post({ ...EMPTY, playerRoleIds: [P2] });
  assert.deepEqual([res.status, await res.json()], [200, { applied: true }]);
  assert.equal((await readRegistration(base, key)).body.roleMappingHash, roleMappingHash({ ...EMPTY, playerRoleIds: [P2] }));
  assert.deepEqual((await save(base, key, EMPTY)).body.items, [item(P2, "player", "removed")]);
  // The adapter token does not open the new request.
  const put = await fetch(`${base}/api/consoles/${GUILD_A}/roles`, {
    method: "PUT", body: JSON.stringify({ consoleUrl: CONSOLE_URL, ...MAPPING }),
    headers: { "content-type": "application/json", authorization: `Bearer token-${GUILD_A}`, "x-mentat-proxy-secret": PROXY }
  });
  assert.deepEqual([put.status, await put.json(), stored(db)], [401, unauthorized, []]);
}));

test("no key, token, signature, nonce or console URL reaches a log line or an answer", () => withRegistered(async ({ base, db, key }) => {
  const seen = [key, `token-${GUILD_A}`, "console.test", "other.test"];
  let answers = "";
  const run = async (body) => {
    const request = rolesRequest(key, { body });
    seen.push(request.init.headers[CONTROL_HEADERS.signature], request.init.headers[CONTROL_HEADERS.nonce]);
    answers += await (await send(base, request)).text();
  };
  const logs = await captureLogs(async () => {
    await run({ consoleUrl: "https://other.test" });
    await run({ playerRoleIds: "x" });
    await run({ playerRoleIds: [P1], adminRoleIds: [P1] });
    db.exec("CREATE TRIGGER fail BEFORE INSERT ON guild_roles BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    await run(MAPPING);
    db.exec("DROP TRIGGER fail");
    await run(MAPPING);
  });
  for (const code of ["console_mismatch", "invalid_request", "role_conflict", "unavailable", "roleMappingHash"]) assert.ok(answers.includes(code), code);
  assert.match(logs, /console_roles\.saved/);
  for (const value of seen) assert.ok(!logs.includes(value) && !answers.includes(value), value);
}));
