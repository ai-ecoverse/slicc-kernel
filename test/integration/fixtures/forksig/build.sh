#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$here/bin"
llvm="${WASIX_LLVM:-$HOME/.wasixcc/llvm/bin}"
sysroot="${WASIX_SYSROOT_49:?the unpacked @ai-ecoverse/wasix-sysroot 2025.9.30-49 package}/sysroot"
"$llvm/clang" --target=wasm32-wasip1 --sysroot="$sysroot" -Oz -Wall -Wextra -Werror -matomics -mbulk-memory -pthread \
  -D_WASI_EMULATED_PROCESS_CLOCKS -D_WASI_EMULATED_SIGNAL -D_WASI_EMULATED_MMAN -fuse-ld="$llvm/wasm-ld" -nodefaultlibs \
  -Wl,--shared-memory,--max-memory=4294967296,--import-memory,--export-memory,--export=__stack_pointer,--allow-undefined \
  "$here/forksig.c" -lc "$sysroot/lib/wasm32-wasip1/libclang_rt.builtins-wasm32.a" -o "$work/forksig.wasm"
wasm-opt --asyncify -Oz --strip-debug --strip-producers --pass-arg=asyncify-imports@wasix_32v1.proc_fork \
  --enable-threads --enable-bulk-memory --enable-mutable-globals --enable-sign-ext \
  --enable-nontrapping-float-to-int "$work/forksig.wasm" -o "$here/bin/forksig.wasm"
ls -la "$here/bin/forksig.wasm"
shasum -a 256 "$here/bin/forksig.wasm"
