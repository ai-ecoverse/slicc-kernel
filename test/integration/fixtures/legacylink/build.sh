#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$here/bin"
emcc -O2 -Wall -Wextra -Werror "$here/legacylink.c" --js-library "$here/link.js" -o "$work/legacylink.js" \
  -sFORCE_FILESYSTEM=1 -sINVOKE_RUN=0 -sEXIT_RUNTIME=1 -sEXPORTED_RUNTIME_METHODS=FS,callMain
cp "$work/legacylink.js" "$here/bin/legacylink"
cp "$work/legacylink.wasm" "$here/bin/legacylink.wasm"
