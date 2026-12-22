#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
emcc --version | head -1
mkdir -p "$here/bin"
build() {
  local name="$1"
  shift
  em++ -O2 -std=c++20 -fexceptions -Wall -Wextra -Werror "$here/cxxthrow.cpp" "$@" -o "$work/$name.js" \
    -sALLOW_MEMORY_GROWTH=1 -sFORCE_FILESYSTEM=1 -sINVOKE_RUN=0 -sEXIT_RUNTIME=1 \
    -sEXPORTED_RUNTIME_METHODS=FS,callMain -sENVIRONMENT=web,worker,node
  cp "$work/$name.js" "$here/bin/$name"
  cp "$work/$name.wasm" "$here/bin/$name.wasm"
  shasum -a 256 "$here/bin/$name" "$here/bin/$name.wasm"
}
build cxxthrow
build cxxthrow-dyncalls -sDYNCALLS=1
