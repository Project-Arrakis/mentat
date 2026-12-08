// breach.js -- the one place that knows what a worm breach is. Pure functions,
// no DOM: the server (feed validator, Chronicle) and the browser (drawing,
// dossier, replay) share this file, so the two cannot disagree.
//
// A breach has a lifecycle and nothing else: breaching, has breached, gone.
// The page never learns why a worm acts, whom or what it is after, or when it
// will arrive anywhere, because the feed never carries it: the validator below
// drops any object that has a key outside the allow-list.

export const BREACH_STATES = Object.freeze(["breaching", "breached", "gone"]);

// The whole object a feed may send for a breach. `k` and `map` say what it is
// and where; the other five are the payload. Any other key rejects the object.
export const BREACH_KEYS = Object.freeze(["k", "map", "id", "state", "x", "y", "at"]);

const ID = /^[A-Za-z0-9._:-]{1,64}$/;
const COORD_LIMIT = 10_000_000; // world centimetres; the biggest map is about 2.5 million wide
const AT_MIN = 1_000_000_000; // unix seconds (2001)
const AT_MAX = 4_000_000_000; // unix seconds (2096)

// A breach object from the feed, or null. Strict on purpose: unknown keys,
// unknown states, non-numbers and odd ids are all refused, not repaired.
export function validateBreach(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const keys = Object.keys(raw);
  if (keys.length !== BREACH_KEYS.length || !keys.every((key) => BREACH_KEYS.includes(key))) return null;
  if (raw.k !== "worm" || typeof raw.map !== "string" || raw.map.length > 40) return null;
  if (typeof raw.id !== "string" || !ID.test(raw.id)) return null;
  if (!BREACH_STATES.includes(raw.state)) return null;
  const { x, y, at } = raw;
  if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (Math.abs(x) > COORD_LIMIT || Math.abs(y) > COORD_LIMIT) return null;
  if (typeof at !== "number" || !Number.isInteger(at) || at < AT_MIN || at > AT_MAX) return null;
  return { id: raw.id, state: raw.state, map: raw.map, x, y, at };
}

// How long each look lasts, measured from the moment the state began (`at`).
export const BREACH_TIMING = Object.freeze({
  churnMs: 45_000, // a breach runs about 13 to 29 s; one that never reports on settles here
  moundMs: 20_000, // the settled mound, at full strength
  scarFadeMs: 40_000, // then it fades
  goneFadeMs: 3_000 // "gone": removed after a short fade
});

// What to draw for a breach in `state`, `ageMs` after that state began.
// { phase: "churn" | "mound" | "fade" | "none", p: 0..1 progress, alpha: 0..1 }
// A state that never advances times out on the page: breaching settles into
// the mound after churnMs, and the mound fades out whatever the feed says.
export function breachLook(state, ageMs) {
  const age = Number.isFinite(ageMs) ? Math.max(0, ageMs) : 0;
  const T = BREACH_TIMING;
  if (state === "breaching") {
    if (age < T.churnMs) return { phase: "churn", p: age / T.churnMs, alpha: 1 };
    return breachLook("breached", age - T.churnMs);
  }
  if (state === "breached") {
    if (age < T.moundMs) return { phase: "mound", p: 0, alpha: 1 };
    if (age < T.moundMs + T.scarFadeMs) return { phase: "mound", p: (age - T.moundMs) / T.scarFadeMs, alpha: 1 - (age - T.moundMs) / T.scarFadeMs };
    return { phase: "none", p: 1, alpha: 0 };
  }
  if (state === "gone" && age < T.goneFadeMs) return { phase: "fade", p: age / T.goneFadeMs, alpha: 1 - age / T.goneFadeMs };
  return { phase: "none", p: 1, alpha: 0 };
}

// The only three words the page uses for a breach.
export const BREACH_LABELS = Object.freeze({ breaching: "Breaching", breached: "Has breached", gone: "Gone" });
export const breachLabel = (state) => BREACH_LABELS[state] || BREACH_LABELS.gone;

// Chronicle lines. `where` is a placePhrase(): "in sector F6".
export function breachLine(state, where) {
  return state === "breached" ? `A worm has breached ${where}.` : `A worm is breaching ${where}.`;
}

// "7 worm breaches in the last hour."
export const breachDigestLine = (n) => `${n} worm ${n === 1 ? "breach" : "breaches"} in the last hour.`;
