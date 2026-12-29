#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$here/bin"
llvm="${WASIX_LLVM:-$HOME/.wasixcc/llvm/bin}"
sysroot="${WASIX_SYSROOT_PREFIX:-$HOME/.wasixcc/sysroot}/sysroot"
if "$llvm/llvm-nm" "$sysroot/lib/wasm32-wasi/libc.a" 2>/dev/null | grep -q sigaction_set; then
  echo 'ignoredwait needs a wasix-libc that reports no signal dispositions' >&2
  exit 1
fi
"$llvm/clang" --target=wasm32-wasi --sysroot="$sysroot" -Oz -Wall -Wextra -Werror -matomics -mbulk-memory -pthread \
  -D_WASI_EMULATED_PROCESS_CLOCKS -D_WASI_EMULATED_SIGNAL -D_WASI_EMULATED_MMAN -fuse-ld="$llvm/wasm-ld" -nodefaultlibs \
  -Wl,--shared-memory,--max-memory=4294967296,--import-memory,--export-memory,--allow-undefined \
  "$here/ignoredwait.c" -lc "$sysroot/lib/wasm32-wasi/libclang_rt.builtins-wasm32.a" -o "$work/ignoredwait.wasm"
wasm-opt --asyncify -Oz --strip-debug --strip-producers --pass-arg=asyncify-imports@wasix_32v1.proc_fork \
  --enable-threads --enable-bulk-memory --enable-mutable-globals --enable-sign-ext \
  --enable-nontrapping-float-to-int "$work/ignoredwait.wasm" -o "$here/bin/ignoredwait.wasm"
shasum -a 256 "$here/bin/ignoredwait.wasm"
