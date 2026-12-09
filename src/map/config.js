// config.js -- environment parsing for the public Dune map service.
//
// The map service is a separate process from the Discord bot (its own systemd
// unit, its own port, no Discord token). It holds one read-only Console API
// key and nothing else of value. Every setting is validated at start so a
// typo fails loudly instead of quietly widening what the public can see.

import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { SecretFileError, createSecretReader } from "./secretFile.js";
import { PinError, loadPins } from "./pinnedFetch.js";

// A secret reader that fails with a config error that says why (an age problem), and with the plain
// "could not be read" otherwise.
function readText(readFile, file, setting) {
  try {
    return String(readFile(file, "utf8")).trim();
  } catch (error) {
    if (error instanceof SecretFileError) throw new MapConfigError(`${setting}: ${error.message}`);
    throw new MapConfigError(`${setting} could not be read.`);
  }
}

// What the Console's realtime stream can carry (console/api/src/services/realtime.js).
export const REALTIME_KINDS = Object.freeze(["worm", "storm", "coriolis", "npc", "civilian", "vehicle", "player"]);

// What /api/map/poi and /api/map/spice can carry. Actor rows (players, bases,
// storage, vehicles) are NOT in this list: the service never calls the route
// that returns them, so they cannot leak by a filter bug.
export const STATIC_TYPES = Object.freeze([
  "spice", "spice_active", "flour_sand",
  "ore", "scrap", "flora",
  "poi", "house_representative", "trainer", "fortress", "hazard", "enemy"
]);

// Safe defaults for a PUBLIC page: the world and its dangers, nobody's
// whereabouts. Players and vehicles reveal where people are (and so where
// their bases are); the operator must opt in to either, by name.
export const DEFAULT_PUBLIC_KINDS = Object.freeze(["worm", "storm", "coriolis", "npc", "civilian"]);

// What the optional second source (the kynes-feed reader on the game host,
// see docs/map.md "Feed contract") may add. States are allow-listed too.
export const FEED_KINDS = Object.freeze(["field", "ship", "worm"]);
export const FEED_STATES = Object.freeze({
  field: Object.freeze(["pre", "bloom", "post"]),
  ship: Object.freeze(["falling", "landed", "waiting"]),
  // A worm breach: its whole lifecycle, and nothing about why (see web/js/breach.js).
  worm: Object.freeze(["breaching", "breached", "gone"])
});

const KEY_PATTERN = /^dak_[0-9a-f]{8}_[A-Za-z0-9_-]+$/;

export class MapConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "MapConfigError";
  }
}

function list(value, fallback, allowed, name) {
  if (value === undefined || value === null || String(value).trim() === "") return [...fallback];
  const items = [...new Set(String(value).split(",").map((s) => s.trim()).filter(Boolean))];
  for (const item of items) {
    if (!allowed.includes(item)) throw new MapConfigError(`${name}: unknown value "${item.slice(0, 40)}". Allowed: ${allowed.join(", ")}.`);
  }
  return items;
}

function int(value, fallback, { min, max, name }) {
  if (value === undefined || String(value).trim() === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new MapConfigError(`${name} must be a whole number from ${min} to ${max}.`);
  return n;
}

// Plain http carries the API key, so it is accepted only where the traffic
// cannot leave the operator's own network: loopback, private ranges, or a
// bare/.local/.internal host name (the Services VLAN case). Anything else
// must be https.
export function isPrivateHost(hostname) {
  const host = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  const family = isIP(host);
  if (family === 4) {
    const [a, b] = host.split(".").map(Number);
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (family === 6) return host === "::1" || /^f[cd]/.test(host);
  return !host.includes(".") || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".lan");
}

export function parseServiceUrl(value, name = "MENTAT_MAP_CONSOLE_URL") {
  let url;
  try {
    url = new URL(String(value || ""));
  } catch {
    throw new MapConfigError(`${name} must be an absolute URL such as http://192.168.20.10:8088.`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new MapConfigError(`${name} must not contain a user name, password, query or fragment.`);
  }
  if (url.protocol === "http:") {
    if (!isPrivateHost(url.hostname)) {
      throw new MapConfigError(`${name}: plain http is accepted only for a loopback, private-network or internal host name, because the API key travels in it. Use https.`);
    }
  } else if (url.protocol !== "https:") {
    throw new MapConfigError(`${name} must use http (private network only) or https.`);
  }
  if (url.pathname !== "/") throw new MapConfigError(`${name} must not have a path.`);
  return url;
}

export const parseConsoleUrl = (value) => parseServiceUrl(value, "MENTAT_MAP_CONSOLE_URL");

export function readApiKey(file, readFile = readFileSync) {
  if (!file) throw new MapConfigError("MENTAT_MAP_API_KEY_FILE is required (a file holding one Console API key, a line starting with dak_).");
  const text = readText(readFile, file, "MENTAT_MAP_API_KEY_FILE");
  if (!KEY_PATTERN.test(text)) throw new MapConfigError("MENTAT_MAP_API_KEY_FILE does not hold a Console API key (one line starting with dak_).");
  return text;
}

// The feed has its own bearer token: one line, printable, no spaces.
export function readFeedToken(file, readFile = readFileSync) {
  const text = readText(readFile, file, "MENTAT_MAP_FEED_TOKEN_FILE");
  if (!/^[A-Za-z0-9._~+/=-]{16,256}$/.test(text)) throw new MapConfigError("MENTAT_MAP_FEED_TOKEN_FILE must hold one token of 16 to 256 URL-safe characters.");
  return text;
}

// Where the "back to the home page" link goes: an absolute https address
// without credentials, or empty (no link).
export function parseHomeUrl(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  let url;
  try { url = new URL(raw); } catch { throw new MapConfigError("MENTAT_MAP_HOME_URL must be an absolute https address."); }
  if (url.protocol !== "https:" || url.username || url.password) throw new MapConfigError("MENTAT_MAP_HOME_URL must be an https address without a user name or password.");
  return url.href;
}

// Optional sign-in (Steam) and the private "your bases and vehicles" layer. All three
// settings together switch it on; any one alone is a configuration mistake.
export function readSecret(file, readFile = readFileSync) {
  const text = readText(readFile, file, "MENTAT_MAP_SESSION_SECRET_FILE");
  if (!/^[A-Za-z0-9._~+/=-]{32,256}$/.test(text)) throw new MapConfigError("MENTAT_MAP_SESSION_SECRET_FILE must hold one secret of 32 to 256 URL-safe characters.");
  return text;
}

// Sessions issued before this time are refused: an ISO date such as 2026-12-07T08:00:00Z. Empty means no cut-off.
export function parseNotBefore(value) {
  const raw = String(value || "").trim();
  if (!raw) return 0;
  const t = Date.parse(raw);
  if (!/^\d{4}-\d{2}-\d{2}/.test(raw) || !Number.isFinite(t)) throw new MapConfigError("MENTAT_MAP_SESSIONS_NOT_BEFORE must be a date such as 2026-12-07T08:00:00Z.");
  return t;
}

// The live Deep Desert layout, 0 to 11 (see docs/map.md). Unset or anything else means "not named": the flat picture stays.
// Never throws: a typo must not stop the service, it only leaves the old picture.
export function parseDdLayout(value) {
  const raw = String(value ?? "").trim();
  if (!/^\d{1,2}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= 0 && n < 12 ? n : null;
}

export function parsePublicUrl(value) {
  let url;
  try { url = new URL(String(value || "")); } catch { throw new MapConfigError("MENTAT_MAP_PUBLIC_URL must be an absolute https address, such as https://kynes.example.org."); }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if ((url.protocol !== "https:" && !(local && url.protocol === "http:")) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new MapConfigError("MENTAT_MAP_PUBLIC_URL must be the bare https origin of the public page (http only for localhost).");
  }
  return url.origin;
}

// A link is "pinned" when its certificate file is set: https only, TLS 1.3 only, and only that certificate is trusted
// (see pinnedFetch.js). MENTAT_MAP_REQUIRE_TLS=1 refuses plain http on both links even without a pin.
function linkTls(name, url, certFile, requireTls, readPlain) {
  const file = String(certFile || "").trim();
  if ((file || requireTls) && url.protocol !== "https:") {
    throw new MapConfigError(`${name} must be an https address when a certificate pin or MENTAT_MAP_REQUIRE_TLS is set.`);
  }
  if (!file) return null;
  try {
    return loadPins(file, { readFile: readPlain });
  } catch (error) {
    if (error instanceof PinError) throw new MapConfigError(`${name}: ${error.message}`);
    throw error;
  }
}

export function loadMapConfig(env = process.env, { readFile = createSecretReader(env), readPlain = readFileSync } = {}) {
  const consoleUrl = parseConsoleUrl(env.MENTAT_MAP_CONSOLE_URL);
  const requireTls = /^(1|true|yes)$/i.test(String(env.MENTAT_MAP_REQUIRE_TLS || "").trim());
  const consolePins = linkTls("MENTAT_MAP_CONSOLE_URL", consoleUrl, env.MENTAT_MAP_CONSOLE_CERT_FILE, requireTls, readPlain);
  const apiKey = readApiKey(env.MENTAT_MAP_API_KEY_FILE, readFile);
  const host = String(env.MENTAT_MAP_HOST || "127.0.0.1").trim();
  const publicKinds = list(env.MENTAT_MAP_PUBLIC_KINDS, DEFAULT_PUBLIC_KINDS, REALTIME_KINDS, "MENTAT_MAP_PUBLIC_KINDS");
  const publicTypes = list(env.MENTAT_MAP_PUBLIC_TYPES, STATIC_TYPES, STATIC_TYPES, "MENTAT_MAP_PUBLIC_TYPES");
  const trustHeader = String(env.MENTAT_MAP_CLIENT_IP_HEADER || "").trim().toLowerCase();
  if (trustHeader && !/^[a-z0-9-]{1,64}$/.test(trustHeader)) throw new MapConfigError("MENTAT_MAP_CLIENT_IP_HEADER must be a header name such as cf-connecting-ip.");
  // Optional second source (spice-field state, fallen ships). Off unless a URL is set.
  const feedRaw = String(env.MENTAT_MAP_FEED_URL || "").trim();
  let feed = null;
  if (feedRaw) {
    if (!env.MENTAT_MAP_FEED_TOKEN_FILE) throw new MapConfigError("MENTAT_MAP_FEED_TOKEN_FILE is required when MENTAT_MAP_FEED_URL is set.");
    const feedUrl = parseServiceUrl(feedRaw, "MENTAT_MAP_FEED_URL");
    feed = {
      url: feedUrl.href,
      pins: linkTls("MENTAT_MAP_FEED_URL", feedUrl, env.MENTAT_MAP_FEED_CERT_FILE, requireTls, readPlain),
      token: readFeedToken(env.MENTAT_MAP_FEED_TOKEN_FILE, readFile),
      kinds: list(env.MENTAT_MAP_FEED_KINDS, FEED_KINDS, FEED_KINDS, "MENTAT_MAP_FEED_KINDS")
    };
  }
  // Optional second Console key (ownedmap:read only), the session secret and the public address.
  const signInSet = [env.MENTAT_MAP_PUBLIC_URL, env.MENTAT_MAP_SESSION_SECRET_FILE, env.MENTAT_MAP_OWNED_KEY_FILE].map((v) => String(v || "").trim());
  let signIn = null;
  if (signInSet.some(Boolean)) {
    if (!signInSet.every(Boolean)) throw new MapConfigError("Sign-in needs MENTAT_MAP_PUBLIC_URL, MENTAT_MAP_SESSION_SECRET_FILE and MENTAT_MAP_OWNED_KEY_FILE together.");
    const ownedKey = readApiKey(signInSet[2], readFile);
    if (ownedKey === apiKey) throw new MapConfigError("MENTAT_MAP_OWNED_KEY_FILE must hold a different key from MENTAT_MAP_API_KEY_FILE (the public key must never gain the owned route).");
    signIn = {
      publicUrl: parsePublicUrl(signInSet[0]),
      secret: readSecret(signInSet[1], readFile),
      ownedKey,
      sessionHours: int(env.MENTAT_MAP_SESSION_HOURS, 12, { min: 1, max: 168, name: "MENTAT_MAP_SESSION_HOURS" }),
      notBefore: parseNotBefore(env.MENTAT_MAP_SESSIONS_NOT_BEFORE)
    };
  }
  return {
    signIn,
    feed,
    host,
    port: int(env.MENTAT_MAP_PORT, 3102, { min: 1, max: 65535, name: "MENTAT_MAP_PORT" }),
    consoleUrl: consoleUrl.href,
    consolePins,
    apiKey,
    assetsDir: String(env.MENTAT_MAP_ASSETS_DIR || "").trim(),
    // Optional JSON file of extra fixed places (see docs/map.md). Same sanitiser as the Console's rows.
    placesFile: String(env.MENTAT_MAP_PLACES_FILE || "").trim(),
    ddLayout: parseDdLayout(env.MENTAT_MAP_DD_LAYOUT),
    ddLayoutIgnored: String(env.MENTAT_MAP_DD_LAYOUT || "").trim() !== "" && parseDdLayout(env.MENTAT_MAP_DD_LAYOUT) === null,
    publicKinds,
    publicTypes,
    pushHz: int(env.MENTAT_MAP_PUSH_HZ, 2, { min: 1, max: 10, name: "MENTAT_MAP_PUSH_HZ" }),
    maxViewers: int(env.MENTAT_MAP_MAX_VIEWERS, 200, { min: 1, max: 5000, name: "MENTAT_MAP_MAX_VIEWERS" }),
    maxViewersPerIp: int(env.MENTAT_MAP_MAX_VIEWERS_PER_IP, 4, { min: 1, max: 100, name: "MENTAT_MAP_MAX_VIEWERS_PER_IP" }),
    maxObjects: int(env.MENTAT_MAP_MAX_OBJECTS, 5000, { min: 100, max: 100000, name: "MENTAT_MAP_MAX_OBJECTS" }),
    // Visual aids only; the game does not report either radius.
    stormRadiusUu: int(env.MENTAT_MAP_STORM_RADIUS_UU, 60000, { min: 1000, max: 2000000, name: "MENTAT_MAP_STORM_RADIUS_UU" }),
    wormRingUu: int(env.MENTAT_MAP_WORM_RING_UU, 20000, { min: 1000, max: 500000, name: "MENTAT_MAP_WORM_RING_UU" }),
    clientIpHeader: trustHeader,
    homeUrl: parseHomeUrl(env.MENTAT_MAP_HOME_URL)
  };
}
