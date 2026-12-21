#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
llvm="${WASIX_LLVM:?an LLVM 21 bin directory with clang and wasm-ld, e.g. ~/.wasixcc/llvm/bin}"
"$llvm/clang" --target=wasm32 -O2 -nostdlib -Wl,--no-entry -Wl,--export-memory "$here/loopbench.c" -o "$here/bin/loopbench.wasm"
ls -la "$here/bin"
shasum -a 256 "$here/bin/loopbench.wasm"
