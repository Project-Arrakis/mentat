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

// The Deep Desert has twelve world layouts (0..11) and the game picks one per week. When the operator names the live
// one (MENTAT_MAP_DD_LAYOUT) and that layout's picture is in the assets folder, the page draws the per-layout picture.
// Those pictures are renders of the game's map meshes in the exact tile square of the world: the frame below, NOT the
// Console's flat picture frame above. Same orientation as everywhere on the page: the picture's top row is the lowest
// y, so a world point maps to a pixel with no flip (px = (x - minX) / (maxX - minX) * W, py = (y - minY) / (maxY - minY) * H).
// The A1..I9 sector grid (place.js) is the game's own rectangle and does not move with the picture.
export const DD_LAYOUT_COUNT = 12;
export const DD_LAYOUT_FRAME = Object.freeze({ minX: -1270000, maxX: 1168400, minY: -1270000, maxY: 1168400 });

// "deep-desert-L06.webp" for layout 6.
export function ddLayoutImage(layout) {
  return `deep-desert-L${String(layout).padStart(2, "0")}.webp`;
}

// What the page is told about one map: its picture, its frame and (Deep Desert only) the layout number.
// `files` is the set of picture names the install has; `ddLayout` is the validated layout number or null.
export function mapEntry(map, files, ddLayout = null) {
  let image = map.image;
  let frame = { minX: map.minX, maxX: map.maxX, minY: map.minY, maxY: map.maxY };
  const layoutMap = map.key === "DeepDesert";
  if (layoutMap && Number.isInteger(ddLayout) && ddLayout >= 0 && ddLayout < DD_LAYOUT_COUNT && files.has(ddLayoutImage(ddLayout))) {
    image = ddLayoutImage(ddLayout);
    frame = { ...DD_LAYOUT_FRAME };
  }
  return {
    key: map.key, label: map.label, grid: Boolean(map.grid),
    ...(layoutMap ? { layout: Number.isInteger(ddLayout) ? ddLayout : null } : {}),
    bounds: frame,
    image: files.has(image) ? `/assets/${image}` : null,
    overlays: Object.fromEntries(Object.entries(map.overlays || {}).filter(([, f]) => files.has(f)).map(([k, f]) => [k, `/assets/${f}`]))
  };
}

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
