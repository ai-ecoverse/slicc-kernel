#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$here/bin"
emcc -O2 -Wall -Wextra -Werror "$here/slashcalls.c" --js-library "$here/linkat.js" -o "$work/slashcalls.js" \
  -sALLOW_MEMORY_GROWTH=1 -sFORCE_FILESYSTEM=1 -sINVOKE_RUN=0 -sEXIT_RUNTIME=1 \
  -sEXPORTED_RUNTIME_METHODS=FS,callMain -sENVIRONMENT=web,worker,node
cp "$work/slashcalls.js" "$here/bin/slashcalls"
cp "$work/slashcalls.wasm" "$here/bin/slashcalls.wasm"
