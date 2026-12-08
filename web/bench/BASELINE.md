# Performance baseline — production build (recorded 2026-12-05)

Recorded with `npm run bench` (`web/bench/benchmark.mjs`) on the production build
(`web/dist`) served by the FastAPI process (`services/api`) on port 8123,
viewport 1440x900, headless Chromium. The benchmark seeds the flagship
morph-mesh preset (`circle_to_star`, server-validated) into localStorage before
every navigation so the local-draft + server-preview path is exercised.

## Baseline (commit `ee4b109`)

Measured with the same benchmark the council reruns. Draft/server timings are
recorded in-page by a MutationObserver installed in an init script (the badge's
real visibility moment) — `locator.waitFor`'s retry backoff (~300 ms of polling
latency) and IPC round-trips blocked by a busy main thread both misreport these.

| Metric | Cold | Warm |
| --- | --- | --- |
| Navigation → `load` | 24 ms | 9 ms |
| Navigation → local draft badge | 230 ms | 22 ms |
| Navigation → server preview applied | 419 ms | 348 ms |
| `POST /api/preview` (circle_to_star) | 28 ms | 28 ms |
| Long tasks (>50 ms) during load | 3 | 2 |
| Viewer renders (warm) | — | vsync-capped 60 fps while rendering (16.7 ms/frame); render-on-demand: 0 renders while idle |
| Field-edit → draft badge (warm) | — | 24 ms |

## Checks at baseline (all green)

- `npm test` — 3129 unit tests pass
- `npx tsc --noEmit` — typecheck clean
- `pytest tests/api tests/geometry` — 3267 tests pass

## Notes

- The baseline-era claim that "FCP is null" is superseded: the current
  benchmark reports both `first-paint` and `first-contentful-paint`
  (`firstPaintMs` / `fcpMs`) via PerformanceObserver. Headless Chromium's FCP
  is still not a real-GPU measurement, but it is no longer null.
- The viewer renders on demand: an idle viewer produces 0 renders by design.
  The meaningful fluidity signal is the orbit-drag measurement (rAF frames +
  real renders + frame-time p95), not a flat "60 fps" number. The draft/server
  timings and interaction latency are the numbers the optimization work targets.
- Cold-run draft latency is ~230 ms at this commit (React mounts synchronously
  with a blocking three.js WebGL renderer setup in the viewer's mount effect,
  which delays the badge). The warm run is ~22 ms.
- The first recorded baseline (2026-12-01, draft=432 ms cold / 333 ms warm /
  interaction 23–190 ms) was measured with a waitFor-based benchmark whose retry
  backoff reported ~300 ms of polling latency regardless of when the badge
  actually appeared. It is superseded by the numbers above.

## Round 2 (current working tree, uncommitted)

Same benchmark. The draft is derived during render (not in an effect), the
viewer payload is memoized so extrusion-only edits do not rebuild geometry,
the server effect reuses the memoized draft instead of re-generating it,
and the benchmark counts real viewer renders (idle = 0 renders/s; an orbit
drag forces real renders — this is the meaningful fluidity signal).

| Metric | Cold | Warm |
| --- | --- | --- |
| Navigation → `load` | 17–21 ms | 7–10 ms |
| Navigation → local draft badge | 27–31 ms | 6–23 ms |
| Navigation → server preview applied | 375–400 ms | 338 ms |
| Navigation → first `<canvas>` | 62–75 ms | 21–24 ms |
| `POST /api/preview` | 28–29 ms | 28–30 ms |
| Long tasks (>50 ms) | 2 | 2 |
| Idle viewer renders (3 s) | — | 0 renders (by design) |
| Orbit drag: frames / renders / p95 frame time | — | ~36 frames / 12 renders / ~16.8 ms (vsync-capped) |
| Field-edit → draft badge | — | 17–26 ms |

## Round 6 (current working tree, uncommitted)

Adds on top of rounds 1–5: Viewer3D's one-time scene setup (WebGL renderer +
first geometry build + shader compile, ~250 ms) is deferred by two RAF frames
so the badge/stats paint first. The single ~250–287 ms long task is split into
two ~160–170 ms tasks. Three.js is imported by name so the lazy chunk stays
tree-shaken (494 KB / 124 KB gzip).

Measured over 3 clean sequential runs (no other load on the machine):

| Metric | Cold | Warm |
| --- | --- | --- |
| Navigation → `load` | 17 ms | 7–8 ms |
| Navigation → FCP | 56–60 ms | 36–40 ms |
| Navigation → first paint | 12 ms | 12 ms |
| Navigation → local draft badge | 26 ms | 12–13 ms |
| Navigation → server preview applied | 373 ms | 341–343 ms |
| Navigation → first `<canvas>` | 65 ms | 41–46 ms |
| `POST /api/preview` | 28–29 ms | 28 ms |
| Long tasks (>50 ms) | 2 (total 280–284 ms, max ~166 ms) | 2 (total 246–254 ms, max ~158 ms) |
| Idle viewer renders (3 s) | — | 0 (by design) |
| Orbit drag: frames / renders / mean / p95 | — | 35–36 / 35–36 / ~16.7 ms / ~16.7–16.8 ms (vsync-capped) |
| Field-edit → draft badge | — | 13–39 ms (single noisy sample) |

## Benchmark caveats (honest)

- **fps/orbit are real renders now, but headless Chromium is a floor** —
  an idle viewer renders 0 frames, so "fps" is 0.0 by design; the orbit-drag
  render rate is the fluidity signal. Neither is a real-GPU measurement.
- **FCP and first-paint are both reported** (`fcpMs`, `firstPaintMs`) via
  PerformanceObserver. They are not a real-GPU measurement, but they are no
  longer null; the draft badge and first-canvas timings remain the primary
  ready signals.
- **"Cold" is not a truly cold user** — the benchmark fetches the preset once
  to seed localStorage (warming only the preset endpoint, not `/api/preview`),
  so the app's own first `/api/preview` POST is still a cold-path request.
- **`firstCanvas` measures the lazy three.js chunk** (493 KB / 124 KB gzip,
  deferred past the badge). Named imports + Rollup tree-shaking were verified
  — the chunk contains no WebGPU/TSL/loaders; it is the shaken core.
- **The benchmark seeds `circle_to_star`** (morph-mesh). Non-morph generators
  (smooth-spiral, ripple-mesh) have no local draft by design and are not
  covered; their server reconciliation is 15× slower (~440–500 ms).
- **The benchmark is untracked** (`web/bench/`) — kept in the repo working
  tree, not committed (no commit requested).
