#!/usr/bin/env bash
# Compiles the engine to public/engine.wasm with a plain clang and a wasm linker. No Emscripten, no sysroot.
# CXX and WASM_LD override the tools. Rust ships a wasm linker too, so a Mac with rustup needs nothing extra.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
out=${1:-public/engine.wasm}

cxx=${CXX_WASM:-$(command -v clang++ || true)}
[[ -n $cxx ]] || { echo "clang++ not found" >&2; exit 1; }
ld=${WASM_LD:-$(command -v wasm-ld || true)}
if [[ -z $ld ]]; then
  ld=$(find "$HOME/.rustup/toolchains" -path '*gcc-ld/wasm-ld' 2>/dev/null | head -1 || true)
fi
[[ -n $ld ]] || { echo "wasm-ld not found: install lld (apt install lld, brew install lld) or set WASM_LD" >&2; exit 1; }

obj=$(mktemp -t asterforge.XXXXXX)
trap 'rm -f "$obj"' EXIT
"$cxx" --target=wasm32 -std=c++17 -O3 -msimd128 -mbulk-memory -mnontrapping-fptoint -ffp-contract=off \
  -ffreestanding -nostdlib -fno-exceptions -fno-rtti -fno-threadsafe-statics -fvisibility=hidden \
  -Wall -Wextra -Wshadow -DASTER_SOURCE_ID="\"$(tools/source_id.sh)\"" -c src/wasm/exports.cpp -o "$obj"
"$ld" --no-entry --gc-sections --strip-all -z stack-size=131072 "$obj" -o "$out"
echo "$out: $(wc -c < "$out" | tr -d ' ') bytes, source $(tools/source_id.sh)"
