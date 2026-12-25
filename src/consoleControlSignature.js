// The console control signature, version v1 (mentat#519). Pure functions:
// no database, no express. The console side implements the same format; both
// sides are pinned by test/fixtures/console-control-v1.json.
//
// String to sign, joined with "\n", no trailing newline:
//   v1
//   METHOD                 upper case
//   PATH                   the request target as Mentat receives it, with the
//                          query string if there is one
//   guildId
//   timestamp              Unix time in whole seconds
//   nonce                  16 random bytes, base64url without padding
//   sha256(body)           lower-case hex of the exact body bytes ("" if none)
//
// Signature: base64url(HMAC-SHA256(control key bytes, string to sign)).
import { createHash, createHmac } from "node:crypto";

export const CONTROL_SIGNATURE_VERSION = "v1";
export const CONTROL_HEADERS = Object.freeze({
  timestamp: "X-Mentat-Console-Timestamp",
  nonce: "X-Mentat-Console-Nonce",
  signature: "X-Mentat-Console-Signature"
});

const CONTROL_KEY_BYTES = 32;

// Returns the 32 key bytes, or null unless `value` is the canonical unpadded
// base64url form of exactly 32 bytes.
export function parseControlKey(value) {
  if (typeof value !== "string") return null;
  const key = Buffer.from(value, "base64url");
  return key.length === CONTROL_KEY_BYTES && key.toString("base64url") === value ? key : null;
}

// Lower-case hex SHA-256 of the console URL, exactly as it was registered. What
// a signed GET carries instead of the URL, which would identify the console in
// request logs.
export function consoleUrlHash(consoleUrl) {
  return createHash("sha256").update(consoleUrl).digest("hex");
}

export function controlStringToSign({ method, path, guildId, timestamp, nonce, body = "" }) {
  const bodyHash = createHash("sha256").update(body).digest("hex");
  return [CONTROL_SIGNATURE_VERSION, method.toUpperCase(), path, guildId, timestamp, nonce, bodyHash].join("\n");
}

export function signControlRequest(keyBytes, request) {
  return createHmac("sha256", keyBytes).update(controlStringToSign(request)).digest("base64url");
}
