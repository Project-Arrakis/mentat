// secretFile.js -- reading the map service's secret files, including age-encrypted ones.
//
// A secret file whose name ends in ".age" is decrypted once, at start, with the `age` program and the
// service's own identity file; the plaintext is held in memory only (never written, never put in an
// environment variable). Any other file is read as plain text, as before.
//
// Rules, the same as the collector's pattern: the identity must be a file only its owner can read,
// must not sit in the same folder as the encrypted file, and must be named explicitly. The `age`
// program is called with a fixed argument list and no shell; nothing a visitor sends ever reaches it.

import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

export class SecretFileError extends Error {}

const DEFAULT_AGE = "/usr/bin/age";

export function createSecretReader(env = process.env, deps = {}) {
  const run = deps.execFileSync || execFileSync;
  const stat = deps.statSync || statSync;
  const plain = deps.readFileSync || readFileSync;
  const real = deps.realpathSync || ((p) => { try { return realpathSync(p); } catch { return path.resolve(p); } }); // symlinks cannot hide that two files share a folder
  const identity = String(env.MENTAT_MAP_AGE_IDENTITY_FILE || "").trim();
  const ageBin = String(env.MENTAT_MAP_AGE_BIN || DEFAULT_AGE).trim();

  return function readSecretFile(file, encoding = "utf8") {
    const name = String(file || "");
    if (!name.endsWith(".age")) return plain(name, encoding);

    if (!identity) throw new SecretFileError("An encrypted (.age) secret needs MENTAT_MAP_AGE_IDENTITY_FILE.");
    if (!path.isAbsolute(ageBin)) throw new SecretFileError("MENTAT_MAP_AGE_BIN must be an absolute path.");
    let st;
    try { st = stat(identity); } catch { throw new SecretFileError("MENTAT_MAP_AGE_IDENTITY_FILE could not be read."); }
    if (!st.isFile()) throw new SecretFileError("MENTAT_MAP_AGE_IDENTITY_FILE must be a file.");
    if ((st.mode & 0o077) !== 0) throw new SecretFileError("MENTAT_MAP_AGE_IDENTITY_FILE is readable by others; make it 0400 and owned by the service user.");
    if (path.dirname(real(identity)) === path.dirname(real(name))) {
      throw new SecretFileError("The age identity must not sit in the same folder as the encrypted secret.");
    }
    let out;
    try {
      out = run(ageBin, ["-d", "-i", identity, "--", name], { encoding: "utf8", timeout: 5000, maxBuffer: 16 * 1024, stdio: ["ignore", "pipe", "ignore"], shell: false });
    } catch {
      throw new SecretFileError("A .age secret could not be decrypted with the identity (wrong identity, damaged file or `age` missing).");
    }
    return out;
  };
}
