import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

import { createRealtimeHub } from "../src/map/realtimeHub.js";
import { createConsoleClient } from "../src/map/consoleClient.js";
import { createConsoleClient } from "../src/map/consoleClient.js";
import { createFeedSource } from "../src/map/feedSource.js";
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
// A feed `worm` event payload, exactly as the contract has it.
const breach = (over = {}) => ({ id: "1042", state: "breaching", x: -310000, y: 215000, at: sec - 2, ...over });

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
  assert.deepEqual([...BREACH_KEYS].sort(), ["at", "id", "state", "x", "y"]);
  assert.deepEqual([...BREACH_STATES], ["breaching", "breached", "gone"]);
  assert.deepEqual(validateBreach(breach()), { id: "1042", state: "breaching", x: -310000, y: 215000, at: sec - 2 });
  for (const state of BREACH_STATES) assert.ok(validateBreach(breach({ state })), state);
});

test("breach validator: an extra key rejects the whole event, whatever it is called", () => {
  for (const extra of ["target", "lure", "vehicle", "chase", "state2", "enraged", "z", "eta", "yield", "giant", "note", "e", "f", "c", "i", "st", "k", "map"]) {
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
  for (const bad of [NaN, Infinity, "5", null, undefined, 2e7, 1.5]) {
    assert.equal(validateBreach(breach({ x: bad })), null, `x ${bad}`);
    assert.equal(validateBreach(breach({ y: bad })), null, `y ${bad}`);
  }
  for (const id of ["", "1".repeat(21), "has space", "a/b", "<b>", "12a", "-1", "1.5", 7, null, "1\n"]) assert.equal(validateBreach(breach({ id })), null, JSON.stringify(id));
  for (const at of [0, -1, 1.5, "1796618507", NaN, 9e9, null]) assert.equal(validateBreach(breach({ at })), null, `at ${at}`);
  for (const junk of [null, undefined, 3, "x", [], [breach()]]) assert.equal(validateBreach(junk), null);
});

test("breach validator: an inherited key is never copied", () => {
  const sneaky = Object.create({ target: "x" });
  Object.assign(sneaky, breach());
  assert.deepEqual(Object.keys(validateBreach(sneaky)).sort(), ["at", "id", "state", "x", "y"]);
});

test("config: worm is a feed kind with exactly the three lifecycle states", () => {
  assert.ok(FEED_KINDS.includes("worm"));
  assert.deepEqual([...FEED_STATES.worm], ["breaching", "breached", "gone"]);
});

// ---- the hub -----------------------------------------------------------------------------------
test("hub: a breach event comes through clean, under its own kind, on the Deep Desert, with the contract's time", () => {
  const { hub, lastSnap } = hubWith();
  hub.ingestBreach(breach());
  hub.ingestBreach(breach({ id: "7", state: "breached", x: 5, y: 6, at: sec - 30 }));
  hub.tick();
  const snap = lastSnap();
  assert.deepEqual(snap.objects.map((o) => o.i).sort(), ["w:1042", "w:7"]);
  assert.deepEqual(snap.objects.find((o) => o.i === "w:1042"), { i: "w:1042", k: "breach", c: "", x: -310000, y: 215000, z: 0, st: "breaching", e: (sec - 2) * 1000, f: -1 });
  assert.equal(snap.objects.find((o) => o.i === "w:7").st, "breached");
});

test("hub: a breach only moves forward, and breached and gone at the same stamp both land", () => {
  const { hub, lastSnap } = hubWith();
  hub.ingestBreach(breach({ state: "breached", at: sec - 1 }));
  hub.ingestBreach(breach({ state: "breaching", at: sec - 5 }));
  hub.tick();
  assert.equal(lastSnap().objects[0].st, "breached", "an old state does not undo a newer one");
  hub.ingestBreach(breach({ state: "gone", at: sec - 1 }));
  hub.tick();
  assert.equal(lastSnap().objects[0].st, "gone");
  hub.ingestBreach(breach({ state: "breached", at: sec - 1 }));
  hub.tick();
  assert.equal(lastSnap().objects[0].st, "gone", "gone is terminal");
});

test("hub: events with extra keys, unknown states, bad numbers or stale times are dropped, and counted without their content", () => {
  const { hub, logs, lastSnap } = hubWith();
  hub.ingestBreach(breach({ id: "1" }));
  hub.ingestBreach({ ...breach({ id: "2" }), target: "someone" });
  hub.ingestBreach({ ...breach({ id: "3" }), lure: true });
  hub.ingestBreach(breach({ id: "4", state: "Enraged" }));
  hub.ingestBreach({ k: "worm", map: "DeepDesert", ...breach({ id: "5" }) });
  hub.ingestBreach(breach({ id: "6", at: sec - 600 }));
  hub.ingestBreach(breach({ id: "8", at: sec + 3600 }));
  hub.tick();
  assert.deepEqual(lastSnap().objects.map((o) => o.i), ["w:1"]);
  assert.equal(logs.length, 1, "logged once a minute at most");
  assert.equal(logs[0][0], "map.feed.rejected");
  assert.ok(!JSON.stringify(logs).match(/someone|Enraged|lure/i), "the log never carries what was rejected");
});

test("hub: with worm off in the operator's list nothing is held, and the Console's own worms stay separate", () => {
  const off = hubWith({ feedKinds: ["field", "ship"] });
  off.hub.ingestBreach(breach());
  assert.equal(off.hub.status().objects, 0);
  const { hub, lastSnap } = hubWith();
  hub.ingest({ event: "snap", data: JSON.stringify({ sources: [{ map: "DeepDesert_1", partition: 0, ready: true, n: 1 }], objects: [{ s: 0, i: 1, k: "worm", c: "SandwormArrakis", x: 1, y: 2, z: 0 }] }) });
  hub.ingestBreach(breach());
  hub.tick();
  assert.deepEqual(lastSnap().objects.map((o) => o.k).sort(), ["breach", "worm"]);
});

test("hub: gone keeps the clock of the state before it, so the mound it left is drawn for its full time", () => {
  const { hub, lastSnap } = hubWith();
  hub.ingestBreach(breach({ state: "breaching", at: sec - 20 }));
  hub.ingestBreach(breach({ state: "breached", at: sec - 6 }));
  hub.ingestBreach(breach({ state: "gone", at: sec - 5 }));
  hub.tick();
  const [o] = lastSnap().objects;
  assert.equal(o.st, "gone", "named Gone as soon as it arrives");
  assert.equal(o.e, (sec - 6) * 1000, "the mound clock is when it settled, not when gone arrived");
  hub.ingestBreach(breach({ id: "2000", state: "breaching", at: sec - 9 }));
  hub.ingestBreach(breach({ id: "2000", state: "gone", at: sec - 2 }));
  hub.tick();
  assert.equal(lastSnap().objects.find((x) => x.i === "w:2000").e, (sec - 9) * 1000, "never reported breached: the clock is when it began");
  hub.ingestBreach(breach({ id: "2000", state: "gone", at: sec - 1 }));
  hub.tick();
  assert.equal(lastSnap().objects.find((x) => x.i === "w:2000").e, (sec - 9) * 1000, "a repeated gone does not restart it");
});

test("hub: a feed snapshot leaves open breaches alone, a breach times out, and a paused feed drops them all", () => {
  const { hub, lastSnap, advance } = hubWith({ feedKinds: ["field", "ship", "worm"] });
  hub.ingestBreach(breach());
  hub.ingestFeed({ objects: [] });
  hub.tick();
  assert.equal(lastSnap().objects.length, 1, "snapshots carry fields and ships, not breaches");
  advance(200_000);
  hub.tick();
  hub.tick();
  assert.equal(lastSnap().objects.length, 0, "a breach never reported gone is dropped after three minutes");
  hub.ingestBreach(breach({ at: sec + 200 - 1 }));
  assert.equal(hub.status().objects, 1);
  hub.setFeedConnected(false, "network");
  assert.equal(hub.status().objects, 0);
});

test("hub: no forbidden word reaches a browser, whatever the feed sends", () => {
  const { hub, sent } = hubWith();
  hub.ingestBreach(breach());
  hub.ingestBreach({ ...breach({ id: "11" }), target: "vehicle-9", lure: "thumper", chase: true, state_detail: "Enraged", yield: 0.5, giant: true });
  hub.ingestBreach(breach({ id: "12", state: "Enraged chasing vehicle" }));
  hub.ingestBreach({ ...breach({ id: "13" }), target: "a player" });
  hub.tick();
  hub.ingestBreach(breach({ state: "breached" }));
  hub.tick();
  const text = JSON.stringify(sent).toLowerCase();
  for (const word of FORBIDDEN) assert.ok(!text.includes(word), `"${word}" reached the browser`);
  assert.ok(text.includes("breach"));
});

test("feed source: a worm event on the stream reaches the hub, a bad one is skipped, snapshots still work", async () => {
  const { hub } = hubWith({ feedKinds: ["field", "ship", "worm"] });
  const frame = (event, data) => Buffer.from(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const client = { openStream: async () => ({ body: (async function* body() {
    yield frame("worm", breach());
    yield frame("worm", { ...breach({ id: "9" }), target: "x" });
    yield Buffer.from("event: worm\ndata: not json\n\n");
    yield frame("snap", { objects: [{ i: "a", k: "ship", map: "DeepDesert", c: "smallshipwreck", x: 1, y: 1, st: "landed" }] });
    await new Promise(() => {});
  })() }) };
  const source = createFeedSource({ client, hub, now: () => NOW, timers: { setInterval: () => 0, clearInterval() {}, setTimeout() {} } });
  source.start();
  for (let i = 0; i < 50 && hub.status().objects < 2; i += 1) await new Promise((r) => setImmediate(r));
  source.stop();
  assert.equal(hub.status().objects, 2, "one breach and one ship");
});

test("hub: breaches are recorded for replay with their state, and only breaches carry one", () => {
  const history = createHistory({ minutes: 1 });
  history.record("DeepDesert", [{ i: "w:b1", k: "breach", x: 10.4, y: 20.6, st: "breached" }, { i: 5, k: "worm", x: 1, y: 2 }, { i: 6, k: "npc", x: 1, y: 2 }], 1000);
  assert.deepEqual(history.since("DeepDesert", 0)[0].o, [["w:b1", "breach", 10, 21, "breached"], [5, "worm", 1, 2]]);
});

// ---- the Chronicle: rate limit and grouping -------------------------------------------------
const MAP = MAPS.DeepDesert;
const bo = (id, st, x = -2700, y = -238500) => ({ i: `w:${id}`, k: "breach", c: "", x, y, z: 0, st, e: 0, f: -1 });
// the hub calls this once per event
const see = (c, map, t, list, live = true) => list.flatMap((o) => c.observeBreach(map, o, t, live));

test("chronicle: a breach is told as breaching, then has breached, in its sector, and gone stays silent", () => {
  const c = createChronicle();
  const a = see(c, MAP, 2, [bo("a", "breaching")]);
  assert.deepEqual(a.map((e) => e.type), ["worm-breaching"]);
  assert.match(a[0].text, /^A worm is breaching in sector [A-I][1-9].$/);
  assert.equal(a[0].x, -2700);
  const b = see(c, MAP, 3, [bo("a", "breached")]);
  assert.deepEqual(b.map((e) => e.type), ["worm-breached"]);
  assert.match(b[0].text, /^A worm has breached in sector [A-I][1-9].$/);
  assert.deepEqual(see(c, MAP, 4, [bo("a", "gone")]), []);
  assert.equal(c.recent(50).length, 2);
});

test("chronicle: breaches that were already open when the stream joined are learned, not told", () => {
  const c = createChronicle();
  assert.deepEqual(see(c, MAP, 1, [bo("a", "breaching")], false), []);
  assert.deepEqual(see(c, MAP, 3, [bo("a", "breached")]), [], "never told, so not told as breached");
  assert.deepEqual(see(c, MAP, 4, [bo("a", "breaching")]), [], "and not new afterwards");
});

test("chronicle: a burst is rate limited to three own lines a minute, and the rest fold into one digest", () => {
  const c = createChronicle();
  const burst = ["a", "b", "c", "d", "e", "f", "g", "h"].map((id) => bo(id, "breaching"));
  const lines = see(c, MAP, 1000, burst);
  assert.deepEqual(lines.map((e) => e.type), ["worm-breaching", "worm-breaching", "worm-breaching", "worm-breaches"]);
  assert.equal(lines.at(-1).text, "4 worm breaches in the last hour.", "the digest is sent as soon as the first one is folded, with the count so far");
  assert.equal(lines.at(-1).x, 0);
  assert.deepEqual(see(c, MAP, 5000, [bo("i", "breaching"), bo("j", "breaching")]), [], "no second digest within five minutes");
  const later = see(c, MAP, 1000 + 5 * 60_000, [bo("k", "breaching")]);
  assert.deepEqual(later.map((e) => e.type), ["worm-breaching", "worm-breaches"], "a quiet minute earns a breach its own line again, and the folded ones are summed up once");
  assert.equal(later[1].text, "11 worm breaches in the last hour.", "with the current hour's count");
  assert.equal(c.recent(200).length, 6);
});

test("chronicle: a day of about 135 breach moments, with bursts, costs fewer than two lines a breach", () => {
  const c = createChronicle();
  let t = 0;
  let own = 0;
  let total = 0;
  for (let n = 0; n < 135; n += 1) {
    t += 10 * 60_000 + (n % 7) * 1000; // about one every ten minutes
    const ids = n % 20 === 0 ? [0, 1, 2, 3, 4, 5].map((k) => `${n}-${k}`) : [`${n}`]; // a burst now and then: six at once
    total += ids.length;
    own += see(c, MAP, t, ids.map((id) => bo(id, "breaching"))).length;
    own += see(c, MAP, t + 22_000, ids.map((id) => bo(id, "breached"))).length;
    own += see(c, MAP, t + 70_000, ids.map((id) => bo(id, "gone"))).length;
  }
  assert.ok(own < total * 2, `${own} lines for ${total} breaches`);
  assert.ok(c.recent(200).some((e) => /in the last hour/.test(e.text)), "the bursts were folded into digests");
  assert.ok(c.recent(200).every((e) => e.type.startsWith("worm-")));
});

test("chronicle: the same id is not told twice, and a map's chronicle is its own", () => {
  const c = createChronicle();
  assert.equal(see(c, MAP, 1, [bo("a", "breaching")]).length, 1);
  assert.deepEqual(see(c, MAP, 3, [bo("a", "breaching")]), []);
  assert.equal(see(c, MAPS.HaggaBasin, 5, [bo("z", "breaching", 0, 0)]).length, 1);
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
  // gone does not clear the mark: the mound it left is drawn exactly like a has-breached one, for the same 45 s
  assert.equal(T.moundMs + T.scarFadeMs, 45_000);
  for (const age of [0, 1000, T.moundMs - 1, T.moundMs + 1000, T.moundMs + T.scarFadeMs / 2, T.moundMs + T.scarFadeMs - 1]) assert.deepEqual(breachLook("gone", age), breachLook("breached", age), `gone at ${age}`);
  assert.equal(breachLook("gone", 0).phase, "mound");
  assert.equal(breachLook("gone", 0).alpha, 1);
  assert.equal(breachLook("gone", T.moundMs - 1).alpha, 1, "the mound holds at full strength");
  assert.ok(breachLook("gone", T.moundMs + 1000).alpha < 1);
  assert.equal(breachLook("gone", T.moundMs + T.scarFadeMs).phase, "none");
  for (const state of ["breaching", "breached", "gone", "anything"]) assert.equal(breachLook(state, 10 * 60_000).phase, "none", `${state} times out`);
  assert.equal(breachLook("breaching", NaN).phase, "churn");
  assert.equal(breachLook("breaching", -5000).phase, "churn", "a clock a little behind never makes it vanish");
});

test("lifecycle: a breach that never reports gone is timed out on the page, after about 90 s", () => {
  const T = BREACH_TIMING;
  const total = T.churnMs + T.moundMs + T.scarFadeMs;
  assert.equal(total, 90_000);
  assert.ok(total < 180_000, "well inside the hub's own limit on a breach's age");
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
test("fake feed: stages every breach state with invented data, and every payload passes the validator", () => {
  const seen = new Set();
  for (let at = NOW; at < NOW + 240_000; at += 1000) for (const o of breachSnap(at)) { seen.add(o.state); assert.ok(validateBreach(o), JSON.stringify(o)); }
  assert.deepEqual([...seen].sort(), ["breached", "breaching", "gone"]);
  assert.ok(!feedSnap(NOW).objects.some((o) => o.k === "worm"), "breaches go out as worm events, not in the snapshot");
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

test("fake console: runs as a script from a real path (the main check uses pathToFileURL, which also matches on Windows)", async () => {
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, [new URL("../scripts/map-fake-console.js", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"), "--port", "0"], { stdio: ["ignore", "pipe", "inherit"] });
  try {
    const line = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("the fake console did not start")), 8000);
      child.stdout.once("data", (d) => { clearTimeout(timer); resolve(String(d)); });
      child.once("exit", () => { clearTimeout(timer); reject(new Error("the fake console exited without serving")); });
    });
    assert.match(line, /^fake console on http:\/\/127\.0\.0\.1:\d+/);
  } finally {
    child.kill();
  }
});

// ---- a feed that only sends breaches (no snap events) ------------------------------------------
const wormOnlyHub = () => hubWith({ feedKinds: ["worm"] });
const settle = async (until) => { for (let i = 0; i < 50 && !until(); i += 1) await new Promise((r) => setImmediate(r)); };
const idleTimers = { setInterval: () => 0, clearInterval() {}, setTimeout() {} };
// A stream body that yields the given chunks, then either ends or stays open until the signal aborts.
const bodyOf = (chunks, { hold = true, signal } = {}) => (async function* body() {
  for (const c of chunks) yield Buffer.from(c);
  if (hold) await new Promise((resolve) => { if (signal?.aborted) resolve(); else signal?.addEventListener("abort", resolve); });
})();
const wormFrame = (over) => `event: worm\ndata: ${JSON.stringify(breach(over))}\n\n`;

test("feed source: a stream of only ping comments and a worm event is connected and delivers the breach", async () => {
  const { hub, sent } = wormOnlyHub();
  assert.equal(hub.status().feed.connected, false);
  const client = { openStream: async (_path, { signal }) => ({ body: bodyOf([": hello, worm-only\n\n", ": ping\n\n", wormFrame()], { signal }) }) };
  const source = createFeedSource({ client, hub, now: () => NOW, timers: idleTimers });
  source.start();
  await settle(() => hub.status().objects === 1);
  assert.equal(hub.status().feed.connected, true);
  assert.equal(hub.status().feed.reason, "ok");
  assert.equal(hub.status().objects, 1, "the breach arrived");
  assert.equal(sent.filter(([e]) => e === "status").at(-1)[1].feed.connected, true, "viewers are told");
  source.stop();
});

test("feed source: an open stream with no data yet is connected but shows nothing as live", async () => {
  const { hub, sent } = wormOnlyHub();
  const client = { openStream: async (_path, { signal }) => ({ body: bodyOf([": hello, worm-only\n\n"], { signal }) }) };
  const source = createFeedSource({ client, hub, now: () => NOW, timers: idleTimers });
  source.start();
  await settle(() => hub.status().feed.connected);
  assert.equal(hub.status().feed.connected, true);
  assert.equal(hub.status().feed.lastEventAt, 0, "no feed data has been seen");
  assert.equal(hub.status().objects, 0);
  assert.equal(hub.status().connected, false, "the Console's own state is untouched");
  assert.equal(sent.filter(([e]) => e === "status").at(-1)[1].objects, 0);
  source.stop();
});

test("feed source: the 45 s watchdog is satisfied by ping comments and trips on silence", async () => {
  let clock = NOW;
  let tick = () => {};
  let sendPing = () => {};
  const timers = { setInterval: (fn) => { tick = fn; return 1; }, clearInterval() {}, setTimeout() {} };
  const { hub } = wormOnlyHub();
  const client = { openStream: async (_path, { signal }) => ({ body: (async function* body() {
    yield Buffer.from(": hello, worm-only

");
    await new Promise((resolve) => { sendPing = resolve; });
    yield Buffer.from(": ping

"); // a comment only, no event
    await new Promise((resolve) => signal.addEventListener("abort", resolve));
  })() }) };
  const source = createFeedSource({ client, hub, now: () => clock, timers });
  source.start();
  await settle(() => hub.status().feed.connected);
  clock += 40_000;
  sendPing();
  await new Promise((r) => setImmediate(r));
  clock += 40_000; // 80 s after the start, 40 s after the ping
  tick();
  await new Promise((r) => setImmediate(r));
  assert.equal(hub.status().feed.connected, true, "a ping 40 s ago keeps the stream up");
  clock += 10_000; // 50 s of silence
  tick();
  await settle(() => !hub.status().feed.connected);
  assert.equal(hub.status().feed.connected, false, "silence past 45 s drops the stream");
  source.stop();
});

test("feed source: a stream that closes sets connected false and drops the breaches", async () => {
  const { hub } = wormOnlyHub();
  const client = { openStream: async () => ({ body: bodyOf([": ping\n\n", wormFrame()], { hold: false }) }) };
  const source = createFeedSource({ client, hub, now: () => NOW, timers: idleTimers });
  source.start();
  await settle(() => hub.status().feed.connected === false && hub.status().feed.reason === "network");
  assert.equal(hub.status().feed.connected, false);
  assert.equal(hub.status().objects, 0, "the breach left with the link");
  source.stop();
});

test("feed source: a 503 on open does not set connected", async () => {
  const { hub } = wormOnlyHub();
  const seen = [];
  const hubSpy = { ...hub, setFeedConnected: (next, why) => { seen.push(next); hub.setFeedConnected(next, why); } };
  const client = createConsoleClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k".repeat(24), fetchImpl: async () => new Response("unhealthy", { status: 503 }) });
  const source = createFeedSource({ client, hub: hubSpy, now: () => NOW, timers: idleTimers });
  source.start();
  await settle(() => seen.length > 0);
  source.stop();
  assert.deepEqual(seen, [false], "never connected");
  assert.equal(hub.status().feed.connected, false);
  assert.equal(hub.status().feed.reason, "agent-down");
});
