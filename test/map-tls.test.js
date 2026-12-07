// Pinned TLS on the two private links (Console, feed reader): TLS 1.3 only, only the pinned certificate is trusted.
// Certificates are made at test time with openssl (nothing secret is committed); without openssl the tests skip.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { PinError, createPinnedFetch, loadPins } from "../src/map/pinnedFetch.js";
import { createConsoleClient } from "../src/map/consoleClient.js";
import { loadMapConfig, MapConfigError } from "../src/map/config.js";

let hasOpenssl = true;
try { execFileSync("openssl", ["version"], { stdio: "ignore" }); } catch { hasOpenssl = false; }
const opts = { skip: !hasOpenssl && "openssl is not installed" };

const KEY = "dak_11111111_abcdefghijklmnopqrstuvwx";
const dir = mkdtempSync(path.join(tmpdir(), "map-tls-"));
test.after(() => rmSync(dir, { recursive: true, force: true }));

function makeCert(name, days = 30) {
  const keyFile = path.join(dir, `${name}.key`);
  const certFile = path.join(dir, `${name}.crt`);
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", keyFile, "-out", certFile,
    "-days", String(days), "-subj", `/CN=${name}`, "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore" });
  return { key: readFileSync(keyFile, "utf8"), cert: readFileSync(certFile, "utf8"), certFile };
}

function serve({ key, cert }, extra = {}) {
  return new Promise((resolve) => {
    const server = https.createServer({ key, cert, ...extra }, (req, res) => {
      if (req.url === "/api/ping") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: true, auth: req.headers.authorization === `Bearer ${KEY}` }));
      } else if (req.url === "/feed/v1/stream") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("event: snap\ndata: {}\n\n");
        res.end();
      } else { res.statusCode = 404; res.end(); }
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, base: `https://127.0.0.1:${server.address().port}/` }));
  });
}
const close = (s) => new Promise((r) => { s.closeAllConnections?.(); s.close(r); });

test("a pinned link carries the request and the bearer token to the pinned server", opts, async () => {
  const good = makeCert("good");
  const { server, base } = await serve(good);
  try {
    const client = createConsoleClient({ baseUrl: base, apiKey: KEY, fetchImpl: createPinnedFetch(loadPins(good.certFile)) });
    assert.deepEqual(await client.getJson("/api/ping"), { ok: true, auth: true });
    const stream = await client.openStream("/feed/v1/stream");
    let text = "";
    for await (const chunk of stream.body) text += Buffer.from(chunk).toString();
    assert.match(text, /event: snap/);
  } finally { await close(server); }
});

test("a server whose certificate is not the pinned one is refused, and no token is sent to it", opts, async () => {
  const pinned = makeCert("pinned");
  const other = makeCert("other");
  let sawToken = false;
  const { server, base } = await serve(other);
  server.on("request", (req) => { if (req.headers.authorization) sawToken = true; });
  try {
    const client = createConsoleClient({ baseUrl: base, apiKey: KEY, fetchImpl: createPinnedFetch(loadPins(pinned.certFile)) });
    await assert.rejects(() => client.getJson("/api/ping"), /failed \(network\)/);
    assert.equal(sawToken, false);
  } finally { await close(server); }
});

test("a certificate that is normally signed but not pinned is refused (the system store is not trusted)", opts, async () => {
  const pinned = makeCert("pinned2");
  const { server, base } = await serve(makeCert("stranger"));
  try {
    const f = createPinnedFetch(loadPins(pinned.certFile));
    await assert.rejects(() => f(new URL("/api/ping", base), { headers: {} }));
  } finally { await close(server); }
});

test("a server that only speaks TLS 1.2 is refused", opts, async () => {
  const good = makeCert("old");
  const { server, base } = await serve(good, { minVersion: "TLSv1.2", maxVersion: "TLSv1.2" });
  try {
    const f = createPinnedFetch(loadPins(good.certFile));
    await assert.rejects(() => f(new URL("/api/ping", base), { headers: {} }));
  } finally { await close(server); }
});

test("a plain-http address is refused by the pinned fetch, and nothing is sent", opts, async () => {
  const good = makeCert("plain");
  let hit = false;
  const server = http.createServer((_req, res) => { hit = true; res.end("x"); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const f = createPinnedFetch(loadPins(good.certFile));
    await assert.rejects(() => f(`http://127.0.0.1:${server.address().port}/api/ping`, {}), PinError);
    assert.equal(hit, false);
  } finally { await close(server); }
});

test("a pin file may hold the next certificate beside the current one", opts, async () => {
  const a = makeCert("rot-a");
  const b = makeCert("rot-b");
  const both = path.join(dir, "both.pem");
  writeFileSync(both, a.cert + b.cert);
  const { server, base } = await serve(b);
  try {
    const f = createPinnedFetch(loadPins(both));
    assert.equal((await f(new URL("/api/ping", base), { headers: {} })).status, 200);
  } finally { await close(server); }
});

test("a pin file with a private key, no certificate, or an expired certificate is refused", opts, () => {
  const c = makeCert("bad");
  const withKey = path.join(dir, "withkey.pem");
  writeFileSync(withKey, c.cert + c.key);
  assert.throws(() => loadPins(withKey), /never a private key/);
  const empty = path.join(dir, "empty.pem");
  writeFileSync(empty, "nothing here\n");
  assert.throws(() => loadPins(empty), /1 to 4 PEM certificates/);
  assert.throws(() => loadPins(c.certFile, { now: () => Date.now() + 90 * 86_400_000 }), /expired/);
  assert.throws(() => loadPins(path.join(dir, "missing.pem")), /could not be read/);
});

const baseEnv = (extra = {}) => ({ MENTAT_MAP_CONSOLE_URL: "https://127.0.0.1:8443", MENTAT_MAP_API_KEY_FILE: "/k", ...extra });
const readKey = () => KEY;

test("config: a pin needs https, the require-tls switch refuses plain http on both links, an https pin loads", opts, () => {
  const c = makeCert("cfg");
  assert.throws(() => loadMapConfig(baseEnv({ MENTAT_MAP_CONSOLE_URL: "http://127.0.0.1:8088", MENTAT_MAP_CONSOLE_CERT_FILE: c.certFile }), { readFile: readKey }), MapConfigError);
  assert.throws(() => loadMapConfig(baseEnv({ MENTAT_MAP_CONSOLE_URL: "http://127.0.0.1:8088", MENTAT_MAP_REQUIRE_TLS: "1" }), { readFile: readKey }), /https/);
  const feedEnv = { MENTAT_MAP_FEED_URL: "http://10.0.0.5:9000", MENTAT_MAP_FEED_TOKEN_FILE: "/t" };
  const readBoth = (f) => (f === "/t" ? "t".repeat(24) : KEY);
  assert.throws(() => loadMapConfig(baseEnv({ ...feedEnv, MENTAT_MAP_REQUIRE_TLS: "1" }), { readFile: readBoth }), /MENTAT_MAP_FEED_URL must be an https/);
  assert.throws(() => loadMapConfig(baseEnv({ ...feedEnv, MENTAT_MAP_FEED_URL: "http://10.0.0.5:9000", MENTAT_MAP_FEED_CERT_FILE: c.certFile }), { readFile: readBoth }), /MENTAT_MAP_FEED_URL must be an https/);
  const cfg = loadMapConfig(baseEnv({ MENTAT_MAP_CONSOLE_CERT_FILE: c.certFile, MENTAT_MAP_FEED_URL: "https://10.0.0.5:9000", MENTAT_MAP_FEED_TOKEN_FILE: "/t", MENTAT_MAP_FEED_CERT_FILE: c.certFile, MENTAT_MAP_REQUIRE_TLS: "true" }), { readFile: readBoth });
  assert.ok(cfg.consolePins.fingerprints.size === 1);
  assert.ok(cfg.feed.pins.fingerprints.size === 1);
  const plain = loadMapConfig(baseEnv({ MENTAT_MAP_CONSOLE_URL: "http://127.0.0.1:8088" }), { readFile: readKey });
  assert.equal(plain.consolePins, null);
});

test("config: a bad pin file is a config error that names the setting", opts, () => {
  const empty = path.join(dir, "empty2.pem");
  writeFileSync(empty, "x\n");
  assert.throws(() => loadMapConfig(baseEnv({ MENTAT_MAP_CONSOLE_CERT_FILE: empty }), { readFile: readKey }), /MENTAT_MAP_CONSOLE_URL: .*PEM certificates/);
});
