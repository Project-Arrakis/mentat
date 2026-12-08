#!/usr/bin/env node
// A stand-in for the Dune Docker Console, for developing and testing the map
// service without a game server:
//
//   node scripts/map-fake-console.js [--port 8088] [--key dak_00000000_fake]
//
// It answers only the routes the map service uses, requires the same Bearer
// key, and streams a moving world. It ALSO streams players and vehicles on
// purpose, so tests can prove the map service drops what it must not show.
// Everything here is invented; nothing is read from any game.

import http from "node:http";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { sectorForWorldPoint } from "../src/map/web/js/place.js";

const BOUNDS = {
  HaggaBasin: { minX: -456752, maxX: 354547, minY: -450630, maxY: 353821, realtime: "Survival_1" },
  DeepDesert: { minX: -1268450, maxX: 1158400, minY: -1261434, maxY: 1165416, realtime: "DeepDesert_1" },
  PolarCap_1: { minX: -203200, maxX: 203200, minY: -203200, maxY: 203200, realtime: "PolarCap_1" }
};

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const POI = {
  ore: ["AzuriteOre", "BasaltOre", "BauxiteOre", "DolomiteRock", "ErythriteOre", "JasmiumOre", "MagnetiteOre", "RhyoliteOre", "StravidiumOre", "TitaniumOre", "AzuritePickup"],
  scrap: ["ScrapMetalWreckage", "FuelCellWreckage"],
  flora: ["PlantFiber", "SaguaroSeed"],
  poi: ["Cave", "Dungeon", "ExplorationPointOfInterest", "Sietch", "EcoLab", "TradingPost", "Shipwreck"],
  house_representative: ["HouseRepresentativeWayku", "HouseRepresentativeSor", "HouseRepresentativeMoritani", "HouseRepresentativeKenola"],
  trainer: ["TrainerMentat", "TrainerSwordmaster", "TrainerBeneGesserit", "TrainerTrooper", "TrainerPlanetologist"],
  fortress: ["AtreidesFortress", "HarkonnenFortress"],
  hazard: ["Hazard_Quicksand", "Hazard_Radiation"],
  enemy: ["EnemyCamp", "EnemyOutpost", "EnemyLaborOutpost"]
};
const COUNTS = { ore: 90, scrap: 40, flora: 40, poi: 40, house_representative: 6, trainer: 8, fortress: 2, hazard: 12, enemy: 30 };

function place(map, r) {
  const b = BOUNDS[map];
  return { x: Math.round(b.minX + (0.04 + r() * 0.92) * (b.maxX - b.minX)), y: Math.round(b.minY + (0.04 + r() * 0.92) * (b.maxY - b.minY)) };
}

function poiRows(map) {
  const r = rng(map.length * 7919);
  const rows = [];
  for (const [type, subs] of Object.entries(POI)) {
    for (let i = 0; i < COUNTS[type]; i += 1) {
      const sub = subs[Math.floor(r() * subs.length)];
      const p = place(map, r);
      rows.push({ id: `${type}-${i}`, type, name: sub, subtype: sub, subtypeLabel: sub.replace(/([a-z])([A-Z])/g, "$1 $2"), map, ...p, z: 0, sector: map === "DeepDesert" ? sectorForWorldPoint(p.x, p.y) : null });
    }
  }
  return rows;
}

function spiceRows(map, t) {
  const r = rng(map.length * 104729);
  const rows = [];
  for (let i = 0; i < 18; i += 1) {
    const p = place(map, r);
    rows.push({ id: `field-${i}`, type: "spice", name: "Large Spice", subtype: "Large", map, ...p, z: null, confidence: "decoded" });
    // Every field blooms for a while, on its own rhythm.
    const phase = Math.floor(t / 45_000) + i * 3;
    if (phase % 7 === 0) rows.push({ id: `field-${i}`, type: "spice_active", name: "Active Large Spice", subtype: "Large", map, ...p, z: null, confidence: "decoded", partition_id: 1 });
    if (phase % 11 === 0) rows.push({ id: `flour-${i}`, type: "flour_sand", name: "Flour Sand", map, ...p, z: null, confidence: "decoded" });
  }
  return rows;
}

// ---- the moving world -------------------------------------------------------
function makeWorld() {
  const r = rng(42);
  const objects = [];
  let id = 100;
  const add = (map, k, c, speed, count) => {
    for (let i = 0; i < count; i += 1) {
      const p = place(map, r);
      objects.push({ i: id++, k, c, map, x: p.x, y: p.y, z: 0, heading: r() * Math.PI * 2, speed });
    }
  };
  add("DeepDesert", "worm", "BP_Crea_SandwormArrakis_C", 2200, 3);
  add("HaggaBasin", "worm", "BP_Crea_SandwormArrakis_C", 1800, 2);
  add("DeepDesert", "storm", "BP_Sandstorm_C", 600, 1);
  add("HaggaBasin", "npc", "BP_Npc_SoldierBase_C", 120, 25);
  add("HaggaBasin", "npc", "BP_Npc_InfectedBase_C", 150, 15);
  add("HaggaBasin", "civilian", "BP_Npc_CivilianBase_C", 60, 8);
  // Not for the public: the map service must drop these.
  add("HaggaBasin", "player", "BP_Player_C", 400, 3);
  add("HaggaBasin", "vehicle", "BP_Buggy_C", 900, 3);
  return objects;
}

function step(world, dt, r) {
  for (const o of world) {
    o.heading += (r() - 0.5) * 0.3;
    o.x += Math.cos(o.heading) * o.speed * dt;
    o.y += Math.sin(o.heading) * o.speed * dt;
    const b = BOUNDS[o.map];
    if (o.x < b.minX || o.x > b.maxX) o.heading = Math.PI - o.heading;
    if (o.y < b.minY || o.y > b.maxY) o.heading = -o.heading;
    o.x = Math.min(b.maxX, Math.max(b.minX, o.x));
    o.y = Math.min(b.maxY, Math.max(b.minY, o.y));
  }
}

// A stand-in for the game-host reader's output (docs/map.md "Feed contract"):
// fields cycle bubbling (302 s) -> erupted -> settled, ships fall (59 s) -> landed.
const FEED_SITES = [
  ["HaggaBasin", "large", -51000, -48000, 0], ["HaggaBasin", "small", -120000, 40000, 90],
  ["HaggaBasin", "flour", 60000, -90000, 200], ["DeepDesert", "large", -2700, -238500, 30],
  ["DeepDesert", "medium", 466300, -85300, 150]
];
const FEED_SHIPS = [["HaggaBasin", -20000, 90000, 20], ["DeepDesert", -34500, 726600, 100]];
// Worm breaches (invented sites; the feed reports one map, the Deep Desert): breaching 0-22 s, breached to 70 s,
// gone to 75 s, then no longer open, on a 120 s cycle. Each is the payload of a `worm` event.
const FEED_BREACHES = [[-310000, 215000, 0], [640000, -420000, 40], [-88000, 61000, 80]];
export function breachSnap(at = Date.now()) {
  const sec = Math.floor(at / 1000);
  const out = [];
  FEED_BREACHES.forEach(([x, y, off], n) => {
    const cycle = Math.floor((sec + off) / 120);
    const p = (sec + off) % 120;
    const [state, began] = p < 22 ? ["breaching", 0] : p < 70 ? ["breached", 22] : p < 75 ? ["gone", 70] : [null, 0];
    if (state) out.push({ id: String(cycle * 10 + n), state, x, y, at: sec - (p - began) });
  });
  return out;
}
export function feedSnap(at = Date.now()) {
  const objects = [];
  FEED_SITES.forEach(([map, c, x, y, off], n) => {
    const p = ((at / 1000) + off) % 600;
    const base = { i: `field:${n}`, k: "field", map, c, x, y, z: 2000 };
    if (p < 302) objects.push({ ...base, st: "pre", e: at + (302 - p) * 1000 });
    else if (p < 540) objects.push({ ...base, st: "bloom", e: at + (540 - p) * 1000, f: Math.round((1 - (p - 302) / 238) * 1000) / 1000 });
    else objects.push({ ...base, st: "post" });
  });
  FEED_SHIPS.forEach(([map, x, y, off], n) => {
    const p = ((at / 1000) + off) % 300;
    objects.push({ i: `ship:${n}`, k: "ship", map, c: "smallshipwreck", x, y, z: 1500, st: p < 59 ? "falling" : p < 240 ? "landed" : "waiting" });
  });
  return { t: at, objects };
}

// Invented accounts for the sign-in tests: SteamID64 -> its own bases and vehicles.
export const FAKE_OWNED = {
  "76561190000000001": [
    { kind: "base", id: "b1", name: "Fake Base One", map: "HaggaBasin", x: -120000, y: 40000, z: 100 },
    { kind: "vehicle", id: "v1", name: "Fake Ornithopter", map: "HaggaBasin", x: -118000, y: 41000, z: 300 }
  ],
  "76561190000000002": [
    { kind: "base", id: "b2", name: "Someone Else's Base", map: "DeepDesert", x: 5000, y: 5000, z: 0 }
  ]
};
export const sha256Hex = (s) => createHash("sha256").update(String(s)).digest("hex");

export function startFakeConsole({ port = 8088, key = "dak_00000000_fake", ownedKey = "dak_11111111_fakeowned", host = "127.0.0.1", tickMs = 200, feed = feedSnap, breaches = breachSnap } = {}) {
  // `feed` and `breaches` stand in for the feed reader's snapshot and its open breaches, so a test can stage exactly what the page should see.
  const world = makeWorld();
  const r = rng(7);
  const sources = Object.values(BOUNDS).map((b, index) => ({ map: b.realtime, partition: index + 1, ready: true, n: 0 }));
  const sourceIndex = (map) => Object.keys(BOUNDS).indexOf(map);
  const snap = () => ({ gen: 1, t: Date.now(), sources, objects: world.map((o) => ({ i: o.i, k: o.k, c: o.c, s: sourceIndex(o.map), x: o.x, y: o.y, z: o.z })) });
  const clients = new Set();
  const state = { down: false, rejectKey: false, ownedAsks: [], ownedUrls: [] };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    // Like the real Console: the owned route takes only the owned key, and that key takes nothing else.
    const wantKey = url.pathname === "/api/map/owned" ? ownedKey : key;
    if (req.headers.authorization !== `Bearer ${wantKey}` || state.rejectKey) {
      res.writeHead(401, { "content-type": "application/json" });
      return res.end('{"error":"unauthorized"}');
    }
    if (url.pathname === "/api/map/owned") {
      // Like the real Console: the hash comes in the x-account-hash header only (a URL would reach logs); a query value is not read.
      const hash = String(req.headers["x-account-hash"] || "");
      state.ownedAsks.push(hash);
      state.ownedUrls.push(req.url);
      if (!/^[0-9a-f]{64}$/.test(hash)) { res.writeHead(400, { "content-type": "application/json" }); return res.end('{"error":"bad hash"}'); }
      const id = Object.keys(FAKE_OWNED).find((s) => sha256Hex(s) === hash);
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(id ? { found: true, points: FAKE_OWNED[id] } : { found: false, points: [] }));
    }
    const map = url.searchParams.get("map") || "HaggaBasin";
    if (url.pathname === "/api/map/poi") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ capabilities: {}, rows: BOUNDS[map] ? poiRows(map) : [] }));
    }
    if (url.pathname === "/api/map/spice") {
      res.writeHead(200, { "content-type": "application/json" });
      const t = Date.now();
      return res.end(JSON.stringify({ capabilities: {}, currentSeed: "demo-seed-1", nextCycleAt: new Date(t + 3 * 3600_000 + 17 * 60_000).toISOString(), rows: BOUNDS[map] ? spiceRows(map, t) : [] }));
    }
    if (url.pathname === "/api/realtime/stream") {
      if (state.down) {
        res.writeHead(503, { "content-type": "application/json" });
        return res.end('{"error":"agent down"}');
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      res.write(`event: snap\ndata: ${JSON.stringify(snap())}\n\n`);
      clients.add(res);
      req.on("close", () => clients.delete(res));
      return undefined;
    }
    if (url.pathname === "/feed/v1/stream") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      const told = new Map(); // like the real feed: a breach's event goes out when its state changes
      const send = () => {
        res.write(`event: snap\ndata: ${JSON.stringify(feed())}\n\n`);
        for (const b of breaches()) {
          if (told.get(b.id) === b.state) continue;
          told.set(b.id, b.state);
          res.write(`event: worm\ndata: ${JSON.stringify(b)}\n\n`);
        }
      };
      send();
      const iv = setInterval(send, 2000);
      req.on("close", () => clearInterval(iv));
      return undefined;
    }
    res.writeHead(404);
    return res.end();
  });

  let ticks = 0;
  const timer = setInterval(() => {
    step(world, tickMs / 1000, r);
    ticks += 1;
    const frame = ticks % 50 === 0
      ? `event: snap\ndata: ${JSON.stringify(snap())}\n\n`
      : `event: pos\ndata: ${JSON.stringify({ gen: 1, t: Date.now(), d: world.map((o) => [o.i, o.x, o.y, o.z]), r: [] })}\n\n`;
    for (const c of clients) c.write(frame);
  }, tickMs);

  return new Promise((resolve) => server.listen(port, host, () => resolve({
    url: `http://${host}:${server.address().port}`,
    key,
    ownedKey,
    state,
    world,
    close() { clearInterval(timer); for (const c of clients) c.end(); server.closeAllConnections?.(); return new Promise((done) => server.close(done)); }
  })));
}

// pathToFileURL, not a hand-built file:// string: on Windows the path has a drive letter and backslashes.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
  const fake = await startFakeConsole({ port: Number(arg("port", 8088)), key: arg("key", "dak_00000000_fake") });
  console.log(`fake console on ${fake.url}  (key ${fake.key}, owned key ${fake.ownedKey})`);
}
