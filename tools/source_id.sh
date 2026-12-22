#!/usr/bin/env bash
# Fingerprint of the engine sources. It is baked into engine.wasm so a stale build can be spotted.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
cat src/core/base.hpp src/core/json.hpp src/core/packets.hpp src/core/sim.hpp src/wasm/exports.cpp | git hash-object --stdin | cut -c1-12
