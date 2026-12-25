# PR Change Summary: signed role mapping request (#528)

Fourth step toward unregister and role sync from the console, after #520, #524 and
#527. Service side of #511.

- New signed route `PUT /api/consoles/:guildId/roles`, in `src/consoleRoles.js`.
  Contract: `docs/multi-tenant-design.md`, "Role mapping". Capabilities lists it as
  `roles.v2`.
- `writeRoleMapping()` in `src/guildRoles.js` is the full replace that the older
  `POST` already did, taken out of `replaceGuildRoleMapping()`. The `POST` behaves as
  before.
- `storedRoleMappingHash()` is shared with the registration read, so both answer
  with the same hash.
- `cacheStale` is about the bot's list of Discord roles. The mapping itself is read
  from the database for every command and needs no refresh.
- The @everyone role is accepted for players only. The `POST` still accepts it for
  every tier.
- No table or stored format changes; `SCHEMA_VERSION` stays 9.
- Operator action: none for the bot. The public proxy must forward `PUT` on this
  path before a console can use it.
- Rollback: older code reads the saved mapping as it is.
