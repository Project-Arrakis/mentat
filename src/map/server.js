// server.js -- the public Express app. Read-only: GET and HEAD, nothing else.

import express from "express";
import { readdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { MAPS, MAP_KEYS, validMapKey } from "./catalog.js";
import { sseFrame } from "./sse.js";
import { createRateLimiter } from "./rateLimit.js";

const WEB_DIR = join(dirname(fileURLToPath(import.meta.url)), "web");
const ASSET_NAME = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,80}\.(png|webp|jpg|jpeg|svg)$/;
const MAX_SSE_BUFFER = 1_000_000;

// An IPv6 visitor holds a whole /64, so the rate-limit key is the /64: rotating inside it must not give a fresh bucket.
export function ipKey(ip) {
  const v = String(ip || "");
  if (!v.includes(":") || /^(::ffff:)?\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/i.test(v)) return v;
  const [head] = v.split("%");
  const parts = head.split(":");
  const gap = parts.indexOf("");
  const left = gap === -1 ? parts : parts.slice(0, gap);
  const groups = [...left, "0", "0", "0", "0"].slice(0, 4);
  return groups.map((g) => (g === "" ? "0" : g.toLowerCase().replace(/^0+(?=.)/, ""))).join(":") + "::/64";
}

export function clientIp(req, header) {
  if (header) {
    const value = req.headers[header];
    const first = String(Array.isArray(value) ? value[0] : value || "").split(",")[0].trim();
    if (first) return ipKey(first.slice(0, 64));
  }
  return ipKey(req.socket?.remoteAddress || "unknown");
}

const SECURITY_HEADERS = {
  "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; font-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cross-origin-resource-policy": "same-origin",
  "cross-origin-opener-policy": "same-origin",
  "permissions-policy": "geolocation=(), camera=(), microphone=(), payment=()"
};

export function createMapApp({ config, hub, store, auth = null, owned = null, now = Date.now }) {
  const app = express();
  app.disable("x-powered-by");
  app.set("etag", false);

  const apiLimit = createRateLimiter({ windowMs: 60_000, max: 240, now });
  const streamsByIp = new Map();
  let streamsTotal = 0;

  // Which pictures the install actually has (cached; the directory rarely changes).
  let assetCache = { at: 0, files: new Set() };
  function assetFiles() {
    if (!config.assetsDir) return new Set();
    if (now() - assetCache.at > 30_000) {
      let files = new Set();
      try {
        files = new Set(readdirSync(config.assetsDir).filter((f) => ASSET_NAME.test(f) && statSync(join(config.assetsDir, f)).isFile()));
      } catch {
        files = new Set();
      }
      assetCache = { at: now(), files };
    }
    return assetCache.files;
  }

  app.use((req, res, next) => {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    // Read-only, with one exception: signing out (a POST that must carry the CSRF token).
    const signOut = req.method === "POST" && req.path === "/auth/logout" && Boolean(auth);
    if (req.method !== "GET" && req.method !== "HEAD" && !signOut) {
      res.setHeader("allow", "GET, HEAD");
      return res.status(405).json({ error: "read-only" });
    }
    return next();
  });

  // ---- Sign in with Steam (optional: only when the service is configured for it) -----------
  const loginLimit = createRateLimiter({ windowMs: 60_000, max: 20, now });
  const ownedLimit = createRateLimiter({ windowMs: 60_000, max: 12, now });
  const noStore = (res) => { res.setHeader("cache-control", "private, no-store"); res.setHeader("vary", "Cookie"); };
  if (auth) {
    app.get("/auth/steam/login", (req, res) => {
      noStore(res);
      if (!loginLimit(clientIp(req, config.clientIpHeader))) return res.status(429).type("text/plain").send("Slow down.");
      const { location, setCookie } = auth.beginLogin();
      res.setHeader("set-cookie", setCookie);
      return res.redirect(302, location);
    });
    app.get("/auth/steam/return", async (req, res) => {
      noStore(res);
      if (!loginLimit(clientIp(req, config.clientIpHeader))) return res.status(429).type("text/plain").send("Slow down.");
      try {
        const { setCookie } = await auth.finishLogin(req);
        res.setHeader("set-cookie", setCookie);
        return res.redirect(302, "/?signin=ok");
      } catch {
        // No detail to the visitor: which check failed is not theirs to probe.
        // Only the login-state cookie: a failed return must not be able to sign a visitor out of a live session.
        res.setHeader("set-cookie", auth.clearState());
        return res.redirect(302, "/?signin=failed");
      }
    });
    app.post("/auth/logout", (req, res) => {
      noStore(res);
      const current = auth.session(req);
      if (!auth.allowsLogout(req, current)) return res.status(403).json({ error: "refused" });
      auth.revoke(current);
      res.setHeader("set-cookie", auth.clearCookies());
      return res.json({ ok: true });
    });
  }

  app.get("/healthz", (_req, res) => {
    res.setHeader("cache-control", "no-store");
    res.json({ ok: true });
  });

  const api = express.Router();
  api.use((req, res, next) => {
    res.setHeader("cache-control", "no-store");
    if (!apiLimit(clientIp(req, config.clientIpHeader))) {
      res.setHeader("retry-after", "30");
      return res.status(429).json({ error: "slow down" });
    }
    return next();
  });

  api.get("/config", (_req, res) => {
    const files = assetFiles();
    // icon key (lower-case name without extension) -> file name
    const icons = Object.fromEntries([...files].filter((f) => !/^(hagga-basin|deep-desert|polar-sink)/.test(f)).map((f) => [f.replace(/\.[^.]+$/, "").toLowerCase(), f]));
    res.json({
      maps: MAP_KEYS.map((key) => {
        const m = MAPS[key];
        return {
          key, label: m.label, grid: Boolean(m.grid),
          bounds: { minX: m.minX, maxX: m.maxX, minY: m.minY, maxY: m.maxY },
          image: files.has(m.image) ? `/assets/${m.image}` : null,
          overlays: Object.fromEntries(Object.entries(m.overlays || {}).filter(([, f]) => files.has(f)).map(([k, f]) => [k, `/assets/${f}`]))
        };
      }),
      icons,
      kinds: [...config.publicKinds, ...(config.feed?.kinds || [])],
      types: config.publicTypes,
      pushHz: config.pushHz,
      stormRadiusUu: config.stormRadiusUu,
      wormRingUu: config.wormRingUu,
      historyMinutes: 60,
      homeUrl: config.homeUrl || ""
    });
  });

  api.get("/data", async (req, res) => {
    const key = validMapKey(req.query.map);
    if (!key) return res.status(400).json({ error: "unknown map" });
    try {
      const data = await store.get(key);
      if (req.headers["if-none-match"] === data.etag) return res.status(304).end();
      res.setHeader("etag", data.etag);
      return res.json({ map: key, rows: data.rows, seed: data.seed, nextCycleAt: data.nextCycleAt, stale: data.stale });
    } catch {
      return res.status(503).json({ error: "The Console is not answering. Fixed places will return when it does." });
    }
  });

  api.get("/chronicle", (req, res) => {
    const key = req.query.map === undefined ? undefined : validMapKey(req.query.map);
    if (req.query.map !== undefined && !key) return res.status(400).json({ error: "unknown map" });
    const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 40));
    res.json({ events: hub.chronicle.recent(limit, { map: key }) });
  });

  api.get("/history", (req, res) => {
    const key = validMapKey(req.query.map);
    if (!key) return res.status(400).json({ error: "unknown map" });
    const since = Math.max(0, Number(req.query.since) || 0);
    res.json({ span: hub.historySpan(key), frames: hub.history(key, since).slice(-720) });
  });

  api.get("/status", (_req, res) => res.json(hub.status()));

  // Who is looking. Never carries the id or the hash; the CSRF token is for sign-out only.
  api.get("/me", (req, res) => {
    noStore(res);
    if (!auth || !owned) return res.json({ enabled: false, signedIn: false });
    const s = auth.session(req);
    return res.json(s ? { enabled: true, signedIn: true, csrf: s.csrf } : { enabled: true, signedIn: false });
  });

  // The signed-in player's own bases and vehicles. The hash comes only from the
  // signed cookie, never from the request.
  api.get("/owned", async (req, res) => {
    noStore(res);
    const s = auth && owned ? auth.session(req) : null;
    if (!s) return res.status(401).json({ error: "sign in first" });
    if (!ownedLimit(s.accountHash)) {
      res.setHeader("retry-after", "30");
      return res.status(429).json({ error: "slow down" });
    }
    try {
      return res.json(await owned.get(s.accountHash));
    } catch {
      return res.status(503).json({ error: "Your places could not be fetched just now." });
    }
  });

  api.get("/stream", (req, res) => {
    const key = validMapKey(req.query.map);
    if (!key) return res.status(400).json({ error: "unknown map" });
    const ip = clientIp(req, config.clientIpHeader);
    const mine = streamsByIp.get(ip) || 0;
    if (streamsTotal >= config.maxViewers || mine >= config.maxViewersPerIp) {
      res.setHeader("retry-after", "30");
      return res.status(429).json({ error: "too many viewers" });
    }
    streamsByIp.set(ip, mine + 1);
    streamsTotal += 1;
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
      connection: "keep-alive",
      ...SECURITY_HEADERS
    });
    res.write("retry: 3000\n\n");
    let closed = false;
    let unsubscribe = () => {};
    const heartbeat = setInterval(() => { if (!closed) res.write(": ping\n\n"); }, 15_000);
    function close() {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
      const left = (streamsByIp.get(ip) || 1) - 1;
      if (left > 0) streamsByIp.set(ip, left);
      else streamsByIp.delete(ip);
      streamsTotal -= 1;
      if (!res.writableEnded) res.end();
    }
    unsubscribe = hub.subscribe({
      map: key,
      send(event, payload) {
        if (closed) return;
        res.write(sseFrame(event, payload));
        if (res.writableLength > MAX_SSE_BUFFER) close(); // the viewer stopped reading
      }
    });
    req.on("close", close);
    res.on("close", close);
    return undefined;
  });

  app.use("/api/map", api);

  app.get("/assets/:name", (req, res) => {
    // Serve the name the directory listing gave us, never the request's own text:
    // the visitor only chooses which of our files, not what path is opened.
    const file = config.assetsDir && ASSET_NAME.test(req.params.name) ? [...assetFiles()].find((f) => f === req.params.name) : undefined;
    if (!file) return res.status(404).end();
    res.setHeader("cache-control", "public, max-age=86400");
    return res.sendFile(file, { root: config.assetsDir, dotfiles: "deny", acceptRanges: false }, (err) => {
      if (err && !res.headersSent) res.status(404).end();
    });
  });

  app.use(express.static(WEB_DIR, { dotfiles: "ignore", index: "index.html", maxAge: "5m", extensions: ["html"] }));
  app.use((_req, res) => res.status(404).type("text/plain").send("Not found"));
  return app;
}

