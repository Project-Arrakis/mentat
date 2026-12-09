import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { createCamera } from "../src/map/web/js/camera.js";
import { SKINS } from "../src/map/web/js/render.js";
import { createStore } from "../src/map/web/js/store.js";
import { drawBreach } from "../src/map/web/js/breachDraw.js";
import { breachLook, BREACH_TIMING } from "../src/map/web/js/breach.js";

const web = (name) => readFileSync(new URL(`../src/map/web/${name}`, import.meta.url), "utf8");
const SQUARE = { minX: 0, maxX: 1000, minY: 0, maxY: 1000 };

function luminance(hex) {
  const n = Number.parseInt(hex.slice(1), 16);
  const lin = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}
function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

test("camera: a square map fits inside the free area and is centred in it", () => {
  const cam = createCamera();
  cam.setBounds(SQUARE);
  cam.resize(1440, 900, { l: 364, t: 64, r: 12, b: 74 });
  const [x0, y0] = cam.toScreen(0, 0);
  const [x1, y1] = cam.toScreen(1000, 1000);
  assert.ok(x0 >= 364 && x1 <= 1440 - 12, `map spans ${x0}..${x1} horizontally`);
  assert.ok(y0 >= 64 && y1 <= 900 - 74, `map spans ${y0}..${y1} vertically`);
  assert.ok(Math.abs((x0 + x1) / 2 - (364 + (1440 - 364 - 12) / 2)) < 1, "centred across the free width");
  assert.ok(Math.abs((y0 + y1) / 2 - (64 + (900 - 64 - 74) / 2)) < 1, "centred down the free height");
});

test("camera: on a phone the map fills the width", () => {
  const cam = createCamera();
  cam.setBounds(SQUARE);
  cam.resize(390, 844, { l: 6, t: 106, r: 6, b: 114 });
  const [x0] = cam.toScreen(0, 0);
  const [x1] = cam.toScreen(1000, 1000);
  assert.ok(x1 - x0 >= (390 - 12) * 0.95, `map is ${x1 - x0}px wide`);
  assert.ok(x0 >= 6 && x1 <= 384);
});

test("camera: a resize refits an untouched view, but never one the visitor moved", () => {
  const cam = createCamera();
  cam.setBounds(SQUARE);
  cam.resize(1440, 900, { l: 364, t: 64, r: 12, b: 74 });
  cam.resize(1920, 1080, { l: 364, t: 64, r: 12, b: 74 });
  const [x0] = cam.toScreen(0, 0);
  const [x1, y1] = cam.toScreen(1000, 1000);
  assert.ok(x1 - x0 > 800, "refitted to the larger window");
  assert.ok(y1 <= 1080 - 74);
  cam.panBy(40, 0);
  const cx = cam.cx;
  cam.resize(1440, 900, { l: 364, t: 64, r: 12, b: 74 });
  assert.equal(cam.cx, cx, "a moved view keeps its place");
});

test("camera: an untouched view refits above an open sheet, and a moved view does not jump", () => {
  const fitted = createCamera();
  fitted.setBounds(SQUARE);
  fitted.resize(390, 844, { l: 6, t: 106, r: 6, b: 114 });
  fitted.setSheet(300);
  const [, y1] = fitted.toScreen(1000, 1000);
  assert.ok(y1 <= 844 - 114 - 300 + 1, `the whole map sits above the sheet (bottom edge ${y1})`);
  fitted.setSheet(0);
  const [x0, , x1] = [...fitted.toScreen(0, 0), ...fitted.toScreen(1000, 1000)];
  assert.ok(x1 - x0 >= 360, "closing the sheet fits the map to the width again");

  const cam = createCamera();
  cam.setBounds(SQUARE);
  cam.resize(390, 844, { l: 6, t: 106, r: 6, b: 114 });
  cam.zoomAt(2, 195, 400);
  const before = cam.toScreen(500, 500);
  const oy = cam.oy;
  cam.setSheet(300);
  const after = cam.toScreen(500, 500);
  assert.ok(Math.abs(before[0] - after[0]) < 0.001 && Math.abs(before[1] - after[1]) < 0.001, "map did not jump");
  assert.ok(cam.oy < oy, "the centre rose above the sheet");
  cam.setSheet(0);
  assert.ok(Math.abs(cam.oy - oy) < 0.001);
});

test("camera: screen and world round-trip", () => {
  const cam = createCamera();
  cam.setBounds(SQUARE);
  cam.resize(1000, 700, { l: 300, t: 50, r: 10, b: 60 });
  cam.zoomAt(2, 600, 300);
  const [sx, sy] = cam.toScreen(321, 654);
  const [wx, wy] = cam.toWorld(sx, sy);
  assert.ok(Math.abs(wx - 321) < 1e-6 && Math.abs(wy - 654) < 1e-6);
});

test("skins: sector label chips meet 4.5:1 contrast in both instruments", () => {
  for (const [name, S] of Object.entries(SKINS)) {
    const ratio = contrast(S.chipInk, S.chipBg);
    assert.ok(ratio >= 4.5, `${name}: chip ink on chip background is ${ratio.toFixed(2)}:1`);
  }
});

test("page: nothing is set below 12px, in the stylesheet or on the canvas", () => {
  const css = web("map.css");
  for (const m of css.matchAll(/font-size:\s*([\d.]+)px/g)) assert.ok(Number(m[1]) >= 12, `map.css has font-size ${m[1]}px`);
  for (const file of ["render.js", "main.js", "breachDraw.js"]) {
    for (const line of web(`js/${file}`).split("\n").filter((l) => l.includes("font"))) {
      for (const m of line.matchAll(/(\d+(?:\.\d+)?)px/g)) assert.ok(Number(m[1]) >= 12, `${file}: ${line.trim()}`);
    }
  }
});

test("page: the strict CSP still holds (no inline script, no style attribute, no external resource)", () => {
  const html = web("index.html");
  assert.ok(!/<script(?![^>]*\ssrc=)/i.test(html), "inline script");
  assert.ok(!/\sstyle\s*=/i.test(html), "style attribute");
  assert.ok(!/(?:src|href)\s*=\s*"https?:/i.test(html), "external resource");
  for (const file of ["main.js", "panels.js", "render.js", "camera.js", "store.js", "breach.js", "breachDraw.js", "names.js"]) {
    const src = web(`js/${file}`);
    assert.ok(!/setAttribute\(\s*["']style["']/.test(src), `${file} sets a style attribute`);
    assert.ok(!/cssText/.test(src), `${file} writes cssText`);
  }
});

test("page: every id the scripts look up exists in the page", () => {
  const html = web("index.html");
  const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  for (const file of ["main.js", "panels.js"]) {
    for (const m of web(`js/${file}`).matchAll(/\$\("([^"]+)"\)/g)) {
      const id = m[1];
      // ids built by the scripts themselves
      if (id === "wind" || id.startsWith("tab-")) continue;
      assert.ok(ids.has(id), `${file} uses #${id}, which index.html does not have`);
    }
  }
});

test("page: the phone has a peek sheet with a handle, a close button and 44px targets", () => {
  const html = web("index.html");
  const css = web("map.css");
  assert.match(html, /id="atlas-handle"/);
  assert.match(html, /data-close="atlas"/);
  assert.match(html, /data-close="chron"/);
  assert.match(css, /--tap: 44px/);
  assert.match(css, /\.atlas \{ height: 36vh/);
});

// ---- worm breaches on the page ----------------------------------------------------------------------
const NOW = 1_796_618_507_000; // an invented clock, ms
const snapOf = (objects) => ({ t: NOW, serverT: NOW, objects, sources: [], live: true, feed: true });
const wormAt = (id, st, ageMs, x = -310000, y = 215000) => ({ i: `w:${id}`, k: "breach", c: "", x, y, z: 0, st, e: NOW - ageMs, f: -1 });

async function storeOnTheMap() {
  let clock = NOW;
  const listeners = new Map();
  class FakeEventSource {
    constructor() { this.closed = false; }
    addEventListener(name, fn) { listeners.set(name, fn); }
    close() { this.closed = true; }
  }
  const everything = { maps: [{ key: "DeepDesert", label: "The Deep Desert", grid: true, bounds: { minX: -1268450, maxX: 1158400, minY: -1261434, maxY: 1165416 } }], pushHz: 2, historyMinutes: 60, rows: [], frames: [], events: [] };
  const fetchImpl = async () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => everything });
  const store = createStore({ fetchImpl, EventSourceImpl: FakeEventSource, now: () => clock });
  await store.loadConfig();
  await store.openMap("DeepDesert");
  clearInterval(store.s.poll);
  clearInterval(store.s.framer);
  const send = (name, payload) => listeners.get(name)({ data: JSON.stringify(payload) });
  const breaches = () => store.drawable(clock).filter((d) => d.item.cat === "breach");
  return { store, send, breaches, advance: (ms) => { clock += ms; }, clock: () => clock };
}

test("breach on the page: each state is drawn at the exact reported point, then times out", async () => {
  const { store, send, breaches, advance } = await storeOnTheMap();
  send("snap", snapOf([wormAt("a", "breaching", 2000, -310000, 215000)]));
  assert.equal(breaches().length, 1);
  const [d] = breaches();
  assert.equal(d.item.st, "breaching");
  assert.equal(d.x, -310000, "exact x, no rounding to a sector");
  assert.equal(d.y, 215000, "exact y, no rounding to a sector");
  assert.equal(store.s.live.get("w:a").title, "Worm breach");
  // the feed says it has breached: the same mark, settled
  send("snap", snapOf([wormAt("a", "breached", 0)]));
  assert.equal(breaches()[0].item.st, "breached");
  // and then the feed never says gone: the page times it out on its own
  advance(BREACH_TIMING.moundMs + BREACH_TIMING.scarFadeMs + 1000);
  assert.equal(breaches().length, 0, "a breach that is never reported gone does not stay on the map");
});

test("breach on the page: gone keeps the settled mound for the rest of its 45 s, named Gone at once, then it leaves", async () => {
  const { store, send, breaches, advance } = await storeOnTheMap();
  // it settled 5 s ago; the feed says gone (the hub keeps the settle time as the clock)
  send("snap", snapOf([wormAt("a", "gone", 5000)]));
  assert.equal(breaches()[0].item.st, "gone");
  const phase = () => breachLook(breaches()[0].item.st, store.breachAge(breaches()[0].item, store.serverNow())).phase;
  assert.equal(phase(), "mound", "the mound is still drawn right after gone");
  advance(BREACH_TIMING.moundMs);
  assert.equal(breaches().length, 1, "and still there after the hold");
  assert.ok(breachLook("gone", store.breachAge(breaches()[0].item, store.serverNow())).alpha < 1, "fading");
  advance(BREACH_TIMING.scarFadeMs);
  assert.equal(breaches().length, 0, "off the map 45 s after it settled");
});

test("breach on the page: a breach that stops being reported is gone too, and keeps its own clock", async () => {
  const { send, breaches, advance } = await storeOnTheMap();
  send("snap", snapOf([wormAt("c", "breached", 25_000)]));
  send("snap", snapOf([]));
  assert.equal(breaches().length, 1);
  assert.equal(breaches()[0].item.st, "gone");
  advance(BREACH_TIMING.moundMs + BREACH_TIMING.scarFadeMs);
  assert.equal(breaches().length, 0);
});

test("breach on the page: one that had already run its course when the page opened is not shown", async () => {
  const { send, breaches } = await storeOnTheMap();
  send("snap", snapOf([wormAt("old", "breached", 5 * 60_000), wormAt("old2", "breaching", 5 * 60_000), wormAt("new", "breaching", 1000)]));
  assert.deepEqual(breaches().map((d) => d.item.id), ["w:new"]);
});

test("breach on the page: the replay scrubber gets a marker per breach and replays it from where it was first seen", async () => {
  const { store, send, advance } = await storeOnTheMap();
  send("status", { connected: true, reason: "ok", objects: 1 });
  send("snap", snapOf([wormAt("a", "breaching", 1000)]));
  store.s.frames.push({ t: NOW - 40_000, o: [] });
  store.s.frames.push({ t: NOW - 30_000, o: [["w:a", "breach", -310000, 215000, "breaching"]] });
  store.s.frames.push({ t: NOW - 20_000, o: [["w:a", "breach", -310000, 215000, "breached"], ["w:b", "breach", 5, 6, "breaching"]] });
  store.s.frames.push({ t: NOW - 10_000, o: [] });
  const marks = store.breachMarks();
  assert.deepEqual(marks.map((m) => [m.t, m.x, m.y]), [[NOW - 30_000, -310000, 215000], [NOW - 20_000, 5, 6]]);
  store.setScrub(NOW - 20_000);
  const ghosts = store.drawable(NOW - 20_000).filter((d) => d.item.cat === "breach");
  assert.deepEqual(ghosts.map((d) => [d.item.id, d.item.st]), [["w:a", "breached"], ["w:b", "breaching"]]);
  const age = store.breachAge(ghosts[0].item, NOW - 20_000);
  assert.equal(age, 0, "a replayed breach starts its look at the frame that first showed that state");
  assert.equal(breachLook("breached", age).phase, "mound");
  advance(0);
});

// A recording stand-in for the canvas, to compare what is drawn at two moments.
function recorder() {
  const log = [];
  const props = {};
  const round = (v) => (typeof v === "number" ? Math.round(v * 1000) / 1000 : v);
  const ctx = new Proxy({}, {
    get: (_, name) => (name in props ? props[name] : (...args) => { log.push([name, ...args.map(round)]); }),
    set: (_, name, value) => { props[name] = value; log.push(["set", name, round(value)]); return true; }
  });
  return { ctx, log };
}
const drawAt = (look, perf, reduced, skin = "thumper") => { const { ctx, log } = recorder(); drawBreach(ctx, SKINS[skin], look, 100, 100, perf, reduced, 1); return JSON.stringify(log); };

test("breach drawing: under prefers-reduced-motion it is static, and with motion it moves, in both skins", () => {
  for (const skin of Object.keys(SKINS)) {
    for (const look of [breachLook("breaching", 3000), breachLook("breaching", 12_000), breachLook("breached", 1000)]) {
      assert.equal(drawAt(look, 0, true, skin), drawAt(look, 123_456, true, skin), `${skin} ${look.phase}: reduced motion draws the same at any moment`);
    }
    assert.notEqual(drawAt(breachLook("breaching", 3000), 0, false, skin), drawAt(breachLook("breaching", 3000), 400, false, skin), `${skin}: the churn moves`);
    // a fading scar fades smoothly with motion, and steps (full, then half) without it
    const early = breachLook("breached", BREACH_TIMING.moundMs + 4000);
    const late = breachLook("breached", BREACH_TIMING.moundMs + 24_000);
    assert.notEqual(drawAt(early, 0, false, skin), drawAt(late, 0, false, skin));
    assert.ok(drawAt(breachLook("breached", 0), 0, true, skin) !== drawAt(late, 0, true, skin), "reduced motion dims the scar in a step");
    assert.equal(drawAt(breachLook("breached", BREACH_TIMING.moundMs + 4000), 0, true, skin), drawAt(breachLook("breached", BREACH_TIMING.moundMs + 12_000), 0, true, skin), "no gradual fade without motion");
  }
});

test("breach drawing: it draws at the point it is given and reports a radius a finger can hit", () => {
  const { ctx, log } = recorder();
  const r = drawBreach(ctx, SKINS.survey, breachLook("breaching", 1000), 321, 654, 0, false, 1);
  assert.ok(log.some(([name, x, y]) => name === "arc" && x === 321 && y === 654), "rings are centred on the exact point");
  assert.ok(r >= 12);
  const src = web("js/render.js");
  assert.match(src, /drawn\.push\(\{ item, sx, sy, r: 22,/, "the hit area is 44px across");
});

test("breach page: the timeline has a decorative marker strip, not a control", () => {
  const html = web("index.html");
  assert.match(html, /id="scrub-marks"[^>]*aria-hidden="true"/);
  assert.match(web("map.css"), /\.scrub-marks \{[^}]*pointer-events: none/);
});

test("breach page: the word under a mark is a plate that keeps clear of the sector chips, and the folded Chronicle line wraps", () => {
  const src = web("js/render.js");
  assert.match(src, /function breachPlate\(/);
  assert.ok(src.indexOf("drawSectorLabels(S, chips);\n    drawPlates(S);") > 0, "plates are drawn after the sector chips, so no chip covers one");
  assert.match(src, /chipBg/);
  const rule = /\.chron-latest \{([^}]*)\}/.exec(web("map.css"))[1];
  assert.ok(!/white-space:\s*nowrap/.test(rule) && !/text-overflow:\s*ellipsis/.test(rule), "the folded line is not cut to one line");
  assert.match(rule, /line-clamp:\s*2/);
  assert.match(rule, /font-size:\s*12px/, "the 12px floor");
});

// ---- trails and the chart notice (#494) ----
import { fadeTrail, trailStroke, TRAIL_MAX_AGE_MS, TRAIL_MAX_POINTS, TRAIL_DIM } from "../src/map/web/js/trails.js";
import { chartNotice } from "../src/map/web/js/notice.js";

test("trails: points older than the limit are dropped, the rest fade with age, the newest is full strength", () => {
  const head = 1_000_000;
  const pts = [[head - TRAIL_MAX_AGE_MS - 5000, 0, 0], [head - 100000, 1, 1], [head - 50000, 2, 2], [head, 3, 3]];
  const out = fadeTrail(pts);
  assert.equal(out.length, 3, "the point beyond the age limit is gone");
  assert.deepEqual(out.map((p) => p.x), [1, 2, 3]);
  assert.equal(out[2].k, 1);
  assert.ok(out[0].k < out[1].k && out[1].k < out[2].k, "older is fainter");
  assert.ok(out.every((p) => p.k > 0 && p.k <= 1));
});

test("trails: the path is capped by point count, keeping the newest points", () => {
  const pts = Array.from({ length: 500 }, (_, i) => [i * 1000, i, i]);
  const out = fadeTrail(pts);
  assert.equal(out.length, TRAIL_MAX_POINTS);
  assert.equal(out[out.length - 1].x, 499);
  assert.equal(fadeTrail([]).length, 0);
});

test("trails: an object followed on purpose keeps its path, ramped along its length", () => {
  const pts = Array.from({ length: 100 }, (_, i) => [i * 60000, i, i]);
  const out = fadeTrail(pts, { maxAgeMs: Infinity, maxPoints: 600 });
  assert.equal(out.length, 100);
  assert.equal(out[99].k, 1);
  assert.ok(out[0].k > 0 && out[0].k < out[50].k);
});

test("trails: strokes are thin and faint; a picked worm stands out and the others dim", () => {
  const plain = trailStroke(1, { worm: true });
  assert.ok(plain.width <= 1.5 && plain.alpha <= 0.5, "thinner and fainter than the old 2.2px strokes");
  const dim = trailStroke(1, { worm: true, focus: "off" });
  const strong = trailStroke(1, { worm: true, focus: "on" });
  assert.ok(Math.abs(dim.alpha - plain.alpha * TRAIL_DIM) < 1e-9);
  assert.ok(strong.alpha > plain.alpha && strong.width > plain.width && strong.alpha <= 0.9);
  assert.ok(trailStroke(0.1).alpha < trailStroke(0.9).alpha);
});

test("trails: the store hands back timed points, newest last, honouring the limit and the replay time", () => {
  const store = createStore({ fetchImpl: async () => { throw new Error("no network"); }, EventSourceImpl: class {} });
  store.s.frames = [10, 20, 30, 40].map((t) => ({ t, o: [["w1", "worm", t, t * 2]] }));
  assert.deepEqual(store.trailTimed("w1"), [[10, 10, 20], [20, 20, 40], [30, 30, 60], [40, 40, 80]]);
  assert.deepEqual(store.trailTimed("w1", null, 2), [[30, 30, 60], [40, 40, 80]]);
  assert.deepEqual(store.trailTimed("w1", 25), [[10, 10, 20], [20, 20, 40]]);
  assert.deepEqual(store.trail("w1"), [[10, 20], [20, 40], [30, 60], [40, 80]], "the plain path is unchanged");
});

test("chart notice: says what is true about the picture and the points, nothing else", () => {
  assert.equal(chartNotice({ hasPicture: false, points: 12, loaded: true }), "No map picture loaded");
  assert.equal(chartNotice({ hasPicture: false, points: 0, loaded: true }), "No map picture loaded, no points yet");
  assert.equal(chartNotice({ hasPicture: false, points: 0, loaded: false }), "No map picture loaded");
  assert.equal(chartNotice({ hasPicture: true, points: 0, loaded: true }), "No points yet");
  assert.equal(chartNotice({ hasPicture: true, points: 0, loaded: false }), null);
  assert.equal(chartNotice({ hasPicture: true, points: 3, loaded: true }), null);
  assert.ok(!/No map data yet/.test(web("js/render.js")), "the old wording is gone");
});

test("trails: the renderer fades and caps, and the Trails switch is still in the overlays", () => {
  const src = web("js/render.js");
  assert.match(src, /fadeTrail\(store\.trailTimed\(/);
  assert.match(web("js/panels.js"), /opt\("trails", "Trails"\)/);
  for (const file of ["trails.js", "notice.js"]) assert.ok(!/setAttribute\(\s*["']style["']|cssText/.test(web(`js/${file}`)));
});

// ---- Deep Desert per-layout pictures (#499) ------------------------------------------------------
import { DD_LAYOUT_FRAME } from "../src/map/catalog.js";
import { SECTOR_GRID, sectorForWorldPoint } from "../src/map/web/js/place.js";

test("layout picture: a world point lands on the pixel the frame says, top row = lowest y, no flip", () => {
  const cam = createCamera();
  cam.setBounds(DD_LAYOUT_FRAME);
  cam.resize(1200, 900, { l: 0, t: 0, r: 0, b: 0 });
  // The renderer draws the picture between the screen positions of the frame's two corners (render.js).
  const [x0, y0] = cam.toScreen(DD_LAYOUT_FRAME.minX, DD_LAYOUT_FRAME.minY);
  const [x1, y1] = cam.toScreen(DD_LAYOUT_FRAME.maxX, DD_LAYOUT_FRAME.maxY);
  const W = 4096;
  const pixel = (x, y) => { const [sx, sy] = cam.toScreen(x, y); return [Math.round((sx - x0) / (x1 - x0) * W), Math.round((sy - y0) / (y1 - y0) * W)]; };
  // Places measured on the picture itself (a testing station in sector A9, one in C7, a shipwreck in F7)
  assert.deepEqual(pixel(915815.3, 1033120.4), [3672, 3869]);
  assert.deepEqual(pixel(599319.6, 509634.75), [3140, 2989]);
  assert.deepEqual(pixel(519003.1, -194297.4), [3005, 1807]);
  // the frame corners are the picture corners; the lowest y is the top row, the highest y the bottom row
  assert.deepEqual(pixel(-1270000, -1270000), [0, 0]);
  assert.deepEqual(pixel(1168400, 1168400), [W, W]);
  assert.ok(pixel(0, -900000)[1] < pixel(0, 900000)[1], "low y is up the picture, high y is down it");
  assert.ok(y0 < y1 && x0 < x1);
});

test("layout picture: the renderer draws the picture between the frame corners and never flips it", () => {
  const src = web("js/render.js");
  assert.match(src, /cam\.toScreen\(b\.minX, b\.minY\)/);
  assert.match(src, /cam\.toScreen\(b\.maxX, b\.maxY\)/);
  assert.match(src, /ctx\.drawImage\(bg, x0, y0, x1 - x0, y1 - y0\)/);
  assert.ok(!/scale\(\s*-?1\s*,\s*-1\s*\)|scale\(\s*-1/.test(src), "no mirrored drawing");
});

test("layout picture: the sector grid is the game's own rectangle and does not follow the picture's frame", () => {
  assert.deepEqual({ ...SECTOR_GRID }, { x0: -1268450, yTop: 1163467, cellX: 269650, cellY: 269217, divisions: 9 });
  assert.notEqual(SECTOR_GRID.x0, DD_LAYOUT_FRAME.minX);
  assert.equal(sectorForWorldPoint(-1268450 + 1000, 1163467 - 1000), "A1");
  assert.equal(sectorForWorldPoint(915815.3, 1033120.4), "A9");
  assert.equal(sectorForWorldPoint(599319.6, 509634.75), "C7");
  assert.equal(sectorForWorldPoint(519003.1, -194297.4), "F7");
  assert.equal(sectorForWorldPoint(-1269000, 0), null, "left of the grid even though inside the picture");
});

test("layout picture: the page shows the layout number beside the map name, built as text, not markup", () => {
  const src = web("js/main.js");
  assert.match(src, /Number\.isInteger\(m\.layout\)/);
  assert.match(src, /`Layout \$\{m\.layout\}`/);
  assert.ok(!/innerHTML/.test(src.slice(src.indexOf("function buildTabs"), src.indexOf("async function switchMap"))));
  assert.match(web("map.css"), /\.tab-layout/);
});
