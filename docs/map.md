# Kynes, the Planetologist's Table: the live map

A public, read-only map of Dune: Awakening. It shows what the game servers are doing right now (worms, storms, the Coriolis storm, NPCs, and, with the optional feed, spice fields about to erupt and fallen ships) over the fixed places the Console already knows (Imperial Testing Stations, caves, ore, spice fields, sietches, trainers, and the rest).

It is a **separate process** from the Discord bot (`node src/map/main.js`, its own port, its own systemd unit, no Discord token). A crash or a flood on the public page cannot take the bot down.

```
 game servers ── mvagent ──► Console (:8088) ──► map service ──► Cloudflare Tunnel ──► browsers
                (reads                 /api/map/poi, /spice        (this repo)         home page card
                 memory)               /api/realtime/stream
 game host ── feed reader (optional, private) ──► /feed/v1/stream ──┘
```

The map service never reads game memory itself and is never given more than one read-only Console key.

## What the public can see, and what they cannot

Privacy is built in, not filtered at the last moment:

- **Allow-lists at ingest.** Objects of a kind that is not on the list are dropped the moment they arrive, so they are never held in memory. The default public kinds are `worm`, `storm`, `coriolis`, `npc`, `civilian`.
- **Players and vehicles are off by default.** They show where people are, and so where their bases are. Turn them on only by naming them in `MENTAT_MAP_PUBLIC_KINDS`, and only if your community agrees.
- **Actor routes are never called.** The service does not use the Console route that returns players, bases, storage or vehicles. Static rows are copied field by field.
- **Use a key without `players:read`.** Then the Console cannot send players at all, whatever this service is set to.
- **GET and HEAD only**, strict CSP (no inline script or style), per-address stream limits and a global cap.

## Set up

1. **Create a Console API key** with `maps:read` and `realtime:read`, and **not** `players:read`. Put the key (one line, starting `dak_`) in a file readable only by the service user.
2. **Copy the pictures** from your Console install (the game's art is not stored in this repository):
   `scripts/sync-map-assets.sh <console>/web/public/images/maps /var/lib/mentat-map/assets`
3. **Configure** `/etc/mentat-map.env` (see the table), install `systemd/mentat-map.service`, and start it.
4. **Publish it** on its own hostname through a Cloudflare Tunnel that points at `http://127.0.0.1:3102`. Set `MENTAT_MAP_CLIENT_IP_HEADER=cf-connecting-ip` so the per-address limit sees visitors, not the tunnel. The game host itself is **not** exposed to the internet.
5. **Light up the home-page card:** set the `MNEMONIC_MAP_URL` repository variable of `mentat-link` to the map's https address. Until then the card says "Coming soon" and is not a link.

The service reaches the Console over the private network. Plain `http` to the Console is accepted only for a loopback, private-range or internal host name, because the key travels in it; anything else must be `https`.

| Variable | Default | Meaning |
|---|---|---|
| `MENTAT_MAP_CONSOLE_URL` | required | Console address, no path |
| `MENTAT_MAP_API_KEY_FILE` | required | file holding the `dak_` key |
| `MENTAT_MAP_HOST` / `MENTAT_MAP_PORT` | `127.0.0.1` / `3102` | where it listens |
| `MENTAT_MAP_ASSETS_DIR` | none | folder filled by `sync-map-assets.sh`; without it the maps draw without art |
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
| `MENTAT_MAP_FEED_KINDS` | `field,ship` | which feed kinds are accepted |

## Try it without a game server

```
npm run map:fake-console -- --port 18088 --key dak_00000000_fake
echo dak_00000000_fake > /tmp/key
MENTAT_MAP_CONSOLE_URL=http://127.0.0.1:18088 MENTAT_MAP_API_KEY_FILE=/tmp/key \
MENTAT_MAP_FEED_URL=http://127.0.0.1:18088 MENTAT_MAP_FEED_TOKEN_FILE=/tmp/key \
MENTAT_MAP_ASSETS_DIR=./map-assets npm run map
```

The fake Console moves worms, storms and NPCs, cycles spice fields through bubbling, erupted and settled, and drops ships. It also sends players and vehicles on purpose, to show the service discards them.

## Feed contract (optional second source)

The Console's agent reads worms, storms and NPCs. It does not read **spice-field state** (the countdown to an eruption, how much is left) or **fallen ships**. A reader on the game host can supply them. The reader is maintained outside this repository (it needs the game's memory layout, which is kept private); this service only defines what it must send, and validates every field again on arrival.

`GET /feed/v1/stream` with `Authorization: Bearer <token>`, as `text/event-stream`. One event type, `snap`, a **full** state snapshot of the feed's kinds, every few seconds:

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

Rules the reader should follow: one snapshot per map set must contain every field and ship it knows (an absent id means gone); only the server's active dimension is reported; and a Hagga Basin snapshot merges every server process that serves that map. If the stream drops, the map removes the feed's objects and says the feed is paused. It never shows frozen state as live.

The Chronicle (the page's feed of events) reports a field starting to bubble, erupting, and a ship falling or landing. It stays silent on the first snapshot, so a restart does not replay old events.

## Known limits

- **Coordinates.** Console rows and the realtime stream share a coordinate space on the evidence of the Console's own map, but this has to be confirmed on the live servers (a worm known to be at a place should draw there). Fix any offset in one place, `src/map/realtimeHub.js`.
- **Storm and worm radii** are visual aids; the game does not report them.
- **History** (the "Prescience" scrubber) is in memory for the last hour and resets when the service restarts.
- **Art** is not in this repository (see `scripts/sync-map-assets.sh`); without it the map draws on a plain survey grid.
