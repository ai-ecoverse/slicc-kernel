#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
version=$(emcc --version)
if [[ "$version" != *' 4.0.23-git (7a5d93b50f6a3a35e85a0d2fc9e667b8498e6aed)'* ]]; then
  printf '%s\n' 'absname needs emcc 4.0.23-git at 7a5d93b50f6a3a35e85a0d2fc9e667b8498e6aed' >&2
  exit 1
fi
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$here/bin" "$here/wasix/bin"
emcc -O2 -g0 -Wall -Wextra -Werror -Wno-unused-parameter "$here/absname.c" -o "$work/absname.js" \
  -sFORCE_FILESYSTEM=1 -sINVOKE_RUN=0 -sEXIT_RUNTIME=1 -sEXPORTED_RUNTIME_METHODS=FS,callMain
cp "$work/absname.js" "$here/bin/absname"
cp "$work/absname.wasm" "$here/bin/absname.wasm"
zig cc -target wasm32-wasi -Os -s -Wall -Wextra -Werror "$here/absname.c" -o "$here/wasix/bin/absname-wasix.wasm"
