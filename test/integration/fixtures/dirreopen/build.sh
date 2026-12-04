#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
emcc -O2 -Wall -Wextra -Werror dirreopen.c -o "$work/dirreopen.js" \
  -sALLOW_MEMORY_GROWTH=1 -sFORCE_FILESYSTEM=1 -sINVOKE_RUN=0 -sEXIT_RUNTIME=1 \
  -sEXPORTED_RUNTIME_METHODS=FS,callMain -sENVIRONMENT=web,worker,node
mkdir -p bin
cp "$work/dirreopen.js" bin/dirreopen
cp "$work/dirreopen.wasm" bin/dirreopen.wasm
