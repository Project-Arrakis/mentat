// names.js -- what things are called, how they are grouped, how they are found.
//
// The game's markers have internal names (EcoLab, Hazard_Quicksand). Players
// know them as Imperial Testing Stations and so on. Everything the page shows
// or searches goes through classify().

// category key -> label, colour (fallback dot / halo), landmark (always drawn as a full icon with a label)
export const CATEGORIES = {
  station: { label: "Imperial Testing Stations", short: "Testing Stations", color: "#7fd1ff", landmark: true, group: "Destinations" },
  cave: { label: "Caves", short: "Caves", color: "#c9a7ff", landmark: true, group: "Destinations" },
  dungeon: { label: "Dungeons", short: "Dungeons", color: "#ff9a7a", landmark: true, group: "Destinations" },
  sietch: { label: "Sietches", short: "Sietches", color: "#ffd27a", landmark: true, group: "Destinations" },
  wreck: { label: "Shipwrecks", short: "Shipwrecks", color: "#b8c4cc", landmark: true, group: "Destinations" },
  trading: { label: "Trading & Taxis", short: "Trading", color: "#9be39b", landmark: true, group: "Destinations" },
  fortress: { label: "Fortresses", short: "Fortresses", color: "#ff7a7a", landmark: true, group: "Destinations" },
  poi: { label: "Points of Interest", short: "Points of Interest", color: "#e9d9a6", landmark: false, group: "Destinations" },
  trainer: { label: "Trainers", short: "Trainers", color: "#f2b0ff", landmark: false, group: "People" },
  house: { label: "House Representatives", short: "Houses", color: "#ffe08a", landmark: false, group: "People" },
  enemy: { label: "Enemy Camps & Outposts", short: "Enemy camps", color: "#ff5c5c", landmark: false, group: "Danger" },
  hazard: { label: "Hazard Zones", short: "Hazards", color: "#ff9d3d", landmark: false, group: "Danger" },
  ore: { label: "Ores & Metals", short: "Ore", color: "#8fb7d9", landmark: false, group: "Resources" },
  scrap: { label: "Scrap & Wrecks", short: "Scrap", color: "#a9a9a9", landmark: false, group: "Resources" },
  flora: { label: "Plants & Fibres", short: "Plants", color: "#8fd17a", landmark: false, group: "Resources" },
  spice: { label: "Spice Fields", short: "Spice", color: "#ff9a2e", landmark: true, group: "Spice" },
  spice_active: { label: "Spice Blows (active)", short: "Active spice", color: "#ffb347", landmark: true, group: "Spice" },
  flour: { label: "Flour Sand", short: "Flour sand", color: "#e8dcc0", landmark: false, group: "Spice" },
  field: { label: "Spice Blows (live)", short: "Blowing now", color: "#ffb347", landmark: true, group: "Spice", live: true },
  ship: { label: "Fallen Ships", short: "Fallen ships", color: "#d9e2e8", landmark: true, group: "Destinations", live: true },
  worm: { label: "Sandworms", short: "Worms", color: "#ff6a3d", landmark: true, group: "Live", live: true },
  breach: { label: "Worm breaches", short: "Breaches", color: "#ff6a3d", landmark: false, group: "Live", live: true },
  storm: { label: "Sandstorms", short: "Storms", color: "#e0b070", landmark: true, group: "Live", live: true },
  coriolis: { label: "Coriolis Storm", short: "Coriolis", color: "#e0b070", landmark: true, group: "Live", live: true },
  npc: { label: "NPCs", short: "NPCs", color: "#d98a8a", landmark: false, group: "Live", live: true },
  civilian: { label: "Civilians", short: "Civilians", color: "#9bb0d9", landmark: false, group: "Live", live: true },
  vehicle: { label: "Vehicles", short: "Vehicles", color: "#d9c28a", landmark: false, group: "Live", live: true },
  player: { label: "Players", short: "Players", color: "#ffffff", landmark: true, group: "Live", live: true }
};

export const GROUP_ORDER = ["Destinations", "Spice", "Resources", "People", "Danger", "Live"];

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

const MATERIALS = { azurite: "Copper", basalt: "Basalt", bauxite: "Aluminium", dolomite: "Carbon", erythrite: "Erythrite", jasmium: "Jasmium", magnetite: "Iron", rhyolite: "Granite", stravidium: "Stravidium", titanium: "Titanium" };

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
  return {
    uid: `s:${row.type}:${row.id}`,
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

// The picture for a static item, if the install has it.
export function iconFor(item, available) {
  if (item.live) {
    if (item.icon && available.has(item.icon)) return item.icon;
    if (item.cat === "player" && available.has("characters")) return "characters";
    if (item.cat === "field") return [item.sub === "flour" ? "floursand" : `spicefield${item.sub}`, "spicefieldlarge"].find((c) => available.has(c)) || null;
    if (item.cat === "ship") return ["shipwreck"].find((c) => available.has(c)) || null;
    return null;
  }
  const sub = item.sub;
  const candidates = [sub, sub.replace(/pickup$/, "ore"), sub.replace(/pickup$/, "rock")];
  if (item.cat === "spice" || item.cat === "spice_active") candidates.push("spicefieldlarge");
  if (item.cat === "flour") candidates.push("floursand");
  if (item.cat === "flora") candidates.push("plantfiber");
  if (item.cat === "station") candidates.push("ecolab");
  if (item.cat === "scrap") candidates.push("scrapmetalwreckage");
  if (item.cat === "wreck") candidates.push("shipwreck");
  if (item.cat === "enemy") candidates.push("enemycamp");
  if (item.cat === "poi") candidates.push("explorationpointofinterest");
  for (const c of candidates) if (c && available.has(c)) return c;
  return null;
}

export function matchesQuery(item, tokens) {
  for (const t of tokens) if (!item.hay.includes(t)) return false;
  return true;
}

export function tokensOf(query) {
  return String(query || "").toLowerCase().split(/[\s,]+/).filter(Boolean).slice(0, 6);
}
