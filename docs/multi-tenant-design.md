# Multi-Tenant Architecture Design

## Overview

Transition from self-hosted single-tenant bot to a centrally-hosted multi-tenant
service. One bot instance serves many Discord servers, each connected to
its own Dune Awakening console. (The multi-tenant *software* architecture
below shipped 2026-08-07. The *hosting location* itself has since moved
too, but NOT to the R740 `dune-prod` VM this section originally
planned — per `r740-dune-deployment-kit#93`'s decision record,
co-locating the bot with the live game server was rejected as a
blast-radius risk; the bot instead migrated 2026-08-17 to its own
dedicated Proxmox VM on an isolated "Services" VLAN. See
`compliance/runbooks/backup-recovery.md` for the current, real hosting
state. The diagram below is now accurate to that real state, not a
future plan.)

## Architecture

```
┌─────────────────────────────────────────────────────────┐
│    Single hosted instance (dedicated "acp-bot" VM, VLAN 22) │
│                                                          │
│  ┌──────────────┐  ┌──────────────┐  ┌───────────────┐  │
│  │  Discord Bot │  │  Web Portal  │  │   SQLite DB   │  │
│  │  (Node.js)   │  │  (Express)   │  │  (better-sqlite3)│
│  └──────┬───────┘  └──────┬───────┘  └───────┬───────┘  │
│         │                 │                   │          │
│         └────────┬────────┴───────────────────┘          │
│                  │                                       │
└──────────────────┼───────────────────────────────────────┘
                   │
        ┌──────────┼──────────┐
        │          │          │
   ┌────▼────┐ ┌───▼────┐ ┌──▼──────┐
   │ Guild A │ │ Guild B│ │ Guild C │
   │ Console │ │ Console│ │ Console │
   │ URL +   │ │ URL +  │ │ URL +   │
   │ Token   │ │ Token  │ │ Token   │
   └─────────┘ └────────┘ └─────────┘
```

## Key Changes

| Aspect | Before (Self-Hosted) | After (Multi-Tenant) |
|--------|---------------------|---------------------|
| Deployment | Per-user Docker/Node | Single hosted instance (dedicated self-hosted Proxmox VM, not OCI) |
| Config | `.env` file | SQLite database |
| Auth | Bot token + adapter token | Discord OAuth2 + per-guild adapter tokens |
| RBAC | Global role IDs in `.env` | Per-guild role configuration |
| Player Links | Console database | Console database (unchanged, per-guild via adapter) |
| Setup | Manual `.env` editing | In-console OAuth registration (primary, added 2026-09) or web portal (fallback) — the original DM wizard was removed the same time the in-console flow shipped, see Onboarding Flow below |

**Player Links stays in each operator's own console database, by design,
in both self-hosted and multi-tenant mode.** This is a deliberate,
permanent decision, not a transitional state: player-linking data
(character names, controller IDs, Steam/Discord identity mappings) is
player-owned data belonging to a specific operator's Dune Awakening
server, not metadata about the bot's own operation. Centralizing it in
the hosted bot's shared database would mean every connected operator's
players' identity-linking data lives in one file this bot host controls
-- a materially larger trust/privacy concern than centralizing adapter
routing config (console_url, adapter_token), which is what this
document's multi-tenant design actually centralizes. The bot's own
`player_links` table (see Database Schema below) predates this decision,
was never wired into any command path, and is scheduled for removal --
see the Migration Path section below; it must not be revived.

## Database Schema

### guilds

Stores registered Discord servers and their console connections.

| Column | Type | Description |
|--------|------|-------------|
| `guild_id` | TEXT PRIMARY KEY | Discord server ID |
| `guild_name` | TEXT | Server name (cached) |
| `console_url` | TEXT | Dune console API URL |
| `adapter_token` | TEXT | Adapter bearer token (encrypted) |
| `status` | TEXT | `pending`, `active`, `suspended` |
| `created_at` | TEXT | ISO 8601 timestamp |
| `updated_at` | TEXT | ISO 8601 timestamp |

### guild_roles

Per-guild RBAC configuration.

| Column | Type | Description |
|--------|------|-------------|
| `id` | INTEGER PRIMARY KEY | Auto-increment |
| `guild_id` | TEXT | FK → guilds.guild_id |
| `role_type` | TEXT | `observer`, `admin`, `owner`, `moderator` |
| `role_id` | TEXT | Discord role ID |
| UNIQUE(guild_id, role_type, role_id) | | |

### guild_settings

Per-guild feature flags and preferences.

| Column | Type | Description |
|--------|------|-------------|
| `guild_id` | TEXT PRIMARY KEY | FK → guilds.guild_id |
| `rbac_mode` | TEXT | `restricted` (default) or `open` |
| `default_ephemeral` | INTEGER | 1 = true, 0 = false |
| `schedule_type` | TEXT | `none`, `status`, `status-summary`, etc. |
| `schedule_channel` | TEXT | Discord channel ID for scheduled posts |
| `schedule_interval_ms` | INTEGER | Milliseconds between posts |
| `announcements_enabled` | INTEGER | 1 = enabled |
| `announcements_channel` | TEXT | Discord channel ID |
| `cooldown_ms` | INTEGER | Per-user command cooldown |
| `admin_cooldown_ms` | INTEGER | Admin cooldown |

### oauth_sessions

Discord OAuth2 state for setup flow.

| Column | Type | Description |
|--------|------|-------------|
| `state` | TEXT PRIMARY KEY | OAuth2 state parameter |
| `discord_user_id` | TEXT | Discord user ID |
| `discord_username` | TEXT | Discord username |
| `guild_id` | TEXT | Target guild ID (optional) |
| `access_token` | TEXT | Discord OAuth2 access token |
| `expires_at` | TEXT | Token expiry |
| `created_at` | TEXT | ISO 8601 timestamp |

### player_links (deprecated, unused -- scheduled for removal)

This table exists in the schema but is **not used by any code path**.
No command handler, provider, or route in this codebase calls
`getPlayerLink()`, `upsertPlayerLink()`, or `deletePlayerLink()` --
confirmed by searching every caller in `src/`. It predates the decision
recorded above (Player Links stays in each operator's own console
database) and must not be wired up or revived. Linking is implemented
entirely via `adapterClient.js`'s `playerLink`/`playerLinkStart`/
`playerLinkVerify`/`playerUnlink*` methods, which call through to each
guild's own Core adapter API (see docs/rw-adapter-contract.md), backed
by `console.discord_player_links`/`console.discord_account_links` in
that operator's own Postgres.

## Onboarding Flow

**Current state (2026-09):** the primary registration path is now
**in-console** — the operator's Dune Docker Console (Settings → Discord
Bot → "Connect to hosted bot") performs a Discord OAuth round-trip itself
and calls this bot's `POST /api/consoles/register` directly, forwarding the
Discord access token, the chosen `guildId`, and the console's own
`consoleUrl`/`adapterToken`. `verifyAndRegisterConsole()`
(`src/consoleRegistration.js`) independently re-verifies guild ownership
against Discord's own API before registering — it never trusts the
submitted `guildId` on its own. No DM is sent at any point in this flow.
The manual web portal (old Step 4 below) remains as a fallback for
consoles without that button yet. **Steps 2-3 below (bot-initiated DM
onboarding) describe a flow that has been fully removed** (mentat#316,
2026-09) — `onboarding.js`'s `findInviter()`/`handleGuildCreate()` and
every helper that existed only to support them are gone; kept here for
historical reference only. A command run today in a guild with no
registered, active console instead gets an in-guild reply explaining the
server isn't connected yet (with `/dune core setup` specifically exempted,
since it already returns its own setup-portal link and needs to work even
in an unregistered guild).

### Step 1: User Invites Bot

User clicks OAuth2 invite link:
```
https://discord.com/oauth2/authorize?client_id=BOT_ID&scope=bot%20applications.commands&permissions=128
```

`permissions=128` (View Audit Log) is a historical holdover from the now-
removed inviter-DM lookup below (Step 3) — it has no remaining functional
use. `permissions=0` works identically today; see `discord-setup.md` for
the current status.

### Step 2 (REMOVED, historical only): Bot Detects New Guild

Bot received a `guildCreate` event and checked if the guild was
registered — if not, it sent a DM with a setup link. This event handler no
longer exists; joining a guild today is a no-op (only a log line).

### Step 3 (REMOVED, historical only): DM Setup Wizard

Original implementation (onboarding.js, 2026-07-27): Discord's bot-invite
OAuth flow only requires "Manage Server" permission, not guild
ownership, so the person who actually invites the bot is often NOT the
guild owner. If the bot had View Audit Log permission, it looked up the
real inviter from the guild's BOT_ADD audit log entry and DMed them the
full setup instructions below; the owner instead got a short notice
naming who invited the bot (not a duplicate setup DM), unless the owner
WAS the inviter, in which case only one DM was sent. Without View Audit
Log permission (or if the lookup failed for any reason), this fell back
to the original behavior: DM the guild owner directly.

This entire mechanism — `findInviter()`, the DM copy helpers, and the
`guildCreate` listener that triggered them — was removed in full
(mentat#316, 2026-09). Former setup DM content, for history only:
```
Welcome to ACP! To get started, click the link below to configure
your server's connection to your Dune Awakening console.

Setup Link: https://acp.example.com/setup?state=XYZ
```

### Step 4: Web Portal (OAuth2) — fallback

User opens the portal directly (not via a DM link, since none is sent
anymore) → Discord OAuth2 → web portal:
1. Authenticate with Discord
2. Select which server to configure (if user is in multiple)
3. Enter console URL
4. Enter adapter token
5. Configure roles (paste role IDs or select from dropdown)
6. Submit → saved to database

See `setup-portal-guide.md` for the current, real walkthrough of this
fallback path.

### Step 5: Confirmation

Neither the in-console flow nor the web portal sends a confirmation DM.
Success is shown directly in whichever UI initiated the request: the
console's own "Connected" state for the in-console flow, or the portal's
"Setup Complete" page for the web-portal fallback. Once connected, try:
```
/dune server status
/dune data population
/dune player link <character>

Run /dune core help for all commands.
```

## Migration Path

### Phase 1: Database Layer
- Add `better-sqlite3` dependency
- Create database schema and migrations
- Add guild config lookup layer

### Phase 2: Multi-Tenant Adapter Client
- Modify `adapterClient.js` to accept guild-scoped config
- Look up console URL + token by guild ID
- Fallback to `.env` for self-hosted mode

### Phase 3: OAuth2 + Web Portal
- Add Express web server
- Discord OAuth2 flow
- Setup form with validation
- Guild registration API

### Phase 4: DM Onboarding (implemented 2026-07-27, fully removed 2026-09, mentat#316)
- `guildCreate` event handler
- DM wizard with setup link
- Status notifications

This phase shipped, then was removed in full once the in-console OAuth
registration flow (see Onboarding Flow above) replaced its purpose. A
command run in an unregistered guild now gets an in-guild reply instead of
relying on a DM ever having been sent; `/dune core setup` is exempted from
that gate so it still returns its setup-portal link even in an
unregistered guild.

### Phase 5: Player Links Migration (superseded -- will not be done)
This phase originally planned to move player links from the console
database to the bot database. That direction was reversed: player-linking
data stays in each operator's own console database permanently -- see
the Player Links row and note under Key Changes above. The bot-side
`player_links` table this phase would have used already exists in the
schema but was never wired into any command path; it is dead code
scheduled for removal, not a partially-completed migration. No further
work under this phase should be planned.

### Phase 6: RBAC Migration
- Move role config from `.env` to database
- Per-guild role management
- Admin commands for role config

## Security Considerations

- Adapter tokens encrypted at rest (AES-256-GCM)
- OAuth2 state parameter prevents CSRF
- Guild-scoped data isolation (no cross-guild data leakage)
- Rate limiting per guild
- Audit logging for all config changes

## Backward Compatibility

- `.env` config still works for self-hosted deployments
- If no guild config found, fallback to `.env`
- Migration script to import `.env` config as initial guild

## Console control requests

Requests a console makes about its own registration (mentat#519). The
[registration read](#registration-read), [unregister](#unregister) and
[role mapping](#role-mapping) are signed routes.

**Control key.** The console mints 32 random bytes and sends them once, as
unpadded base64url, in the `controlKey` field of its registration
(`POST /api/consoles/register` or `POST /api/consoles/auto-invite/start`). It
must differ from the adapter token. The answer then carries
`controlKeyAccepted: true`; an older service leaves that out. With auto-invite
the key is saved when the owner confirms. After that only signatures are sent,
and Mentat never returns the key.

- A registration with a key replaces the stored one. A registration without a
  key removes it, unless the console URL and adapter token are unchanged. A
  console that is no longer the registered one can therefore not sign.
- To rotate the key, or to replace a lost one, register again. Do the same when
  a signed request keeps getting 401 although the clock is right, or keeps
  getting 503 while capabilities says `available: true`.
- With auto-invite the old key stays valid until the owner confirms. Keep it
  until the confirmation status is `confirmed`; `controlKeyAccepted` from
  `/start` does not mean the new key is stored yet.
- Send one registration at a time. If two overlap, the last one saved wins.
- A key that is malformed or equal to the adapter token gets 400, and 503 means
  the key cannot be stored; in both cases nothing is registered. Registration
  errors keep their existing form, `{error: "text"}`.
- A console registered before control keys existed has none. When
  `GET /api/consoles/capabilities` lists `control.v1` and the console holds no
  key, it should ask its owner to register once more. Everything else keeps
  working until then.

**Capabilities.** `{contract, features, control}`. `features` lists only what
this service can do now. 404 means an older service, or a public proxy that does not forward
this path yet.

**Where to send requests.** Capabilities and signed requests need the proxy
secret, so a console sends them to the public setup host, whose proxy adds it.
That proxy forwards only the paths it lists; each new route needs an entry there.

**Signature.** Three headers:

| Header | Value |
|---|---|
| `X-Mentat-Console-Timestamp` | Unix time in seconds, within 120 s of Mentat's clock |
| `X-Mentat-Console-Nonce` | 16 random bytes, unpadded base64url; single use |
| `X-Mentat-Console-Signature` | unpadded base64url of HMAC-SHA256 over the string below, keyed with the 32 key bytes |

A body must be JSON sent as `application/json` without compression. For a
request other than GET, always send a body, `{}` if there is nothing to say.
Anything else gets 401.

The signed string is these lines joined with `\n`: `v1`, method in upper case, path as
Mentat receives it (with the query string, if any), guild id, timestamp, nonce, lower-case hex SHA-256 of the
body bytes. `test/fixtures/console-control-v1.json` holds test vectors for both
implementations.

**Answers.** Errors are `{error: {code, message}}`, except the proxy check.

| Status | Meaning |
|---|---|
| 400, 413, 415 `invalid_request` | The body is not valid JSON, is over 100 kB, or has an unknown charset or encoding |
| 400 `invalid_request` | `consoleUrlHash` is missing, malformed or repeated; for an unregister, the body or the `Idempotency-Key` is not valid; for a role mapping, the body is not valid or has @everyone as moderator or admin |
| 401 `unauthorized` | Unknown guild, guild without a key, bad signature, stale timestamp or used nonce. Always the same answer |
| 403 | The proxy secret is missing, wrong or not configured |
| 409 `console_mismatch` | The server was registered with another console URL |
| 409 `idempotency_key_reused`, `unregister_in_progress` | See [Unregister](#unregister) |
| 409 `role_conflict` | See [Role mapping](#role-mapping) |
| 429 `rate_limited` | More than 10 correctly signed requests a minute for the guild, or, for requests that fail authentication, more than 300 a minute in total. `Retry-After` is set |
| 503 `unavailable` | The encryption key, the server's stored control key or the database cannot be used. Checked before the signature |

A retry needs a new nonce, also after 429.

### Registration read

`GET /api/consoles/:guildId/registration?consoleUrlHash=...` (mentat#523) tells a
console what this service holds for its server. Capabilities lists it as
`registration.read`.

`consoleUrlHash` is required: the lower-case hex SHA-256 of the console URL,
exactly as sent with the registration. It is a hash so that the URL does not
stand readable in request logs along the way. It is not a secret: someone who has
such a log can still test guesses against it. Any other parameter, and any body,
is ignored: only the server in the path counts.

```json
{ "status": "active", "keyMatches": true, "roleMappingHash": "e1b8...", "updatedAt": "2027-01-15T08:00:01.000Z" }
```

| Field | Meaning |
|---|---|
| `status` | `active`; `suspended` when the bot was removed from the server; `unregistered` |
| `keyMatches` | The control key that signed this request belongs to the server's current registration. `false` only with `unregistered`. A key the service does not know gets 401 |
| `roleMappingHash` | See below. `null` with `unregistered` |
| `updatedAt` | When the registration or its status last changed, in UTC. A role change does not move it. With `unregistered`, the time of the unregister |

`keyMatches` says nothing about the adapter token, because the control key is
separate from it. A console that changed its token without registering again
still reads `active` and `true`, although the bot can no longer reach it.

**After an unregister** the same key and URL read `unregistered` for 30 days,
and can do nothing else. The stored row is deleted at the next start or signed
request once it has expired. After 30 days, or as soon as any console registers the
server again, the key gets 401. Only `unregistered` proves the unregister: a wrong
clock, for example, gives the same 401.

**Role mapping hash.** Lower-case hex SHA-256 of this JSON as UTF-8, without
whitespace and with the keys in this order:

```
{"adminRoleIds":[...],"moderatorRoleIds":[...],"playerRoleIds":[...]}
```

Each list holds the role ids as strings, without duplicates, sorted as text and
not as numbers (`"1000000000000000003"` comes before `"900000000000000001"`). An
empty tier is `[]`. Ids are ASCII digits. Mentat's own `owner` rows, which a
console cannot set, are left out.

`test/fixtures/console-control-v1.json` holds test vectors for both hashes
(`consoleUrlVectors`, `roleMappingVectors`).

### Unregister

`POST /api/consoles/:guildId/unregister` (mentat#526) ends the console's own
registration. Capabilities lists it as `unregister`. It needs a header
`Idempotency-Key`: 16 to 128 letters, digits, `-` or `_`, new for each unregister.

```json
{ "consoleUrl": "https://console.example", "reason": "console_disable", "leaveGuild": true }
```

| Field | Meaning |
|---|---|
| `consoleUrl` | Required, exactly as sent with the registration |
| `reason` | Required: `console_disable`, `switch_self_hosted` or `token_rotation`. Only logged |
| `leaveGuild` | Whether the bot leaves the Discord server. `true` if left out |

Any other field is ignored: only the server in the path counts.

```json
{ "unregisterId": "0b6c...", "unregisteredAt": "2027-01-15T08:00:01.000Z", "items": [{ "item": "registration", "result": "revoked" }] }
```

`items` always holds these seven, in this order:

| Item | What happens | Results |
|---|---|---|
| `registration` | URL and control key removed, status `unregistered` | `revoked` |
| `adapter_token` | The stored token is removed | `revoked`, `already_absent` |
| `role_mapping` | All role mappings are removed, also Mentat's own `owner` rows | `revoked`, `already_absent` |
| `pending_sessions` | Owner confirmations for this server, from any console, and auto-invites that hold this console's URL and token are dropped | `revoked`, `already_absent` |
| `stats_push_secret` | Live stats sharing ends | `revoked`, `already_absent` |
| `actor_signing_secret` | Does not exist yet (mentat#446) | `skipped` |
| `bot_membership` | The bot leaves the Discord server | `left`, `kept` (`leaveGuild` was false), `already_absent` (it was not in the server), `failed` |

- **All or nothing.** Everything but the last item is one database transaction.
  With 200 it is done; with 503 nothing was changed. The server's settings, goals
  and channel records are kept.
- **The bot leaves afterwards**, within 5 seconds. `failed` means that this is not
  confirmed: the registration is gone all the same. Later requests do not try again,
  but a request that Discord already has can still take effect. Ask the owner to
  remove the bot in Discord.
- **The same key and the same request** get the stored result again for 30 days, as
  long as it is among the 20 newest of the server. The
  same key with another `consoleUrl`, `reason` or `leaveGuild`, or a key that was
  used for an earlier registration of the server, gets 409
  `idempotency_key_reused`. Refused requests do not use up the key.
- **A new key after an unregister** changes nothing. It gets the same `unregisterId`
  and time, `already_absent` for what was removed, and `kept` or `failed` for the
  bot if that is how it ended. This answer is not stored.
- **While the bot is leaving**, any other unregister of that server gets 409
  `unregister_in_progress`. Try again with the same key.
- **A registration that is under way** when the unregister arrives is refused, so it
  cannot undo it. One that is started afterwards works as always, and ends the old
  key. If that happens while the bot is still leaving, or right after `failed`,
  the bot can still leave. The server then reads `suspended` until the bot is
  invited and the server registered again.
- An auto-invite does not know its server yet, so one that this console started
  for another server with the same token is dropped too, and has to be started again.
- The signature does not cover `Idempotency-Key`. Changed on the way, it can only
  lead to an answer described here, for the same server and the same request.
- Bot commands, buttons and Steam links that are under way fail with an error. They
  are not sent to the host's own console, except the atlas of the one server the
  host set up a console API key for.
- To check the outcome, use the [registration read](#registration-read).

### Role mapping

`PUT /api/consoles/:guildId/roles` (mentat#528) replaces the role mapping of the
console's server. Capabilities lists it as `roles.v2`.

```json
{ "consoleUrl": "https://console.example", "playerRoleIds": ["900000000000000001"], "moderatorRoleIds": [], "adminRoleIds": ["1000000000000000003"] }
```

`consoleUrl` is required, exactly as sent with the registration. The three lists
are required too and hold at most 250 role ids each, as strings of 17 to 20
digits. They are the whole mapping: a role that is in none of them is removed, and
three empty lists remove all. Order and duplicates do not matter. The server's own
id is Discord's @everyone role: in `playerRoleIds` it lets every member in, in the
other two lists it gets 400. Any other field is ignored: only the server in the path
counts.

```json
{ "roleMappingHash": "015d...", "items": [{ "roleId": "900000000000000001", "tier": "player", "result": "applied" }, { "roleId": "1000000000000000003", "tier": "admin", "result": "applied" }], "cacheStale": false }
```

`roleMappingHash` is the [hash](#registration-read) of what is stored now, the same
one the registration read gives. `items` lists every role of the new mapping, then
every role that was removed. A role that changed its tier is in both parts, once for
each tier.

| Result | Meaning |
|---|---|
| `applied` | Stored for this tier, also if it already was |
| `unknown_role` | Stored too and part of the hash, but the bot does not see such a role in the Discord server. If there is none, it gives nobody access |
| `removed` | No longer stored for this tier |

`cacheStale: true` means that the bot cannot see the server's roles right now: it
is not connected, not in the server, or Discord reports the server as unavailable.
The mapping is stored all the same, but no role was checked, so `applied` then does
not say that the role exists. A lost connection is noticed only after a while, so
`unknown_role` is a warning and not proof. `cacheStale` is never about the mapping itself, which the bot
reads from the database for every command: a save counts from the next command on.

- **All or nothing.** With 200 the whole mapping is stored. With an error of the form
  `{error: {code, message}}` nothing was changed. No answer, or an error page from the
  proxy, says neither: use the registration read.
- **`role_conflict`** (409): the same role id is in more than one of the three lists.
  Roles that are stored now never conflict, because the request replaces them.
- **`console_mismatch`** (409) is checked first. It is also the answer when the
  server was registered again while the request was handled.
- **There is no `Idempotency-Key`.** Sending a mapping again is harmless and gives
  the same hash, but no longer lists what the first request removed.
- **The last request handled wins.** Send one at a time. A request that got no
  answer may still arrive as long as its timestamp is valid, and would then undo a
  later one. After such a request, compare the hash with the registration read once
  more when it can no longer be accepted, 240 seconds after it was sent if the
  console's clock is right within 120 seconds, and send the mapping again if it
  differs.
- **A registration keeps the stored mapping**, also when another console takes the
  server over; only an unregister removes it. Send the mapping after every
  registration.
- A server the bot was removed from (`suspended`) can still save its mapping. It
  counts once the server is connected again.
- Mentat's own `owner` rows stay. They give no access.
- An older console uses `POST` on the same path with its adapter token instead. Both
  change the same mapping. `POST` checks no role ids and answers without the hash.
