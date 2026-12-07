// pinnedFetch.js -- a fetch for the two private links (Console, feed reader) that talks
// TLS 1.3 only and trusts exactly the certificate(s) the operator pinned.
//
// How the pin works: the file holds one or more PEM certificates (public, not secret). They are
// the ONLY trust anchors for the connection (no system store), and the server's certificate must
// also match one of them by SHA-256 fingerprint. A normally signed certificate for the same name
// is therefore refused, and so is an old protocol version. The host name is not compared: these
// links go to private addresses, and the pin is stronger than a name.
//
// The bearer token still travels inside the encrypted link. Rotation: put the next certificate in
// the same file beside the current one, roll the server over, then remove the old one.

import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import https from "node:https";
import { Readable } from "node:stream";

export class PinError extends Error {}

const PEM_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

// Reads a pin file: 1 to 4 certificates, none expired. Returns { pem, fingerprints }.
export function loadPins(file, { readFile = readFileSync, now = Date.now } = {}) {
  let text;
  try { text = String(readFile(file, "utf8")); } catch { throw new PinError("The certificate pin file could not be read."); }
  const blocks = text.match(PEM_BLOCK) || [];
  if (blocks.length < 1 || blocks.length > 4) throw new PinError("The certificate pin file must hold 1 to 4 PEM certificates.");
  if (/PRIVATE KEY/.test(text)) throw new PinError("The certificate pin file must hold certificates only, never a private key.");
  const fingerprints = new Set();
  for (const block of blocks) {
    let cert;
    try { cert = new X509Certificate(block); } catch { throw new PinError("The certificate pin file holds a certificate that cannot be parsed."); }
    if (Date.parse(cert.validTo) <= now()) throw new PinError("A pinned certificate has expired; replace it before the service can talk to that link.");
    fingerprints.add(cert.fingerprint256.toUpperCase());
  }
  return { pem: blocks.join("\n"), fingerprints };
}

// Returns a function with fetch's shape (GET only is needed). `url` must be https.
export function createPinnedFetch({ pem, fingerprints }, { connectTimeoutMs = 8000 } = {}) {
  const agent = new https.Agent({
    keepAlive: true,
    maxSockets: 8,
    minVersion: "TLSv1.3",
    maxVersion: "TLSv1.3",
    ca: pem,
    rejectUnauthorized: true,
    checkServerIdentity(_host, cert) {
      const fp = String(cert?.fingerprint256 || "").toUpperCase();
      return fingerprints.has(fp) ? undefined : new Error("The server certificate does not match the pin.");
    }
  });

  return function pinnedFetch(input, init = {}) {
    const url = input instanceof URL ? input : new URL(String(input));
    if (url.protocol !== "https:") return Promise.reject(new PinError("A pinned link must use https."));
    const method = String(init.method || "GET").toUpperCase();
    if (method !== "GET") return Promise.reject(new PinError("A pinned link is read-only (GET)."));
    return new Promise((resolve, reject) => {
      const req = https.request(url, { method, agent, headers: init.headers || {}, signal: init.signal, timeout: connectTimeoutMs }, (res) => {
        req.setTimeout(0); // the stream may stay open; the caller's own signal and watchdog bound it
        const status = res.statusCode || 0;
        const nullBody = status === 204 || status === 205 || status === 304;
        const headers = new Headers();
        for (const [k, v] of Object.entries(res.headers)) if (typeof v === "string") headers.set(k, v);
        if (nullBody) res.resume();
        resolve(new Response(nullBody ? null : Readable.toWeb(res), { status, headers }));
      });
      req.on("timeout", () => req.destroy(Object.assign(new Error("connect timeout"), { name: "TimeoutError" })));
      req.on("error", reject);
      req.end();
    });
  };
}
