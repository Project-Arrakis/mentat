// main.js -- starts the public map service:  node src/map/main.js
// Separate from the Discord bot on purpose: a crash or a flood on the public
// page cannot take the bot down, and this process holds no Discord token.

import { loadMapConfig, MapConfigError } from "./config.js";
import { createConsoleClient } from "./consoleClient.js";
import { createFeedSource } from "./feedSource.js";
import { createRealtimeHub } from "./realtimeHub.js";
import { createStaticStore, createPlacesLoader } from "./staticStore.js";
import { createMapApp } from "./server.js";
import { createAuth } from "./auth.js";
import { createOwnedSource } from "./ownedSource.js";
import { createPinnedFetch } from "./pinnedFetch.js";
import { logInfo, logError } from "../logger.js";

let config;
try {
  config = loadMapConfig();
} catch (error) {
  if (error instanceof MapConfigError) {
    console.error(`map: ${error.message}`);
    process.exit(2);
  }
  throw error;
}

if (config.ddLayoutIgnored) logInfo("map.dd_layout_ignored", { note: "MENTAT_MAP_DD_LAYOUT is not a whole number from 0 to 11; the flat Deep Desert picture stays" });

// A pinned link uses TLS 1.3 and trusts only the certificate the operator pinned; an unpinned one uses plain fetch.
const consoleFetch = config.consolePins ? createPinnedFetch(config.consolePins) : undefined;
const client = createConsoleClient({ baseUrl: config.consoleUrl, apiKey: config.apiKey, fetchImpl: consoleFetch });
const log = (event, fields) => logInfo(event, fields);
const hub = createRealtimeHub({
  client, allowedKinds: config.publicKinds, feedKinds: config.feed?.kinds || [], pushHz: config.pushHz, maxObjects: config.maxObjects, log
});
const store = createStaticStore({
  client, publicTypes: config.publicTypes, chronicle: hub.chronicle, announce: hub.announce, log,
  places: createPlacesLoader(config.placesFile, { log })
});
// Sign-in is off unless all three settings are present (see docs/map.md "Sign-in").
const auth = config.signIn ? createAuth({ publicUrl: config.signIn.publicUrl, secret: config.signIn.secret, ttlMs: config.signIn.sessionHours * 3_600_000, notBefore: config.signIn.notBefore }) : null;
const owned = config.signIn
  ? createOwnedSource({ client: createConsoleClient({ baseUrl: config.consoleUrl, apiKey: config.signIn.ownedKey, fetchImpl: consoleFetch }) })
  : null;
const app = createMapApp({ config, hub, store, auth, owned });

const server = app.listen(config.port, config.host, () => {
  logInfo("map.listening", { host: config.host, port: config.port, kinds: config.publicKinds, feed: Boolean(config.feed), signIn: Boolean(config.signIn), assets: Boolean(config.assetsDir) });
});
hub.start();
const feedSource = config.feed
  ? createFeedSource({ client: createConsoleClient({ baseUrl: config.feed.url, apiKey: config.feed.token, fetchImpl: config.feed.pins ? createPinnedFetch(config.feed.pins) : undefined }), hub, log })
  : null;
feedSource?.start();

function shutdown() {
  feedSource?.stop();
  hub.stop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
process.on("unhandledRejection", (error) => logError("map.unhandled_rejection", error));
