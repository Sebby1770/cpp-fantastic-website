# Changelog

## [Unreleased]

### Fixed

- Crystals no longer cover the hint on phones, tablets and small windows.

## [5.0.0] - 2026-12-23

One C++ engine now runs in the server and, as WebAssembly, in the page. Before this, GitHub Pages ran a JavaScript
imitation, and the same link showed a different world there.

### Added

- A lava simulation: flow, heat, ripples, crystals on springs and meteors that land. Strike the lava, pull the crystals.
- Shared wells over WebSocket for up to eight people, checked against the server's hash once a second.
- A WebGL2 renderer written for this page, and a flat fallback for browsers without WebGL2.
- An interface that keeps the well in view at every size, from 320 pixels up, with keyboard control throughout.
- gzip, `/metrics` for Prometheus, and the flags `--host`, `--public`, `--max-connections`, `--max-per-ip`,
  `--request-timeout`, `--idle-timeout` and `--version`.
- Tests for all of it, in CI on four platforms, with sanitizers and a real browser.

### Changed

- **The server listens on `127.0.0.1`** unless `--host` says otherwise. It used to accept connections from any machine.
- **Seeds give different worlds than in 4.x.** The old answer depended on the compiler, so there was none to keep.
- `/api/mission` no longer has `updatedAt`: the answer depends on the link alone.
- Errors are JSON, and flags out of range are errors. `--port 80` used to start on port 1024 without saying so.
- Page files are revalidated on each visit instead of being held for five minutes.
- GitHub Pages is published only after every test has passed.

### Fixed

- Two very slow connections could freeze a two-thread server. Requests now have deadlines and share event loops.
- `/api/metrics` grew with every unknown path anyone asked for. It is bounded now.
- Long accented seeds were cut in the middle of a character, which made the JSON invalid.
- Requests with two different lengths, no `Host`, or a made-up HTTP version were accepted. They are refused.
- Chunked request bodies were ignored. They are read.
- The page asked for two files that did not exist on GitHub Pages, and its labels ran under its own panels.

### Removed

- Three.js, the CDN it came from, and the JavaScript copies of the generators.

## [4.5.0] - 2026-12-01

### Added

- `GET /api/beacons` returns a deterministic field: `pulse` plus `count` lights (3–16, default 5). Each light has `x`, `y`, `mag`, `hue`, and `label`.
- The observatory draws those lights over the well. The Beacons toggle shows or hides them. GitHub Pages uses the same shape from the in-browser generator. Reduced motion holds the lights steady.

### Changed

- Version **4.5.0** in the server, CMake project, and the page title.

## [4.4.0] - 2026-12-01

### Added

- `GET /api/rings` returns a deterministic set of rings: `spin` plus `count` (2–8, default 3). Each ring has `radius`, `width`, `tilt`, `hue`, and `gap`.
- The observatory draws those rings over the well. The Rings toggle shows or hides them. GitHub Pages uses the same shape from the in-browser generator. Reduced motion holds the rings still.

### Changed

- Version **4.4.0** in the server, CMake project, and the page title.

## [4.3.0] - 2026-12-01

### Added

- `GET /api/aurora` returns a deterministic curtain: `glow` plus `bands` (3–12, default 5). Each band has `y`, `height`, `hue`, `alpha`, and `drift`.
- The observatory draws that packet as a soft aurora. The Aurora toggle shows or hides it. GitHub Pages uses the same shape from the in-browser generator. Reduced motion holds the curtain still.

### Changed

- Version **4.3.0** in the server, CMake project, and the page title.

## [4.2.0] - 2026-12-01

### Added

- `GET /api/meteors` returns a deterministic shower: `radiant` plus `count` streaks (4–48, default 16). Each streak has `x`, `y`, `angle`, `length`, `speed`, and `hue`.
- The observatory draws that packet as meteor streaks. The Meteors toggle shows or hides them. GitHub Pages uses the same shape from the in-browser generator. Reduced motion keeps the streaks still.

### Changed

- Version **4.2.0** in the server, CMake project, and the page title.

## [4.1.0] - 2026-12-01

### Added

- `GET /api/eclipse` returns a deterministic corona: `phase`, `umbra`, and `rays` (6–36, default 12). Each ray has `angle`, `length`, `width`, and `hue`.
- The observatory draws that packet as an eclipse veil. The Eclipse toggle shows or hides it. GitHub Pages uses the same shape from the in-browser generator.

### Changed

- Version **4.1.0** in the server, CMake project, and the page title.
