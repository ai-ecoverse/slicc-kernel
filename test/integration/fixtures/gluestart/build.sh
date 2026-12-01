#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$here/bin"
build() {
  local name="$1"
  shift
  emcc -O2 "$here/probe.c" "$@" -o "$work/$name.js" -sFORCE_FILESYSTEM=1 -sINVOKE_RUN=0 -sEXPORTED_RUNTIME_METHODS=FS,callMain
  cp "$work/$name.js" "$here/bin/$name"
  cp "$work/$name.wasm" "$here/bin/$name.wasm"
}
build plain
build small -Os
build custom -DWITH_EM_JS
