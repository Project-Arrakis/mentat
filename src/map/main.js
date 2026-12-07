// main.js -- starts the public map service:  node src/map/main.js
// Separate from the Discord bot on purpose: a crash or a flood on the public
// page cannot take the bot down, and this process holds no Discord token.

import { loadMapConfig, MapConfigError } from "./config.js";
import { createConsoleClient } from "./consoleClient.js";
import { createFeedSource } from "./feedSource.js";
import { createRealtimeHub } from "./realtimeHub.js";
import { createStaticStore, createPlacesLoader } from "./staticStore.js";
import { createMapApp } from "./server.js";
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

const client = createConsoleClient({ baseUrl: config.consoleUrl, apiKey: config.apiKey });
const log = (event, fields) => logInfo(event, fields);
const hub = createRealtimeHub({
  client, allowedKinds: config.publicKinds, feedKinds: config.feed?.kinds || [], pushHz: config.pushHz, maxObjects: config.maxObjects, log
});
const store = createStaticStore({
  client, publicTypes: config.publicTypes, chronicle: hub.chronicle, announce: hub.announce, log,
  places: createPlacesLoader(config.placesFile, { log })
});
const app = createMapApp({ config, hub, store });

const server = app.listen(config.port, config.host, () => {
  logInfo("map.listening", { host: config.host, port: config.port, kinds: config.publicKinds, feed: Boolean(config.feed), assets: Boolean(config.assetsDir) });
});
hub.start();
const feedSource = config.feed
  ? createFeedSource({ client: createConsoleClient({ baseUrl: config.feed.url, apiKey: config.feed.token }), hub, log })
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
