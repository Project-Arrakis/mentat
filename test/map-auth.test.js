import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadMapConfig, MapConfigError, parseNotBefore } from "../src/map/config.js";
import { createConsoleClient } from "../src/map/consoleClient.js";
import { createRealtimeHub } from "../src/map/realtimeHub.js";
import { createStaticStore } from "../src/map/staticStore.js";
import { createMapApp, ipKey } from "../src/map/server.js";
import { createAuth, hashSteamId, parseCookies, STEAM_ENDPOINT } from "../src/map/auth.js";
import { createOwnedSource, sanitizeOwned } from "../src/map/ownedSource.js";
import { startFakeConsole, FAKE_OWNED, sha256Hex } from "../scripts/map-fake-console.js";

const PUBLIC_KEY = "dak_00000000_fake";
const OWNED_KEY = "dak_11111111_fakeowned";
const SECRET = "s".repeat(48);
const ALICE = "76561190000000001";
const BOB = "76561190000000002";

// Everything on a throwaway port: the fake Console, a stand-in for Steam, and the map service.
async function harness(t, { steamAnswer = "ns:http://specs.openid.net/auth/2.0\nis_valid:true\n", ownedClientKey = OWNED_KEY, signIn = true, ttlMs, notBefore } = {}) {
  const fake = await startFakeConsole({ port: 0, tickMs: 50 });
  const client = createConsoleClient({ baseUrl: fake.url, apiKey: PUBLIC_KEY });
  const hub = createRealtimeHub({ client, allowedKinds: ["worm"], feedKinds: [], pushHz: 2 });
  const store = createStaticStore({ client, publicTypes: new Set(["ore"]), chronicle: hub.chronicle, announce: hub.announce });
  const steam = { asked: [], answer: steamAnswer };
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const auth = signIn
    ? createAuth({
      publicUrl: base, secret: SECRET, ttlMs, notBefore,
      fetchImpl: async (url, init) => { steam.asked.push({ url: String(url), body: String(init.body) }); return new Response(steam.answer, { status: 200 }); }
    })
    : null;
  const owned = signIn ? createOwnedSource({ client: createConsoleClient({ baseUrl: fake.url, apiKey: ownedClientKey }), cacheMs: 0 }) : null;
  const config = { publicKinds: ["worm"], feed: null, publicTypes: ["ore"], pushHz: 2, stormRadiusUu: 1, wormRingUu: 1, homeUrl: "", assetsDir: "", maxViewers: 5, maxViewersPerIp: 5, clientIpHeader: "x-test-ip" };
  server.on("request", createMapApp({ config, hub, store, auth, owned }));
  t.after(async () => { hub.stop(); server.closeAllConnections?.(); server.close(); await fake.close(); });
  return { fake, base, steam, auth };
}

const pair = (setCookies) => setCookies.map((c) => c.split(";")[0]).filter((c) => !/=$/.test(c)).join("; ");

// Start a login and return what the browser would hold and what Steam would be sent back.
async function begin(base, ip = "10.1.1.1") {
  const res = await fetch(`${base}/auth/steam/login`, { redirect: "manual", headers: { "x-test-ip": ip } });
  assert.equal(res.status, 302);
  const location = new URL(res.headers.get("location"));
  const returnTo = new URL(location.searchParams.get("openid.return_to"));
  return { location, state: returnTo.searchParams.get("state"), cookie: pair(res.headers.getSetCookie()), setCookie: res.headers.getSetCookie() };
}

function steamQuery(base, state, steamId, overrides = {}) {
  const stamp = `${new Date().toISOString().slice(0, 19)}Z`;
  const q = {
    "openid.ns": "http://specs.openid.net/auth/2.0",
    "openid.mode": "id_res",
    "openid.op_endpoint": STEAM_ENDPOINT,
    "openid.claimed_id": `https://steamcommunity.com/openid/id/${steamId}`,
    "openid.identity": `https://steamcommunity.com/openid/id/${steamId}`,
    "openid.return_to": `${base}/auth/steam/return?state=${state}`,
    "openid.response_nonce": `${stamp}${Math.random().toString(36).slice(2)}`,
    "openid.assoc_handle": "1234567890",
    "openid.signed": "signed,op_endpoint,claimed_id,identity,return_to,response_nonce,assoc_handle",
    "openid.sig": "c2ln",
    state,
    ...overrides
  };
  return new URLSearchParams(q).toString();
}

async function signIn(h, steamId) {
  const login = await begin(h.base);
  const res = await fetch(`${h.base}/auth/steam/return?${steamQuery(h.base, login.state, steamId)}`, { redirect: "manual", headers: { cookie: login.cookie } });
  return { res, cookie: pair(res.headers.getSetCookie()), login };
}

// ---- config ---------------------------------------------------------------------------------
function cfgFiles() {
  const dir = mkdtempSync(join(tmpdir(), "map-auth-"));
  const w = (name, text) => { const f = join(dir, name); writeFileSync(f, text); return f; };
  return { key: w("key", PUBLIC_KEY), owned: w("owned", OWNED_KEY), secret: w("secret", SECRET), short: w("short", "tiny"), same: w("same", PUBLIC_KEY) };
}

test("config: sign-in is all-or-nothing, the owned key differs from the public one, the address is a bare https origin", () => {
  const f = cfgFiles();
  const env = { MENTAT_MAP_CONSOLE_URL: "http://192.168.20.10:8088", MENTAT_MAP_API_KEY_FILE: f.key };
  assert.equal(loadMapConfig(env).signIn, null);
  const all = { ...env, MENTAT_MAP_PUBLIC_URL: "https://kynes.example.org", MENTAT_MAP_SESSION_SECRET_FILE: f.secret, MENTAT_MAP_OWNED_KEY_FILE: f.owned };
  const c = loadMapConfig(all);
  assert.equal(c.signIn.publicUrl, "https://kynes.example.org");
  assert.equal(c.signIn.ownedKey, OWNED_KEY);
  assert.throws(() => loadMapConfig({ ...env, MENTAT_MAP_PUBLIC_URL: "https://kynes.example.org" }), /together/);
  assert.throws(() => loadMapConfig({ ...all, MENTAT_MAP_OWNED_KEY_FILE: f.same }), /different key/);
  assert.throws(() => loadMapConfig({ ...all, MENTAT_MAP_SESSION_SECRET_FILE: f.short }), MapConfigError);
  assert.throws(() => loadMapConfig({ ...all, MENTAT_MAP_PUBLIC_URL: "http://kynes.example.org" }), /https/);
  assert.throws(() => loadMapConfig({ ...all, MENTAT_MAP_PUBLIC_URL: "https://kynes.example.org/path" }), /bare https origin/);
  assert.doesNotThrow(() => loadMapConfig({ ...all, MENTAT_MAP_PUBLIC_URL: "http://localhost:3102" }));
});

// ---- the sign-in flow -------------------------------------------------------------------------
test("sign-in: a Steam-confirmed login sets one signed HttpOnly cookie and nothing readable", async (t) => {
  const h = await harness(t);
  const { res, cookie, login } = await signIn(h, ALICE);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "/?signin=ok");
  const set = res.headers.getSetCookie().find((c) => c.startsWith("kynes_session="));
  assert.match(set, /HttpOnly/);
  assert.match(set, /SameSite=Lax/);
  assert.match(login.setCookie[0], /HttpOnly/);
  // The cookie never carries the id, in any encoding the page could read.
  assert.ok(!set.includes(ALICE));
  const payload = Buffer.from(set.split("=")[1].split(".")[0], "base64url").toString();
  assert.ok(!payload.includes(ALICE));
  assert.ok(payload.includes(sha256Hex(ALICE)));
  // Steam was asked to confirm, with check_authentication, at its own address.
  assert.equal(h.steam.asked.length, 1);
  assert.equal(h.steam.asked[0].url, STEAM_ENDPOINT);
  assert.match(h.steam.asked[0].body, /openid\.mode=check_authentication/);

  const me = await (await fetch(`${h.base}/api/map/me`, { headers: { cookie } })).json();
  assert.equal(me.signedIn, true);
  assert.ok(!JSON.stringify(me).includes(ALICE) && !JSON.stringify(me).includes(sha256Hex(ALICE)));
});

test("sign-in: each player sees only their own places, and the browser cannot choose the hash", async (t) => {
  const h = await harness(t);
  const alice = (await signIn(h, ALICE)).cookie;
  const bob = (await signIn(h, BOB)).cookie;
  const a = await (await fetch(`${h.base}/api/map/owned`, { headers: { cookie: alice } })).json();
  const b = await (await fetch(`${h.base}/api/map/owned`, { headers: { cookie: bob } })).json();
  assert.deepEqual(a.points.map((p) => p.id), ["b1", "v1"]);
  assert.deepEqual(b.points.map((p) => p.id), ["b2"]);
  // Asking for the other account's hash by query, header or cookie value changes nothing.
  const sneaky = await (await fetch(`${h.base}/api/map/owned?accountHash=${sha256Hex(BOB)}`, { headers: { cookie: alice, "x-account-hash": sha256Hex(BOB) } })).json();
  assert.deepEqual(sneaky.points.map((p) => p.id), ["b1", "v1"]);
  // The Console was only ever asked about the two signed-in hashes.
  assert.deepEqual([...new Set(h.fake.state.ownedAsks)].sort(), [sha256Hex(ALICE), sha256Hex(BOB)].sort());
  assert.ok(h.fake.state.ownedAsks.every((x) => /^[0-9a-f]{64}$/.test(x)));
  // The hash travelled in a header: no URL the Console saw carried it.
  assert.ok(h.fake.state.ownedUrls.length > 0 && h.fake.state.ownedUrls.every((u) => u === "/api/map/owned"));
  // Only the fields we list come through.
  for (const p of a.points) assert.deepEqual(Object.keys(p).sort(), ["id", "kind", "map", "name", "x", "y", "z"]);
});

test("sign-in: no cookie, a forged cookie, a tampered cookie and an expired cookie are all 'not signed in'", async (t) => {
  const h = await harness(t, { ttlMs: 1 });
  const anon = await fetch(`${h.base}/api/map/owned`);
  assert.equal(anon.status, 401);
  assert.equal((await (await fetch(`${h.base}/api/map/me`)).json()).signedIn, false);

  const forgedBody = Buffer.from(JSON.stringify({ h: sha256Hex(ALICE), c: "x", exp: Date.now() + 1e9 })).toString("base64url");
  for (const bad of [`${forgedBody}.AAAA`, forgedBody, `${forgedBody}.${forgedBody}`, "", "x.y.z"]) {
    const r = await fetch(`${h.base}/api/map/owned`, { headers: { cookie: `kynes_session=${bad}` } });
    assert.equal(r.status, 401, `forged: ${bad.slice(0, 20)}`);
  }
  // A real cookie, then one character changed.
  const h2 = await harness(t);
  const good = (await signIn(h2, ALICE)).cookie;
  assert.equal((await fetch(`${h2.base}/api/map/owned`, { headers: { cookie: good } })).status, 200);
  const flipped = good.slice(0, -2) + (good.endsWith("A") ? "B" : "A") + good.slice(-1);
  assert.equal((await fetch(`${h2.base}/api/map/owned`, { headers: { cookie: flipped } })).status, 401);
  // A cookie signed with another secret.
  const other = createAuth({ publicUrl: h2.base, secret: "o".repeat(48), fetchImpl: async () => new Response("is_valid:true\n") });
  const login = other.beginLogin();
  const state = new URL(new URL(login.location).searchParams.get("openid.return_to")).searchParams.get("state");
  const done = await other.finishLogin({ headers: { cookie: pair([login.setCookie]) }, query: Object.fromEntries(new URLSearchParams(steamQuery(h2.base, state, ALICE))) });
  assert.equal((await fetch(`${h2.base}/api/map/owned`, { headers: { cookie: pair(done.setCookie) } })).status, 401);
  // Expired: ttl of 1 ms.
  const quick = await signIn(h, ALICE);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await fetch(`${h.base}/api/map/owned`, { headers: { cookie: quick.cookie } })).status, 401);
});

test("sign-in: every way of faking Steam's answer fails and signs nobody in", async (t) => {
  const h = await harness(t);
  let n = 0;
  const fails = async (label, mutate, cookieFor) => {
    const ip = `10.2.0.${++n}`; // each case from its own address, so the login limiter does not stand in for the check under test
    const login = await begin(h.base, ip);
    const q = mutate(login);
    const res = await fetch(`${h.base}/auth/steam/return?${q}`, { redirect: "manual", headers: { "x-test-ip": ip, cookie: cookieFor ? cookieFor(login) : login.cookie } });
    assert.equal(res.headers.get("location"), "/?signin=failed", label);
    assert.ok(!res.headers.getSetCookie().some((c) => /kynes_session=[^;]+\./.test(c)), `${label}: no session issued`);
  };
  await fails("no state cookie", (l) => steamQuery(h.base, l.state, ALICE), () => "");
  await fails("wrong state", (l) => steamQuery(h.base, "0".repeat(32), ALICE));
  await fails("return_to elsewhere", (l) => steamQuery(h.base, l.state, ALICE, { "openid.return_to": "https://evil.example/auth/steam/return?state=" + l.state }));
  await fails("other provider", (l) => steamQuery(h.base, l.state, ALICE, { "openid.op_endpoint": "https://evil.example/openid/login" }));
  await fails("claimed id not Steam", (l) => steamQuery(h.base, l.state, ALICE, { "openid.claimed_id": "https://evil.example/id/76561190000000001", "openid.identity": "https://evil.example/id/76561190000000001" }));
  await fails("identity differs from claimed id", (l) => steamQuery(h.base, l.state, ALICE, { "openid.identity": `https://steamcommunity.com/openid/id/${BOB}` }));
  await fails("short id", (l) => steamQuery(h.base, l.state, "123"));
  await fails("wrong mode", (l) => steamQuery(h.base, l.state, ALICE, { "openid.mode": "cancel" }));
  await fails("signed list missing fields", (l) => steamQuery(h.base, l.state, ALICE, { "openid.signed": "signed,op_endpoint" }));
  await fails("stale nonce", (l) => steamQuery(h.base, l.state, ALICE, { "openid.response_nonce": "2020-01-01T00:00:00Zabc" }));
  await fails("repeated parameter", (l) => `${steamQuery(h.base, l.state, ALICE)}&openid.identity=${encodeURIComponent(`https://steamcommunity.com/openid/id/${BOB}`)}`);
  await fails("no openid fields", (l) => `state=${l.state}`);
  assert.equal(h.steam.asked.length, 0, "nothing reached Steam before the local checks passed");

  // Steam itself says no.
  const refusing = await harness(t, { steamAnswer: "ns:http://specs.openid.net/auth/2.0\nis_valid:false\n" });
  const login = await begin(refusing.base);
  const res = await fetch(`${refusing.base}/auth/steam/return?${steamQuery(refusing.base, login.state, ALICE)}`, { redirect: "manual", headers: { cookie: login.cookie } });
  assert.equal(res.headers.get("location"), "/?signin=failed");
  assert.equal(refusing.steam.asked.length, 1);
});

test("sign-in: login attempts from one address are rate limited", async (t) => {
  const h = await harness(t);
  const codes = [];
  for (let i = 0; i < 25; i += 1) codes.push((await fetch(`${h.base}/auth/steam/login`, { redirect: "manual", headers: { "x-test-ip": "10.3.0.1" } })).status);
  assert.equal(codes.filter((c) => c === 302).length, 20);
  assert.equal(codes.filter((c) => c === 429).length, 5);
  assert.equal((await fetch(`${h.base}/auth/steam/login`, { redirect: "manual", headers: { "x-test-ip": "10.3.0.2" } })).status, 302, "another address is unaffected");
});

test("sign-in: a Steam reply cannot be used twice", async (t) => {
  const h = await harness(t);
  const login = await begin(h.base);
  const q = steamQuery(h.base, login.state, ALICE);
  const first = await fetch(`${h.base}/auth/steam/return?${q}`, { redirect: "manual", headers: { cookie: login.cookie } });
  assert.equal(first.headers.get("location"), "/?signin=ok");
  const replay = await fetch(`${h.base}/auth/steam/return?${q}`, { redirect: "manual", headers: { cookie: login.cookie } });
  assert.equal(replay.headers.get("location"), "/?signin=failed");
});

// ---- sign-out and CSRF --------------------------------------------------------------------------
test("sign-out: a POST needs the CSRF token and this site's own Origin; nothing else may POST", async (t) => {
  const h = await harness(t);
  const { cookie } = await signIn(h, ALICE);
  const me = await (await fetch(`${h.base}/api/map/me`, { headers: { cookie } })).json();
  const post = (headers) => fetch(`${h.base}/auth/logout`, { method: "POST", headers: { cookie, ...headers } });
  assert.equal((await post({})).status, 403, "no token, no origin");
  assert.equal((await post({ origin: h.base })).status, 403, "origin but no token");
  assert.equal((await post({ "x-kynes-csrf": me.csrf })).status, 403, "token but no origin");
  assert.equal((await post({ origin: "https://evil.example", "x-kynes-csrf": me.csrf })).status, 403, "wrong origin");
  assert.equal((await post({ origin: h.base, "x-kynes-csrf": "0".repeat(32) })).status, 403, "wrong token");
  assert.equal((await fetch(`${h.base}/auth/logout`, { method: "POST", headers: { origin: h.base, "x-kynes-csrf": me.csrf } })).status, 403, "no session");
  assert.equal((await fetch(`${h.base}/auth/logout`)).status, 404, "GET does not sign out");
  assert.equal((await fetch(`${h.base}/api/map/owned`, { method: "POST", headers: { cookie } })).status, 405);
  // Still signed in after all of that.
  assert.equal((await fetch(`${h.base}/api/map/owned`, { headers: { cookie } })).status, 200);
  const ok = await post({ origin: h.base, "x-kynes-csrf": me.csrf });
  assert.equal(ok.status, 200);
  assert.ok(ok.headers.getSetCookie().some((c) => /^kynes_session=;/.test(c) && /Max-Age=0/.test(c)));
  // Signing out is real on the server: a copy of the old cookie no longer works, though it has not expired.
  assert.equal((await fetch(`${h.base}/api/map/owned`, { headers: { cookie } })).status, 401);
  assert.deepEqual(await (await fetch(`${h.base}/api/map/me`, { headers: { cookie } })).json(), { enabled: true, signedIn: false });
});

test("a not-before time signs out every session made before it, and keeps later ones", async (t) => {
  const old = await harness(t, { notBefore: Date.now() + 3_600_000 });
  const a = await signIn(old, ALICE);
  assert.equal((await fetch(`${old.base}/api/map/owned`, { headers: { cookie: a.cookie } })).status, 401);
  const fresh = await harness(t, { notBefore: Date.now() - 3_600_000 });
  const b = await signIn(fresh, ALICE);
  assert.equal((await fetch(`${fresh.base}/api/map/owned`, { headers: { cookie: b.cookie } })).status, 200);
});

test("config: the not-before time is a date or empty", () => {
  assert.equal(parseNotBefore(""), 0);
  assert.equal(parseNotBefore("2026-12-07T08:00:00Z"), Date.parse("2026-12-07T08:00:00Z"));
  assert.throws(() => parseNotBefore("tomorrow"), /MENTAT_MAP_SESSIONS_NOT_BEFORE/);
  assert.throws(() => parseNotBefore("12345"), /MENTAT_MAP_SESSIONS_NOT_BEFORE/);
});

test("sign-in off: no sign-in routes exist and POST stays refused", async (t) => {
  const h = await harness(t, { signIn: false });
  assert.equal((await fetch(`${h.base}/auth/steam/login`)).status, 404);
  assert.equal((await fetch(`${h.base}/auth/logout`, { method: "POST" })).status, 405);
  assert.deepEqual(await (await fetch(`${h.base}/api/map/me`)).json(), { enabled: false, signedIn: false });
  assert.equal((await fetch(`${h.base}/api/map/owned`)).status, 401);
});

// ---- keys and privacy -----------------------------------------------------------------------------
test("keys: no response carries a Console key or the session secret, and the public key cannot reach the owned route", async (t) => {
  const h = await harness(t);
  const { cookie, res } = await signIn(h, ALICE);
  const seen = [];
  for (const path of ["/api/map/config", "/api/map/me", "/api/map/owned", "/api/map/status", "/healthz"]) {
    const r = await fetch(`${h.base}${path}`, { headers: { cookie } });
    seen.push(JSON.stringify([...r.headers]) + (await r.text()));
  }
  seen.push(JSON.stringify([...res.headers]));
  for (const text of seen) {
    for (const secret of [PUBLIC_KEY, OWNED_KEY, SECRET, ALICE]) assert.ok(!text.includes(secret), `leaked ${secret.slice(0, 8)}`);
  }
  // Private answers are never cached or shared.
  const r = await fetch(`${h.base}/api/map/owned`, { headers: { cookie } });
  assert.match(r.headers.get("cache-control"), /private/);
  assert.match(r.headers.get("vary") || "", /cookie/i);
  // An owned client holding the PUBLIC key is refused by the Console, and the page just sees "unavailable".
  const wrong = await harness(t, { ownedClientKey: PUBLIC_KEY });
  const c = (await signIn(wrong, ALICE)).cookie;
  assert.equal((await fetch(`${wrong.base}/api/map/owned`, { headers: { cookie: c } })).status, 503);
  // And the owned key opens nothing else on the Console.
  const probe = await fetch(`${h.fake.url}/api/map/poi?map=HaggaBasin`, { headers: { authorization: `Bearer ${OWNED_KEY}` } });
  assert.equal(probe.status, 401);
});

test("owned source: copies field by field, keeps only our maps and kinds, caps the count", () => {
  const rows = [
    { kind: "base", id: 1, name: "A", map: "HaggaBasin", x: 1, y: 2, z: 3, owner: "secret", steam: ALICE },
    { kind: "vehicle", id: "v", name: "B", map: "PolarCap_1", x: 4, y: 5 },
    { kind: "player", id: "p", name: "C", map: "HaggaBasin", x: 1, y: 1 },
    { kind: "base", id: "q", name: "D", map: "Story_Hub", x: 1, y: 1 },
    { kind: "base", id: "r", name: "E", map: "HaggaBasin", x: "1", y: 1 },
    { kind: "base", id: "s", name: "F", map: "DeepDesert", x: Number.NaN, y: 1 }
  ];
  const out = sanitizeOwned({ found: true, points: rows, extra: "x" });
  assert.deepEqual(out, {
    found: true,
    points: [
      { kind: "base", id: "1", name: "A", map: "HaggaBasin", x: 1, y: 2, z: 3 },
      { kind: "vehicle", id: "v", name: "B", map: "PolarCap", x: 4, y: 5, z: 0 }
    ]
  });
  const many = sanitizeOwned({ found: true, points: Array.from({ length: 500 }, (_, i) => ({ kind: "base", id: i, name: "n", map: "HaggaBasin", x: i, y: i })) });
  assert.equal(many.points.length, 200);
  assert.deepEqual(sanitizeOwned(null), { found: false, points: [] });
});

test("helpers: the hash is SHA-256 of the decimal id, and cookie parsing keeps the first of a repeated name", () => {
  assert.equal(hashSteamId(ALICE), sha256Hex(ALICE));
  assert.equal(hashSteamId(ALICE).length, 64);
  assert.equal(parseCookies("a=1; b=2; a=3").a, "1");
  assert.equal(parseCookies(undefined).a, undefined);
  assert.ok(Object.keys(FAKE_OWNED).length >= 2);
});

// ---- review fixes ---------------------------------------------------------------------------------
test("sign-in: a failed return clears only the login-state cookie and never the live session", async (t) => {
  const h = await harness(t);
  const login = await begin(h.base);
  const bad = steamQuery(h.base, login.state, ALICE, { "openid.mode": "cancel" });
  const res = await fetch(`${h.base}/auth/steam/return?${bad}`, { redirect: "manual", headers: { cookie: login.cookie, "x-test-ip": "10.9.9.9" } });
  assert.equal(res.headers.get("location"), "/?signin=failed");
  const cookies = res.headers.getSetCookie().join("\n");
  assert.match(cookies, /kynes_state=/);
  assert.doesNotMatch(cookies, /kynes_session=/);
});

test("sign-in: two concurrent returns with the same Steam reply sign in only once", async (t) => {
  const h = await harness(t);
  const login = await begin(h.base);
  const q = steamQuery(h.base, login.state, ALICE);
  const go = (ip) => fetch(`${h.base}/auth/steam/return?${q}`, { redirect: "manual", headers: { cookie: login.cookie, "x-test-ip": ip } });
  const [a, b] = await Promise.all([go("10.2.2.1"), go("10.2.2.2")]);
  const ok = [a, b].filter((r) => r.headers.get("location") === "/?signin=ok").length;
  assert.equal(ok, 1);
});

test("rate limits: an IPv6 visitor is keyed by its /64, IPv4 and mapped addresses by themselves", () => {
  assert.equal(ipKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd"), ipKey("2001:db8:1:2:1:2:3:4"));
  assert.notEqual(ipKey("2001:db8:1:2::1"), ipKey("2001:db8:1:3::1"));
  assert.equal(ipKey("::1"), ipKey("::1"));
  assert.equal(ipKey("203.0.113.9"), "203.0.113.9");
  assert.equal(ipKey("::ffff:203.0.113.9"), "::ffff:203.0.113.9");
  assert.notEqual(ipKey("::ffff:203.0.113.9"), ipKey("::ffff:198.51.100.7"));
  assert.equal(ipKey("unknown"), "unknown");
});
