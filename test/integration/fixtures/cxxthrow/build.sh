#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
emcc --version | head -1
em++ -O2 -std=c++20 -fexceptions -Wall -Wextra -Werror "$here/cxxthrow.cpp" -o "$work/cxxthrow.js" \
  -sALLOW_MEMORY_GROWTH=1 -sFORCE_FILESYSTEM=1 -sINVOKE_RUN=0 -sEXIT_RUNTIME=1 \
  -sEXPORTED_RUNTIME_METHODS=FS,callMain -sENVIRONMENT=web,worker,node
mkdir -p "$here/bin"
cp "$work/cxxthrow.js" "$here/bin/cxxthrow"
cp "$work/cxxthrow.wasm" "$here/bin/cxxthrow.wasm"
shasum -a 256 "$here/bin/cxxthrow" "$here/bin/cxxthrow.wasm"
