// names.js -- what things are called, how they are grouped, how they are found.
//
// The game's markers have internal names (EcoLab, Hazard_Quicksand). Players
// know them as Imperial Testing Stations and so on. Everything the page shows
// or searches goes through classify().

import { MATERIALS, staticKind, liveKind } from "./kinds.js";

// category key -> label, colour (fallback dot / halo), landmark (always drawn as a full icon with a label)
export const CATEGORIES = {
  station: { label: "Imperial Testing Stations", short: "Testing Stations", color: "#7fd1ff", landmark: true },
  cave: { label: "Caves", short: "Caves", color: "#c9a7ff", landmark: true },
  dungeon: { label: "Dungeons", short: "Dungeons", color: "#ff9a7a", landmark: true },
  sietch: { label: "Sietches", short: "Sietches", color: "#ffd27a", landmark: true },
  wreck: { label: "Shipwrecks", short: "Shipwrecks", color: "#b8c4cc", landmark: true },
  trading: { label: "Trading & Taxis", short: "Trading", color: "#9be39b", landmark: true },
  fortress: { label: "Fortresses", short: "Fortresses", color: "#ff7a7a", landmark: true },
  poi: { label: "Points of Interest", short: "Points of Interest", color: "#e9d9a6", landmark: false },
  trainer: { label: "Trainers", short: "Trainers", color: "#f2b0ff", landmark: false },
  house: { label: "House Representatives", short: "Houses", color: "#ffe08a", landmark: false },
  enemy: { label: "Enemy Camps & Outposts", short: "Enemy camps", color: "#ff5c5c", landmark: false },
  hazard: { label: "Hazard Zones", short: "Hazards", color: "#ff9d3d", landmark: false },
  ore: { label: "Ores & Metals", short: "Ore", color: "#8fb7d9", landmark: false },
  scrap: { label: "Scrap & Wrecks", short: "Scrap", color: "#a9a9a9", landmark: false },
  flora: { label: "Plants & Fibres", short: "Plants", color: "#8fd17a", landmark: false },
  spice: { label: "Spice Fields", short: "Spice", color: "#ff9a2e", landmark: true },
  spice_active: { label: "Spice Blows (active)", short: "Active spice", color: "#ffb347", landmark: true },
  flour: { label: "Flour Sand", short: "Flour sand", color: "#e8dcc0", landmark: false },
  field: { label: "Spice Blows (live)", short: "Blowing now", color: "#ffb347", landmark: true, live: true },
  ship: { label: "Fallen Ships", short: "Fallen ships", color: "#d9e2e8", landmark: true, live: true },
  worm: { label: "Sandworms", short: "Worms", color: "#ff6a3d", landmark: true, live: true },
  breach: { label: "Worm breaches", short: "Breaches", color: "#ff6a3d", landmark: false, live: true },
  storm: { label: "Sandstorms", short: "Storms", color: "#e0b070", landmark: true, live: true },
  coriolis: { label: "Coriolis Storm", short: "Coriolis", color: "#e0b070", landmark: true, live: true },
  npc: { label: "NPCs", short: "NPCs", color: "#d98a8a", landmark: false, live: true },
  civilian: { label: "Civilians", short: "Civilians", color: "#9bb0d9", landmark: false, live: true },
  vehicle: { label: "Vehicles", short: "Vehicles", color: "#d9c28a", landmark: false, live: true },
  player: { label: "Players", short: "Players", color: "#ffffff", landmark: true, live: true }
};


// Words people type -> categories. Matching is on the haystack, so "lab" finds testing stations.
const SYNONYMS = {
  station: "testing station imperial lab laboratory ecolab eco lab research facility",
  cave: "cave cavern grotto hollow",
  dungeon: "dungeon instance",
  sietch: "sietch fremen settlement",
  wreck: "shipwreck wreck crashed ship fallen",
  trading: "trade trading post vendor shop taxi",
  fortress: "fortress fort stronghold atreides harkonnen",
  poi: "point of interest poi exploration landmark",
  trainer: "trainer teacher mentat swordmaster bene gesserit trooper planetologist skill",
  house: "house landsraad representative",
  enemy: "enemy camp outpost bandit hostile labor",
  hazard: "hazard danger quicksand radiation drumsand",
  ore: "ore metal mining mine rock resource node",
  scrap: "scrap wreckage salvage metal resource",
  flora: "plant fibre fiber flora saguaro primrose resource",
  spice: "spice melange field blow bloom harvest",
  spice_active: "spice melange active blow bloom erupt harvest now",
  flour: "flour sand",
  field: "spice melange bubbling bubble erupt eruption blow bloom active harvest countdown flour sand",
  ship: "fallen ship shipwreck wreck crashed crash falling landed loot encounter",
  worm: "worm sandworm shai-hulud shai hulud maker danger",
  breach: "worm sandworm breach breaching breached surfaced shai-hulud",
  storm: "storm sandstorm weather",
  coriolis: "coriolis storm weather",
  npc: "npc soldier infected enemy",
  civilian: "civilian",
  vehicle: "vehicle buggy bike ornithopter thopter",
  player: "player"
};

export function humanize(raw) {
  return String(raw || "")
    .replace(/^BP_/i, "").replace(/_C$/i, "").replace(/^(Crea|Npc|Hazard)_/i, "")
    .replace(/[_-]+/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/\s+/g, " ").trim() || "Unknown";
}

const key = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");

function staticCategory(row) {
  const sub = key(row.subtype || row.name);
  switch (row.type) {
    case "ore": return "ore";
    case "scrap": return /shipwreck|wreck/.test(sub) && !/wreckage/.test(sub) ? "wreck" : "scrap";
    case "flora": return "flora";
    case "trainer": return "trainer";
    case "house_representative": return "house";
    case "fortress": return "fortress";
    case "hazard": return "hazard";
    case "enemy": return "enemy";
    case "spice": return "spice";
    case "spice_active": return "spice_active";
    case "flour_sand": return "flour";
    case "poi":
      if (/ecolab/.test(sub)) return "station";
      if (/cave/.test(sub)) return "cave";
      if (/dungeon/.test(sub)) return "dungeon";
      if (/sietch/.test(sub)) return "sietch";
      if (/shipwreck/.test(sub)) return "wreck";
      if (/tradingpost|taxi/.test(sub)) return "trading";
      return "poi";
    default: return "poi";
  }
}

function staticTitle(row, cat) {
  if (cat === "station") return "Imperial Testing Station";
  const sub = key(row.subtype || row.name);
  if (cat === "ore") {
    const material = Object.keys(MATERIALS).find((m) => sub.startsWith(m));
    if (material) return `${MATERIALS[material]}${/pickup/.test(sub) ? " (loose)" : ""}`;
  }
  if (cat === "spice") return `${row.subtype || "Large"} spice field`;
  if (cat === "spice_active") return `Active ${String(row.subtype || "").toLowerCase() || "spice"} blow`.replace("  ", " ");
  if (cat === "flour") return "Flour sand";
  if (cat === "house") return humanize(row.subtype || row.name).replace(/^House Representative\s*/i, "House ") || "House Representative";
  return row.subtypeLabel && !/^[A-Z][a-z]+[A-Z_]/.test(row.subtypeLabel) ? row.subtypeLabel : humanize(row.subtype || row.name || row.type);
}

export function classifyStatic(row) {
  const cat = staticCategory(row);
  const title = staticTitle(row, cat);
  const info = CATEGORIES[cat];
  const kind = staticKind(cat, key(row.subtype || row.name), title);
  return {
    uid: `s:${row.type}:${row.id}`,
    kk: kind.key,
    group: kind.group,
    kindLabel: kind.label,
    live: false,
    cat,
    title,
    kind: info.short,
    x: row.x, y: row.y, z: row.z,
    sector: row.sector || null,
    subtype: row.subtype || "",
    sub: key(row.subtype || row.name),
    confidence: row.confidence || "",
    hay: `${title} ${info.label} ${row.subtype || ""} ${row.name || ""} ${SYNONYMS[cat] || ""} ${row.sector || ""}`.toLowerCase(),
    raw: row
  };
}

const VEHICLE_ICONS = [[/assault/i, "assaultornivehicle"], [/ornithopter|thopter/i, "ornithoptervehicle"], [/sandbike|bike/i, "sandbikevehicle"], [/buggy/i, "buggyvehicle"], [/crawler/i, "sandcrawlervehicle"], [/tread/i, "treadwheelvehicle"], [/carrier/i, "carriervehicle"], [/container|cargo/i, "cargocontainervehicle"], [/tank/i, "regis_tank_icon"]];

export function classifyLive(o) {
  const cat = CATEGORIES[o.k] ? o.k : "npc";
  let title = CATEGORIES[cat].label;
  let sub = key(o.c);
  if (cat === "worm") title = "Sandworm";
  else if (cat === "storm") title = "Sandstorm";
  else if (cat === "coriolis") title = "Coriolis storm";
  else if (cat === "civilian") title = "Civilian";
  else if (cat === "player") title = "Player";
  else if (cat === "field") title = o.c === "flour" ? "Flour sand field" : `${o.c.charAt(0).toUpperCase()}${o.c.slice(1)} spice field`;
  else if (cat === "ship") title = "Fallen ship";
  else if (cat === "breach") title = "Worm breach";
  else if (cat === "npc") title = /infect/i.test(o.c) ? "Infected" : humanize(o.c).replace(/ Base$/, "");
  else if (cat === "vehicle") title = humanize(o.c).replace(/ Vehicle$/, "");
  if (cat === "field" || cat === "ship") sub = key(o.c);
  if (cat === "npc") sub = /infect/i.test(o.c) ? "infected" : key(title);
  const info = CATEGORIES[cat];
  return {
    uid: `l:${o.i}`,
    kk: liveKind(cat),
    live: true,
    cat,
    title,
    kind: info.short,
    id: o.i,
    sub,
    icon: cat === "vehicle" ? (VEHICLE_ICONS.find(([re]) => re.test(o.c))?.[1] || "sandbikevehicle") : null,
    hay: `${title} ${info.label} ${o.c} ${SYNONYMS[cat] || ""}`.toLowerCase()
  };
}

// The picture of a kind, in the order to try. The names are the game's own map-marker pictures as the Console keeps them
// (lower-case file name without the extension); a kind with no entry here, or whose picture is not installed, falls back to
// the picture named like its subtype and then to a coloured dot. These are the roles the reference map gives the same kinds.
// Sandworms, storms, hazards and ships use the game's own marker textures (named like the reference map names them), drawn on
// a ring in the Console's style. Kinds with NO game picture found (they keep their dot or glyph): bank, control points,
// checkpoints, loot containers, the tax collector, fire and poison hazards, and six House representatives. scripts/map-icons.txt
// lists the files to copy; the test suite keeps the two in step.
export const ICON_BY_KIND = Object.freeze({
  "res-azurite": ["azuriteore"], "res-basalt": ["basaltore"], "res-bauxite": ["bauxiteore"], "res-dolomite": ["dolomiterock"],
  "res-erythrite": ["erythriteore"], "res-jasmium": ["jasmiumore"], "res-magnetite": ["magnetiteore"], "res-rhyolite": ["rhyoliteore"],
  "res-stravidium": ["stravidiumore"], "res-titanium": ["titaniumore"],
  "res-scrapmetal": ["scrapmetalwreckage"], "res-fuelcell": ["fuelcellwreckage"],
  "res-primrose": ["primrosefield"], "res-brittlebush": ["plantfiber"], "res-saguaro": ["resourcesaguarorawr"], "res-plantfiber": ["plantfiber"],
  "res-flour": ["floursand"],
  "spice-active": ["spicefieldlarge"], "spice-idle": ["spicefieldlarge"], "spice-live": ["spicefieldlarge"],
  "poi-station": ["ecolab"], "poi-cave": ["cave"], "poi-dungeon": ["dungeon"], "poi-sietch": ["sietch"], "poi-wreck": ["shipwreck"],
  "live-ship": ["smallshipwreck", "shipwreck"],
  "live-worm": ["mapsandworm"], "live-storm": ["mapsandstorm"],
  "hazard-hazardquicksand": ["hazard_quicksand"], "hazard-hazarddrumsand": ["hazard_drumsand"], "hazard-hazardradiation": ["hazard_radiation"]
});

// Pictures by item category when the kind has none and the subtype names no picture.
const ICON_BY_CAT = { enemy: "enemycamp", poi: "explorationpointofinterest" };

export function iconFor(item, available) {
  if (item.live && item.cat === "field") return [item.sub === "flour" ? "floursand" : `spicefield${item.sub}`, "spicefieldlarge"].find((c) => available.has(c)) || null;
  const byKind = ICON_BY_KIND[item.kk];
  if (byKind) { const hit = byKind.find((c) => available.has(c)); if (hit) return hit; }
  if (item.live) return null;
  const sub = item.sub;
  for (const c of [sub, sub.replace(/pickup$/, "ore"), sub.replace(/pickup$/, "rock"), ICON_BY_CAT[item.cat]]) if (c && available.has(c)) return c;
  return null;
}

// The picture of a row of the panel: from an item of the kind if there is one, else from the kind alone.
export function iconForKind(kk, sampleItem, available) {
  if (sampleItem) return iconFor(sampleItem, available);
  return (ICON_BY_KIND[kk] || []).find((c) => available.has(c)) || null;
}

export function matchesQuery(item, tokens) {
  for (const t of tokens) if (!item.hay.includes(t)) return false;
  return true;
}

export function tokensOf(query) {
  return String(query || "").toLowerCase().split(/[\s,]+/).filter(Boolean).slice(0, 6);
}
