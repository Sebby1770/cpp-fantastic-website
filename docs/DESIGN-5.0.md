# AsterForge 5.0 design: one engine, compiled twice

## Why

Measured on 4.5 before any change:

| Finding | Evidence |
| --- | --- |
| The public site runs no C++. Pages uses a JavaScript imitation of the generators. | Same share link: "Copper Vault" on the server, "Copper Garden" on Pages. |
| "Deterministic" only held per platform. | `std::shuffle` and `std::uniform_*_distribution` are implementation-defined, and `pick(a) + pick(b)` has unspecified order. |
| Two slow connections freeze a two-thread server. | One byte per second on two sockets: a healthy client got nothing for 6 s. |
| Unique 404 paths grow the metrics map forever. | 300 random paths, 302 `by_path` keys. |
| A long accented seed produces invalid UTF-8 in JSON. | Seeds were cut at 64 bytes, mid-character. |
| CI has been red on `main` since 4.4 while Pages kept deploying. | The smoke test expected 400 for a path traversal and got 404, most likely because newer curl folds `%2e%2e` before sending. |
| Tablets see no scene at all; phones scroll past every control first. | The 881-1200 px layout stretches the info panel over the stage. |

## Goal

One C++ engine (`src/core`) that runs natively in the server and as WebAssembly in the browser, producing the
same bytes everywhere. Everything else follows from that.

## Rules for `src/core`

- No libc, no STL, no includes outside `src/core`. It must build with `clang --target=wasm32 -nostdlib`.
- Only `+ - * /`, `sqrt` and integer operations on floats, compiled with `-ffp-contract=off`. IEEE 754 fixes
  the result of each of those, so native and WebAssembly agree to the bit.
- Own random numbers, own distributions, own number formatting. Never two random draws in one argument list:
  C++ does not say which happens first.
- Simulation state is plain fixed-width data with the same layout on every target, so it can be hashed, sent and
  restored.

## Pieces

1. **Packets.** Every seeded `/api/*` response comes from `core::render(target)`. The server and the page call the
   same function, so the page can check the server's bytes against its own.
2. **Simulation.** A 128x128 lava surface (incompressible flow with upwelling vents, heat, and a wave equation for
   ripples), crystals on springs, pulses along links, and meteors that land. Fixed 60 Hz ticks.
3. **Server.** epoll/kqueue loops instead of one blocked thread per client. Whole-request deadlines, strict
   HTTP/1.1 parsing, chunked bodies, in-memory assets with a built-in gzip encoder, bounded metrics.
4. **Shared well.** The server runs the same simulation and sends only inputs over WebSocket. Each browser replays
   them and compares state hashes. Nobody can hold up
   the others: a page that sends more than 512 messages within one 50 ms beat is shown out, and new wells warm up only in
   the time a beat has left.
5. **Page.** WebGL2 renderer with no CDN and no framework. Sky, aurora, eclipse, rings, meteors and beacons live in
   the 3D scene instead of as SVG layers on top. Nothing is fetched from another site.

## Compatibility

- Endpoint paths and field names stay. `updatedAt` leaves `/api/mission`, because a pure function of the seed has no
  clock in it. `shortId` keeps its 4.x value.
- Worlds differ from 4.x for the same seed. There was no single 4.x answer to preserve.
- The server listens on `127.0.0.1` unless `--host` says otherwise. It used to listen on every interface.
- Out-of-range flags are errors. `--port 80` used to start on 1024 without saying so.
