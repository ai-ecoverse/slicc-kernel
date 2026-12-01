#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
llvm="${WASIX_LLVM:-$HOME/.wasixcc/llvm/bin}"
sysroot="${WASIX_SYSROOT_PREFIX:-$HOME/.wasixcc/sysroot}/sysroot"
mkdir -p "$here/bin"
"$llvm/clang" --target=wasm32-wasi --sysroot="$sysroot" -Oz -matomics -mbulk-memory -pthread \
  -D_WASI_EMULATED_PROCESS_CLOCKS -D_WASI_EMULATED_SIGNAL -D_WASI_EMULATED_MMAN -fuse-ld="$llvm/wasm-ld" -nodefaultlibs \
  -Wl,--shared-memory,--max-memory=4294967296,--import-memory,--allow-undefined,--strip-all \
  "$here/spawnattrs.c" -lc "$sysroot/lib/wasm32-wasi/libclang_rt.builtins-wasm32.a" -o "$here/bin/spawnattrs.wasm"
