// staticStore.js -- the map's fixed places and the spice fields, from the
// Console's two public-data routes:
//
//   /api/map/poi    ore, scrap, plants, points of interest, trainers, ...
//   /api/map/spice  spice pool, active blows, flour sand
//
// The route that returns actors (players, bases, storage, vehicles) is never
// called, and rows are copied field by field, so a Console change cannot make
// extra data flow to the public by accident.
//
// Fetches happen only while someone is looking (on demand, cached), and a
// failed refresh serves the last good copy marked stale.

import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { MAPS } from "./catalog.js";

const MAX_ROWS = 20_000;
const POI_TTL_MS = 5 * 60_000;
const SPICE_TTL_MS = 15_000;

const str = (v, n) => (typeof v === "string" && v ? v.slice(0, n) : undefined);

export function sanitizeRow(row, publicTypes) {
  if (!row || typeof row !== "object" || !publicTypes.has(row.type)) return null;
  const x = Number(row.x);
  const y = Number(row.y);
  if (!Number.isFinite(x) || !Number.isFinite(y) || row.id === undefined || row.id === null) return null;
  const z = Number(row.z);
  const out = { id: String(row.id).slice(0, 64), type: row.type, x: Math.round(x), y: Math.round(y) };
  if (Number.isFinite(z) && row.z !== null) out.z = Math.round(z);
  const name = str(row.name, 80);
  const subtype = str(row.subtype, 64);
  const label = str(row.subtypeLabel, 80);
  const sector = str(row.sector, 4);
  const confidence = str(row.confidence, 24);
  if (name) out.name = name;
  if (subtype) out.subtype = subtype;
  if (label) out.subtypeLabel = label;
  if (sector) out.sector = sector;
  if (confidence) out.confidence = confidence;
  return out;
}

// Extra places an operator generated from their own game files:
//   { "HaggaBasin": [ { "id": "x", "type": "poi", "subtype": "EcoLab", "name": "...", "x": 1, "y": 2 } ], "DeepDesert": [...] }
// Same sanitiser and the same public-type allow-list as the Console's rows; a
// row the Console also reports at the same place (within 90 uu) is not doubled.
export function createPlacesLoader(file, { readFile = readFileSync, stat = statSync, log = () => {} } = {}) {
  let cache = { mtime: 0, byMap: {} };
  return function load() {
    if (!file) return cache.byMap;
    try {
      const mtime = stat(file).mtimeMs;
      if (mtime !== cache.mtime) cache = { mtime, byMap: JSON.parse(String(readFile(file, "utf8"))) };
    } catch (error) {
      log("map.places.unreadable", { reason: error?.code || "invalid" });
    }
    return cache.byMap && typeof cache.byMap === "object" ? cache.byMap : {};
  };
}

const SAME_PLACE_UU = 90;

export function mergePlaces(consoleRows, placeRows) {
  const out = [...consoleRows];
  for (const p of placeRows) {
    const dup = consoleRows.some((r) => r.type === p.type && r.subtype === p.subtype && Math.hypot(r.x - p.x, r.y - p.y) <= SAME_PLACE_UU);
    if (!dup) out.push(p);
  }
  return out;
}

export function createStaticStore({ client, publicTypes, chronicle, announce = () => {}, now = Date.now, log = () => {}, places = () => ({}) }) {
  const allowed = new Set(publicTypes);
  const entries = new Map(); // mapKey -> { poi, spice, inflight, view }

  function entryFor(key) {
    let e = entries.get(key);
    if (!e) entries.set(key, (e = { key, poi: null, spice: null, inflight: null, view: null }));
    return e;
  }

  function clean(rows) {
    const out = [];
    for (const row of Array.isArray(rows) ? rows : []) {
      const c = sanitizeRow(row, allowed);
      if (c) out.push(c);
      if (out.length >= MAX_ROWS) break;
    }
    return out;
  }

  function rebuild(e) {
    const extra = clean(places()[e.key]).map((r) => ({ ...r, id: `p-${r.id}`.slice(0, 64) }));
    const rows = [...mergePlaces(e.poi?.rows || [], extra), ...(e.spice?.rows || [])];
    const body = { rows, seed: e.spice?.seed || null, nextCycleAt: e.spice?.nextCycleAt || null };
    const etag = `"${createHash("sha1").update(JSON.stringify(body)).digest("hex").slice(0, 16)}"`;
    e.view = { ...body, etag };
  }

  async function refresh(key, e) {
    const mapDef = MAPS[key];
    const t = now();
    const wantPoi = !e.poi || t - e.poi.at >= POI_TTL_MS;
    const wantSpice = !e.spice || t - e.spice.at >= SPICE_TTL_MS;
    const jobs = [];
    if (wantPoi) {
      jobs.push(client.getJson("/api/map/poi", { map: mapDef.actorMap }).then((body) => {
        e.poi = { rows: clean(body?.rows), at: now() };
      }));
    }
    if (wantSpice) {
      jobs.push(client.getJson("/api/map/spice", { map: mapDef.actorMap }).then((body) => {
        const rows = clean(body?.rows);
        const seed = typeof body?.currentSeed === "string" && body.currentSeed ? body.currentSeed.slice(0, 64) : null;
        const next = typeof body?.nextCycleAt === "string" && body.nextCycleAt ? body.nextCycleAt.slice(0, 40) : null;
        e.spice = { rows, seed, nextCycleAt: next, at: now() };
        const at = now();
        announce([...chronicle.observeSpice(mapDef, rows, at), ...chronicle.observeSeed(mapDef, seed, at)]);
      }));
    }
    const results = await Promise.allSettled(jobs);
    const failed = results.filter((r) => r.status === "rejected");
    for (const f of failed) log("map.static.refresh_failed", { map: key, route: f.reason?.route || "", status: f.reason?.status || 0 });
    rebuild(e);
    if (failed.length && !e.poi && !e.spice) throw failed[0].reason;
  }

  return {
    // { rows, seed, nextCycleAt, etag, stale }
    async get(key) {
      const e = entryFor(key);
      const fresh = e.poi && e.spice && now() - e.poi.at < POI_TTL_MS && now() - e.spice.at < SPICE_TTL_MS;
      if (!fresh) {
        const run = e.inflight || (e.inflight = refresh(key, e).finally(() => { e.inflight = null; }));
        // Stale-while-revalidate: only a first-ever load makes the visitor wait.
        if (!e.view) await run;
        else run.catch(() => {});
      }
      if (!e.view) throw new Error("no data");
      const stale = !(e.poi && e.spice && now() - e.spice.at < SPICE_TTL_MS * 4);
      return { ...e.view, stale };
    }
  };
}
