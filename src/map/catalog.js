// catalog.js -- the maps the page can show.
//
// Bounds are the Console's own LIVE_MAP_CONFIGS (console/api/src/duneDb.js):
// the world rectangle the map picture covers. They are numbers, not art. The
// picture files are NOT in this repository: they come from the Console's
// install through scripts/sync-map-assets.sh (see docs/map.md), so no game art
// is redistributed from here.
//
// refreshFromConsole() lets a newer Console correct these without a release.

export const MAPS = Object.freeze({
  HaggaBasin: {
    key: "HaggaBasin", label: "Hagga Basin", actorMap: "HaggaBasin", realtime: ["survival_1"],
    image: "hagga-basin.png", minX: -456752.21, maxX: 354547.46, minY: -450630.14, maxY: 353821.95
  },
  DeepDesert: {
    key: "DeepDesert", label: "The Deep Desert", actorMap: "DeepDesert", realtime: ["deepdesert_1"],
    image: "deep-desert.png", minX: -1268450, maxX: 1158400, minY: -1261434, maxY: 1165416, grid: true
  },
  PolarCap: {
    key: "PolarCap", label: "Polar Sink", actorMap: "PolarCap_1", realtime: ["polarcap_1"],
    image: "polar-sink.webp", overlays: { iceShelf: "polar-sink-ice-shelf.webp" },
    minX: -203200, maxX: 203200, minY: -203200, maxY: 203200
  }
});

export const MAP_KEYS = Object.freeze(Object.keys(MAPS));

// "Survival_1" -> "HaggaBasin". Story maps, hubs, dungeons and the overmap are
// not on this page, so they map to null and their objects are dropped.
export function mapKeyForRealtime(name) {
  const id = String(name || "").toLowerCase();
  for (const map of Object.values(MAPS)) if (map.realtime.includes(id)) return map.key;
  return null;
}

// A feed names its map the way the Console does: the actorMap ("HaggaBasin"),
// the realtime source ("Survival_1") or our own key.
export function mapKeyForFeed(name) {
  const id = String(name || "").toLowerCase();
  for (const map of Object.values(MAPS)) {
    if (id === map.key.toLowerCase() || id === map.actorMap.toLowerCase() || map.realtime.includes(id)) return map.key;
  }
  return null;
}

export function validMapKey(key) {
  return typeof key === "string" && Object.hasOwn(MAPS, key) ? key : null;
}

function finite(n) {
  return typeof n === "number" && Number.isFinite(n);
}

// Console bounds win when they are sane; otherwise the built-in ones stay.
export function mergeConsoleBounds(consoleMaps) {
  const out = {};
  for (const [key, base] of Object.entries(MAPS)) {
    const c = consoleMaps && typeof consoleMaps === "object" ? consoleMaps[key] : null;
    const ok = c && finite(c.minX) && finite(c.maxX) && finite(c.minY) && finite(c.maxY) && c.maxX > c.minX && c.maxY > c.minY;
    out[key] = ok ? { ...base, minX: c.minX, maxX: c.maxX, minY: c.minY, maxY: c.maxY } : { ...base };
  }
  return out;
}
