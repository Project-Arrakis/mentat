// auth.js -- "Sign in with Steam" for the public map, done by this service itself.
//
// What it keeps: a signed, HttpOnly cookie holding the SHA-256 of the player's
// SteamID64 (never the id itself, never a profile name), a random CSRF token and
// an expiry. The 17-digit id exists in memory only between Steam's answer and the
// hash. The browser can never choose the hash: the cookie is HMAC-signed with a
// secret only this process knows, and a forged or altered cookie is simply "not
// signed in".
//
// OpenID 2.0 against Steam: we redirect the visitor to Steam, Steam redirects back
// with signed fields, and we ask Steam to confirm them (check_authentication).
// The login is also bound to the browser that started it (a signed state cookie)
// and a response nonce is accepted once.

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const STEAM_ENDPOINT = "https://steamcommunity.com/openid/login";
const OPENID_NS = "http://specs.openid.net/auth/2.0";
const IDENTIFIER_SELECT = "http://specs.openid.net/auth/2.0/identifier_select";
const CLAIMED_ID = /^https:\/\/steamcommunity\.com\/openid\/id\/(\d{17})$/;
const REQUIRED_SIGNED = ["op_endpoint", "claimed_id", "identity", "return_to", "response_nonce", "assoc_handle"];
const MAX_PARAMS = 40;
const MAX_VALUE = 2000;
const STATE_TTL_MS = 10 * 60_000;
const NONCE_WINDOW_MS = 5 * 60_000;
const MAX_NONCES = 10_000; // reserved nonces held at once
const MAX_STEAM_CALLS_PER_MIN = 60; // calls to Steam, from every visitor together
const MAX_REVOKED = 10_000; // signed-out sessions remembered until they would have expired anyway

export class AuthError extends Error {
  constructor(reason) {
    super(`sign-in refused: ${reason}`);
    this.name = "AuthError";
    this.reason = reason;
  }
}

const b64 = (buffer) => Buffer.from(buffer).toString("base64url");

export function hashSteamId(steamId64) {
  return createHash("sha256").update(String(steamId64)).digest("hex");
}

export function parseCookies(header) {
  const out = Object.create(null);
  for (const part of String(header || "").split(";")) {
    const i = part.indexOf("=");
    if (i < 1) continue;
    const name = part.slice(0, i).trim();
    if (!(name in out)) out[name] = part.slice(i + 1).trim();
  }
  return out;
}

export function createAuth({ publicUrl, secret, ttlMs = 12 * 3_600_000, notBefore = 0, now = Date.now, fetchImpl = globalThis.fetch, steamEndpoint = STEAM_ENDPOINT }) {
  const origin = new URL(publicUrl).origin;
  const secure = origin.startsWith("https:");
  const prefix = secure ? "__Host-" : "";
  const SESSION_COOKIE = `${prefix}kynes_session`;
  const STATE_COOKIE = `${prefix}kynes_state`;
  const usedNonces = new Map(); // nonce -> expiry
  const steamCalls = []; // times of recent calls to Steam
  const revoked = new Map(); // session id -> its expiry: a signed-out session stays dead even if its cookie was copied

  function mac(purpose, body) {
    return b64(createHmac("sha256", secret).update(`${purpose}.${body}`).digest());
  }
  function sign(purpose, payload) {
    const body = b64(JSON.stringify(payload));
    return `${body}.${mac(purpose, body)}`;
  }
  function verify(purpose, token) {
    if (typeof token !== "string" || token.length > 1024) return null;
    const dot = token.indexOf(".");
    if (dot < 1) return null;
    const body = token.slice(0, dot);
    const given = Buffer.from(token.slice(dot + 1));
    const want = Buffer.from(mac(purpose, body));
    if (given.length !== want.length || !timingSafeEqual(given, want)) return null;
    try {
      const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
      return payload && typeof payload === "object" && Number.isFinite(payload.exp) && payload.exp > now() ? payload : null;
    } catch {
      return null;
    }
  }

  function cookie(name, value, maxAgeSec) {
    return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure ? "; Secure" : ""}`;
  }
  const expire = (name) => cookie(name, "", 0);

  function session(req) {
    const payload = verify("session", parseCookies(req.headers.cookie)[SESSION_COOKIE]);
    if (!payload || !/^[0-9a-f]{64}$/.test(payload.h || "") || typeof payload.c !== "string") return null;
    // Sessions made before the operator's "not before" time are refused (a way to sign everyone out without rotating the secret).
    if (!Number.isFinite(payload.i) || payload.i < notBefore) return null;
    if (revoked.has(payload.c)) return null;
    return { accountHash: payload.h, csrf: payload.c, exp: payload.exp };
  }

  // Sign this session out for good on the server side, not only in the browser.
  function revoke(s) {
    if (!s) return;
    const t = now();
    for (const [id, exp] of revoked) if (exp <= t) revoked.delete(id);
    if (revoked.size >= MAX_REVOKED) revoked.delete(revoked.keys().next().value);
    revoked.set(s.csrf, s.exp);
  }

  function beginLogin() {
    const state = randomBytes(16).toString("hex");
    const returnTo = `${origin}/auth/steam/return?state=${state}`;
    const params = new URLSearchParams({
      "openid.ns": OPENID_NS,
      "openid.mode": "checkid_setup",
      "openid.return_to": returnTo,
      "openid.realm": origin,
      "openid.identity": IDENTIFIER_SELECT,
      "openid.claimed_id": IDENTIFIER_SELECT
    });
    return {
      location: `${steamEndpoint}?${params}`,
      setCookie: cookie(STATE_COOKIE, sign("state", { s: state, exp: now() + STATE_TTL_MS }), STATE_TTL_MS / 1000)
    };
  }

  function sweepNonces() {
    const t = now();
    for (const [n, exp] of usedNonces) if (exp <= t) usedNonces.delete(n);
  }

  // query: Express's parsed query. Resolves { setCookie: [..] } for a verified login.
  async function finishLogin(req) {
    const query = req.query || {};
    const stateCookie = verify("state", parseCookies(req.headers.cookie)[STATE_COOKIE]);
    const state = typeof query.state === "string" ? query.state : "";
    if (!stateCookie || !/^[0-9a-f]{32}$/.test(state) || stateCookie.s !== state) throw new AuthError("state");

    const entries = Object.entries(query).filter(([k]) => k.startsWith("openid."));
    if (entries.length === 0 || entries.length > MAX_PARAMS) throw new AuthError("shape");
    const p = Object.create(null);
    for (const [k, v] of entries) {
      if (typeof v !== "string" || v.length > MAX_VALUE) throw new AuthError("shape");
      p[k] = v;
    }
    const returnTo = `${origin}/auth/steam/return?state=${state}`;
    if (p["openid.ns"] !== OPENID_NS || p["openid.mode"] !== "id_res") throw new AuthError("mode");
    if (p["openid.op_endpoint"] !== steamEndpoint || p["openid.return_to"] !== returnTo) throw new AuthError("endpoint");
    const claimed = CLAIMED_ID.exec(p["openid.claimed_id"] || "");
    if (!claimed || p["openid.identity"] !== p["openid.claimed_id"]) throw new AuthError("identity");
    const signed = String(p["openid.signed"] || "").split(",");
    if (!REQUIRED_SIGNED.every((f) => signed.includes(f))) throw new AuthError("unsigned fields");

    // The nonce is "YYYY-MM-DDThh:mm:ssZ" plus Steam's own suffix: fresh, and only once.
    const nonce = p["openid.response_nonce"] || "";
    const stamp = Date.parse(nonce.slice(0, 20));
    sweepNonces();
    if (!Number.isFinite(stamp) || Math.abs(now() - stamp) > NONCE_WINDOW_MS || usedNonces.has(nonce)) throw new AuthError("nonce");

    // Reserve the nonce before the Steam call, so two concurrent returns with the same nonce cannot both pass. The table is capped.
    if (usedNonces.size >= MAX_NONCES) throw new AuthError("busy");
    usedNonces.set(nonce, now() + 2 * NONCE_WINDOW_MS);
    // A global ceiling on calls to Steam, whoever asks: this service must not get its own address throttled there.
    const t = now();
    while (steamCalls.length && t - steamCalls[0] > 60_000) steamCalls.shift();
    if (steamCalls.length >= MAX_STEAM_CALLS_PER_MIN) { usedNonces.delete(nonce); throw new AuthError("busy"); }
    steamCalls.push(t);

    // Ask Steam whether it really signed these fields.
    const form = new URLSearchParams();
    for (const [k, v] of Object.entries(p)) form.set(k, k === "openid.mode" ? "check_authentication" : v);
    let text;
    try {
      const response = await fetchImpl(steamEndpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "text/plain" },
        body: form.toString(),
        redirect: "error",
        signal: AbortSignal.timeout(8000)
      });
      if (!response.ok) throw new Error("status");
      text = (await response.text()).slice(0, 2000);
    } catch {
      usedNonces.delete(nonce); // Steam could not be asked: let the visitor try again
      throw new AuthError("steam unreachable");
    }
    if (!text.split(/\r?\n/).includes("is_valid:true")) throw new AuthError("not confirmed");

    const exp = now() + ttlMs;
    const token = sign("session", { h: hashSteamId(claimed[1]), c: randomBytes(16).toString("hex"), i: now(), exp });
    return { setCookie: [cookie(SESSION_COOKIE, token, Math.floor(ttlMs / 1000)), expire(STATE_COOKIE)] };
  }

  // Sign-out is the one POST this service accepts: same origin, plus the CSRF token.
  function allowsLogout(req, s) {
    return Boolean(s) && req.headers.origin === origin && typeof req.headers["x-kynes-csrf"] === "string" && safeEqual(req.headers["x-kynes-csrf"], s.csrf);
  }

  return {
    origin, session, beginLogin, finishLogin, allowsLogout, revoke,
    clearCookies: () => [expire(SESSION_COOKIE), expire(STATE_COOKIE)],
    clearState: () => [expire(STATE_COOKIE)]
  };
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}
