#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
emcc -O2 -Wall -Wextra -Werror "$here/fdtail.c" --js-library "$here/umask.js" -o "$work/fdtail.js" \
  -sALLOW_MEMORY_GROWTH=1 -sFORCE_FILESYSTEM=1 -sINVOKE_RUN=0 -sEXIT_RUNTIME=1 \
  -sEXPORTED_RUNTIME_METHODS=FS,callMain -sENVIRONMENT=web,worker,node
mkdir -p "$here/bin"
cp "$work/fdtail.js" "$here/bin/fdtail"
cp "$work/fdtail.wasm" "$here/bin/fdtail.wasm"
