#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$here/bin"
homescoop="${HOMESCOOP_ROOT:-$HOME/Developer/ai-ecoverse/homescoop}"
for shim in exec spawn socket; do
  git -C "$homescoop" show "f7569e4ae5783260baf5ff7fb948e39eb4457ab6:shims/slicc/slicc_$shim.c" > "$work/$shim.c"
  emcc -O2 -c "$work/$shim.c" -o "$work/$shim.o"
done
emcc -O2 -Wall -Wextra -Werror "$here/slashcalls.c" "$work/exec.o" "$work/spawn.o" "$work/socket.o" --js-library "$here/linkat.js" -o "$work/slashcalls.js" \
  -sALLOW_MEMORY_GROWTH=1 -sFORCE_FILESYSTEM=1 -sINVOKE_RUN=0 -sEXIT_RUNTIME=1 \
  -sEXPORTED_RUNTIME_METHODS=FS,callMain -sENVIRONMENT=web,worker,node
cp "$work/slashcalls.js" "$here/bin/slashcalls"
cp "$work/slashcalls.wasm" "$here/bin/slashcalls.wasm"
