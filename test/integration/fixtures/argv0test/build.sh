#!/bin/sh
set -eu
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$here/bin"
zig cc -target wasm32-wasi -Os -s -o "$here/bin/argv0test.wasm" "$here/argv0test.c"
shasum -a 256 "$here/bin/argv0test.wasm"
