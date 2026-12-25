# PR Change Summary: signed registration read (#523)

Second step toward unregister and role sync from the console, after #520.

- New signed route `GET /api/consoles/:guildId/registration?consoleUrlHash=...`:
  status, `keyMatches`, `roleMappingHash`, `updatedAt`. Contract:
  `docs/multi-tenant-design.md`, "Registration read".
- `roleMappingHash()` in `src/guildRoles.js`, with vectors in
  `test/fixtures/console-control-v1.json` (`roleMappingVectors`, and `consoleUrlVectors` for the URL hash).
- `createConsoleControlAuth()` now returns a function that is called once per
  route. Only a route that asks for it (`allowUnregistered`) lets the key of an
  unregistered server through.
- New table `console_registration_tombstones`. Nothing writes to it yet; the
  unregister step will, through `saveConsoleTombstone()`. `SCHEMA_VERSION` stays
  9, for the reasons given in #520.
- Operator action: none.
- Rollback: older code ignores the table. `scripts/rollback-console-control.js`
  removes it together with the other console control tables; run it before the
  code goes back.
