// Shared by the console control tests (mentat#519, #523): registrations with a
// control key, signed requests, and a setup server with Discord stubbed.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { _resetEphemeralStateForTests, saveConsoleTombstone, upsertGuild } from "../../src/database.js";
import { CONTROL_HEADERS, parseControlKey, signControlRequest } from "../../src/consoleControlSignature.js";
import { resetConsoleRegistrationRateLimiterForTests } from "../../src/consoleRegistrationRateLimit.js";
import { createSetupServer } from "../../src/setupServer.js";
import { _resetKEKCacheForTests, _resetKeyCacheForTests } from "../../src/secretsCrypto.js";

export const GUILD_A = "111111111111111111";
export const GUILD_B = "222222222222222222";
export const UNKNOWN_GUILD = "333333333333333333";
export const PROXY = "proxy-value-for-tests";
export const NOW = 1800000000000;
export const newKey = () => randomBytes(32).toString("base64url");

export function setEnv(values) {
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  _resetKeyCacheForTests();
  _resetKEKCacheForTests();
}

// Every test file that uses this harness calls it once.
export function installHooks(test) {
  test.beforeEach(() => {
    _resetEphemeralStateForTests();
    resetConsoleRegistrationRateLimiterForTests({});
    setEnv({ ACP_SECRETS_KEY: "a".repeat(64), MENTAT_PROXY_SHARED_SECRET: PROXY });
  });
  test.after(() => setEnv({ ACP_SECRETS_KEY: undefined, MENTAT_PROXY_SHARED_SECRET: undefined }));
}

export function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "mentat-control-"));
  return Promise.resolve(fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

export async function withServer(app, fn) {
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve, reject) => server.once("listening", resolve).once("error", reject));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

export async function captureLogs(fn) {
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

export function register(db, guildId, controlKey, extra = {}) {
  upsertGuild(db, { guildId, guildName: "G", consoleUrl: "https://console.test", adapterToken: `token-${guildId}`, status: "active", controlKey, ...extra });
}

// What the unregister step (M3) will do to the database, in the same order.
export function unregister(db, guildId, { nowMs, result = { unregisterId: "u" } } = {}) {
  db.transaction(() => {
    saveConsoleTombstone(db, { guildId, result, nowMs });
    db.prepare("DELETE FROM guild_roles WHERE guild_id = ?").run(guildId);
    db.prepare("DELETE FROM console_control_keys WHERE guild_id = ?").run(guildId);
    db.prepare("DELETE FROM secret_keys WHERE table_name IN ('guilds', 'console_control_keys') AND row_key = ?").run(guildId);
    db.prepare("UPDATE guilds SET status = 'unregistered', console_url = '', adapter_token = '' WHERE guild_id = ?").run(guildId);
  })();
}

export function signedRequest(key, { guildId = GUILD_A, method = "POST", body = '{"a":1}', timestamp = String(NOW / 1000), nonce = randomBytes(16).toString("base64url"), path = `/api/consoles/${guildId}/probe` } = {}) {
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
export const send = (base, { path, init }) => fetch(base + path, init);

export const lookupImpl = async () => [{ address: "203.0.113.10", family: 4 }];
export const discordFetch = async (url) => ({ ok: true, json: async () => (String(url).includes("/guilds") ? [{ id: GUILD_A, name: "G", owner: true }] : { id: "999999999999999999" }) });

// `config` adds to the server's configuration or replaces parts of it.
export function withSetupServer(fn, config = {}) {
  return withDir((dir) => {
    const dbPath = join(dir, "acp.db");
    return withServer(createSetupServer({ dbPath, discordClientId: "c", baseUrl: "http://localhost", fetchImpl: discordFetch, lookupImpl, ...config }), (base) => fn(base, dbPath));
  });
}
