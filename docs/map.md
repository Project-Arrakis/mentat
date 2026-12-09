# Kynes, the Planetologist's Table: the live map

A public, read-only map of Dune: Awakening. It shows what the game servers are doing right now (worms, storms, the Coriolis storm, NPCs, and, with the optional feed, spice fields about to erupt and fallen ships) over the fixed places the Console already knows (Imperial Testing Stations, caves, ore, spice fields, sietches, trainers, and the rest).

It is a **separate process** from the Discord bot (`node src/map/main.js`, its own port, its own systemd unit, no Discord token). A crash or a flood on the public page cannot take the bot down.

```
 game servers ── mvagent ──► Console (the game host :8088) ──► map service (the bot VM) ──► tunnel ──► browsers
                (reads                 /api/map/poi, /spice        (this repo)             home page card
                 memory)               /api/realtime/stream
 game host ── feed reader (optional, private) ──► /feed/v1/stream ──┘
```

The map service never reads game memory itself. It holds read-only Console keys only: the public one, plus a second one scoped to `ownedmap:read` when sign-in is on.

## What the public can see, and what they cannot

Privacy is built in, not filtered at the last moment:

- **Allow-lists at ingest.** Objects of a kind that is not on the list are dropped the moment they arrive, so they are never held in memory. The default public kinds are `worm`, `storm`, `coriolis`, `npc`, `civilian`.
- **Players and vehicles are off by default.** They show where people are, and so where their bases are. Turn them on only by naming them in `MENTAT_MAP_PUBLIC_KINDS`, and only if your community agrees.
- **Actor routes are never called.** The service does not use the Console route that returns players, bases, storage or vehicles. Static rows are copied field by field.
- **Use a key without `players:read`.** Then the Console's realtime stream cannot send players, whatever this service is set to. **Be aware:** in the Console today, `maps:read` also covers `/api/map/players`, `/api/map/bases` and `/api/map/storage`, so a leaked key could read those routes. This service never calls them, but the key can. Until the Console splits the world-data routes (`/api/map/poi`, `/spice`, `/overlays`) into their own narrower action, keep the key file `0400`, owned by the service user, and rotate it if the host is ever suspect.
- **Signed-in players see only their own places** (see "Sign-in" below). The public layer never changes.
- **GET and HEAD only** (one exception: signing out), strict CSP (no inline script or style), per-address stream limits and a global cap.

## Set up

1. **Create a Console API key** with `maps:read` and `realtime:read`, and **not** `players:read`. Put the key (one line, starting `dak_`) in a file readable only by the service user.
2. **Copy the pictures** from your Console install (the game's art is not stored in this repository):
   `scripts/sync-map-assets.sh <console>/web/public/images/maps /var/lib/mentat-map/assets`
   (Only the icons the page draws, staged with checksums: `scripts/sync-map-assets.sh --icons <console>/web/public/images/maps <stage-dir>`.)
3. **Configure** `/etc/mentat-map.env` (see the table), install `systemd/mentat-map.service`, and start it.
4. **Publish it** on its own hostname through the Cloudflare Tunnel (see the deploy runbook below; the tunnel runs on the Proxmox host, so the service listens on the VM's LAN address). Set `MENTAT_MAP_CLIENT_IP_HEADER=cf-connecting-ip` so the per-address limit sees visitors, not the tunnel. The game host itself is **not** exposed to the internet.
5. **Light up the home-page card:** set the `MNEMONIC_MAP_URL` repository variable of `mentat-link` to the map's https address. Until then the card says "Coming soon" and is not a link.

The service reaches the Console over the private network. Plain `http` to the Console is accepted only for a loopback, private-range or internal host name, because the key travels in it; anything else must be `https`. Better still, pin the link: see "Encrypted private links" below.

| Variable | Default | Meaning |
|---|---|---|
| `MENTAT_MAP_CONSOLE_URL` | required | Console address, no path |
| `MENTAT_MAP_API_KEY_FILE` | required | file holding the `dak_` key (plain, or `.age` encrypted, see 2b) |
| `MENTAT_MAP_AGE_IDENTITY_FILE` / `MENTAT_MAP_AGE_BIN` | none / `/usr/bin/age` | the service's own age identity (mode 0400, not beside the encrypted files) and the `age` program, used for any `.age` secret file |
| `MENTAT_MAP_HOST` / `MENTAT_MAP_PORT` | `127.0.0.1` / `3102` | where it listens |
| `MENTAT_MAP_ASSETS_DIR` | none | folder filled by `sync-map-assets.sh`; without it the maps draw without art |
| `MENTAT_MAP_DD_LAYOUT` | none | the live Deep Desert layout, a whole number 0 to 11 (the game picks one per week; the Console API does not say which). Set, with `deep-desert-L<NN>.webp` in the assets folder (two digits: `deep-desert-L06.webp`), the Deep Desert draws that layout's picture and the page shows "Layout N" beside the map name. Unset, invalid, or picture missing: the flat Deep Desert picture, as before (a layout number that is set but whose picture is missing is still shown) |
| `MENTAT_MAP_PLACES_FILE` | none | optional JSON of extra fixed places (same fields as the Console's rows) |
| `MENTAT_MAP_PUBLIC_KINDS` | `worm,storm,coriolis,npc,civilian` | live kinds shown |
| `MENTAT_MAP_PUBLIC_TYPES` | all fixed-place types | fixed-place types shown |
| `MENTAT_MAP_PUSH_HZ` | `2` | how often browsers get position updates (1 to 10) |
| `MENTAT_MAP_MAX_VIEWERS` / `_PER_IP` | `200` / `4` | open live streams |
| `MENTAT_MAP_MAX_OBJECTS` | `5000` | cap on live objects held |
| `MENTAT_MAP_STORM_RADIUS_UU` / `MENTAT_MAP_WORM_RING_UU` | `60000` / `20000` | visual aids only; the game reports neither |
| `MENTAT_MAP_CLIENT_IP_HEADER` | none | e.g. `cf-connecting-ip`, when behind a tunnel |
| `MENTAT_MAP_HOME_URL` | none | https address of the "back to home" link |
| `MENTAT_MAP_FEED_URL` / `MENTAT_MAP_FEED_TOKEN_FILE` | none | optional second source, see below |
| `MENTAT_MAP_FEED_KINDS` | `field,ship,worm` | which feed kinds are accepted |
| `MENTAT_MAP_PUBLIC_URL` / `MENTAT_MAP_SESSION_SECRET_FILE` / `MENTAT_MAP_OWNED_KEY_FILE` | none | optional Steam sign-in, all three together, see "Sign-in" below |
| `MENTAT_MAP_SESSION_HOURS` | `12` | how long a sign-in lasts (1 to 168) |
| `MENTAT_MAP_SESSIONS_NOT_BEFORE` | none | a date such as `2026-12-07T08:00:00Z`; sign-ins made before it are refused (signs everyone out without rotating the secret) |
| `MENTAT_MAP_CONSOLE_CERT_FILE` / `MENTAT_MAP_FEED_CERT_FILE` | none | pins the Console link / the feed link to the certificate(s) in the file (public PEM, 1 to 4): https and TLS 1.3 only, nothing else trusted |
| `MENTAT_MAP_REQUIRE_TLS` | off | `1` refuses plain http on both links (a pin is then optional) |

## Encrypted private links (TLS 1.3, pinned certificate)

The bearer tokens on the two private links (map service to Console, map service to feed reader) can travel inside TLS instead of plain http. A **pin** makes the link trust one certificate only: set `MENTAT_MAP_CONSOLE_CERT_FILE` (and `MENTAT_MAP_FEED_CERT_FILE`) to a file holding the server's certificate in PEM (public, not secret). Then the service

- uses **https and TLS 1.3 only** on that link and refuses a plain-http address at start;
- trusts **only the pinned certificate(s)**, not the system store: a normally signed certificate for the same address is refused, and so is any other certificate, before the token is sent;
- refuses to start when the pin file holds a private key, no certificate, or an expired certificate.

Making the certificate is an operator step on the server that will present it (nothing in this repository runs it). For example, one that lasts a year and names the server by address: `openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -keyout server.key -out server.crt -days 365 -subj "/CN=<SERVER_NAME>" -addext "subjectAltName=IP:<SERVER_IP>"`, with the key mode 0400 and kept on that server, and `server.crt` copied to the map service host. **Rotation:** put the new certificate in the pin file beside the old one, switch the server over, then remove the old one. Plan the renewal before the date: an expired pin stops the service from starting, on purpose.

## Sign-in: your own bases and vehicles

Optional. Off unless all three settings are present. The public map stays anonymous; a signed-in player additionally sees their own bases (squares) and vehicles (diamonds), nobody else's.

How it works:

1. **Sign in with Steam** sends the visitor to Steam's own OpenID page. Steam sends them back with signed fields; this service asks Steam to confirm them (`check_authentication`), checks the address, the nonce (fresh, used once) and that the login was started from the same browser (a signed, short-lived state cookie).
2. The 17-digit id is hashed (SHA-256) at once and dropped. The hash is a **pseudonym, not anonymisation**: SteamID64 values come from a small space, so anyone who holds a hash can recover the id by trying them all. That is why the hash is never logged, never shown to the browser and goes only to the Console; the hash goes to the Console in a request header, never in a URL (URLs reach logs); a keyed hash (HMAC with a secret shared with the Console) is tracked as hardening because it needs a new Console secret. The session is one signed, `HttpOnly`, `SameSite=Lax` cookie holding the hash, a random CSRF token and an expiry. No profile name, avatar or friend data is read or kept.
3. The page asks `/api/map/owned`. The service takes the hash **from the cookie only** (a hash in the query, header or body is ignored), asks the Console `GET /api/map/owned` with the hash in the `x-account-hash` header and its **own key** (`ownedmap:read`, a different key from the public one), and answers only that session: positions and names of rank-1 owned bases and vehicles, copied field by field. Nothing is stored on disk or logged; answers are cached in memory for 20 seconds.
4. **Sign out** is the one POST this service accepts. It needs the CSRF token (header `x-kynes-csrf`) and this site's own `Origin`. Signing out also **revokes the session on the server** until it would have expired, so a copied cookie stops working (the list is held in memory; a restart forgets it, and the cookie's own expiry then bounds it: use `MENTAT_MAP_SESSIONS_NOT_BEFORE` or rotate the secret to cut everyone off at once).

Settings: `MENTAT_MAP_PUBLIC_URL` is the bare https address of the public page (Steam sends the visitor back there); `MENTAT_MAP_SESSION_SECRET_FILE` holds one random secret of 32 or more characters (`openssl rand -base64 48 | tr -d '\n' > secret; chmod 0400`); `MENTAT_MAP_OWNED_KEY_FILE` holds a Console key whose only scope is `ownedmap:read`. The service refuses to start if the owned key equals the public key. Rotating the secret signs everyone out.

The Console route comes from the Console change that adds `ownedmap:read` (not part of `maps:read`, so the public key never gains it). Create the key in the Console's API-key screen with that one scope.

## Deploy runbook (operator; run on the hosts, nothing here is run for you)

Where things run, and why:

- **the bot VM** (the bot's VM) runs the **public map service**: the page, Steam sign-in, sessions, rate limits and the Console keys. It faces the internet through the tunnel, so it is kept off the game host: a flood or a compromise there does not start on the machine that runs the game.
- **the game host** (the game host) runs only what must be there: the Console (already, on :8088) and, optionally, the **feed reader**, which needs the game's process memory. The reader serves a read-only stream on the game host's LAN address, firewalled to the bot VM alone. Nothing public listens on the game host.
- The **Proxmox host** runs the existing `<TUNNEL_NAME>` Cloudflare Tunnel, which is **dashboard-managed**: the ingress list lives in Cloudflare's Tunnel Configuration, and editing `/etc/cloudflared/config.yml` does not change routing (see `compliance/runbooks/backup-recovery.md`). The tunnel forwards to the map service on the bot VM.

```
 browsers ─► Cloudflare ─► tunnel (Proxmox host) ─► map service (the bot VM :3102)
                                                       │  Console key(s), http, LAN only
                                                       ├──► Console (the game host :8088)
                                                       └──► feed reader (the game host :<FEED_PORT>, optional)
```

Addresses below: `<BOT_VM_IP>` is the bot VM's LAN address, `<GAME_HOST_IP>` is the game host's , `<MENTAT_DIR>` is where the mentat checkout lives on the bot VM (the unit file assumes `/opt/mentat`; edit `WorkingDirectory` and `ReadOnlyPaths` if it is elsewhere).

**0. Check the route** (from the bot VM; changes nothing): `curl -s -o /dev/null -w '%{http_code}
' http://<GAME_HOST_IP>:8088/` should answer with an HTTP code (200, 302 or 401 all mean "reachable"). If it times out, the bot VM cannot reach the Console and a firewall rule or route is needed first. The Console listens on 8088, not on 3000 (that port is Grafana).

**1. On the game host**, copy the map art out of the Console's install (read-only) to a scratch folder, then to the bot VM (the art stays out of git):

```
scripts/sync-map-assets.sh <CONSOLE_DIR>/console/web/public/images/maps /tmp/kynes-assets
scp -r /tmp/kynes-assets <BOT_VM_USER>@<BOT_VM_IP>:/tmp/ && rm -r /tmp/kynes-assets
```

**2. On the bot VM** (as root):

```
useradd --system --home /var/lib/mentat-map --create-home --shell /usr/sbin/nologin mentat-map
install -d -o mentat-map -g mentat-map -m 0750 /var/lib/mentat-map/assets /etc/mentat-map
mv /tmp/kynes-assets/* /var/lib/mentat-map/assets/ && chown -R mentat-map:mentat-map /var/lib/mentat-map/assets
# the read-only Console key (maps:read + realtime:read, NOT players:read), one line:
install -o mentat-map -g mentat-map -m 0400 /dev/stdin /etc/mentat-map/api.key   # paste the dak_ key, then Ctrl-D
# the checkout must be this branch or main once merged; Node 22 is already there for the bot
cd <MENTAT_DIR> && npm ci --omit=dev
cat >/etc/mentat-map.env <<EOF2
MENTAT_MAP_CONSOLE_URL=http://<GAME_HOST_IP>:8088
MENTAT_MAP_API_KEY_FILE=/etc/mentat-map/api.key
MENTAT_MAP_HOST=<BOT_VM_IP>
MENTAT_MAP_PORT=3102
MENTAT_MAP_ASSETS_DIR=/var/lib/mentat-map/assets
MENTAT_MAP_CLIENT_IP_HEADER=cf-connecting-ip
EOF2
chmod 0640 /etc/mentat-map.env && chgrp mentat-map /etc/mentat-map.env
# firewall FIRST (default deny in, then allow only the tunnel host), before anything listens on the LAN:
ufw default deny incoming && ufw allow from <PROXMOX_IP> to any port 3102 proto tcp && ufw status verbose   # confirm it says Status: active
cp systemd/mentat-map.service /etc/systemd/system/ && systemctl daemon-reload && systemctl enable --now mentat-map
curl -s http://<BOT_VM_IP>:3102/healthz        # {"ok":true}
```

Port 3102 must stay closed to every LAN host except the tunnel host (the firewall step above; `ufw allow` alone restricts nothing unless ufw is enabled with a default of deny). The service trusts `cf-connecting-ip`, so a host that can reach the port directly could forge it and defeat every rate limit.

**2b. Keys encrypted with age instead of plain files (the same pattern as the collector; optional but preferred).** Any secret file whose name ends in `.age` (the Console key, the owned key, the session secret) is decrypted once at start with `/usr/bin/age` and the service's own identity, and held in memory only: it is never written out or put in an environment variable. Set it up like this:

```
apt-get install -y age                                             # gives /usr/bin/age
install -d -o mentat-map -g mentat-map -m 0700 /var/lib/mentat-map/id
sudo -u mentat-map sh -c 'umask 077; age-keygen -o /var/lib/mentat-map/id/identity'   # prints the public line (age1...)
```

On the operator's PC, encrypt the pasted key to that public line (`age -r age1... -o api.key.age`, with the key typed at a hidden prompt, so only ciphertext leaves the PC), copy only the `.age` file to `/etc/mentat-map/api.key.age` (owner root, group mentat-map, mode 0440), and set `MENTAT_MAP_API_KEY_FILE=/etc/mentat-map/api.key.age` and `MENTAT_MAP_AGE_IDENTITY_FILE=/var/lib/mentat-map/id/identity` in the env file. The service refuses to start if the identity is readable by anyone but its owner, if it sits in the same folder as an encrypted secret, if `MENTAT_MAP_AGE_BIN` (default `/usr/bin/age`) is not an absolute path, or if decryption fails. To rotate a key, encrypt the new one to the same public line, replace the `.age` file (keep the old as `.old`), and restart. Never reuse another service's identity and never join another service's group.

**3. Sign-in (optional)**, once the Console carries `ownedmap:read`: create a second Console key with only that scope, then on the bot VM add `/etc/mentat-map/owned.key` (0400, owner mentat-map) and a session secret `/etc/mentat-map/session.secret` (0400), and add these lines to the env file, then `systemctl restart mentat-map`:

```
MENTAT_MAP_PUBLIC_URL=https://<PUBLIC_HOSTNAME>
MENTAT_MAP_SESSION_SECRET_FILE=/etc/mentat-map/session.secret
MENTAT_MAP_OWNED_KEY_FILE=/etc/mentat-map/owned.key
```

**4. Feed reader (optional, later)**: the reader on the game host listens on `<GAME_HOST_IP>:<FEED_PORT>` (not loopback), firewalled on the game host to `<BOT_VM_IP>` only, with a bearer token. On the bot VM add `MENTAT_MAP_FEED_URL=http://<GAME_HOST_IP>:<FEED_PORT>` and `MENTAT_MAP_FEED_TOKEN_FILE=/etc/mentat-map/feed.token` (0400). The token crosses the private LAN in plain http, which the config accepts for private addresses only.

**5. In Cloudflare** (the dashboard, since the tunnel is dashboard-managed): Zero Trust, Networks, Tunnels, `<TUNNEL_NAME>`, Public Hostname, add `<PUBLIC_HOSTNAME>` with service `http://<BOT_VM_IP>:3102`. Adding the public hostname creates the DNS record. Check with `journalctl -u cloudflared` on the Proxmox host.

**6. Home page:** set the `MNEMONIC_MAP_URL` repository variable of `mentat-link` to `https://<PUBLIC_HOSTNAME>/`, then re-run its deploy.

**Check the coordinates:** with the map open, find a worm the game also shows and confirm the dot is in the same place (the realtime stream and the Console's fixed places are assumed to share one coordinate space; this has not yet been checked on live data).

**Roll back:** `systemctl disable --now mentat-map` on the bot VM, remove the public hostname, clear `MNEMONIC_MAP_URL`. Nothing else depends on it.

## Try it without a game server

```
npm run map:fake-console -- --port 18088 --key dak_00000000_fake
echo dak_00000000_fake > /tmp/key
MENTAT_MAP_CONSOLE_URL=http://127.0.0.1:18088 MENTAT_MAP_API_KEY_FILE=/tmp/key \
MENTAT_MAP_FEED_URL=http://127.0.0.1:18088 MENTAT_MAP_FEED_TOKEN_FILE=/tmp/key \
MENTAT_MAP_ASSETS_DIR=./map-assets npm run map
```

The fake Console moves worms, storms and NPCs, cycles spice fields through bubbling, erupted and settled, drops ships, and stages three invented breaches on a 120 s cycle (breaching, has breached, gone). It also sends players and vehicles on purpose, to show the service discards them.

## How the page lays itself out

The canvas covers the whole window, but the bars, the Atlas panel and the dock sit over it, so the camera works on the **free area** (the window minus those). The map is fitted to, and centred in, the free area; a resize refits it until the visitor has moved it, and a shared link (`#map=...&x=...&y=...&z=...`) restores exactly the view it was made with. The maps are square, so on a wide screen the chart has even margins left and right; the zoom card sits in the left one and the Chronicle (folded to one line, click to open) is anchored bottom right.

At 900 px wide and below the panels become sheets above one opaque dock (timeline on top, Atlas and Chronicle buttons beneath). The Atlas opens as a peek (about a third of the screen) with a handle, a close button and a swipe or tap to expand; the Chronicle and the dossier open as sheets too, and the map centre moves to what the open sheet leaves visible. Nothing is set below 12 px, and every control on a phone is at least 44 px. The page asks for no storage beyond the skin, the filters and saved filter sets (per map), whether the Chronicle is open, and whether the first-visit hint has been shown.

### The left panel (Atlas)

The Atlas follows the layout of the single-player reference map's panel, with everything that writes to a game left out.

1. **Find a known place.** While you type, the map shows the matches only. The list is nearest first (from your origin or the centre of the view); a match whose kind is switched off comes last, marked "(off)", and a click switches the kind on and flies there. Up to 40 rows, then "+N more". Enter goes to the nearest match, Enter again to the next.
2. **Show all / Hide all** turn every listed kind and live layer on or off. The display options stay as they are.
3. **Live layers**: Creatures (Sandworms) and Weather (Sandstorms, with a "Show storm area" switch), each with a live count. Vehicles, people, treasure and player bases are not published in the beta and have no row. Fallen ships have no row until the feed carries them; their picture is already mapped.
4. **Kinds**, in groups with a chevron, a colour dot, a count and one group switch (half on when only some kinds are on; a click on a half-on switch turns them all on): Points of interest, Spice, Resources, Objectives, Enemy bases, Representatives, Trainers, Trade & travel, Hazards, Other. A group with no places is left out, except Spice and Resources, which are always listed. One row per kind, alphabetical, with its picture, a switch and a count. A partial count reads "2 of 5 shown", so the second number is always named. Resources lists every ore by material, scrap, plants and flour sand; until the resource feed exists each says "none discovered this cycle", greyed, instead of a zero. Spice has "Active blows", "Bubbling / erupting" and "Idle spice fields"; the idle pool is off to start with.
5. **Map display** (terrain picture, sector grid, ice shelf, trails, seismic rings, labels, highlight on hover; resource density is listed but waits for the resource feed) and **Saved filters** (named sets, one may be the default for the map).
6. **Memory.** The state is kept in the browser per map. The page link carries it too, as the difference from the default view: `f=d` (the default view) or `f=c` with `hide=` (kinds off), `show=` (idle spice switched on) and `opt=` (display options changed). A shared link shows the same view; it carries nothing about a person. A map opens with, in this order: the page link, the map's default saved filter, what this browser remembered, the default view.
7. **Small screens.** At 900 px wide and below the panel is the bottom sheet described above; on a wide screen the tab on its right edge folds it away.

Storms are drawn flat: a translucent disc of the radius the server publishes (`MENTAT_MAP_STORM_RADIUS_UU`), with a dashed edge. The game reports no real storm shape, and the animated cloud of the reference map is not drawn.

**Pictures.** The page draws the game's own map-marker pictures where the assets folder has them and a coloured dot where it does not, so the map works with none. `scripts/map-icons.txt` lists the files it uses. To stage just those, with a checksum list, ready to copy to the service:

```
scripts/sync-map-assets.sh --icons <console>/web/public/images/maps /tmp/kynes-icons [<folder-of-game-textures>]
```

Pictures are never committed here. Sandworms, storms, the three hazard zones (quicksand, drumsand, radiation) and fallen ships use the game's own map-marker textures. A Console install does not carry them, so each operator extracts them from their own game files (the texture names are `T_UI_IconMapMarkerSandworm_D`, `...Sandstorm_D`, `...EnvQuicksandHatching_D`, `...EnvDrumsandHatching_D`, `...EnvRadiation_D` and `...SalvageShip_D`), scales each to 80 x 80, draws it on a ring in the Console icons' style and saves it as a lossless WebP under the names in `scripts/map-icons.txt` (`mapsandworm`, `mapsandstorm`, `hazard_quicksand`, `hazard_drumsand`, `hazard_radiation`, `smallshipwreck`). Put them in one folder and pass it as the third argument of `--icons`. A few more (spice field, seismic probe, objective, encounter, intel, lore, respawn, vendor) are listed for places whose subtype is named like them. Without a file the page draws a dot or its own glyph. Fire and poison hazards, banks, control points, checkpoints, loot containers, the tax collector and six House representatives have no game picture and keep a dot.

## Where each kind of place comes from (design; not built yet)

The map draws three kinds of thing, and each has one right source. Mixing them is how a map shows places that are not there.

| Layer | Source | Why |
|---|---|---|
| **Static places of the live Deep Desert layout** (labs, caves, shipwrecks, outposts, testing stations) | The layout's data, read from the game's own files, chosen by the live layout number | The game ships twelve Deep Desert layouts and each Coriolis cycle picks one. The database does not hold these places until players find them. |
| **Which layout is live** | The Console's `coriolisLayout` (0 to 11) from `/api/map/markers`; `null` means unknown | The Deep Desert server states its choice once at startup and the Console reads it from its log. Show no layout-specific places while it is `null`. |
| **Places players have found** | `dune.markers` through the Console, matched on **map and dimension** | Discovery adds places a whole area at a time. Hagga Basin keeps its permanent places (vendors, sietches, caves, camps) with dimension -1, meaning every dimension. |
| **Volatile state** (a field about to erupt, a fallen ship, a countdown) | The feed reader over `/proc`, read-only | Not stored anywhere else. |

Things to get right:

- **Dimension.** In single player the dimension is 0. On a server each map has its own dimension, and permanent rows use -1. Never filter on dimension 0; key on map and dimension together.
- **After the weekly storm** the Deep Desert has no found places until players explore again. Hagga Basin keeps its permanent places and loses its renewable resources. An empty database is normal then, so the static layer, not the database, must carry the map.
- **Old markers can pile up.** Where a server turns the Coriolis database wipe off, old Deep Desert markers stay, and the Console's own cleanup sweeps them before the storm. Do not draw a found place from a layout that is no longer live.
- **Do not draw a place twice.** A found place and the same static place are one place: join them by position, and draw it once.
- **The art is separate.** The per-layout pictures follow the same live layout number: `MENTAT_MAP_DD_LAYOUT` names it and `/api/map/config` carries it as `layout` on the Deep Desert map (see "Per-layout Deep Desert pictures" below). Reading it from the game host is a later step.

## Per-layout Deep Desert pictures

The game ships twelve Deep Desert layouts (0 to 11). The flat Deep Desert picture from the Console shows none of them; a per-layout picture shows the islands and rock formations of the live one. They are `deep-desert-L00.webp` to `deep-desert-L11.webp` in `MENTAT_MAP_ASSETS_DIR` (not in this repository: copy them in beside the other pictures). Set `MENTAT_MAP_DD_LAYOUT` to the live layout and the service tells the page to load that one picture, and only that one, and to show "Layout N" beside the map name. Without the setting, or without that layout's file, nothing changes.

**Frame.** These pictures cover the game's whole 24 by 24 tile square: world x and y from -1,270,000 to 1,168,400 (centimetres), not turned and not flipped, so the top row is the lowest y: `px = (x - minX) / (maxX - minX) * width`, `py = (y - minY) / (maxY - minY) * height`. The flat picture uses a slightly different frame (x -1,268,450 to 1,158,400, y -1,261,434 to 1,165,416); `/api/map/config` gives the bounds that belong to the picture it names, and the page draws the picture between those bounds. The A1..I9 sector grid is the game's own rectangle and is drawn the same way with either picture.

**Notice.** Map pictures are renders of the game's own map meshes, re-shaded (contrast) by this project. Game content belongs to its owner (see `NOTICE`).

## Feed contract (optional second source)

The Console's agent reads worms, storms and NPCs. It does not read **spice-field state** (the countdown to an eruption, how much is left) or **fallen ships**. A reader on the game host can supply them. The reader is the private repository `Project-Arrakis/kynes-feed`, kept outside this one (it needs the game's memory layout, which is kept private); this service only defines what it must send, and validates every field again on arrival.

`GET /feed/v1/stream` with `Authorization: Bearer <token>`, as `text/event-stream`. Two event types. `snap` is a **full** state snapshot of the feed's fields and ships, every few seconds; `worm` is one worm breach changing state (below):

```json
{ "t": 1796618507935,
  "objects": [
    { "i": "field:-2749,-238525", "k": "field", "map": "DeepDesert", "c": "large",
      "x": -2749, "y": -238525, "z": 3314, "st": "pre", "e": 1796618809935 },
    { "i": "field:466325,-85299", "k": "field", "map": "DeepDesert", "c": "flour",
      "x": 466325, "y": -85299, "z": 1641, "st": "bloom", "e": 1796625000000, "f": 0.62 },
    { "i": "ship:DE_Tn_SmallShipwreck_01", "k": "ship", "map": "HaggaBasin", "c": "smallshipwreck",
      "x": -20000, "y": 90000, "z": 1500, "st": "landed" } ] }
```

| Field | Meaning |
|---|---|
| `i` | stable id, at most 64 characters |
| `k` | `field` or `ship` |
| `map` | `HaggaBasin`, `DeepDesert` or `PolarCap_1` (the realtime names `Survival_1`, `DeepDesert_1` are accepted too) |
| `c` | field: `small`, `medium`, `large`, `flour`. ship: a lower-case slug |
| `x`, `y`, `z` | world centimetres, the same space as the Console's rows |
| `st` | field: `pre` (the ground bubbles), `bloom` (erupted, harvestable), `post` (settled; not drawn). ship: `falling`, `landed`, `waiting` |
| `e` | optional epoch milliseconds: when a `pre` field erupts, or a `bloom` expires |
| `f` | optional 0 to 1: the share of a `bloom`'s yield still unharvested |

### Worm breaches (event `worm`)

A breach is the moment a worm surfaces, shown **at the exact point the game reports, live**: no sector rounding, no delay, no filtering. The page tells only the lifecycle, in these words: **breaching**, **has breached**, **gone**. It never shows why a worm acts, what it is after, a chase, an arrival time or a countdown, because the feed cannot carry any of that (below). Each `worm` event is the payload below and nothing else:

```
event: worm
data: {"id":"1796618505123","state":"breaching","x":-310000,"y":215000,"at":1796618505}
```

| Field | Meaning |
|---|---|
| `id` | opaque string of 1 to 20 decimal digits; the same id for the whole life of one breach |
| `state` | `breaching`, `breached` or `gone`; anything else rejects the event |
| `x`, `y` | integer world centimetres, the same space as fields and ships, within 10 million |
| `at` | unix **seconds** at which this state began |

There is no `map` key: one feed reports one map, and the service places its breaches on the Deep Desert. One id sends up to three events (breaching, then breached, then gone); `breached` and `gone` can arrive together with the same `at`; `gone` is terminal; a stream that joins mid-breach is replayed the open ones. The service only moves a breach forward, so an old event never undoes a newer state. Breaches arrive as events, so a `snap` neither adds nor removes them; they leave when the page's own timeout ends them, or when the feed link drops.

The validator (`validateBreach` in `src/map/web/js/breach.js`, used by the hub) rejects the **whole event** if it has a key outside that set, a missing key, an unknown state, a non-integer number, a bad id, or an `at` more than 3 minutes old or 1 minute ahead. Nothing is repaired and nothing is passed through, so a target, lure, vehicle, chase state or anything similar cannot reach a browser even if a reader sent it. Rejections are logged as a count only, never the content. A breach is held under its own kind (`breach`), apart from the Console's roaming worms.

On the page: breaching is an animated churn ring over a darkening mound; has breached is a settled mound that holds for 15 s and fades over 30 s, so the mark is on the map 45 s after the breach settled. `gone` changes the word at once (the label and the dossier read Gone) but does not clear the mark: the mound is drawn for the rest of those 45 s, counted from when the breach settled (from when it began, if it never reported `breached`), because the real feed sends `gone` soon after the breach settles. A breach that never reports `gone` times out on its own: the churn settles after 45 s and everything is off the map 90 s after it began. The word under each mark sits on a solid plate in the style of the sector chips and moves aside for them; when a whole map is on screen at phone size and no clear spot exists, it takes the one with the least overlap and is drawn on top of the chips. The Chronicle line, folded on desktop, shows the short breach lines in full (two lines at most). Under `prefers-reduced-motion` the rings are drawn once and the mound dims in one step instead of fading. Every breach also leaves a thin marker on the Prescience timeline and is replayed from the frame that first saw it.

The Chronicle keeps this light (a busy day brings about 135 breaches, in bursts). Each map gets at most three own lines a minute, "A worm is breaching in sector F6." and, when it settles, "A worm has breached in sector F6."; further breaches in the same minute are folded into one digest line, "N worm breaches in the last hour.", at most once per five minutes. "Gone" is drawn, not told. Breaches already open when the stream joined (older than 15 s on arrival) are shown but not told.

Not shown, on purpose: any prediction of when a worm will arrive anywhere, who or what it is after, a giant worm taking a spice field, a yield ring or a field's remaining life. Those stay design-only until they are settled with evidence.

Rules the reader should follow: one snapshot per map set must contain every field and ship it knows (an absent id means gone); only the server's active dimension is reported; and a Hagga Basin snapshot merges every server process that serves that map. A feed with only breach events is connected as soon as the stream opens. If the stream drops, the map removes the feed's objects and says the feed is paused. It never shows frozen state as live.

The Chronicle (the page's feed of events) reports a field starting to bubble, erupting, a ship falling or landing, and worm breaches (above). It stays silent on the first snapshot, so a restart does not replay old events.

## Known limits

- **Coordinates.** Console rows and the realtime stream share a coordinate space on the evidence of the Console's own map, but this has to be confirmed on the live servers (a worm known to be at a place should draw there). Fix any offset in one place, `src/map/realtimeHub.js`.
- **Storm and worm radii** are visual aids; the game does not report them.
- **History** (the "Prescience" scrubber) is in memory for the last hour and resets when the service restarts.
- **Art** is not in this repository (see `scripts/sync-map-assets.sh` and "Per-layout Deep Desert pictures"); without it the map draws on a plain survey grid.
