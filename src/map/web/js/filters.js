// filters.js -- the logic of the left panel: the tree and its counts, the group switches, the search ranking, what the
// page link carries, and what the browser remembers per map. Pure: no DOM, no network; storage is passed in.
//
// The state is small on purpose: `off` is the set of kind keys that are switched off (everything else is on, so a kind
// that appears later shows up), and `opts` the display options. Nothing personal is in either, so both may travel in the
// page link.

import { BETA_HIDDEN, CANONICAL, DEFAULT_OFF, EMPTY_WORDS, GROUPS, KIND_KEY, LIVE_LAYERS } from "./kinds.js";

export const OPT_DEFAULTS = Object.freeze({ grid: true, trails: true, rings: true, labels: true, iceShelf: true, picture: true, hover: false, stormArea: true });
export const OPT_KEYS = Object.freeze(Object.keys(OPT_DEFAULTS));
export const GROUP_KEYS = Object.freeze([...GROUPS.map((g) => g.key), "live", "creatures", "weather", "display", "sets"]);

const MAX_KINDS = 200;
const alpha = (a, b) => a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: "base" });

export const defaultState = () => ({ off: new Set(DEFAULT_OFF), opts: { ...OPT_DEFAULTS } });

// ---- the tree -------------------------------------------------------------------------------------------------
// items: the static places; live: the live objects (any array of items). Returns the live layers and the category groups.
export function buildTree({ items = [], live = [], off = new Set() }) {
  const rows = new Map(); // key -> row
  const groups = new Map(GROUPS.map((g) => [g.key, { ...g, rows: new Map() }]));
  const addRow = (groupKey, key, label, sample) => {
    const g = groups.get(groupKey);
    let r = g.rows.get(key);
    if (!r) { r = { key, label, group: groupKey, n: 0, v: 0, sample: null }; g.rows.set(key, r); rows.set(key, r); }
    if (sample && !r.sample) r.sample = sample;
    return r;
  };
  for (const [groupKey, list] of Object.entries(CANONICAL)) for (const [key, label] of list) addRow(groupKey, key, label, null);
  for (const item of items) {
    if (!item.kk || BETA_HIDDEN.has(item.cat)) continue;
    addRow(item.group, item.kk, item.kindLabel, item).n += 1;
  }
  // live rows: only what the beta publishes
  const liveRows = new Map();
  const liveLayers = LIVE_LAYERS.map((layer) => ({ ...layer, rows: layer.rows.map((r) => { const row = { ...r, n: 0, v: 0 }; liveRows.set(r.key, row); return row; }) }));
  for (const o of live) {
    if (o.cat === "worm") liveRows.get("live-worm").n += 1;
    else if (o.cat === "storm" || o.cat === "coriolis") liveRows.get("live-storm").n += 1;
    else if (o.cat === "field" && o.st !== "post") addRow("spice", "spice-live", "Bubbling / erupting", null).n += 1;
  }
  for (const row of [...rows.values(), ...liveRows.values()]) row.v = off.has(row.key) ? 0 : row.n;
  const out = [];
  for (const g of groups.values()) {
    const list = [...g.rows.values()].sort(alpha);
    if (!list.length && !g.always) continue;
    const n = list.reduce((a, r) => a + r.n, 0);
    const v = list.reduce((a, r) => a + r.v, 0);
    out.push({ key: g.key, label: g.label, color: g.color, rows: list, n, v, emptyWords: EMPTY_WORDS[g.key] || "none" });
  }
  return { groups: out, live: liveLayers };
}

// Every kind key the panel lists (for Show all and Hide all).
export function allKinds(tree) {
  return [...tree.groups.flatMap((g) => g.rows.map((r) => r.key)), ...tree.live.flatMap((l) => l.rows.map((r) => r.key))];
}

// What a count says. Zero never reads as "0 / 0": it says there is nothing, and "N of M shown" says what the second number is.
export function shownText(v, n, emptyWords = "none") {
  if (!n) return emptyWords;
  return v === n ? String(n) : `${v} of ${n} shown`;
}
export function shownTitle(v, n, emptyWords = "none") {
  if (!n) return emptyWords === "none" ? "None on this map right now" : `${emptyWords[0].toUpperCase()}${emptyWords.slice(1)}`;
  return v === n ? `All ${n} shown` : `${v} of ${n} shown; the rest are switched off`;
}

// The state of a group switch: "on", "off", or "mixed" (some of its kinds are off).
export function switchState(keys, off) {
  const n = keys.filter((k) => off.has(k)).length;
  return n === 0 ? "on" : n === keys.length ? "off" : "mixed";
}
// A click on a group switch: mixed or off turns every kind on, on turns every kind off.
export function toggleKeys(keys, off) {
  const next = new Set(off);
  const turnOn = switchState(keys, off) !== "on";
  for (const k of keys) { if (turnOn) next.delete(k); else next.add(k); }
  return next;
}
export function showAll(off, tree) { const next = new Set(off); for (const k of allKinds(tree)) next.delete(k); return next; }
export function hideAll(off, tree) { const next = new Set(off); for (const k of allKinds(tree)) next.add(k); return next; }
export function turnOn(off, key) { const next = new Set(off); next.delete(key); return next; }

// ---- the search -------------------------------------------------------------------------------------------------
// cands: [{ item, x, y }]. The places that match every word, those whose kind is on first and nearest first, the ones
// whose kind is off last (marked, and a click switches the kind on). At most `cap` rows come back, with the rest counted.
export function rankResults({ cands, ref, tokens, off, cap = 40 }) {
  const rows = [];
  for (const c of cands) {
    const item = c.item;
    if (BETA_HIDDEN.has(item.cat) || !item.kk) continue;
    if (tokens.length && !tokens.every((t) => item.hay.includes(t))) continue;
    rows.push({ item, x: c.x, y: c.y, d: Math.hypot(c.x - ref.x, c.y - ref.y), on: !off.has(item.kk) });
  }
  rows.sort((a, b) => (a.on === b.on ? a.d - b.d : a.on ? -1 : 1));
  return { rows: rows.slice(0, cap), total: rows.length, more: Math.max(0, rows.length - cap), offCount: rows.filter((r) => !r.on).length };
}

// Is an item drawn? Its kind is on, and it matches the words typed in the search box.
export function itemShown(item, off, tokens) {
  if (BETA_HIDDEN.has(item.cat)) return false;
  if (item.kk && off.has(item.kk)) return false;
  if (tokens.length && !tokens.every((t) => item.hay.includes(t))) return false;
  return true;
}

// ---- the page link --------------------------------------------------------------------------------------------------
// The link carries the filter state as the difference from the default view: `hide` (kinds that are off), `show` (kinds
// that are on although the default has them off) and `opt` (display options changed from their default, "nogrid" for a
// default-on option that is off, "hover" for a default-off one that is on). `f=d` says "the default view". Never anything
// about a person.
const validKeys = (list) => [...new Set(list.filter((k) => typeof k === "string" && KIND_KEY.test(k)))].slice(0, MAX_KINDS);

export function encodeFilters(state) {
  const hide = validKeys([...state.off].filter((k) => !DEFAULT_OFF.includes(k))).sort();
  const show = DEFAULT_OFF.filter((k) => !state.off.has(k)).sort();
  const opt = OPT_KEYS.filter((k) => Boolean(state.opts[k]) !== OPT_DEFAULTS[k]).map((k) => (OPT_DEFAULTS[k] ? `no${k.toLowerCase()}` : k.toLowerCase()));
  const params = {};
  if (!hide.length && !show.length && !opt.length) { params.f = "d"; return params; }
  params.f = "c";
  if (hide.length) params.hide = hide.join(",");
  if (show.length) params.show = show.join(",");
  if (opt.length) params.opt = opt.join(",");
  return params;
}

// `get` reads one parameter (URLSearchParams#get). Returns null when the link carries no filter state.
export function decodeFilters(get) {
  const f = get("f");
  if (f !== "d" && f !== "c") return null;
  const state = defaultState();
  if (f === "d") return state;
  const split = (v) => (v ? String(v).slice(0, 4000).split(",") : []);
  const hide = validKeys(split(get("hide")));
  const show = new Set(validKeys(split(get("show"))));
  state.off = new Set([...DEFAULT_OFF.filter((k) => !show.has(k)), ...hide]);
  for (const token of split(get("opt"))) {
    const off = token.startsWith("no");
    const key = OPT_KEYS.find((k) => k.toLowerCase() === (off ? token.slice(2) : token));
    if (key) state.opts[key] = !off;
  }
  return state;
}

// ---- what the browser remembers, per map ----------------------------------------------------------------------------------
const REMEMBER = "kynes.filter.v1.";
const SETS = "kynes.sets.v1.";
const MAP_KEY = /^[A-Za-z0-9_-]{1,40}$/;
const read = (storage, key) => { try { return JSON.parse(storage.getItem(key)); } catch { return null; } };
const write = (storage, key, value) => { try { storage.setItem(key, JSON.stringify(value)); } catch { /* storage blocked */ } };

function cleanOpts(opts) {
  const out = { ...OPT_DEFAULTS };
  if (opts && typeof opts === "object") for (const k of OPT_KEYS) if (typeof opts[k] === "boolean") out[k] = opts[k];
  return out;
}

export function loadRemembered(storage, mapKey) {
  if (!storage || !MAP_KEY.test(mapKey || "")) return null;
  const v = read(storage, REMEMBER + mapKey);
  if (!v || typeof v !== "object" || !Array.isArray(v.off)) return null;
  return { off: new Set(validKeys(v.off)), opts: cleanOpts(v.opts), open: Array.isArray(v.open) ? v.open.filter((k) => GROUP_KEYS.includes(k)) : null };
}
export function saveRemembered(storage, mapKey, state, open) {
  if (!storage || !MAP_KEY.test(mapKey || "")) return;
  write(storage, REMEMBER + mapKey, { off: validKeys([...state.off]), opts: state.opts, open: [...open].filter((k) => GROUP_KEYS.includes(k)) });
}

export function loadSets(storage, mapKey) {
  const empty = { list: [], def: null };
  if (!storage || !MAP_KEY.test(mapKey || "")) return empty;
  const v = read(storage, SETS + mapKey);
  if (!v || !Array.isArray(v.list)) return empty;
  const list = v.list.filter((s) => s && typeof s.name === "string" && s.name.trim() && Array.isArray(s.off)).slice(0, 12).map((s) => ({ name: s.name.trim().slice(0, 30), off: validKeys(s.off), opts: cleanOpts(s.opts) }));
  return { list, def: list.some((s) => s.name === v.def) ? v.def : null };
}
export function saveSets(storage, mapKey, sets) {
  if (!storage || !MAP_KEY.test(mapKey || "")) return;
  write(storage, SETS + mapKey, sets);
}
// Save the current state under a name (a name that exists is replaced; the newest twelve are kept).
export function withSet(sets, name, state) {
  const n = String(name || "").trim().slice(0, 30);
  if (!n) return sets;
  const list = sets.list.filter((s) => s.name !== n).concat({ name: n, off: validKeys([...state.off]), opts: cleanOpts(state.opts) }).slice(-12);
  return { list, def: sets.def };
}
export function withoutSet(sets, name) {
  const list = sets.list.filter((s) => s.name !== name);
  return { list, def: sets.def === name ? null : sets.def };
}
export function stateOfSet(set) { return { off: new Set(set.off), opts: cleanOpts(set.opts) }; }

// Which state a map opens with: the link, else the map's default saved filter, else what the browser remembered, else the default view.
export function openingState({ link, sets, remembered }) {
  if (link) return { state: link, from: "link" };
  const def = sets?.def && sets.list.find((s) => s.name === sets.def);
  if (def) return { state: stateOfSet(def), from: "default" };
  if (remembered) return { state: { off: remembered.off, opts: remembered.opts }, from: "remembered" };
  return { state: defaultState(), from: "default view" };
}
