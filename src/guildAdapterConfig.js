// Which console the adapter client asks for a guild (multi-tenant mode).
import { getGuild } from "./database.js";

// Returns AdapterClient's getGuildConfig. For a guild that is known but not
// active it throws instead of returning null: AdapterClient would then use the
// host's own console and token. A command, a confirm button or a Steam link can
// still be under way when a guild is unregistered or removes the bot
// (mentat#526). A guild that was never registered returns null, as before.
export function createGuildConfigResolver(db, config) {
  return (guildId) => {
    const guild = getGuild(db, guildId);
    if (!guild) return null;
    if (guild.status !== "active") throw new Error("This server is not connected to a console.");
    return {
      adapter: {
        baseUrl: guild.console_url,
        token: guild.adapter_token,
        timeoutMs: config.adapter.timeoutMs,
        paths: config.adapter.paths,
        methods: config.adapter.methods
      }
    };
  };
}
