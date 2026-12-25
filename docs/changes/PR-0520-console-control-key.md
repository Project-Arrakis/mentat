# PR Change Summary: control key and signed console requests (#519)

First step toward unregister, a registration read and roles v2 from the console.
No signed route exists yet.

- A console can send a `controlKey` with its registration. It is separate from
  the adapter token, stored only encrypted, never returned, and valid only for
  the registration it came with.
- `src/consoleControlSignature.js` (format) and `src/consoleControlAuth.js`
  (verification, limits, capabilities). Contract: `docs/multi-tenant-design.md`,
  "Console control requests". Vectors: `test/fixtures/console-control-v1.json`.
- New `GET /api/consoles/capabilities`.
- Three new tables, no change to existing ones. `SCHEMA_VERSION` stays 9: v10 is
  reserved by #446 and v11 by the goal provenance work.
- A declined or missed owner confirmation no longer makes the bot leave a guild
  that is already connected.
- Operator action: none to keep working. Registered consoles register once more
  to get a key. Needs at-rest encryption and `MENTAT_PROXY_SHARED_SECRET`.
- Rollback: older code ignores the tables. To remove them, stop the bot and run
  `node scripts/rollback-console-control.js` (`--dry-run` first; it writes a
  backup).
