# Kynes, the Planetologist's Table: the public live map

## Summary

A separate map service (`src/map/`) and page that show the Console's fixed places and the live realtime stream on the game's own maps, with an optional second source for spice-field countdowns and fallen ships. The home page (`mentat-link`) gets a third card for it.

## Security Impact

- Command surface: none (no Discord changes).
- RBAC or authorization: the service holds one Console API key, read-only (`maps:read`, `realtime:read`). The recommended key has no `players:read`, so the realtime stream carries no players. Caveat: today `maps:read` also covers the Console's `/api/map/players`, `/bases` and `/storage` routes, which this service never calls but the key could; a narrower Console action for world data is proposed as a follow-up.
- Secret handling: the key is read from a file; it is sent only to the configured Console address, never along a redirect; errors name the route and status and never carry headers or bodies. The optional feed has its own token file.
- Data crossing boundaries: nothing about players is requested. Live kinds are allow-listed at ingest (default: worm, storm, coriolis, npc, civilian); players and vehicles are off unless the operator names them. The Console's actor routes are never called. Fixed-place rows are copied field by field.
- Network exposure: listens on loopback by default; intended to be published through a tunnel on its own hostname. GET and HEAD only, strict CSP with no inline script or style, per-address and global stream caps. Plain `http` to the Console is accepted only for loopback, private or internal host names.

## Least Privilege

A systemd unit with `NoNewPrivileges`, `ProtectSystem=strict`, an empty capability set and `AF_INET`/`AF_INET6` only. No Discord scopes, intents or bot permissions.

## Not in this change

- Game art (copied from the operator's Console install by `scripts/sync-map-assets.sh`).
- The feed reader that runs on the game host (private; only its output contract is documented in `docs/map.md`).
