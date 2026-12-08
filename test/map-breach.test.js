import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

import { createRealtimeHub } from "../src/map/realtimeHub.js";
import { createChronicle } from "../src/map/chronicle.js";
import { createHistory } from "../src/map/history.js";
import { MAPS } from "../src/map/catalog.js";
import { DEFAULT_PUBLIC_KINDS, FEED_KINDS, FEED_STATES } from "../src/map/config.js";
import { BREACH_KEYS, BREACH_STATES, BREACH_TIMING, breachLook, breachLabel, breachLine, breachDigestLine, validateBreach } from "../src/map/web/js/breach.js";
import { classifyLive } from "../src/map/web/js/names.js";
import { breachSnap, feedSnap } from "../scripts/map-fake-console.js";

// Words that must never reach a visitor: why a worm acts, whom or what it is after, when it arrives, or how big it is.
const FORBIDDEN = ["target", "lure", "vehicle", "chase", "chasing", "enrage", "giant", "arrive", "arrives", "predict", "hunt", "yield", "player", "thumper", "attack"];

const NOW = 1_796_618_507_000; // ms; an invented clock
const sec = NOW / 1000;
const breach = (over = {}) => ({ k: "worm", map: "DeepDesert", id: "b1", state: "breaching", x: -310000, y: 215000, at: sec - 2, ...over });

function hubWith(opts = {}) {
  let t = NOW;
  const logs = [];
  const hub = createRealtimeHub({
    client: {}, allowedKinds: DEFAULT_PUBLIC_KINDS, feedKinds: ["worm"], now: () => t, log: (...a) => logs.push(a),
    timers: { setInterval: () => 0, clearInterval() {}, setTimeout() {}, clearTimeout() {} }, ...opts
  });
  const sent = [];
  hub.subscribe({ map: "DeepDesert", send: (event, payload) => sent.push([event, payload]) });
  const lastSnap = () => sent.filter(([e]) => e === "snap").at(-1)[1];
  return { hub, sent, logs, lastSnap, advance: (ms) => { t += ms; } };
}

// ---- the validator ---------------------------------------------------------------------------
test("breach validator: accepts exactly the contract's key set and nothing else", () => {
  assert.deepEqual([...BREACH_KEYS].sort(), ["at", "id", "k", "map", "state", "x", "y"]);
  assert.deepEqual([...BREACH_STATES], ["breaching", "breached", "gone"]);
  assert.deepEqual(validateBreach(breach()), { id: "b1", state: "breaching", map: "DeepDesert", x: -310000, y: 215000, at: sec - 2 });
  for (const state of BREACH_STATES) assert.ok(validateBreach(breach({ state })), state);
});

test("breach validator: an extra key rejects the whole object, whatever it is called", () => {
  for (const extra of ["target", "lure", "vehicle", "chase", "state2", "enraged", "z", "eta", "yield", "giant", "note", "e", "f", "c", "i", "st"]) {
    assert.equal(validateBreach({ ...breach(), [extra]: 1 }), null, `extra key ${extra}`);
    assert.equal(validateBreach({ ...breach(), [extra]: "x" }), null, `extra key ${extra} (text)`);
  }
});

test("breach validator: a missing key, an unknown state or a bad value rejects it", () => {
  for (const key of BREACH_KEYS) {
    const o = breach();
    delete o[key];
    assert.equal(validateBreach(o), null, `without ${key}`);
  }
  for (const state of ["Enraged", "enraged", "chasing", "targeting", "arriving", "BREACHING", "", null, 7, undefined, ["breaching"]]) assert.equal(validateBreach(breach({ state })), null, String(state));
  for (const bad of [NaN, Infinity, "5", null, undefined, 2e7]) {
    assert.equal(validateBreach(breach({ x: bad })), null, `x ${bad}`);
    assert.equal(validateBreach(breach({ y: bad })), null, `y ${bad}`);
  }
  for (const id of ["", "x".repeat(65), "has space", "a/b", "<b>", 7, null, "id\n"]) assert.equal(validateBreach(breach({ id })), null, JSON.stringify(id));
  for (const at of [0, -1, 1.5, "1796618507", NaN, 9e9, null]) assert.equal(validateBreach(breach({ at })), null, `at ${at}`);
  for (const k of ["ship", "field", "breach", "Worm"]) assert.equal(validateBreach(breach({ k })), null, k);
  for (const junk of [null, undefined, 3, "x", [], [breach()]]) assert.equal(validateBreach(junk), null);
});

test("breach validator: a prototype or accessor trick does not smuggle a key in", () => {
  const sneaky = Object.create({ target: "x" });
  Object.assign(sneaky, breach());
  assert.ok(validateBreach(sneaky), "an inherited key is not an own key and is never copied");
  assert.deepEqual(Object.keys(validateBreach(sneaky)).sort(), ["at", "id", "map", "state", "x", "y"]);
});

test("config: worm is a feed kind with exactly the three lifecycle states", () => {
  assert.ok(FEED_KINDS.includes("worm"));
  assert.deepEqual([...FEED_STATES.worm], ["breaching", "breached", "gone"]);
});

// ---- the hub -----------------------------------------------------------------------------------
test("hub: breaches come through clean, under their own kind, with the contract's time", () => {
  const { hub, lastSnap } = hubWith();
  hub.ingestFeed({ objects: [breach(), breach({ id: "b2", state: "breached", x: 5, y: 6, at: sec - 30 })] });
  hub.tick();
  const snap = lastSnap();
  assert.deepEqual(snap.objects.map((o) => o.i).sort(), ["w:b1", "w:b2"]);
  const one = snap.objects.find((o) => o.i === "w:b1");
  assert.deepEqual(one, { i: "w:b1", k: "breach", c: "", x: -310000, y: 215000, z: 0, st: "breaching", e: (sec - 2) * 1000, f: -1 });
  assert.equal(snap.objects.find((o) => o.i === "w:b2").st, "breached");
});

test("hub: objects with extra keys, unknown states, bad places or stale times are dropped, and counted without their content", () => {
  const { hub, logs, lastSnap } = hubWith();
  hub.ingestFeed({ objects: [
    breach({ id: "ok" }),
    { ...breach({ id: "t" }), target: "someone" },
    { ...breach({ id: "l" }), lure: true },
    breach({ id: "e", state: "Enraged" }),
    breach({ id: "n", map: "Nowhere" }),
    breach({ id: "old", at: sec - 600 }),
    breach({ id: "future", at: sec + 3600 })
  ] });
  hub.tick();
  assert.deepEqual(lastSnap().objects.map((o) => o.i), ["w:ok"]);
  assert.equal(logs.length, 1);
  assert.equal(logs[0][0], "map.feed.rejected");
  assert.ok(!JSON.stringify(logs).match(/someone|Enraged|lure/i), "the log never carries what was rejected");
});

test("hub: with worm off in the operator's list nothing is held, and the Console's own worms stay separate", () => {
  const off = hubWith({ feedKinds: ["field", "ship"] });
  off.hub.ingestFeed({ objects: [breach()] });
  assert.equal(off.hub.status().objects, 0);
  const { hub, lastSnap } = hubWith();
  hub.ingest({ event: "snap", data: JSON.stringify({ sources: [{ map: "DeepDesert_1", partition: 0, ready: true, n: 1 }], objects: [{ s: 0, i: 1, k: "worm", c: "SandwormArrakis", x: 1, y: 2, z: 0 }] }) });
  hub.ingestFeed({ objects: [breach()] });
  hub.tick();
  assert.deepEqual(lastSnap().objects.map((o) => o.k).sort(), ["breach", "worm"]);
  hub.ingestFeed({ objects: [] });
  assert.deepEqual(hub.status().objects, 1, "a feed snapshot replaces the breaches and leaves the Console's worm");
});

test("hub: a breach no longer reported leaves the snapshot, and a paused feed drops them all", () => {
  const { hub, lastSnap } = hubWith();
  hub.ingestFeed({ objects: [breach()] });
  hub.tick();
  assert.equal(lastSnap().objects.length, 1);
  hub.ingestFeed({ objects: [] });
  hub.tick();
  assert.equal(lastSnap().objects.length, 0);
  hub.ingestFeed({ objects: [breach()] });
  hub.setFeedConnected(false, "network");
  assert.equal(hub.status().objects, 0);
});

test("hub: no forbidden word reaches a browser, whatever the feed sends", () => {
  const { hub, sent } = hubWith();
  hub.ingestFeed({ objects: [
    breach(),
    { ...breach({ id: "x1" }), target: "vehicle-9", lure: "thumper", chase: true, state_detail: "Enraged", yield: 0.5, giant: true },
    breach({ id: "x2", state: "Enraged chasing vehicle" }),
    { k: "worm", map: "DeepDesert", id: "x3", state: "breaching", x: 1, y: 1, at: sec, target: "a player" }
  ] });
  hub.tick();
  hub.ingestFeed({ objects: [breach({ state: "breached" })] });
  hub.tick();
  const text = JSON.stringify(sent).toLowerCase();
  for (const word of FORBIDDEN) assert.ok(!text.includes(word), `"${word}" reached the browser`);
  assert.ok(text.includes("breach"));
});

test("hub: breaches are recorded for replay with their state, and only breaches carry one", () => {
  const history = createHistory({ minutes: 1 });
  history.record("DeepDesert", [{ i: "w:b1", k: "breach", x: 10.4, y: 20.6, st: "breached" }, { i: 5, k: "worm", x: 1, y: 2 }, { i: 6, k: "npc", x: 1, y: 2 }], 1000);
  assert.deepEqual(history.since("DeepDesert", 0)[0].o, [["w:b1", "breach", 10, 21, "breached"], [5, "worm", 1, 2]]);
});

// ---- the Chronicle: rate limit and grouping -------------------------------------------------
const MAP = MAPS.DeepDesert;
const bo = (id, st, x = -2700, y = -238500) => ({ i: `w:${id}`, k: "breach", c: "", x, y, z: 0, st, e: 0, f: -1 });

test("chronicle: a breach is told as breaching, then has breached, in its sector, and gone stays silent", () => {
  const c = createChronicle();
  assert.deepEqual(c.observeFeed(MAP, [], 1), []);
  const a = c.observeFeed(MAP, [bo("a", "breaching")], 2);
  assert.deepEqual(a.map((e) => e.type), ["worm-breaching"]);
  assert.match(a[0].text, /^A worm is breaching in sector [A-I][1-9]\.$/);
  assert.equal(a[0].x, -2700);
  const b = c.observeFeed(MAP, [bo("a", "breached")], 3);
  assert.deepEqual(b.map((e) => e.type), ["worm-breached"]);
  assert.match(b[0].text, /^A worm has breached in sector [A-I][1-9]\.$/);
  assert.deepEqual(c.observeFeed(MAP, [bo("a", "gone")], 4), []);
  assert.deepEqual(c.observeFeed(MAP, [], 5), []);
  assert.equal(c.recent(50).length, 2);
});

test("chronicle: the first pass only learns what is already breaching, so a restart tells nothing", () => {
  const c = createChronicle();
  assert.deepEqual(c.observeFeed(MAP, [bo("a", "breaching")], 1), []);
  assert.deepEqual(c.observeFeed(MAP, [bo("a", "breaching")], 2), []);
  assert.deepEqual(c.observeFeed(MAP, [bo("a", "breached")], 3), [], "never told, so not told as breached");
});

test("chronicle: a burst is rate limited to three own lines a minute, and the rest fold into one digest", () => {
  const c = createChronicle();
  c.observeFeed(MAP, [], 0);
  const burst = ["a", "b", "c", "d", "e", "f", "g", "h"].map((id) => bo(id, "breaching"));
  const lines = c.observeFeed(MAP, burst, 1000);
  assert.deepEqual(lines.map((e) => e.type), ["worm-breaching", "worm-breaching", "worm-breaching", "worm-breaches"]);
  assert.equal(lines.at(-1).text, "8 worm breaches in the last hour.");
  assert.equal(lines.at(-1).x, 0);
  // more of them a moment later: still no spam, and no second digest within five minutes
  const more = c.observeFeed(MAP, [...burst, bo("i", "breaching"), bo("j", "breaching")], 5000);
  assert.deepEqual(more, []);
  // five minutes on, the folded ones are summed up once, with the current hour's count
  const later = c.observeFeed(MAP, [bo("i", "breached"), bo("j", "breached")], 1000 + 5 * 60_000);
  assert.deepEqual(later.map((e) => e.type), ["worm-breaches"]);
  assert.equal(later[0].text, "10 worm breaches in the last hour.");
  assert.equal(c.recent(200).length, 5, "three own lines and two digests, for ten breaches");
});

test("chronicle: a day of about 135 breach moments, with bursts, costs fewer than two lines a breach", () => {
  const c = createChronicle();
  c.observeFeed(MAP, [], 0);
  let t = 0;
  let own = 0;
  const open = [];
  for (let n = 0; n < 135; n += 1) {
    t += 10 * 60_000 + (n % 7) * 1000; // about one every ten minutes
    // a burst now and then: six at once
    const ids = n % 20 === 0 ? [0, 1, 2, 3, 4, 5].map((k) => `${n}-${k}`) : [`${n}`];
    open.push(...ids);
    own += c.observeFeed(MAP, ids.map((id) => bo(id, "breaching")), t).length;
    own += c.observeFeed(MAP, ids.map((id) => bo(id, "breached")), t + 22_000).length;
    own += c.observeFeed(MAP, ids.map((id) => bo(id, "gone")), t + 70_000).length;
    c.observeFeed(MAP, [], t + 76_000);
  }
  assert.ok(own < open.length * 2, `${own} lines for ${open.length} breaches`);
  assert.ok(c.recent(200).some((e) => /in the last hour/.test(e.text)), "the bursts were folded into digests");
  assert.ok(c.recent(200).every((e) => e.type.startsWith("worm-")));
});

test("chronicle: the same id is not told twice, and a map's chronicle is its own", () => {
  const c = createChronicle();
  c.observeFeed(MAP, [], 0);
  c.observeFeed(MAP, [bo("a", "breaching")], 1);
  c.observeFeed(MAP, [], 2); // blinks out
  assert.deepEqual(c.observeFeed(MAP, [bo("a", "breaching")], 3), []);
  const other = MAPS.HaggaBasin;
  c.observeFeed(other, [], 4);
  assert.equal(c.observeFeed(other, [bo("z", "breaching", 0, 0)], 5).length, 1);
  assert.equal(c.recent(10, { map: "HaggaBasin" }).length, 1);
});

test("chronicle: lifecycle wording is breaching, has breached and the digest, and nothing else", () => {
  const lines = [breachLine("breaching", "in sector F6"), breachLine("breached", "in sector F6"), breachDigestLine(1), breachDigestLine(12), ...Object.values({ a: breachLabel("breaching"), b: breachLabel("breached"), c: breachLabel("gone") })];
  assert.deepEqual(lines, ["A worm is breaching in sector F6.", "A worm has breached in sector F6.", "1 worm breach in the last hour.", "12 worm breaches in the last hour.", "Breaching", "Has breached", "Gone"]);
  for (const line of lines) for (const word of FORBIDDEN) assert.ok(!line.toLowerCase().includes(word), `${line} / ${word}`);
});

// ---- the lifecycle on the page ----------------------------------------------------------------------
test("lifecycle: breaching churns, has breached settles and fades, gone fades fast, and nothing lasts forever", () => {
  const T = BREACH_TIMING;
  assert.equal(breachLook("breaching", 0).phase, "churn");
  assert.equal(breachLook("breaching", T.churnMs - 1).phase, "churn");
  assert.equal(breachLook("breached", 0).phase, "mound");
  assert.equal(breachLook("breached", 0).alpha, 1);
  const half = breachLook("breached", T.moundMs + T.scarFadeMs / 2);
  assert.equal(half.phase, "mound");
  assert.ok(Math.abs(half.alpha - 0.5) < 1e-9, "the scar is half faded half way through its fade");
  assert.equal(breachLook("breached", T.moundMs + T.scarFadeMs).phase, "none");
  assert.equal(breachLook("gone", 0).alpha, 1);
  assert.ok(breachLook("gone", T.goneFadeMs / 2).alpha < 1);
  assert.equal(breachLook("gone", T.goneFadeMs).phase, "none");
  for (const state of ["breaching", "breached", "gone", "anything"]) assert.equal(breachLook(state, 10 * 60_000).phase, "none", `${state} times out`);
  assert.equal(breachLook("breaching", NaN).phase, "churn");
  assert.equal(breachLook("breaching", -5000).phase, "churn", "a clock a little behind never makes it vanish");
});

test("lifecycle: a breach that never reports gone is timed out on the page, after about 105 s", () => {
  const T = BREACH_TIMING;
  const total = T.churnMs + T.moundMs + T.scarFadeMs;
  assert.ok(total <= 120_000, `${total} ms`);
  assert.equal(breachLook("breaching", total - 1).phase, "mound");
  assert.equal(breachLook("breaching", total).phase, "none");
});

test("page: a breach is classed as its own live kind, titled plainly, and searchable", () => {
  const item = classifyLive({ i: "w:b1", k: "breach", c: "" });
  assert.equal(item.cat, "breach");
  assert.equal(item.title, "Worm breach");
  assert.ok(item.hay.includes("breach") && item.hay.includes("worm"));
});

// ---- the fake feed, and the page's own text -------------------------------------------------------
test("fake feed: stages every breach state with invented data, and every object passes the validator", () => {
  const seen = new Set();
  for (let at = NOW; at < NOW + 240_000; at += 1000) for (const o of breachSnap(at)) { seen.add(o.state); assert.ok(validateBreach(o), JSON.stringify(o)); }
  assert.deepEqual([...seen].sort(), ["breached", "breaching", "gone"]);
  assert.ok(feedSnap(NOW).objects.some((o) => o.k === "worm"));
});

test("page: no forbidden word appears in any text the page can show about a breach", () => {
  const dir = new URL("../src/map/web/", import.meta.url);
  const files = ["index.html", "map.css", ...readdirSync(new URL("js/", dir)).map((f) => `js/${f}`)];
  for (const file of files) {
    const lines = readFileSync(new URL(file, dir), "utf8").split("\n").filter((l) => /breach/i.test(l));
    for (const line of lines) {
      // code comments say what the page must NOT do, so only the text a visitor could read is checked: quoted strings and template text
      const strings = [...line.matchAll(/"([^"\\]|\\.)*"|`([^`\\]|\\.)*`/g)].map((m) => m[0].toLowerCase());
      for (const s of strings) for (const word of FORBIDDEN) assert.ok(!s.includes(word), `${file}: ${s} has "${word}"`);
    }
  }
  const dossier = readFileSync(new URL("js/panels.js", dir), "utf8");
  assert.ok(!/arrives?\s+(at|in)/i.test(dossier), "no arrival time is shown");
});
