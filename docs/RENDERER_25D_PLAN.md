# 2.5D terrain renderer — plan

Status: planning (not started). This document is the record of the
decision to add a 2.5D "terrain board" view and the order we will build
it in. Companion reading: `REPLAY_LOGGING_SPEC.md` (the artifact it
renders), `PIPELINE.md` (how artifacts are made).

## 0. Why

The battle-result viewer draws 2D canvas icons on the map's flat minimap
backdrop. It loses the things Zero-K is actually about: elevation (high
ground, walls, chokepoints), projectiles flying in real arcs, and any
camera but fixed top-down. A full 3D engine-in-browser (the bar-web
approach) would recover these but costs a renderer of ~57k lines, an
engine WASM port and 100–200 MB of assets per device — a second project.

The 2.5D middle path recovers most of the comprehension value at a small
fraction of the cost:

| | flat 2D (today) | 2.5D terrain board | full 3D (parked) |
|---|---|---|---|
| elevation readable | no | yes | yes |
| camera | fixed | orbit / tilt / zoom / follow | full freedom |
| projectiles | 2D lines | true 3D arcs | true 3D + effects |
| units | icons | icon billboards standing on terrain | S3O models |
| effort from here | — | weeks | years |

Full 3D is explicitly **parked**, not planned: rendering S3O models
correctly requires per-unit animation state (ZK animates 276 unit models
through Lua unit scripts at game time) that the demo does not contain
and our artifact does not capture. See §7 for the parked ladder.

## 1. Directives, in priority order

1. **Faithful.** The viewer shows what the artifact records. Positions,
   health, build progress, deaths and timings come from the `.zkr`; the
   only derived value is unit height (bilinear ground height from the
   map's own heightmap — a pure function of x/z, not an invention).
   Anything the artifact does not record is shown as absent, not
   guessed. Visual conventions (icon scale, team colours) follow the 2D
   viewer's existing rules so the two views agree.
2. **Performant.** Budgets are hard requirements (§6), not aspirations:
   load-to-first-frame in seconds on a mid-range phone, 60 fps on a
   mid desktop GPU, 30+ fps mobile, bounded memory. If a prettiness
   feature breaks a budget, it waits.
3. **Pretty.** Lighting, gradients and polish come last, behind flags,
   once 1 and 2 hold.

## 2. What stays untouched

- The `.zkr` format (v1) — M0–M3 need **no daemon, no widget, no format
  changes**. Everything required is already captured (see §3).
- The existing 2D view: it remains the default until the 3D view passes
  parity; the two are toggled, and both read the same artifact and the
  same timeline controls (seek, speed, play/pause).
- The page's headless test harness: the 3D view loads as its own script
  after `replay.js`, wires itself defensively, and initialises nothing
  GPU-side unless its canvas exists and WebGL2 is available.

## 3. Data contract (what we render from, honestly)

From the artifact (`REPLAY_LOGGING_SPEC.md`):

- `POS`: x/z int16 (quantized across map width), hpFrac, buildProgress,
  sampled every 0.2 s, delta-encoded — the unit's ground position.
- `E` (spawn/death/morph/transfer), `MACRO` (joins, resigns, game over).
- `P`: projectile paths / beam lines — rendered as true 3D arcs.
- `META`: map name/dimensions; `UNITDEF`: which unit definitions appear
  (this list *is* the icon-atlas manifest — we only load icons for units
  present in the battle).
- Heading is captured **at spawn only** → billboards are orientation-less
  until M4 (§7). That is a faithful absence, not a bug.
- **Unit y is derived**: bilinear interpolation of the map heightmap at
  (x, z). Documented as derived, and identical to what the engine does.
- `VIS` (per-team visibility) is off by default: the fog-of-war pass is
  M3 and renders nothing when the section is absent.

## 4. Architecture

New TypeScript under `src/renderer3d/` (tsc-built like the rest of
`src/`, page loads the bundle; pure modules are node-testable):

| module | role |
|---|---|
| `smf-height.ts` | heightmap + SMT tile reading from the map archive. Extends the SMF knowledge already in `src/daemon/mapimage.ts` (same header, same formats — ZK and BAR share the engine's map format). Pure, tested in node. |
| `terrain.ts` | fixed-grid heightmap mesh (128–256 segments), SMT tile pages as a texture array, seams handled like the engine's own shading. Continuous LOD is a later borrow, not a start requirement. |
| `billboards.ts` | instanced camera-facing quads; one draw per atlas; team-colour tint per instance; icon atlas assembled from the synced unit pics (`scripts/sync-unitpics.py` assets) restricted to the artifact's `UNITDEF` list. |
| `camera.ts` | orbit / tilt / zoom, follow-unit, click-to-pick (replacing the 2D pipette hack), world-pixel-unproject helpers shared with 2D conventions. |
| `player.ts` | maps the artifact model onto the terrain: y from heightmap, playback clock from sim frames (same interpolation rules as the 2D view — linear position between samples), no per-frame allocations. |
| `fog.ts` (M3) | `VIS` section → terrain shadowing; absent section renders nothing. |

Integration: a third view toggle next to the existing tabs (2D battle
result / ZkLib browser / **3D terrain**). Assets (map textures, icon
atlas) are static, immutable-cache-friendly URLs, demand-loaded as the
camera needs them.

## 5. Map assets

Per map, from the map archive (fetchable via ZkLib CDN, already
downloaded/unpacked by the daemon's `mapimage.ts`):

- heightmap (SMF header + height field) — small
- SMT tile pages — a few MB
- minimap (already extracted today as `map.png`)

All cacheable static names; the second replay on the same map costs
nothing (the bar.snowtarn.dev "loaded once per device" behaviour).

## 6. Performance budgets (hard)

| budget | target |
|---|---|
| first frame after artifact fetch | ≤ 3 s on a mid-range phone (10 MB artifact + map assets, demand-loaded) |
| fps | 60 fps desktop mid GPU; ≥ 30 fps mobile at default zoom |
| per-frame allocations | zero (typed arrays reused; counts precomputed) |
| terrain draw | fixed grid, one instanced draw per tile level; ≤ 512×512 cells in view |
| billboards | one instanced draw per atlas page; frustum + distance culling |
| texture sides | ≤ 8192 (WebGL2 guaranteed minimum); larger maps tile |
| memory | < 300 MB on mobile incl. artifact, textures, icon atlas |

Techniques in order of adoption: instancing first, culling second, LOD
third (borrow bar-web's error-based tile LOD only if the fixed grid
misses budget).

## 7. Parked ladder (after M3)

- **M4 — capture v2**: snapshot widget logs per-sample `heading` int16 +
  a few anim-state flags (walking / aiming / firing) as an optional
  `.zkr` v1.1 section (backwards-compatible: old artifacts render as
  today). Billboards gain facing and procedural motion without S3O.
- **Parked — S3O models / engine-WASM**: full models need piece-level
  animation state that only the engine holds (Lua unit scripts), i.e.
  the engine-in-browser (bar-web) or engine-playback (Coilbox's
  `.cbtrack` + native engine) path. When a compatible playback consumer
  ever exists, a Coilbox-`.cbtrack`-shaped capture section is the
  format hedge worth revisiting (documented, Lua-readable, Rust crate
  reference). Until then it stays parked.

## 8. Milestones

- **M0 spike** — `smf-height.ts` + `terrain.ts` + `camera.ts` in node
  tests (parse real map archive: heights, tiles, minimap) and a canvas
  spike: terrain + camera + artifact unit dots standing on it, reading
  `battle4.zkr`. Exit: playable scrub of a real battle on real terrain.
- **M1 billboards + parity** — icon billboards, team colours, picking;
  timeline/seek identical to 2D; parity test comparing visible-unit
  sets 2D vs 3D per frame sample.
- **M2 projectiles** — `P` section as 3D arcs and beams; death moments
  marked minimally.
- **M3 visibility + camera polish** — `VIS` fog, follow-cam, cinematic
  framing, mobile perf pass against §6 budgets.
- **M4** — capture v2 (§7) if billboards feel lifeless without facing.

## 9. Risks

- **Scope creep toward full 3D.** The parked list in §7 is the fence.
- **WebGL2 texture limits on old phones** — tiled pages, ≤ 8192 sides.
- **Map variants** (SMT subformats, missing textures) — degrade to
  minimap-textured terrain, never fail the view (the 2D view remains).
- **Art licensing** — map/game art ships under Zero-K's own terms;
  static hosting must follow the same attribution notice as the
  existing unit pics (see `LICENCE_NOTICE` conventions).
- **Licensing of borrowed code** — bar-web's renderer is GPL v2
  (compatible with this repo's GPL-2.0-or-later); barreplay's is MIT;
  Coilbox's format docs are reference-only. Borrowing records the
  source and license in each file header.

## 10. References

- `docs/REPLAY_LOGGING_SPEC.md` — artifact sections and capture rules
- `src/daemon/mapimage.ts` — SMF/minimap parsing already in the repo
- bar-web (`github.com/snowtarn/bar-web`, GPL v2) — `docs/renderer.md`,
  `renderer/ts/assets/` (S3O/SMF/SMT/DDS readers), terrain LOD design
- barreplay (`github.com/mabn/barreplay`, MIT) — keyframes-first
  streaming of a sectioned artifact
- Coilbox (`coilbox.org/reference/replay-track-format`) — the
  Lua-readable capture-format design; the parked 3D hedge
