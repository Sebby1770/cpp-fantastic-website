# Changelog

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
