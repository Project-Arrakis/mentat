// ownedSource.js -- one signed-in player's own bases and vehicles, from the Console.
//
// Uses its own client (its own key, ownedmap:read) so the public key never gains
// this route. Answers are cached in memory for a few seconds, keyed by the hash,
// and handed only to the session that owns that hash. Nothing is written to disk
// and nothing is logged: the hash is a login handle and stays out of every log line.

import { MAP_KEYS } from "./catalog.js";

const KINDS = new Set(["base", "vehicle"]);
const MAX_POINTS = 200;
const MAX_CACHE = 500;

const finite = (n) => typeof n === "number" && Number.isFinite(n);

// Console rows say "HaggaBasin", "DeepDesert", "PolarCap_1"; the page's keys are ours.
function mapKeyFor(name) {
  const id = String(name || "").toLowerCase().replace(/_\d+$/, "");
  return MAP_KEYS.find((k) => k.toLowerCase() === id) || null;
}

// Copy field by field; drop whatever is not one of our maps, kinds or numbers.
export function sanitizeOwned(body) {
  const points = [];
  for (const row of Array.isArray(body?.points) ? body.points : []) {
    const map = mapKeyFor(row?.map);
    if (!KINDS.has(row?.kind) || !map || !finite(row.x) || !finite(row.y)) continue;
    points.push({
      kind: row.kind,
      id: String(row.id ?? "").slice(0, 32),
      name: String(row.name ?? "").slice(0, 80),
      map,
      x: row.x,
      y: row.y,
      z: finite(row.z) ? row.z : 0
    });
    if (points.length >= MAX_POINTS) break;
  }
  return { found: body?.found === true, points };
}

export function createOwnedSource({ client, cacheMs = 20_000, now = Date.now }) {
  const cache = new Map(); // hash -> { at, value }
  return {
    async get(accountHash) {
      const hit = cache.get(accountHash);
      if (hit && now() - hit.at < cacheMs) return hit.value;
      // The hash goes in a header, never the URL: URLs end up in proxy and access logs.
      const value = sanitizeOwned(await client.getJson("/api/map/owned", undefined, { "x-account-hash": accountHash }));
      if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value);
      cache.set(accountHash, { at: now(), value });
      return value;
    }
  };
}
