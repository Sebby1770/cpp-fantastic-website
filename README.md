# AsterForge

![A well of molten lava under a ring of crystals, with an eclipse behind it](docs/images/well.jpg)

A lava well you can strike, stir and share. One C++ engine simulates it, and that engine is compiled twice: into a web
server, and into the page as WebAssembly. Both make the same world to the last bit, so everyone on a link sees the same
lava.

**[Open the well](https://sebby1770.github.io/cpp-fantastic-website/)**

There are no libraries anywhere: no Three.js, no web framework, no npm install, no web fonts, no CDN. The whole page is
64 KB compressed.

## Run the server

You need CMake 3.16 or newer and a C++17 compiler, on Linux or macOS.

```bash
cmake -S . -B build && cmake --build build --parallel
./build/cpp_fantastic_website
```

Then open <http://localhost:8080>. The server adds what a static page cannot do: the shared well, the JSON API and live
readings.

To melt a well with other people, start it with `--host 0.0.0.0`, open **Share**, join the shared well and send the link.
Up to eight people fit in a well.

## Work the well

| | |
| --- | --- |
| Tap the lava | Strike it. Hold first for a harder blow. |
| Drag a crystal | Pull it. Its links pull the others. |
| Drag anything else | Look around. Scroll or pinch to move closer. |
| `R`, `1` to `6` | New seed, change mode |
| `P`, `G`, `F` | Pause, show the simulation's own grid, full screen |
| `Space`, `W A S D`, `Q E` | Strike, look around, move closer or further |

A link holds the whole world: `?seed=night-map&mode=night&intensity=40&tempo=30&density=80`.

| The simulation's own grid | On a phone |
| --- | --- |
| ![The same well drawn as temperature cells with arrows for the flow](docs/images/grid.jpg) | <img src="docs/images/phone.jpg" width="230" alt="The well on a phone, with the controls along the bottom"> |

## How it works

**The engine** (`src/core`) uses no standard library at all, only arithmetic whose result IEEE 754 fixes exactly. It has
its own random numbers, sine and number formatting. It runs a 128 by 128
lava surface with flow, heat and ripples, crystals on springs, and meteors that land, at 60 ticks a second.

**The server** (`src/net`, `src/app`) is a set of event loops on epoll or kqueue. It parses HTTP/1.1 strictly, gives every
request a deadline, answers pipelined requests in order, and has its own gzip, WebSocket and event-stream code.

**The shared well** sends no pictures and no lava. The server keeps the clock and tells each page only what people did and
on which tick. Each page replays that on its own copy of the engine, and once a second compares a hash of its world with
the server's. A page that has drifted, or slept, asks for the world again.

**The page** (`public`) draws with WebGL2 written by hand: crust carried along by the flow, crystals traced through to
their back facets, bloom, and a sky with the eclipse, planets, rings and aurora of that world. Without WebGL2 it draws a
flat version. With reduced motion switched on it holds still until you touch it.

![The Engine panel, listing each API response as identical to the server's](docs/images/engine.jpg)

The Engine panel proves the claim on your machine: it asks the server for every packet and compares each one, byte for
byte, with what the page's own C++ wrote.

[docs/DESIGN-5.0.md](docs/DESIGN-5.0.md) has the measurements that led here and the rules the engine follows.

## Flags

| Flag | Default | |
| --- | --- | --- |
| `--host` | `127.0.0.1` | Address to listen on. `0.0.0.0` lets other machines in. |
| `--port` | `8080` | `0` picks a free one and prints it |
| `--threads` | one per CPU, at most 8 | Event loops |
| `--public` | the nearest `public/` | Folder of page files |
| `--max-body` | `1048576` | Largest request body, in bytes |
| `--max-connections` | `4096` | Most connections at once |
| `--max-per-ip` | `1024` | Most connections from one address |
| `--rate-limit` | `50` | Requests a second from one address, with bursts of twice that. `0` turns it off. |
| `--request-timeout` | `10` | Seconds a request may take to arrive |
| `--idle-timeout` | `15` | Seconds a quiet connection is kept |
| `--log-format` | `json` | `json` or `text` |
| `--quiet` | off | No access log and no banner |

A flag that is misspelt or out of range is an error, not a guess.

## HTTP API

Everything that takes a `seed` gives the same answer for it every time, on every machine.

| Path | |
| --- | --- |
| `/api/mission` | The world: name, crystals, links. `seed`, `mode`, `intensity`, `tempo`, `density` |
| `/api/share` | Its short id and link |
| `/api/sky`, `/api/orbit`, `/api/constellation` | Nebula (`layers`), planets (`planets`), named stars (`points`) |
| `/api/eclipse`, `/api/meteors`, `/api/aurora` | Corona (`rays`), shower (`count`), curtain (`bands`) |
| `/api/rings`, `/api/beacons` | Rings and lights (`count`) |
| `/api/presets`, `/api/catalog` | Six ready-made worlds; every mode and palette |
| `/api/well` | WebSocket for the shared well |
| `/api/stream` | Server-sent events with live readings |
| `/api/health`, `/api/version`, `/api/metrics` | Status, endpoints, counts and latencies |
| `/metrics` | The same counts for Prometheus |
| `POST /api/echo` | Sends your JSON back, or says what is wrong with it |

## Tests

```bash
ctest --test-dir build --output-on-failure
```

The C++ unit tests need nothing else. The rest run on Node 22 or newer, with nothing to install: every packet and world
compared between native code and WebAssembly, HTTP and WebSocket over raw sockets, and the page itself in Chrome if you
have it. `-DASTER_SANITIZE=address,undefined` or `thread` builds with sanitizers.

GitHub runs all of it with GCC, Clang, on ARM and on macOS, and publishes the page only when it passes.

After changing `src/core` or `src/wasm`, run `tools/build_wasm.sh` (clang and lld) and commit the new `engine.wasm`. A test
fails if you forget.
