#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
: "${HOMESCOOP_ROOT:?a homescoop checkout for the POSIX spawn shim}"
out="${DUPSTDIO_OUT:-$here/bin}"
shim="$HOMESCOOP_ROOT/shims/slicc/slicc_spawn.c"
blob="${DUPSTDIO_SHIM_BLOB:-ee411171a070ce18ca0f838bdddf3e0c07ab4559}"
[[ "$(git hash-object "$shim")" == "$blob" ]] || { echo "expected spawn shim blob $blob" >&2; exit 1; }
mkdir -p "$out"
emcc -O2 -Wall -Wextra -Werror -c "$here/dupstdio.c" -o "$work/dupstdio.o"
emcc -O2 "$work/dupstdio.o" "$shim" -o "$work/dupstdio.js" \
  -sALLOW_MEMORY_GROWTH=1 -sFORCE_FILESYSTEM=1 -sINVOKE_RUN=0 -sEXIT_RUNTIME=1 \
  -sEXPORTED_RUNTIME_METHODS=FS,callMain -sENVIRONMENT=web,worker,node
cp "$work/dupstdio.js" "$out/dupstdio"
cp "$work/dupstdio.wasm" "$out/dupstdio.wasm"
