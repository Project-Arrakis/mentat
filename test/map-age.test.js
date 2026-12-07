// Age-encrypted secret files for the map service: decrypted once at start with a fixed `age` call.
import test from "node:test";
import assert from "node:assert/strict";
import { createSecretReader, SecretFileError } from "../src/map/secretFile.js";
import { loadMapConfig, MapConfigError } from "../src/map/config.js";

const KEY = "dak_11111111_abcdefghijklmnopqrstuvwx";
const okStat = { isFile: () => true, mode: 0o100400 };

function deps({ stat = okStat, run } = {}) {
  const calls = [];
  return {
    calls,
    statSync: () => stat,
    readFileSync: (f) => `PLAIN:${f}`,
    realpathSync: (p) => p,
    execFileSync: (bin, args, opts) => { calls.push({ bin, args, opts }); return run ? run(bin, args) : `${KEY}\n`; }
  };
}

test("a plain file is read as before and age is never run", () => {
  const d = deps();
  const read = createSecretReader({}, d);
  assert.equal(read("/etc/mentat-map/api.key"), "PLAIN:/etc/mentat-map/api.key");
  assert.equal(d.calls.length, 0);
});

test("a .age file is decrypted with the fixed argument list, no shell, with the identity", () => {
  const d = deps();
  const read = createSecretReader({ MENTAT_MAP_AGE_IDENTITY_FILE: "/var/lib/mentat-map/id/identity" }, d);
  assert.equal(read("/etc/mentat-map/api.key.age"), `${KEY}\n`);
  const [c] = d.calls;
  assert.equal(c.bin, "/usr/bin/age");
  assert.deepEqual(c.args, ["-d", "-i", "/var/lib/mentat-map/id/identity", "--", "/etc/mentat-map/api.key.age"]);
  assert.equal(c.opts.shell, false);
  assert.ok(c.opts.timeout > 0 && c.opts.maxBuffer > 0);
});

test("an encrypted secret is refused without an identity, with a loose identity, or with the identity beside it", () => {
  const read = (env, d) => createSecretReader(env, d)("/etc/mentat-map/api.key.age");
  assert.throws(() => read({}, deps()), SecretFileError);
  assert.throws(() => read({ MENTAT_MAP_AGE_IDENTITY_FILE: "/x/id/identity" }, deps({ stat: { isFile: () => true, mode: 0o100440 } })), /readable by others/);
  assert.throws(() => read({ MENTAT_MAP_AGE_IDENTITY_FILE: "/x/id/identity" }, deps({ stat: { isFile: () => true, mode: 0o100604 } })), /readable by others/);
  assert.throws(() => read({ MENTAT_MAP_AGE_IDENTITY_FILE: "/etc/mentat-map/identity" }, deps()), /same folder/);
  assert.throws(() => read({ MENTAT_MAP_AGE_IDENTITY_FILE: "/x/id/identity", MENTAT_MAP_AGE_BIN: "age" }, deps()), /absolute/);
});

test("a failed decryption says so and never repeats what age printed", () => {
  const d = deps({ run: () => { throw new Error("age: error: secret-looking text"); } });
  const read = createSecretReader({ MENTAT_MAP_AGE_IDENTITY_FILE: "/x/id/identity" }, d);
  try { read("/etc/mentat-map/api.key.age"); assert.fail("should throw"); } catch (e) {
    assert.ok(e instanceof SecretFileError);
    assert.doesNotMatch(e.message, /secret-looking/);
  }
});

test("config accepts an age-encrypted Console key and reports a bad identity as a config error", () => {
  const env = {
    MENTAT_MAP_CONSOLE_URL: "http://192.168.20.10:8088",
    MENTAT_MAP_API_KEY_FILE: "/etc/mentat-map/api.key.age",
    MENTAT_MAP_AGE_IDENTITY_FILE: "/var/lib/mentat-map/id/identity"
  };
  const cfg = loadMapConfig(env, { readFile: createSecretReader(env, deps()) });
  assert.equal(cfg.apiKey, KEY);
  const bad = { ...env, MENTAT_MAP_AGE_IDENTITY_FILE: "/etc/mentat-map/identity" };
  assert.throws(() => loadMapConfig(bad, { readFile: createSecretReader(bad, deps()) }), (e) => e instanceof MapConfigError && /same folder/.test(e.message));
});
