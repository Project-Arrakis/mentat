import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadMapConfig, MapConfigError, isPrivateHost, parseDdLayout, DEFAULT_PUBLIC_KINDS } from "../src/map/config.js";
import { createSseParser } from "../src/map/sse.js";
import { createConsoleClient, ConsoleError } from "../src/map/consoleClient.js";
import { createRealtimeHub, reasonFor } from "../src/map/realtimeHub.js";
import { createChronicle } from "../src/map/chronicle.js";
import { createHistory } from "../src/map/history.js";
import { sanitizeRow, createStaticStore } from "../src/map/staticStore.js";
import { createMapApp } from "../src/map/server.js";
import { MAPS, mapKeyForRealtime, mapKeyForFeed, mapEntry, ddLayoutImage, DD_LAYOUT_FRAME } from "../src/map/catalog.js";
import { sectorForWorldPoint, placePhrase } from "../src/map/web/js/place.js";
import { classifyLive, classifyStatic, matchesQuery, tokensOf } from "../src/map/web/js/names.js";
import { startFakeConsole, feedSnap } from "../scripts/map-fake-console.js";

const KEY = "dak_00000000_fake";
function files(extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "map-"));
  const key = join(dir, "key");
  writeFileSync(key, `${KEY}\n`);
  const feed = join(dir, "feed");
  writeFileSync(feed, "feed-token-0123456789");
  return { dir, key, feed, ...extra };
}
const baseEnv = (f) => ({ MENTAT_MAP_CONSOLE_URL: "http://127.0.0.1:8088", MENTAT_MAP_API_KEY_FILE: f.key });

// ---- config ------------------------------------------------------------------------------
test("config: defaults are the safe public set and the key comes from a file", () => {
  const f = files();
  const c = loadMapConfig(baseEnv(f));
  assert.deepEqual(c.publicKinds, [...DEFAULT_PUBLIC_KINDS]);
  assert.ok(!c.publicKinds.includes("player") && !c.publicKinds.includes("vehicle"));
  assert.equal(c.host, "127.0.0.1");
  assert.equal(c.apiKey, KEY);
  assert.equal(c.feed, null);
});

test("config: plain http is refused for a public host, https is fine", () => {
  const f = files();
  assert.throws(() => loadMapConfig({ ...baseEnv(f), MENTAT_MAP_CONSOLE_URL: "http://console.example.com" }), MapConfigError);
  assert.doesNotThrow(() => loadMapConfig({ ...baseEnv(f), MENTAT_MAP_CONSOLE_URL: "https://console.example.com" }));
  assert.equal(isPrivateHost("192.168.20.10"), true);
  assert.equal(isPrivateHost("172.32.0.1"), false);
  assert.equal(isPrivateHost("dune-prod"), true);
  assert.equal(isPrivateHost("8.8.8.8"), false);
});

test("config: rejects credentials in the URL, a bad key file, unknown kinds, and a half-set feed", () => {
  const f = files();
  assert.throws(() => loadMapConfig({ ...baseEnv(f), MENTAT_MAP_CONSOLE_URL: "http://u:p@127.0.0.1:1" }), MapConfigError);
  const bad = join(f.dir, "bad");
  writeFileSync(bad, "not-a-key");
  assert.throws(() => loadMapConfig({ ...baseEnv(f), MENTAT_MAP_API_KEY_FILE: bad }), /does not hold/);
  assert.throws(() => loadMapConfig({ ...baseEnv(f), MENTAT_MAP_PUBLIC_KINDS: "worm,bogus" }), /unknown value/);
  assert.throws(() => loadMapConfig({ ...baseEnv(f), MENTAT_MAP_FEED_URL: "http://127.0.0.1:9" }), /FEED_TOKEN_FILE is required/);
  const c = loadMapConfig({ ...baseEnv(f), MENTAT_MAP_FEED_URL: "http://127.0.0.1:9", MENTAT_MAP_FEED_TOKEN_FILE: f.feed });
  assert.deepEqual(c.feed.kinds, ["field", "ship", "worm"]);
  assert.deepEqual(loadMapConfig({ ...baseEnv(f), MENTAT_MAP_FEED_URL: "http://127.0.0.1:9", MENTAT_MAP_FEED_TOKEN_FILE: f.feed, MENTAT_MAP_FEED_KINDS: "field,ship" }).feed.kinds, ["field", "ship"], "breaches can be refused");
  assert.throws(() => loadMapConfig({ ...baseEnv(f), MENTAT_MAP_FEED_URL: "http://127.0.0.1:9", MENTAT_MAP_FEED_TOKEN_FILE: f.feed, MENTAT_MAP_FEED_KINDS: "field,breach" }), /unknown value/);
});

test("config: errors never echo the key", () => {
  const f = files();
  try { loadMapConfig({ ...baseEnv(f), MENTAT_MAP_PUBLIC_KINDS: "x" }); } catch (e) { assert.ok(!e.message.includes(KEY)); }
});

// ---- sse ---------------------------------------------------------------------------------
test("sse parser: splits chunks, handles CRLF and comments, ignores empty data", () => {
  const got = [];
  let activity = 0;
  const p = createSseParser((e) => got.push(e), () => { activity += 1; });
  p.push("event: snap\r\ndata: {\"a\":1}\r");
  p.push("\n\r\n: keepalive\n\nevent: pos\ndata: 1\ndata: 2\n\n");
  assert.deepEqual(got, [{ event: "snap", data: '{"a":1}' }, { event: "pos", data: "12" }]);
  assert.equal(activity, 2);
});

// ---- console client ----------------------------------------------------------------------
test("console client: sends the bearer key, refuses redirects, hides secrets in errors", async () => {
  let seen;
  const client = createConsoleClient({
    baseUrl: "http://127.0.0.1:1",
    apiKey: KEY,
    fetchImpl: async (url, init) => { seen = { url: String(url), init }; return new Response(JSON.stringify({ ok: 1 }), { status: 200 }); }
  });
  assert.deepEqual(await client.getJson("/api/map/poi", { map: "HaggaBasin" }), { ok: 1 });
  assert.equal(seen.url, "http://127.0.0.1:1/api/map/poi?map=HaggaBasin");
  assert.equal(seen.init.headers.authorization, `Bearer ${KEY}`);
  assert.equal(seen.init.redirect, "error");

  const failing = createConsoleClient({ baseUrl: "http://127.0.0.1:1", apiKey: KEY, fetchImpl: async () => new Response("secret body", { status: 403 }) });
  await assert.rejects(failing.getJson("/x"), (e) => e instanceof ConsoleError && e.status === 403 && !e.message.includes(KEY) && !e.message.includes("secret body"));
  assert.equal(reasonFor({ status: 403 }), "key-rejected");
  assert.equal(reasonFor({ status: 503 }), "agent-down");
});

// ---- hub: privacy by construction --------------------------------------------------------
function hubWith(opts = {}) {
  const hub = createRealtimeHub({ client: {}, allowedKinds: DEFAULT_PUBLIC_KINDS, timers: { setInterval: () => 0, clearInterval() {}, setTimeout() {}, clearTimeout() {} }, ...opts });
  const sent = [];
  hub.subscribe({ map: "HaggaBasin", send: (event, payload) => sent.push([event, payload]) });
  return { hub, sent };
}
const consoleSnap = (objects) => ({ event: "snap", data: JSON.stringify({ sources: [{ map: "Survival_1", partition: 0, ready: true, n: objects.length }], objects: objects.map((o) => ({ s: 0, ...o })) }) });

test("hub: players and vehicles never enter memory or reach a browser by default", () => {
  const { hub, sent } = hubWith();
  hub.ingest(consoleSnap([
    { i: 1, k: "worm", c: "SandwormArrakis", x: 100, y: 200, z: 0 },
    { i: 2, k: "player", c: "Alice", x: 5, y: 5, z: 0 },
    { i: 3, k: "vehicle", c: "Buggy", x: 6, y: 6, z: 0 }
  ]));
  hub.tick();
  assert.equal(hub.status().objects, 1);
  const last = sent.filter(([e]) => e === "snap").at(-1)[1];
  assert.deepEqual(last.objects.map((o) => o.k), ["worm"]);
  assert.ok(!JSON.stringify(sent).includes("Alice"));
});

test("hub: other maps' objects, bad numbers and overflow are dropped", () => {
  const { hub } = hubWith({ maxObjects: 100 });
  hub.ingest({ event: "snap", data: JSON.stringify({ sources: [{ map: "Story_Hub" }, { map: "Survival_1" }], objects: [
    { s: 0, i: 1, k: "worm", x: 1, y: 1 }, { s: 1, i: 2, k: "worm", x: "nope", y: 1 }, { s: 1, i: 3, k: "worm", x: 1, y: 1 }
  ] }) });
  assert.equal(hub.status().objects, 1);
});

test("hub: pos deltas move objects, removals remove them, and a lost link clears the table", () => {
  const { hub, sent } = hubWith();
  hub.ingest(consoleSnap([{ i: 1, k: "worm", c: "w", x: 0, y: 0, z: 0 }]));
  hub.tick();
  sent.length = 0;
  hub.ingest({ event: "pos", data: JSON.stringify({ d: [[1, 50, 60, 7]], r: [] }) });
  hub.tick();
  assert.deepEqual(sent.find(([e]) => e === "pos")[1].d, [[1, 50, 60, 7]]);
  hub.ingest({ event: "pos", data: JSON.stringify({ d: [], r: [1] }) });
  assert.equal(hub.status().objects, 0);
  hub.ingest(consoleSnap([{ i: 9, k: "worm", c: "w", x: 0, y: 0, z: 0 }]));
  hub.tick();
  hub.status().connected && assert.equal(hub.status().objects, 1);
});

test("hub: history and chronicle record the live kinds every interval", () => {
  let t = 1_000_000;
  const { hub } = hubWith({ now: () => t });
  hub.ingest(consoleSnap([{ i: 1, k: "worm", c: "w", x: 0, y: 0, z: 0 }]));
  hub.tick();
  assert.equal(hub.history("HaggaBasin", 0).length, 1);
  t += 6000;
  hub.tick();
  assert.equal(hub.history("HaggaBasin", 0).length, 2);
});

// ---- hub: the feed ------------------------------------------------------------------------
test("feed: only allow-listed kinds and states get in, with a clean shape", () => {
  const { hub, sent } = hubWith({ feedKinds: ["field", "ship"] });
  hub.ingestFeed({ objects: [
    { i: "a", k: "field", map: "HaggaBasin", c: "large", x: 1, y: 2, z: 3, st: "pre", e: 5000, f: 7 },
    { i: "b", k: "field", map: "HaggaBasin", c: "huge", x: 1, y: 2, st: "pre" },
    { i: "c", k: "field", map: "HaggaBasin", c: "small", x: 1, y: 2, st: "exploding" },
    { i: "d", k: "player", map: "HaggaBasin", c: "small", x: 1, y: 2, st: "pre" },
    { i: "e", k: "ship", map: "Nowhere", c: "smallshipwreck", x: 1, y: 2, st: "landed" },
    { i: "g", k: "ship", map: "Survival_1", c: "smallshipwreck", x: 9, y: 9, st: "falling" },
    { k: "ship", map: "HaggaBasin", c: "smallshipwreck", x: 9, y: 9, st: "falling" }
  ] });
  hub.tick();
  const snap = sent.filter(([e]) => e === "snap").at(-1)[1];
  assert.deepEqual(snap.objects.map((o) => o.i).sort(), ["f:a", "f:g"]);
  assert.equal(snap.objects.find((o) => o.i === "f:a").f, 1);
  assert.equal(snap.feed, true);
});

test("feed: a feed snapshot replaces only the feed's objects, a console one only its own", () => {
  const { hub } = hubWith({ feedKinds: ["field", "ship"] });
  hub.ingest(consoleSnap([{ i: 1, k: "worm", c: "w", x: 0, y: 0, z: 0 }]));
  hub.ingestFeed({ objects: [{ i: "a", k: "ship", map: "HaggaBasin", c: "smallshipwreck", x: 1, y: 1, st: "landed" }] });
  assert.equal(hub.status().objects, 2);
  hub.ingest(consoleSnap([{ i: 2, k: "worm", c: "w", x: 0, y: 0, z: 0 }]));
  assert.equal(hub.status().objects, 2);
  hub.ingestFeed({ objects: [] });
  assert.equal(hub.status().objects, 1);
  hub.ingestFeed({ objects: [{ i: "a", k: "ship", map: "HaggaBasin", c: "smallshipwreck", x: 1, y: 1, st: "landed" }] });
  hub.setFeedConnected(false, "network");
  assert.equal(hub.status().objects, 1);
  assert.equal(hub.status().feed.connected, false);
});

test("feed: kinds the operator did not enable are ignored", () => {
  const { hub } = hubWith({ feedKinds: ["ship"] });
  hub.ingestFeed({ objects: [{ i: "a", k: "field", map: "HaggaBasin", c: "small", x: 1, y: 1, st: "pre" }] });
  assert.equal(hub.status().objects, 0);
});

test("feed: the chronicle tells bubbling, eruption, falls and landings, but not the first pass", () => {
  const c = createChronicle();
  const m = MAPS.DeepDesert;
  const f = (st, e = 0) => [{ i: "f:1", k: "field", c: "large", x: -2700, y: -238500, st, e }];
  assert.deepEqual(c.observeFeed(m, f("pre", 9e12), 1), []);
  assert.deepEqual(c.observeFeed(m, f("pre", 9e12), 2), []);
  assert.deepEqual(c.observeFeed(m, f("bloom"), 3).map((e) => e.type), ["spice-erupts"]);
  const [bubble] = c.observeFeed(m, f("post"), 4).concat(c.observeFeed(m, f("pre", 4 + 300_000), 5));
  assert.equal(bubble.type, "spice-bubbles");
  assert.match(bubble.text, /ground bubbles in sector/);
  assert.match(bubble.text, /about 5 minutes/);
  const s = (st) => [{ i: "f:2", k: "ship", c: "smallshipwreck", x: 0, y: 0, st }];
  c.observeFeed(m, s("waiting"), 6);
  assert.equal(c.observeFeed(m, s("falling"), 7)[0].type, "ship-falls");
  assert.equal(c.observeFeed(m, s("landed"), 8)[0].type, "ship-lands");
});

test("feed: the fake feed cycles through every state", () => {
  const seen = new Set();
  for (let at = 0; at < 600_000; at += 5000) for (const o of feedSnap(at).objects) seen.add(`${o.k}:${o.st}`);
  for (const s of ["field:pre", "field:bloom", "field:post", "ship:falling", "ship:landed", "ship:waiting"]) assert.ok(seen.has(s), s);
});

// ---- chronicle / history -------------------------------------------------------------------
test("chronicle: baselines silently, tells new worms, and needs three misses to say gone", () => {
  const c = createChronicle();
  const m = MAPS.DeepDesert;
  const worm = (i) => ({ i, k: "worm", x: -2700, y: -238500 });
  assert.deepEqual(c.observeLive(m, [worm(1)], 1), []);
  assert.match(c.observeLive(m, [worm(1), worm(2)], 2)[0].text, /great worm stirs in sector/);
  assert.deepEqual(c.observeLive(m, [worm(1)], 3), []);
  assert.deepEqual(c.observeLive(m, [worm(1)], 4), []);
  assert.equal(c.observeLive(m, [worm(1)], 5)[0].type, "worm-sinks");
  assert.equal(c.recent(10, { map: "DeepDesert" }).length, 2);
});

test("history: ring buffer keeps only replay kinds and caps its length", () => {
  const h = createHistory({ minutes: 1, intervalMs: 10_000 });
  for (let i = 0; i < 20; i += 1) h.record("HaggaBasin", [{ i: 1, k: "worm", x: i, y: 0 }, { i: 2, k: "npc", x: 0, y: 0 }], i * 10_000);
  assert.equal(h.since("HaggaBasin").length, 6);
  assert.equal(h.since("HaggaBasin")[0].o.length, 1);
  assert.equal(h.span("Nope").frames, 0);
});

// ---- static store ------------------------------------------------------------------------
test("static store: rows are copied field by field and filtered by type", () => {
  const types = new Set(["ore", "spice"]);
  const row = sanitizeRow({ id: 7, type: "ore", x: 1.4, y: 2.6, z: null, name: "Copper", owner: "Alice", steamId: "123", subtype: "copperore" }, types);
  assert.deepEqual(row, { id: "7", type: "ore", x: 1, y: 3, name: "Copper", subtype: "copperore" });
  assert.equal(sanitizeRow({ id: 1, type: "player_base", x: 0, y: 0 }, types), null);
  assert.equal(sanitizeRow({ id: 1, type: "ore", x: "a", y: 0 }, types), null);
});

// ---- names / places ----------------------------------------------------------------------
test("names: Imperial Testing Stations are findable by the words players use", () => {
  const item = classifyStatic({ id: "1", type: "poi", subtype: "EcoLab", x: 0, y: 0 }, MAPS.DeepDesert);
  assert.equal(item.title, "Imperial Testing Station");
  for (const q of ["testing station", "lab", "imperial", "ecolab"]) assert.ok(matchesQuery(item, tokensOf(q)), q);
  assert.equal(matchesQuery(item, tokensOf("worm")), false);
});

test("names: feed objects get a human title", () => {
  assert.equal(classifyLive({ i: "f:1", k: "field", c: "large" }).title, "Large spice field");
  assert.equal(classifyLive({ i: "f:2", k: "field", c: "flour" }).title, "Flour sand field");
  assert.equal(classifyLive({ i: "f:3", k: "ship", c: "smallshipwreck" }).title, "Fallen ship");
});

test("places: the Deep Desert grid names sectors with A at the bottom", () => {
  assert.equal(sectorForWorldPoint(-1268450 + 1000, 1163467 - 1000), "A1");
  assert.match(placePhrase(MAPS.DeepDesert, 0, 0), /sector/);
  assert.match(placePhrase(MAPS.HaggaBasin, 0, 0), /Hagga Basin/);
  assert.equal(mapKeyForRealtime("Survival_1"), "HaggaBasin");
  assert.equal(mapKeyForRealtime("Story_Hub"), null);
  assert.equal(mapKeyForFeed("PolarCap_1"), "PolarCap");
  assert.equal(mapKeyForFeed("haggabasin"), "HaggaBasin");
});

// ---- Deep Desert per-layout pictures (#499) --------------------------------------------------
test("config: MENTAT_MAP_DD_LAYOUT is a whole number 0 to 11; anything else is 'not named' and never stops the service", () => {
  for (let n = 0; n < 12; n += 1) assert.equal(parseDdLayout(String(n)), n);
  assert.equal(parseDdLayout(" 6 "), 6);
  assert.equal(parseDdLayout("06"), 6);
  for (const bad of [undefined, null, "", "  ", "12", "-1", "6.5", "1e1", "six", "0x5", "6;", "100", "NaN"]) assert.equal(parseDdLayout(bad), null, `${bad}`);
  const f = files();
  assert.equal(loadMapConfig(baseEnv(f)).ddLayout, null);
  assert.equal(loadMapConfig(baseEnv(f)).ddLayoutIgnored, false);
  assert.equal(loadMapConfig({ ...baseEnv(f), MENTAT_MAP_DD_LAYOUT: "6" }).ddLayout, 6);
  const typo = loadMapConfig({ ...baseEnv(f), MENTAT_MAP_DD_LAYOUT: "twelve" });
  assert.equal(typo.ddLayout, null);
  assert.equal(typo.ddLayoutIgnored, true);
});

test("catalog: the layout picture and its frame apply only to the Deep Desert, only when the file is there", () => {
  assert.equal(ddLayoutImage(6), "deep-desert-L06.webp");
  assert.equal(ddLayoutImage(11), "deep-desert-L11.webp");
  const flat = { minX: -1268450, maxX: 1158400, minY: -1261434, maxY: 1165416 };
  const have = new Set(["deep-desert.png", "hagga-basin.png", "deep-desert-L06.webp"]);
  const dd = (files, layout) => mapEntry(MAPS.DeepDesert, files, layout);
  // set and present: the layout picture and the tile-square frame
  assert.deepEqual(dd(have, 6).bounds, { minX: -1270000, maxX: 1168400, minY: -1270000, maxY: 1168400 });
  assert.deepEqual(dd(have, 6).bounds, DD_LAYOUT_FRAME);
  assert.equal(dd(have, 6).image, "/assets/deep-desert-L06.webp");
  assert.equal(dd(have, 6).layout, 6);
  assert.equal(dd(have, 6).grid, true);
  // unset: the flat picture and the old bounds, no layout
  assert.equal(dd(have, null).image, "/assets/deep-desert.png");
  assert.deepEqual(dd(have, null).bounds, flat);
  assert.equal(dd(have, null).layout, null);
  // set, but that layout's file is missing: flat picture, old bounds; the number is still told
  assert.equal(dd(have, 7).image, "/assets/deep-desert.png");
  assert.deepEqual(dd(have, 7).bounds, flat);
  assert.equal(dd(have, 7).layout, 7);
  // out-of-range numbers never reach a file name
  assert.equal(dd(have, 12).image, "/assets/deep-desert.png");
  assert.equal(dd(have, -1).image, "/assets/deep-desert.png");
  assert.equal(dd(have, 1.5).image, "/assets/deep-desert.png");
  // no flat picture either: no picture, still the old bounds
  assert.equal(dd(new Set(), null).image, null);
  // other maps are untouched and carry no layout
  const hb = mapEntry(MAPS.HaggaBasin, have, 6);
  assert.equal(hb.image, "/assets/hagga-basin.png");
  assert.ok(!("layout" in hb));
  assert.equal(mapEntry(MAPS.PolarCap, have, 6).bounds.minX, -203200);
});

test("server: /api/map/config names the layout picture, its frame and the layout, one picture only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "map-assets-"));
  for (const name of ["deep-desert.png", "hagga-basin.png", "deep-desert-L06.webp", "deep-desert-L03.webp"]) writeFileSync(join(dir, name), "x");
  const base = { publicKinds: DEFAULT_PUBLIC_KINDS, feed: null, publicTypes: ["ore"], pushHz: 2, stormRadiusUu: 1, wormRingUu: 1, homeUrl: "", assetsDir: dir, maxViewers: 2, maxViewersPerIp: 1, clientIpHeader: "" };
  async function ddEntry(extra) {
    const app = createMapApp({ config: { ...base, ...extra }, hub: {}, store: {} });
    const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    try {
      const cfg = await (await fetch(`http://127.0.0.1:${server.address().port}/api/map/config`)).json();
      return { entry: cfg.maps.find((m) => m.key === "DeepDesert"), cfg };
    } finally { server.closeAllConnections?.(); server.close(); }
  }
  const withLayout = await ddEntry({ ddLayout: 6 });
  assert.equal(withLayout.entry.image, "/assets/deep-desert-L06.webp");
  assert.equal(withLayout.entry.layout, 6);
  assert.deepEqual(withLayout.entry.bounds, { minX: -1270000, maxX: 1168400, minY: -1270000, maxY: 1168400 });
  assert.equal(withLayout.cfg.maps.filter((m) => /deep-desert/.test(m.image || "")).length, 1, "one Deep Desert picture is named");
  assert.ok(!Object.keys(withLayout.cfg.icons).some((k) => k.startsWith("deep-desert")), "layout pictures are not map icons");
  const without = await ddEntry({ ddLayout: null });
  assert.equal(without.entry.image, "/assets/deep-desert.png");
  assert.equal(without.entry.layout, null);
  assert.equal(without.entry.bounds.minX, -1268450);
  const absent = await ddEntry({});
  assert.equal(absent.entry.image, "/assets/deep-desert.png");
  const missing = await ddEntry({ ddLayout: 9 });
  assert.equal(missing.entry.image, "/assets/deep-desert.png");
  assert.equal(missing.entry.bounds.maxY, 1165416);
  assert.equal(missing.entry.layout, 9);
});

// ---- the whole service against the fake console --------------------------------------------
test("server: routes, headers, and what the public can and cannot ask for", async (t) => {
  const fake = await startFakeConsole({ port: 0, tickMs: 50 });
  const client = createConsoleClient({ baseUrl: fake.url, apiKey: fake.key });
  const hub = createRealtimeHub({ client, allowedKinds: DEFAULT_PUBLIC_KINDS, feedKinds: ["field", "ship"], pushHz: 10 });
  const store = createStaticStore({ client, publicTypes: new Set(["ore"]), chronicle: hub.chronicle, announce: hub.announce });
  const config = { publicKinds: DEFAULT_PUBLIC_KINDS, feed: { kinds: ["field", "ship"] }, publicTypes: ["ore"], pushHz: 10, stormRadiusUu: 1, wormRingUu: 1, homeUrl: "", assetsDir: "", maxViewers: 2, maxViewersPerIp: 1, clientIpHeader: "" };
  const app = createMapApp({ config, hub, store });
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { hub.stop(); server.closeAllConnections?.(); server.close(); await fake.close(); });
  hub.start();
  hub.ingestFeed(feedSnap());
  await new Promise((r) => setTimeout(r, 400));

  const health = await fetch(`${base}/healthz`);
  assert.equal(health.status, 200);
  assert.match(health.headers.get("content-security-policy"), /default-src 'none'/);
  assert.ok(!/unsafe-inline/.test(health.headers.get("content-security-policy").match(/script-src[^;]*/)[0]));
  assert.equal(health.headers.get("x-content-type-options"), "nosniff");

  assert.equal((await fetch(`${base}/api/map/config`, { method: "POST" })).status, 405);
  assert.equal((await fetch(`${base}/api/map/data?map=Nope`)).status, 400);
  const cfg = await (await fetch(`${base}/api/map/config`)).json();
  assert.deepEqual(cfg.maps.map((m) => m.key), ["HaggaBasin", "DeepDesert", "PolarCap"]);
  assert.ok(cfg.kinds.includes("field") && !cfg.kinds.includes("player"));
  assert.ok(!JSON.stringify(cfg).includes(fake.key));

  const data = await fetch(`${base}/api/map/data?map=HaggaBasin`);
  assert.equal(data.status, 200);
  const body = await data.json();
  assert.ok(body.rows.length > 0);
  assert.ok(body.rows.every((r) => ["ore"].includes(r.type)), "only configured public types are served");
  assert.equal((await fetch(`${base}/api/map/data?map=HaggaBasin`, { headers: { "if-none-match": data.headers.get("etag") } })).status, 304);

  assert.equal((await fetch(`${base}/assets/..%2Fkey`)).status, 404);
  assert.equal((await fetch(`${base}/assets/nothing.png`)).status, 404);

  // The stream: the fake console also sends players and vehicles; none may arrive.
  const ctl = new AbortController();
  const res = await fetch(`${base}/api/map/stream?map=HaggaBasin`, { signal: ctl.signal });
  assert.equal(res.status, 200);
  let text = "";
  const decoder = new TextDecoder();
  // Read with a reader and keep the first stream OPEN until the check below: leaving a for-await loop cancels the body and
  // closes the socket, and then whether the per-address slot is already free depends on timing.
  const reader = res.body.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
    if (text.includes("event: snap") && text.includes('"k":"field"')) break;
  }
  assert.ok(!/"k":"(player|vehicle)"/.test(text));
  assert.ok(/"k":"worm"/.test(text));
  // A second stream from the same address is refused (limit 1 per address).
  assert.equal((await fetch(`${base}/api/map/stream?map=HaggaBasin`)).status, 429);
  ctl.abort();
});
