# PR Change Summary: signed unregister request (#526)

Third step toward unregister and role sync from the console, after #520 and #524.

- New signed route `POST /api/consoles/:guildId/unregister`, in
  `src/consoleUnregister.js`. Contract: `docs/multi-tenant-design.md`, "Unregister".
  Capabilities lists it as `unregister`.
- `removeGuildRegistration()` in `src/database.js` holds the whole removal;
  `unregisterConsole()` puts it in one transaction with the idempotency lookup, the
  checks and the stored result. The bot leaves after the commit, and
  `completeUnregisterResult()` then completes the stored result. Until then it says
  `failed` for the bot, which is also what a crash in between leaves behind.
- Pending owner confirmations and invites for the registration are dropped. A
  registration, invite or setup form that was waiting for Discord during the
  unregister is refused, so it cannot undo it.
- No new table; `SCHEMA_VERSION` stays 9.
- A request for a server that is known but not active no longer falls back to the
  host's own console (`src/guildAdapterConfig.js`).
- Operator action: none for the bot. The public proxy must forward the new path
  before a console can use it.
- Rollback: older code treats an unregistered server as not connected. What an
  unregister removed does not come back; the server registers again.
