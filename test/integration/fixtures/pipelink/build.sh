#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$here/bin"
if ! command -v emcc >/dev/null; then
  (cd "$work" && npm install --no-save --no-package-lock --ignore-scripts emsdk@0.4.0 >/dev/null)
  (cd "$work" && node node_modules/emsdk/dist/postinstall.js)
  eval "$(cd "$work" && node -e 'const e=require("emsdk"); for (const [k,v] of Object.entries(e.env())) console.log(`export ${k}=${JSON.stringify(String(v))}`)')"
fi
: "${HOMESCOOP_ROOT:?a homescoop checkout for the fork, exec and spawn shims}"
name=pipelink
for shim in spawn fork exec; do
  emcc -O2 -c "$HOMESCOOP_ROOT/shims/slicc/slicc_$shim.c" -o "$work/$shim.o"
done
emcc -O2 -Wall -Wextra -Werror "$here/$name.c" "$work/spawn.o" "$work/fork.o" "$work/exec.o" \
    --js-library "$HOMESCOOP_ROOT/shims/slicc/slicc-fork.js" -sASYNCIFY -sASYNCIFY_STACK_SIZE=1048576 -o "$work/$name.js" \
    -sALLOW_MEMORY_GROWTH=1 -sFORCE_FILESYSTEM=1 -sINVOKE_RUN=0 -sEXIT_RUNTIME=1 \
    -sEXPORTED_RUNTIME_METHODS=FS,callMain,sliccRunMain,sliccForkChild -sENVIRONMENT=web,worker,node
cp "$work/$name.js" "$here/bin/$name"
cp "$work/$name.wasm" "$here/bin/$name.wasm"
