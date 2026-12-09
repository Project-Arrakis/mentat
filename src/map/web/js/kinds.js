// kinds.js -- which kind of thing an item is, and which group of the left panel holds the kind.
//
// Pure: no DOM, no imports. The panel, the renderer and the tests all read it.
//
// A "kind" is one row of the panel: a key (letters, digits, "-" and "_" only, so it can travel in the page link), a label,
// and the group it sits under. Groups follow the reference map panel: Points of interest, Spice, Resources, Objectives,
// Enemy bases, Representatives, Trainers, Trade & travel, Hazards, Other.

// Ore materials: the key a subtype starts with -> the name players know.
export const MATERIALS = { azurite: "Copper", basalt: "Basalt", bauxite: "Aluminium", dolomite: "Carbon", erythrite: "Erythrite", jasmium: "Jasmium", magnetite: "Iron", rhyolite: "Granite", stravidium: "Stravidium", titanium: "Titanium" };

export const GROUPS = Object.freeze([
  { key: "poi", label: "Points of interest", color: "#7fc4ff" },
  { key: "spice", label: "Spice", color: "#b58cff", always: true },
  { key: "resource", label: "Resources", color: "#5fbf8f", always: true },
  { key: "objective", label: "Objectives", color: "#f2c94c" },
  { key: "enemy", label: "Enemy bases", color: "#e8743b" },
  { key: "rep", label: "Representatives", color: "#a8d65a" },
  { key: "trainer", label: "Trainers", color: "#8fd4c1" },
  { key: "trade", label: "Trade & travel", color: "#d4a373" },
  { key: "hazard", label: "Hazards", color: "#d44444" },
  { key: "other", label: "Other", color: "#9aa4b2" }
]);

// The live layers of the beta: creatures (sandworms) and weather (storms). Nothing else is offered.
export const LIVE_LAYERS = Object.freeze([
  { key: "creatures", label: "Creatures", rows: [{ key: "live-worm", label: "Sandworms", title: "The sandworms the server reports now" }] },
  { key: "weather", label: "Weather", rows: [{ key: "live-storm", label: "Sandstorms", title: "The Coriolis and sandstorms the server reports now" }] }
]);

// Rows that are listed even when nothing of them is on the map, so a group does not look broken when it is empty.
// "Resources" waits for the resource feed; its rows say so instead of reading as zero.
const ORE_ROWS = Object.entries(MATERIALS).map(([m, label]) => [`res-${m}`, label]);
export const CANONICAL = Object.freeze({
  spice: [["spice-active", "Active blows"], ["spice-live", "Bubbling / erupting"], ["spice-idle", "Idle spice fields"]],
  resource: [...ORE_ROWS, ["res-scrapmetal", "Scrap metal"], ["res-fuelcell", "Fuel cell"], ["res-primrose", "Primrose"], ["res-brittlebush", "Brittle bush"], ["res-saguaro", "Saguaro"], ["res-flour", "Flour sand"]]
});

// What a row says in place of a count when there is nothing of it.
export const EMPTY_WORDS = Object.freeze({ resource: "none discovered this cycle", spice: "none right now" });

// Kinds that start switched off. Idle spice fields are the whole pool, not what is about to blow (mentat #500).
export const DEFAULT_OFF = Object.freeze(["spice-idle"]);

// Things the beta does not publish: they are never drawn and have no row.
export const BETA_HIDDEN = Object.freeze(new Set(["npc", "civilian", "vehicle", "player"]));

const slug = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 40);

// Static items (places and fields). `sub` is the lower-case alphanumeric subtype, `title` what the page calls it.
export function staticKind(cat, sub, title) {
  const s = slug(sub);
  const row = (key, group, label) => ({ key, group, label });
  switch (cat) {
    case "spice_active": return row("spice-active", "spice", "Active blows");
    case "spice": return row("spice-idle", "spice", "Idle spice fields");
    case "flour": return row("res-flour", "resource", "Flour sand");
    case "ore": {
      const m = Object.keys(MATERIALS).find((k) => s.startsWith(k));
      return m ? row(`res-${m}`, "resource", MATERIALS[m]) : row("res-ore-other", "resource", "Other ore");
    }
    case "scrap":
      if (s.startsWith("scrapmetal")) return row("res-scrapmetal", "resource", "Scrap metal");
      if (s.startsWith("fuelcell")) return row("res-fuelcell", "resource", "Fuel cell");
      return row(`res-${s || "scrap"}`, "resource", title);
    case "flora":
      if (s.startsWith("primrose")) return row("res-primrose", "resource", "Primrose");
      if (s.startsWith("brittle")) return row("res-brittlebush", "resource", "Brittle bush");
      if (s.startsWith("saguaro")) return row("res-saguaro", "resource", "Saguaro");
      return row(`res-${s || "plant"}`, "resource", title);
    case "station": case "cave": case "dungeon": case "sietch": case "wreck": return row(`poi-${cat}`, "poi", title);
    case "fortress": case "enemy": return row(`enemy-${s || cat}`, "enemy", title);
    case "house": return row(`rep-${s || "house"}`, "rep", title);
    case "trainer": return row(`trainer-${s || "trainer"}`, "trainer", title);
    case "trading": return row(`trade-${s || "trade"}`, "trade", title);
    case "hazard": return row(`hazard-${s || "hazard"}`, "hazard", title);
    default:
      if (/exploration|survey|pentashield|secretdoor/.test(s)) return row(`obj-${s}`, "objective", title);
      return row(`other-${s || "place"}`, "other", title);
  }
}

// Live items: one kind for all worms (and their breaches), one for all storms, the spice fields that are about to blow.
export function liveKind(cat) {
  switch (cat) {
    case "worm": case "breach": return "live-worm";
    case "storm": case "coriolis": return "live-storm";
    case "field": return "spice-live";
    case "ship": return "live-ship";
    default: return null;
  }
}

// Every kind key the panel lists (canonical rows and the live rows), for Show all and Hide all.
export const KIND_KEY = /^[a-z0-9_-]{1,48}$/;
