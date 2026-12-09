import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { classifyLive, classifyStatic, iconFor, iconForKind, ICON_BY_KIND } from "../src/map/web/js/names.js";
import { BETA_HIDDEN, CANONICAL, DEFAULT_OFF, EMPTY_WORDS, GROUPS, KIND_KEY, LIVE_LAYERS, staticKind } from "../src/map/web/js/kinds.js";
import {
  OPT_DEFAULTS, allKinds, buildTree, decodeFilters, defaultState, encodeFilters, hideAll, itemShown, loadRemembered, loadSets, openingState,
  rankResults, saveRemembered, saveSets, shownText, shownTitle, showAll, stateOfSet, switchState, toggleKeys, withSet, withoutSet
} from "../src/map/web/js/filters.js";

const text = (name) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");

const row = (type, subtype, id, x = 0, y = 0) => ({ id, type, subtype, name: subtype, x, y, z: 0, map: "HaggaBasin" });
const stat = (...a) => classifyStatic(row(...a));
const memoryStorage = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), dump: m }; };

// ---- kinds and groups ----------------------------------------------------------------------------------------------
test("kinds: places land in the reference map's groups, ores by material, spice by state", () => {
  const cases = [
    [stat("ore", "AzuriteOre", 1), "res-azurite", "resource", "Copper"],
    [stat("ore", "AzuritePickup", 2), "res-azurite", "resource", "Copper"],
    [stat("ore", "DolomiteRock", 3), "res-dolomite", "resource", "Carbon"],
    [stat("scrap", "ScrapMetalWreckage", 4), "res-scrapmetal", "resource", "Scrap metal"],
    [stat("scrap", "FuelCellWreckage", 5), "res-fuelcell", "resource", "Fuel cell"],
    [stat("flora", "SaguaroSeed", 6), "res-saguaro", "resource", "Saguaro"],
    [stat("flour_sand", "FlourSand", 7), "res-flour", "resource", "Flour sand"],
    [stat("spice", "Large", 8), "spice-idle", "spice", "Idle spice fields"],
    [stat("spice_active", "Large", 9), "spice-active", "spice", "Active blows"],
    [stat("poi", "Cave", 10), "poi-cave", "poi", null],
    [stat("trainer", "TrainerMentat", 11), "trainer-trainermentat", "trainer", null],
    [stat("house_representative", "HouseRepresentativeWayku", 12), "rep-houserepresentativewayku", "rep", null],
    [stat("fortress", "AtreidesFortress", 13), "enemy-atreidesfortress", "enemy", null],
    [stat("enemy", "EnemyCamp", 14), "enemy-enemycamp", "enemy", null],
    [stat("hazard", "Hazard_Quicksand", 15), "hazard-hazardquicksand", "hazard", null],
    [stat("poi", "TradingPost", 16), "trade-tradingpost", "trade", null],
    [stat("poi", "ExplorationPointOfInterest", 17), "obj-explorationpointofinterest", "objective", null]
  ];
  for (const [item, kk, group, label] of cases) {
    assert.equal(item.kk, kk, item.title);
    assert.equal(item.group, group, item.title);
    if (label) assert.equal(item.kindLabel, label);
    assert.match(item.kk, KIND_KEY, "a kind key may travel in a link");
  }
});

test("kinds: live objects map to the beta's rows only; people and vehicles have none", () => {
  const live = (k, c = "") => classifyLive({ i: `x:${k}`, k, c, x: 0, y: 0, z: 0 });
  assert.equal(live("worm").kk, "live-worm");
  assert.equal(live("breach").kk, "live-worm");
  assert.equal(live("storm").kk, "live-storm");
  assert.equal(live("coriolis").kk, "live-storm");
  assert.equal(live("field", "large").kk, "spice-live");
  for (const k of ["npc", "civilian", "vehicle", "player"]) { assert.ok(BETA_HIDDEN.has(k)); assert.equal(live(k).kk, null); }
  assert.deepEqual(LIVE_LAYERS.map((l) => l.label), ["Creatures", "Weather"]);
  assert.deepEqual(LIVE_LAYERS.flatMap((l) => l.rows.map((r) => r.label)), ["Sandworms", "Sandstorms"]);
  const all = JSON.stringify(LIVE_LAYERS) + JSON.stringify(GROUPS);
  assert.ok(!/fallen ship|vehicle|treasure|player base/i.test(all), "nothing outside the beta is offered");
});

test("kinds: idle spice fields are off to start with; active blows and live fields are on", () => {
  assert.deepEqual([...DEFAULT_OFF], ["spice-idle"]);
  assert.deepEqual(CANONICAL.spice.map((r) => r[1]), ["Active blows", "Bubbling / erupting", "Idle spice fields"]);
  const s = defaultState();
  assert.ok(s.off.has("spice-idle") && !s.off.has("spice-active") && !s.off.has("spice-live"));
  const idle = stat("spice", "Large", 1); const active = stat("spice_active", "Large", 2);
  assert.equal(itemShown(idle, s.off, []), false);
  assert.equal(itemShown(active, s.off, []), true);
  const field = Object.assign(classifyLive({ i: "f:1", k: "field", c: "large", x: 0, y: 0, z: 0 }), { st: "pre" });
  assert.equal(itemShown(field, s.off, []), true);
});

// ---- the tree and its counts ------------------------------------------------------------------------------------------------
test("tree: Resources lists every material with nothing discovered, and says so instead of reading as zero", () => {
  const tree = buildTree({ items: [stat("poi", "Cave", 1), stat("poi", "Cave", 2)], live: [], off: new Set(DEFAULT_OFF) });
  const res = tree.groups.find((g) => g.key === "resource");
  assert.ok(res, "the group is there with no resources at all");
  assert.ok(res.rows.length >= 16);
  assert.ok(res.rows.every((r) => r.n === 0));
  assert.equal(res.emptyWords, "none discovered this cycle");
  assert.equal(EMPTY_WORDS.resource, "none discovered this cycle");
  for (const r of res.rows) assert.equal(shownText(r.v, r.n, res.emptyWords), "none discovered this cycle");
  const labels = res.rows.map((r) => r.label);
  assert.deepEqual(labels, [...labels].sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" })), "rows are alphabetical");
  const poi = tree.groups.find((g) => g.key === "poi");
  assert.equal(poi.n, 2);
});

test("tree: a count never reads 0 / 0; a partial count says what the second number is", () => {
  assert.equal(shownText(0, 0), "none");
  assert.equal(shownText(0, 0, "none discovered this cycle"), "none discovered this cycle");
  assert.equal(shownText(5, 5), "5");
  assert.equal(shownText(2, 5), "2 of 5 shown");
  assert.equal(shownText(0, 5), "0 of 5 shown");
  assert.match(shownTitle(2, 5), /2 of 5 shown/);
  assert.ok(!/0 \/ 0/.test(shownText(0, 0)));
  const src = text("src/map/web/js/panels.js");
  assert.ok(!/\$\{[^}]*\}\s*\/\s*\$\{/.test(src), "the panel never writes a bare a / b count");
});

test("tree: counts follow the switches, groups sum their rows, live rows count what the server reports", () => {
  const items = [stat("ore", "AzuriteOre", 1), stat("ore", "AzuritePickup", 2), stat("ore", "BasaltOre", 3), stat("spice", "Large", 4), stat("spice_active", "Large", 5)];
  const live = [classifyLive({ i: "w:1", k: "worm", x: 0, y: 0, z: 0 }), classifyLive({ i: "w:2", k: "worm", x: 0, y: 0, z: 0 }), classifyLive({ i: "s:1", k: "storm", x: 0, y: 0, z: 0 }),
    Object.assign(classifyLive({ i: "f:1", k: "field", c: "large", x: 0, y: 0, z: 0 }), { st: "pre" }), Object.assign(classifyLive({ i: "f:2", k: "field", c: "large", x: 0, y: 0, z: 0 }), { st: "post" })];
  const off = new Set([...DEFAULT_OFF, "res-basalt"]);
  const tree = buildTree({ items, live, off });
  const res = tree.groups.find((g) => g.key === "resource");
  assert.equal(res.n, 3); assert.equal(res.v, 2);
  assert.equal(shownText(res.v, res.n), "2 of 3 shown");
  const azurite = res.rows.find((r) => r.key === "res-azurite");
  assert.equal(azurite.n, 2);
  const spice = tree.groups.find((g) => g.key === "spice");
  assert.equal(spice.rows.find((r) => r.key === "spice-idle").v, 0, "idle fields are off");
  assert.equal(spice.rows.find((r) => r.key === "spice-active").v, 1);
  assert.equal(spice.rows.find((r) => r.key === "spice-live").n, 1, "a settled field is not counted");
  assert.equal(tree.live[0].rows[0].n, 2);
  assert.equal(tree.live[1].rows[0].n, 1);
});

test("switches: a group switch is half on when some kinds are off, and a click on it turns them all on", () => {
  const keys = ["a", "b", "c"];
  assert.equal(switchState(keys, new Set()), "on");
  assert.equal(switchState(keys, new Set(["b"])), "mixed");
  assert.equal(switchState(keys, new Set(keys)), "off");
  assert.deepEqual([...toggleKeys(keys, new Set(["b"]))], []);
  assert.deepEqual([...toggleKeys(keys, new Set(keys))], []);
  assert.deepEqual([...toggleKeys(keys, new Set())].sort(), keys);
});

test("Show all and Hide all cover every listed kind and leave the rest alone", () => {
  const tree = buildTree({ items: [stat("poi", "Cave", 1)], live: [], off: new Set() });
  const kinds = allKinds(tree);
  assert.ok(kinds.includes("live-worm") && kinds.includes("live-storm") && kinds.includes("spice-idle") && kinds.includes("poi-cave"));
  const hidden = hideAll(new Set(["legacy-kind"]), tree);
  assert.ok(kinds.every((k) => hidden.has(k)) && hidden.has("legacy-kind"));
  const shown = showAll(hidden, tree);
  assert.ok(kinds.every((k) => !shown.has(k)) && shown.has("legacy-kind"));
});

// ---- the search --------------------------------------------------------------------------------------------------------------------
test("search: nearest first, switched-off kinds last, capped with the rest counted", () => {
  const items = [];
  for (let i = 0; i < 50; i += 1) items.push({ ...stat("poi", "Cave", i, i * 1000, 0), x: i * 1000, y: 0 });
  const far = { ...stat("poi", "Cave", 99, 900000, 0), x: 900000, y: 0 };
  const off = { ...stat("poi", "Sietch", 100, 10, 0), x: 10, y: 0, hay: `${stat("poi", "Sietch", 1).hay} cave` };
  const cands = [...items, far, off].map((item) => ({ item, x: item.x, y: item.y }));
  const r = rankResults({ cands, ref: { x: 0, y: 0 }, tokens: ["cave"], off: new Set(["poi-sietch"]), cap: 40 });
  assert.equal(r.rows.length, 40);
  assert.equal(r.total, 52);
  assert.equal(r.more, 12);
  assert.equal(r.offCount, 1);
  assert.equal(r.rows[0].d, 0);
  assert.ok(r.rows.every((x, i, a) => i === 0 || a[i - 1].on === false || x.on === true));
  assert.ok(r.rows.slice(0, 39).every((x) => x.on), "the switched-off one is after every shown one");
  const all = rankResults({ cands, ref: { x: 0, y: 0 }, tokens: ["cave"], off: new Set(["poi-sietch"]), cap: 100 });
  assert.equal(all.rows.at(-1).on, false);
  assert.equal(all.rows.at(-1).item.kk, "poi-sietch");
});

test("search: every word must match, and what is typed also decides what the map draws", () => {
  const cave = stat("poi", "Cave", 1);
  assert.equal(itemShown(cave, new Set(), ["cave"]), true);
  assert.equal(itemShown(cave, new Set(), ["sietch"]), false);
  assert.equal(itemShown(cave, new Set(["poi-cave"]), ["cave"]), false, "a switched-off kind stays off until it is switched on");
  const none = rankResults({ cands: [{ item: cave, x: 0, y: 0 }], ref: { x: 0, y: 0 }, tokens: ["nothingmatches"], off: new Set() });
  assert.equal(none.total, 0);
});

// ---- the page link -------------------------------------------------------------------------------------------------------------------
const paramsOf = (obj) => new URLSearchParams(obj);
test("link: the default view is `f=d`; a changed view carries only what differs", () => {
  assert.deepEqual(encodeFilters(defaultState()), { f: "d" });
  const s = defaultState();
  s.off.add("res-basalt"); s.off.add("live-storm"); s.off.delete("spice-idle");
  s.opts.grid = false; s.opts.hover = true;
  const enc = encodeFilters(s);
  assert.equal(enc.f, "c");
  assert.equal(enc.hide, "live-storm,res-basalt");
  assert.equal(enc.show, "spice-idle");
  assert.equal(enc.opt, "nogrid,hover");
  const back = decodeFilters((k) => paramsOf(enc).get(k));
  assert.deepEqual([...back.off].sort(), [...s.off].sort());
  assert.deepEqual(back.opts, s.opts);
});

test("link: no filter parameters means no state; junk is dropped; nothing but kinds and display options travels", () => {
  assert.equal(decodeFilters(() => null), null);
  assert.equal(decodeFilters((k) => (k === "hide" ? "res-basalt" : null)), null, "needs f=c or f=d");
  const junk = decodeFilters((k) => ({ f: "c", hide: "ok-kind,<script>,../x,UPPER,ok_2,", show: "nope,spice-idle", opt: "nogrid,bogus,nohover,hover" })[k] ?? null);
  assert.deepEqual([...junk.off].sort(), ["ok-kind", "ok_2"]);
  assert.equal(junk.opts.grid, false);
  assert.equal(junk.opts.hover, true);
  const many = decodeFilters((k) => (k === "f" ? "c" : k === "hide" ? Array.from({ length: 1000 }, (_, i) => `k${i}`).join(",") : null));
  assert.ok(many.off.size <= 205);
  const s = defaultState(); s.off.add("res-basalt");
  assert.ok(Object.keys(encodeFilters(s)).every((k) => ["f", "hide", "show", "opt"].includes(k)));
  const page = text("src/map/web/js/main.js");
  assert.match(page, /encodeFilters\(\{ off: view\.off, opts: view\.layers \}\)/);
  assert.ok(!/p\.set\("(steam|name|owner|player)/i.test(page));
});

test("link: the page link wins over a default saved filter, which wins over what the browser remembered", () => {
  const link = { off: new Set(["a"]), opts: { ...OPT_DEFAULTS } };
  const remembered = { off: new Set(["b"]), opts: { ...OPT_DEFAULTS }, open: null };
  const sets = { list: [{ name: "Mine", off: ["c"], opts: { ...OPT_DEFAULTS, trails: false } }], def: "Mine" };
  assert.equal(openingState({ link, sets, remembered }).from, "link");
  const d = openingState({ link: null, sets, remembered });
  assert.equal(d.from, "default");
  assert.deepEqual([...d.state.off], ["c"]);
  assert.equal(d.state.opts.trails, false);
  const r = openingState({ link: null, sets: { list: [], def: null }, remembered });
  assert.equal(r.from, "remembered");
  assert.deepEqual([...r.state.off], ["b"]);
  const none = openingState({ link: null, sets: { list: [], def: null }, remembered: null });
  assert.deepEqual([...none.state.off], DEFAULT_OFF);
});

// ---- what the browser remembers, per map --------------------------------------------------------------------------------------------------
test("memory: filters and saved sets are kept per map, and bad stored values are ignored", () => {
  const st = memoryStorage();
  const state = { off: new Set(["res-basalt"]), opts: { ...OPT_DEFAULTS, grid: false } };
  saveRemembered(st, "HaggaBasin", state, new Set(["live", "bogus"]));
  const back = loadRemembered(st, "HaggaBasin");
  assert.deepEqual([...back.off], ["res-basalt"]);
  assert.equal(back.opts.grid, false);
  assert.deepEqual(back.open, ["live"]);
  assert.equal(loadRemembered(st, "DeepDesert"), null, "another map has its own");
  assert.equal(loadRemembered(st, "../x"), null);
  st.setItem("kynes.filter.v1.PolarCap_1", "{not json");
  assert.equal(loadRemembered(st, "PolarCap_1"), null);
  st.setItem("kynes.filter.v1.PolarCap_1", JSON.stringify({ off: ["<b>", "ok"], opts: { grid: "yes", trails: false } }));
  const clean = loadRemembered(st, "PolarCap_1");
  assert.deepEqual([...clean.off], ["ok"]);
  assert.equal(clean.opts.grid, true);
  assert.equal(clean.opts.trails, false);

  let sets = loadSets(st, "HaggaBasin");
  assert.deepEqual(sets, { list: [], def: null });
  sets = withSet(sets, "Spice only", state);
  sets = withSet(sets, "  ", state);
  assert.equal(sets.list.length, 1);
  saveSets(st, "HaggaBasin", { ...sets, def: "Spice only" });
  assert.equal(loadSets(st, "HaggaBasin").def, "Spice only");
  assert.deepEqual(loadSets(st, "DeepDesert"), { list: [], def: null });
  assert.deepEqual([...stateOfSet(loadSets(st, "HaggaBasin").list[0]).off], ["res-basalt"]);
  assert.deepEqual(withoutSet({ list: sets.list, def: "Spice only" }, "Spice only"), { list: [], def: null });
  for (let i = 0; i < 20; i += 1) sets = withSet(sets, `s${i}`, state);
  assert.equal(sets.list.length, 12);
});

// ---- icons ---------------------------------------------------------------------------------------------------------------------------
const listed = () => new Set(text("scripts/map-icons.txt").split("\n").filter((l) => l && !l.startsWith("#")).map((l) => l.replace(/\.[a-z]+$/i, "").toLowerCase()));

test("icons: every picture the code names is in the copy list, and the list holds plain names only", () => {
  const names = listed();
  for (const [kind, list] of Object.entries(ICON_BY_KIND)) for (const n of list) assert.ok(names.has(n), `${kind} -> ${n} is not in scripts/map-icons.txt`);
  assert.ok(names.has("shipwreck"));
  for (const line of text("scripts/map-icons.txt").split("\n").filter((l) => l && !l.startsWith("#"))) assert.match(line, /^[A-Za-z0-9._-]+\.(webp|png)$/);
});

test("icons: a kind takes its own picture, then the one named like its subtype, else none (a dot is drawn)", () => {
  const avail = new Set(["scrapmetalwreckage", "azuriteore", "cave", "trainermentat", "floursand", "spicefieldlarge", "shipwreck", "houserepresentativewayku"]);
  assert.equal(iconFor(stat("scrap", "ScrapMetalPart", 1), avail), "scrapmetalwreckage");
  assert.equal(iconFor(stat("ore", "AzuritePickup", 2), avail), "azuriteore");
  assert.equal(iconFor(stat("poi", "Cave", 3), avail), "cave");
  assert.equal(iconFor(stat("trainer", "TrainerMentat", 4), avail), "trainermentat");
  assert.equal(iconFor(stat("house_representative", "HouseRepresentativeWayku", 5), avail), "houserepresentativewayku");
  assert.equal(iconFor(stat("spice", "Large", 6), avail), "spicefieldlarge");
  assert.equal(iconFor(classifyLive({ i: "s:1", k: "ship", c: "x", x: 0, y: 0, z: 0 }), avail), "shipwreck", "ready for the ship feed");
  assert.equal(iconFor(stat("hazard", "Hazard_Quicksand", 7), avail), null, "no picture is installed for it: a dot is drawn");
  assert.equal(iconFor(classifyLive({ i: "w:1", k: "worm", x: 0, y: 0, z: 0 }), avail), null);
  const twins = new Set([...avail, "mapsandworm", "mapsandstorm", "hazard_quicksand", "hazard_drumsand", "hazard_radiation", "smallshipwreck"]);
  assert.equal(iconFor(classifyLive({ i: "w:1", k: "worm", x: 0, y: 0, z: 0 }), twins), "mapsandworm");
  assert.equal(iconFor(classifyLive({ i: "w:2", k: "breach", x: 0, y: 0, z: 0 }), twins), "mapsandworm");
  assert.equal(iconFor(classifyLive({ i: "s:1", k: "storm", x: 0, y: 0, z: 0 }), twins), "mapsandstorm");
  assert.equal(iconFor(classifyLive({ i: "s:2", k: "coriolis", x: 0, y: 0, z: 0 }), twins), "mapsandstorm");
  assert.equal(iconFor(stat("hazard", "Hazard_Quicksand", 7), twins), "hazard_quicksand");
  assert.equal(iconFor(stat("hazard", "Hazard_Drumsand", 8), twins), "hazard_drumsand");
  assert.equal(iconFor(stat("hazard", "Hazard_Radiation", 9), twins), "hazard_radiation");
  assert.equal(iconFor(classifyLive({ i: "x:1", k: "ship", c: "x", x: 0, y: 0, z: 0 }), twins), "smallshipwreck", "the game's salvage-ship picture first, the Console's shipwreck otherwise");
  assert.equal(iconForKind("live-worm", null, twins), "mapsandworm");
  assert.equal(iconForKind("live-storm", null, new Set()), null, "no file: the row keeps its dot");
  assert.equal(iconFor(stat("scrap", "ScrapMetalPart", 1), new Set()), null, "the page works with no pictures at all");
  assert.equal(iconForKind("res-saguaro", null, new Set(["resourcesaguarorawr"])), "resourcesaguarorawr");
  assert.equal(iconForKind("res-saguaro", null, new Set()), null);
});

test("icons: the sync script can stage just the icons, with checksums, and no picture is in the repository", () => {
  const sh = text("scripts/sync-map-assets.sh");
  assert.match(sh, /--icons/);
  assert.match(sh, /SHA256SUMS/);
  assert.match(sh, /map-icons\.txt/);
  const doc = text("docs/map.md");
  assert.match(doc, /sync-map-assets\.sh --icons/);
});

// ---- the page ---------------------------------------------------------------------------------------------------------------------------
test("page: the left panel has the reference map's structure and wording", () => {
  const html = text("src/map/web/index.html");
  assert.match(html, /placeholder="Find a known place…"/);
  for (const id of ["show-all", "hide-all", "layers", "display-fold", "sets-fold", "atlas-tab", "search-note", "fcount"]) assert.match(html, new RegExp(`id="${id}"`));
  assert.match(html, /Show all/); assert.match(html, /Hide all/);
  assert.match(html, />Map display</); assert.match(html, />Saved filters</);
  const panels = text("src/map/web/js/panels.js");
  assert.match(panels, /Live layers/);
  assert.match(panels, /Show storm area/);
  assert.match(panels, /\(off\)/);
  assert.match(panels, /\+\$\{r\.more\} more/);
  assert.ok(!/Fallen ships?/i.test(panels) && !/Fallen ships?/i.test(text("src/map/web/js/kinds.js")), "no fallen-ship row without a data source");
  assert.equal(GROUPS[0].label, "Points of interest");
  assert.deepEqual(GROUPS.map((g) => g.label).filter((l) => ["Spice", "Resources", "Enemy bases", "Representatives", "Trainers", "Trade & travel", "Hazards", "Other"].includes(l)), ["Spice", "Resources", "Enemy bases", "Representatives", "Trainers", "Trade & travel", "Hazards", "Other"]);
});

test("page: storms are drawn flat from the server's radius, behind one switch under Weather", () => {
  const render = text("src/map/web/js/render.js");
  assert.match(render, /stormRadiusUu/);
  assert.match(render, /view\.layers\.stormArea === false/);
  assert.ok(!/createRadialGradient\(sx, sy, R \* 0\.1/.test(render), "no animated cloud");
  assert.equal(OPT_DEFAULTS.stormArea, true);
});

test("page: the filter panel is a module of its own with no DOM and no network", () => {
  for (const f of ["filters.js", "kinds.js"]) {
    const src = text(`src/map/web/js/${f}`);
    assert.ok(!/document\.|window\.|fetch\(|localStorage\./.test(src), `${f} touches the page`);
  }
  assert.ok(staticKind("ore", "azurite", "x").key.startsWith("res-"));
});
