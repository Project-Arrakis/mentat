// chronicle.js -- turns changes in the world into short lines in the voice of
// a Mentat: "A great worm stirs in sector F6." The page shows them as a feed
// you can click to fly to; the same lines could later go to Discord.
//
// It only ever describes what the public feeds already show (worms, storms,
// spice), at the position the feed gives. It never sees players or vehicles.

import { placePhrase } from "./web/js/place.js";
import { breachLine, breachDigestLine } from "./web/js/breach.js";

const GONE_AFTER_MISSES = 3; // a worm that blinks out of memory for one pass is not "gone"

// Breaches come about 135 a day, in bursts. Each one gets its own line only while
// the Chronicle can bear it; past that they are folded into one digest line.
const BREACH_LINES_PER_MINUTE = 3; // own lines per map, in any 60 s
const BREACH_DIGEST_EVERY_MS = 5 * 60_000; // at most one digest per map in this time
const BREACH_REMEMBER_MS = 10 * 60_000; // a breach id seen in this time is not new again
const HOUR_MS = 60 * 60_000;

export function createChronicle({ max = 200 } = {}) {
  const log = [];
  let nextId = 1;
  // domain key -> { seen: Map(id -> {obj, misses}), baselined }
  const domains = new Map();

  function push(mapDef, type, x, y, text, t) {
    const entry = { id: nextId++, t, map: mapDef.key, type, x: Math.round(x), y: Math.round(y), text };
    log.push(entry);
    if (log.length > max) log.splice(0, log.length - max);
    return entry;
  }

  // Compares one pass of a set of {id, x, y} things against the last pass.
  function diff(domainKey, mapDef, items, t, rules) {
    let domain = domains.get(domainKey);
    const first = !domain;
    if (first) domains.set(domainKey, (domain = { seen: new Map() }));
    const events = [];
    const present = new Set();
    for (const item of items) {
      present.add(item.id);
      const known = domain.seen.get(item.id);
      if (known) {
        known.misses = 0;
        known.item = item;
      } else {
        domain.seen.set(item.id, { item, misses: 0 });
        // The first pass after (re)start only learns what is already there.
        if (!first) events.push(push(mapDef, rules.appeared.type, item.x, item.y, rules.appeared.text(placePhrase(mapDef, item.x, item.y), item), t));
      }
    }
    for (const [id, known] of domain.seen) {
      if (present.has(id)) continue;
      known.misses += 1;
      if (known.misses >= GONE_AFTER_MISSES) {
        domain.seen.delete(id);
        if (rules.gone) events.push(push(mapDef, rules.gone.type, known.item.x, known.item.y, rules.gone.text(placePhrase(mapDef, known.item.x, known.item.y), known.item), t));
      }
    }
    return events;
  }

  function breachState(mapKey) {
    const key = `${mapKey}:breach`;
    let br = domains.get(key);
    if (!br) domains.set(key, (br = { onsets: [], lines: [], known: new Map(), told: new Set(), suppressed: 0, lastDigest: -Infinity }));
    return br;
  }

  const WORM = {
    appeared: { type: "worm-stirs", text: (where) => `A great worm stirs ${where}.` },
    gone: { type: "worm-sinks", text: (where) => `The worm ${where} sinks beneath the sand.` }
  };
  const STORM = {
    appeared: { type: "storm-gathers", text: (where) => `A sandstorm gathers ${where}.` },
    gone: { type: "storm-dies", text: (where) => `The storm ${where} blows itself out.` }
  };
  const CORIOLIS = {
    appeared: { type: "coriolis-rises", text: (where) => `Coriolis winds rise ${where}.` },
    gone: { type: "coriolis-falls", text: (where) => `The Coriolis winds ${where} fall quiet.` }
  };
  const SPICE = {
    appeared: { type: "spice-blooms", text: (where, item) => `${item.size ? `A ${String(item.size).toLowerCase()} spice` : "Spice"} bloom erupts ${where}.` },
    gone: { type: "spice-settles", text: (where) => `The spice blow ${where} has settled.` }
  };

  return {
    // objects: realtime objects of one map.
    observeLive(mapDef, objects, t) {
      const events = [];
      for (const [kind, rules] of [["worm", WORM], ["storm", STORM], ["coriolis", CORIOLIS]]) {
        const items = objects.filter((o) => o.k === kind).map((o) => ({ id: o.i, x: o.x, y: o.y }));
        events.push(...diff(`${mapDef.key}:${kind}`, mapDef, items, t, rules));
      }
      return events;
    },
    // objects: the feed's fields and ships on one map. Only transitions the
    // feed actually shows are told (bubbling begins, erupts, a ship falls and
    // lands); the first pass and things that were already there say nothing.
    observeFeed(mapDef, objects, t) {
      const key = `${mapDef.key}:feed`;
      const prev = domains.get(key);
      const states = new Map(objects.map((o) => [o.i, o.st]));
      domains.set(key, { states });
      if (!prev) return [];
      const events = [];
      for (const o of objects) {
        const was = prev.states.get(o.i);
        const where = placePhrase(mapDef, o.x, o.y);
        if (o.k === "field") {
          const size = o.c === "flour" ? "flour sand" : `${o.c} spice`;
          if (o.st === "pre" && was !== "pre") {
            const mins = o.e > t ? Math.max(1, Math.round((o.e - t) / 60000)) : 5;
            events.push(push(mapDef, "spice-bubbles", o.x, o.y, `The ground bubbles ${where}. A ${size} blow will erupt in about ${mins} ${mins === 1 ? "minute" : "minutes"}.`, t));
          } else if (o.st === "bloom" && was === "pre") {
            events.push(push(mapDef, "spice-erupts", o.x, o.y, `A ${size} field erupts ${where}.`, t));
          }
        } else if (o.k === "ship") {
          if (o.st === "falling" && was !== "falling") events.push(push(mapDef, "ship-falls", o.x, o.y, `A ship falls from the sky ${where}.`, t));
          else if (o.st === "landed" && was === "falling") events.push(push(mapDef, "ship-lands", o.x, o.y, `The fallen ship ${where} has settled; its holds are open.`, t));
        }
      }
      return events;
    },
    // One breach event (the hub's {i, st, x, y} object). `live` is false for a replay of breaches
    // that were already open when the stream joined: those are learned, not told or counted.
    // Rate limit: three own lines per map per minute; the rest fold into one digest line.
    observeBreach(mapDef, o, t, live = true) {
      const br = breachState(mapDef.key);
      const events = [];
      const where = placePhrase(mapDef, o.x, o.y);
      const isNew = !br.known.has(o.i);
      const was = br.known.get(o.i)?.st;
      br.known.set(o.i, { at: t, st: o.st });
      if (isNew && o.st !== "gone" && live) {
        br.onsets.push(t);
        br.lines = br.lines.filter((at) => t - at < 60_000);
        if (br.lines.length < BREACH_LINES_PER_MINUTE) {
          br.lines.push(t);
          br.told.add(o.i);
          events.push(push(mapDef, o.st === "breached" ? "worm-breached" : "worm-breaching", o.x, o.y, breachLine(o.st, where), t));
        } else br.suppressed += 1;
      } else if (live && was === "breaching" && o.st === "breached" && br.told.has(o.i)) {
        events.push(push(mapDef, "worm-breached", o.x, o.y, breachLine("breached", where), t));
      }
      // "Gone" is shown on the map, not told: three lines per breach would bury the rest of the Chronicle.
      if (o.st === "gone") br.told.delete(o.i);
      br.onsets = br.onsets.filter((at) => t - at < HOUR_MS);
      for (const [id, v] of br.known) if (t - v.at >= BREACH_REMEMBER_MS) { br.known.delete(id); br.told.delete(id); }
      if (br.suppressed > 0 && t - br.lastDigest >= BREACH_DIGEST_EVERY_MS) {
        events.push(push(mapDef, "worm-breaches", 0, 0, breachDigestLine(br.onsets.length), t));
        br.suppressed = 0;
        br.lastDigest = t;
      }
      return events;
    },
    // rows: the map's spice rows (static store).
    observeSpice(mapDef, rows, t) {
      const items = rows
        .filter((r) => r.type === "spice_active" && Number.isFinite(r.x) && Number.isFinite(r.y))
        .map((r) => ({ id: String(r.id), x: r.x, y: r.y, size: r.subtype }));
      return diff(`${mapDef.key}:spice`, mapDef, items, t, SPICE);
    },
    // A new Coriolis seed means the storm has rewritten the Deep Desert.
    observeSeed(mapDef, seed, t) {
      const key = `${mapDef.key}:seed`;
      const known = domains.get(key);
      domains.set(key, { seed });
      if (!known || !seed || known.seed === seed) return [];
      return [push(mapDef, "coriolis-reset", 0, 0, `The Coriolis storm has scoured ${mapDef.label}; the sands are rewritten.`, t)];
    },
    recent(limit = 50, { map } = {}) {
      const rows = map ? log.filter((e) => e.map === map) : log;
      return rows.slice(-limit);
    }
  };
}
