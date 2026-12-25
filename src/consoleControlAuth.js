// Authentication for signed console control requests (mentat#519).
//
// The key is a separate per-guild credential, not derived from the adapter
// token: the console mints it, delivers it once inside a registration, and
// afterwards only ever sends signatures made with it. A console registered
// before this existed has no key and must register once more.
import {
  consumeConsoleControlNonce, getConsoleControlKey, getConsoleControlRegistration, getConsoleRegistration, getConsoleTombstone
} from "./database.js";
import { CONTROL_HEADERS, consoleUrlHash, parseControlKey, signControlRequest } from "./consoleControlSignature.js";
import { requireProxySecretFailClosed } from "./proxyAuth.js";
import { constantTimeStringsEqual, isEncryptionConfigured } from "./secretsCrypto.js";
import { logError, logInfo } from "./logger.js";

const MAX_CLOCK_SKEW_SECONDS = 120;
const RATE_WINDOW_MS = 60 * 1000;
const GUILD_MAX_PER_WINDOW = 10;
const FAILURES_MAX_PER_WINDOW = 300;

const GUILD_ID_PATTERN = /^\d{17,20}$/;
const TIMESTAMP_PATTERN = /^\d{1,12}$/;
const NONCE_PATTERN = /^[A-Za-z0-9_-]{22}$/; // 16 bytes
const SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{43}$/; // 32 bytes

// Signed against when the guild has no key, so an unknown guild costs the same
// work as a wrong signature.
const NO_KEY = Buffer.alloc(32);

// A control key is only ever stored encrypted. A missing, unreadable or
// malformed encryption key means the feature is unavailable.
let encryptionErrorLogged = false; // once, not on every request
export function controlKeyStorageAvailable() {
  try {
    const available = isEncryptionConfigured();
    encryptionErrorLogged = false;
    return available;
  } catch (err) {
    if (!encryptionErrorLogged) logError("console_control.encryption_key_unusable", err);
    encryptionErrorLogged = true;
    return false;
  }
}

// Checks the optional controlKey of a registration before anything is stored.
// Returns null when it is absent or acceptable, otherwise the rejection reason.
export function controlKeyProblem(controlKey, adapterToken) {
  if (controlKey === undefined) return null;
  if (!parseControlKey(controlKey) || controlKey === adapterToken) return "invalid_control_key";
  return controlKeyStorageAvailable() ? null : "control_key_unavailable";
}

export const CONTROL_KEY_PROBLEMS = Object.freeze({
  invalid_control_key: { status: 400, error: "controlKey must be 32 random bytes in unpadded base64url, different from adapterToken." },
  control_key_unavailable: { status: 503, error: "This service cannot store a control key right now. Nothing was registered." }
});

export function consoleCapabilities() {
  const available = controlKeyStorageAvailable();
  return {
    contract: 1,
    features: available ? ["control.v1", "registration.read", "unregister", "roles.v2"] : [],
    control: {
      available,
      signature: "v1",
      // The key travels only inside a registration. A console that holds none
      // has to register again, once.
      keyDelivery: "registration",
      withoutKey: "register_again"
    }
  };
}

// body-parser `verify` hook: keeps the exact bytes the signature covers.
export function captureConsoleBody(req, _res, bytes) {
  if (/^\/api\/consoles\//i.test(req.originalUrl)) req.rawBody = bytes;
}

// True unless there is no body or it was read as plain JSON. Content-Type and
// Content-Encoding are not signed, so no other form is accepted: a changed
// header must not give a signed body another meaning.
function hasUnsupportedBody(req) {
  const declared = req.headers["transfer-encoding"] !== undefined || Number(req.headers["content-length"] || 0) > 0;
  return declared && (req.rawBody === undefined || req.headers["content-encoding"] !== undefined);
}

function createWindowCounter(max, now) {
  let windows = new Map();
  let nextSweep = 0;
  const retryAfter = (entry, time) => Math.ceil((entry.resetAt - time) / 1000);
  // Seconds to wait if this key has used up its window, else 0. Counts nothing.
  function check(key) {
    const time = now();
    const entry = windows.get(key);
    return entry && entry.resetAt > time && entry.count >= max ? retryAfter(entry, time) : 0;
  }
  // Counts one request and returns the same, for the request just counted.
  function hit(key) {
    const time = now();
    if (time >= nextSweep) {
      windows = new Map([...windows].filter(([, entry]) => entry.resetAt > time));
      nextSweep = time + RATE_WINDOW_MS;
    }
    let entry = windows.get(key);
    if (!entry || entry.resetAt <= time) {
      entry = { count: 0, resetAt: time + RATE_WINDOW_MS };
      windows.set(key, entry);
    }
    entry.count += 1;
    return entry.count > max ? retryAfter(entry, time) : 0;
  }
  return { check, hit };
}

export function controlError(res, status, code, message) {
  return res.status(status).json({ error: { code, message } });
}
export function controlUnavailable(res) {
  return controlError(res, 503, "unavailable", "Console control is unavailable right now.");
}

// Whether `hash` is the consoleUrlHash() of the URL the guild is, or before its
// unregister was, registered with. `control` is req.consoleControl. Every signed
// route checks this and answers a difference with 409 console_mismatch.
export function consoleUrlMatches(db, { guildId, unregistered }, hash) {
  if (unregistered) return hash === unregistered.consoleUrlHash;
  const registration = getConsoleRegistration(db, guildId);
  return registration !== undefined && hash === consoleUrlHash(registration.console_url);
}

// Create it once per server, so every signed route shares the same limits. The
// result is called once per route with a :guildId parameter and returns that
// route's middleware chain. On success req.consoleControl is
// { guildId, registration }. A handler must act on that guild only, ignore any
// guild id in the body, check the console URL (consoleUrlMatches()), and after
// any await compare `registration` again (see getConsoleControlRegistration()).
// A suspended guild (the bot was removed) still authenticates, so its console
// can unregister; a handler that needs the guild to be active must check that
// itself.
//
// allowUnregistered also lets the key of an unregistered guild through, until
// its tombstone expires or a console registers the guild again. Then
// `registration` is undefined and `unregistered` holds the tombstone without the
// key. Such a request may only be told about the past unregister, not change
// anything.
export function createConsoleControlAuth(db, { now = Date.now } = {}) {
  const failureLimit = createWindowCounter(FAILURES_MAX_PER_WINDOW, now);
  const guildLimit = createWindowCounter(GUILD_MAX_PER_WINDOW, now);

  const limited = (res, seconds) => {
    res.set("Retry-After", String(seconds));
    return controlError(res, 429, "rate_limited", "Too many requests.");
  };
  // The caller always gets the same answer; the reason goes to the log only.
  // Only failures are counted here: a limit that also refused correct
  // signatures would let anyone lock every console out.
  const unauthorized = (res, reason, guildId) => {
    const wait = failureLimit.hit("all");
    if (wait) return limited(res, wait);
    logInfo("console_control.rejected", { reason, guildId });
    return controlError(res, 401, "unauthorized", "Unauthorized.");
  };

  const verify = (allowUnregistered) => (req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (!controlKeyStorageAvailable()) return controlUnavailable(res);

    const guildId = String(req.params.guildId);
    const timestamp = req.get(CONTROL_HEADERS.timestamp) || "";
    const nonce = req.get(CONTROL_HEADERS.nonce) || "";
    const signature = req.get(CONTROL_HEADERS.signature) || "";
    if (!GUILD_ID_PATTERN.test(guildId)) return unauthorized(res, "malformed");
    if (!TIMESTAMP_PATTERN.test(timestamp) || !NONCE_PATTERN.test(nonce) || !SIGNATURE_PATTERN.test(signature) || hasUnsupportedBody(req)) {
      return unauthorized(res, "malformed", guildId);
    }

    let registration;
    let unregistered;
    try {
      let key = getConsoleControlKey(db, guildId);
      if (!key && allowUnregistered) ({ key, ...unregistered } = getConsoleTombstone(db, guildId, now()) || {});
      const expected = signControlRequest(key || NO_KEY, {
        method: req.method, path: req.originalUrl, guildId, timestamp, nonce, body: req.rawBody
      });
      const matches = constantTimeStringsEqual(signature, expected);
      if (!key) return unauthorized(res, "no_key", guildId);
      if (!matches) return unauthorized(res, "bad_signature", guildId);
      if (Math.abs(now() / 1000 - Number(timestamp)) > MAX_CLOCK_SKEW_SECONDS) return unauthorized(res, "stale", guildId);
      // Checked before the nonce is stored, so a guild over its limit writes
      // nothing; counted after, so a replay cannot use up the quota.
      const wait = guildLimit.check(guildId);
      if (wait) return limited(res, wait);
      if (!consumeConsoleControlNonce(db, { guildId, nonce, nowMs: now() })) return unauthorized(res, "replay", guildId);
      guildLimit.hit(guildId);
      registration = getConsoleControlRegistration(db, guildId);
    } catch (err) {
      if (!failureLimit.hit("all")) logError("console_control.verify_failed", err, { guildId });
      return controlUnavailable(res);
    }

    req.consoleControl = registration ? { guildId, registration } : { guildId, unregistered };
    next();
  };

  return ({ allowUnregistered = false } = {}) => [requireProxySecretFailClosed(), verify(allowUnregistered)];
}
