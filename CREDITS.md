# Credits

Everyone whose work, formats, data or docs this project has built on.
When code is actually vendored from a project, its file header records
the source and license; this file is the map.

## Zero-K and the Zero-K team

[ZeroK-RTS/Zero-K](https://github.com/ZeroK-RTS/Zero-K) — the game this
whole tool exists for. The `.sdfz` demo format, the startscript, the
gadget architecture we studied to decode map pings
(`gui_point_tracker.lua`, `map_draw_blocker.lua`), the unit data, and
the unit/ability artwork synced by `scripts/sync-unitpics.py` and
`scripts/sync-icons.py` (used per Zero-K's own terms; attribution
follows the game's licence notice).

## Spring / Recoil engine authors

[spring/spring](https://github.com/spring/spring) and the
[Recoil engine](https://github.com/beyond-all-reason/recoil) forks —
the engine that runs and re-simulates everything. Their demo format and
`NetMessageTypes.h` were the reference for our stream parsing (including
the `NETMSG_MAPDRAW` layouts, upstream id 31 and Zero-K's forked id 32),
and headless resim is built on their determinism.

## barreplay (mabn) — MIT

[mabn/barreplay](https://github.com/mabn/barreplay) ·
[replay.fogofwar.dev](https://replay.fogofwar.dev)

- The `.zkr` sectioned-artifact format is an explicit adaptation of
  barreplay's `.brp` design (noted at the top of
  [`docs/REPLAY_LOGGING_SPEC.md`](docs/REPLAY_LOGGING_SPEC.md)):
  zstd-compressed optional sections, keyframes-first streaming.
- Their pipeline (worker catalog + polling resim daemons + patched
  faster engine) is the architecture our daemon work follows.

## bar-web / bar.snowtarn.dev (snowtarn) — GPL v2

[snowtarn/bar-web](https://github.com/snowtarn/bar-web) ·
[bar.snowtarn.dev/replays](https://bar.snowtarn.dev/replays)

- Renderer design reference for the planned 2.5D terrain view
  ([`docs/RENDERER_25D_PLAN.md`](docs/RENDERER_25D_PLAN.md)):
  terrain from the map's own SMF heightmap + SMT tiles, demand-based
  asset loading ("loads assets as it needs them"), GPU-compressed
  textures, playback clock rules.
- Their S3O/SMF/SMT/DDS asset readers are the reference for future map
  and model parsing (GPL v2, compatible with this repo).
- The replay-browse UX of bar.snowtarn.dev/replays shaped the ZkLib
  browser view.

## Coilbox (tomjn)

[tomjn/coilbox](https://github.com/tomjn/coilbox) ·
[coilbox.org](https://coilbox.org/)

- The `.cbtrack` replay-track format reference (publicly documented,
  designed to be read by Lua inside the engine) is our capture-format
  hedge for any future full-3D playback consumer; their headless-run
  recorder + engine playback approach underpins the "parked" ladder in
  the 2.5D plan.

## ZK Library / Neo-K Labs (smallketchup82)

[api.zk.smkt.ca](https://api.zk.smkt.ca/) — the free public Zero-K
replay/map API and CDN ([announcement](https://zero-k.info/Forum/Thread/40391)).
The replay browser view queries it directly, and our resim daemon will
source demos from it (with sha256 verification) instead of scraping the
website. Built and offered with permission by smallketchup82 and
Neo-K Labs.
