#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$here/bin"
version=$(emcc --version)
if [[ "$version" != *' 4.0.23-git (7a5d93b50f6a3a35e85a0d2fc9e667b8498e6aed)'* ]]; then
  printf '%s\n' 'rlimit needs emcc 4.0.23-git at 7a5d93b50f6a3a35e85a0d2fc9e667b8498e6aed' >&2
  exit 1
fi
emcc -O2 -g0 -Wall -Wextra -Werror "$here/rlimit.c" --js-library "$here/rlimit.lib.js" -o "$work/rlimit-em.js" \
  -sFORCE_FILESYSTEM=1 -sINVOKE_RUN=0 -sEXIT_RUNTIME=1 -sEXPORTED_RUNTIME_METHODS=FS,callMain
cp "$work/rlimit-em.js" "$here/bin/rlimit-em"
cp "$work/rlimit-em.wasm" "$here/bin/rlimit-em.wasm"
llvm="${WASIX_LLVM:-$HOME/.wasixcc/llvm/bin}"
sysroot="${WASIX_SYSROOT_PREFIX:-$HOME/.wasixcc/sysroot}/sysroot"
"$llvm/clang" --target=wasm32-wasi --sysroot="$sysroot" -O2 -Wall -Wextra -Werror -matomics -mbulk-memory -pthread \
  -D_WASI_EMULATED_PROCESS_CLOCKS -D_WASI_EMULATED_SIGNAL -D_WASI_EMULATED_MMAN -fuse-ld="$llvm/wasm-ld" -nodefaultlibs \
  -Wl,--shared-memory,--max-memory=4294967296,--import-memory,--allow-undefined \
  "$here/rlimit.c" -lc "$sysroot/lib/wasm32-wasi/libclang_rt.builtins-wasm32.a" -o "$work/rlimit-wasix.wasm"
wasm-opt --asyncify -O2 --strip-debug --strip-producers --pass-arg=asyncify-imports@wasix_32v1.proc_fork \
  --enable-threads --enable-bulk-memory --enable-mutable-globals --enable-sign-ext \
  --enable-nontrapping-float-to-int "$work/rlimit-wasix.wasm" -o "$here/bin/rlimit-wasix.wasm"
zig version | grep -qx '0.16.0' || { echo 'rlimit needs zig 0.16.0 for its WASI build' >&2; exit 1; }
zig cc -target wasm32-wasi -Oz -s -DRLIMIT_WASI "$here/rlimit.c" -o "$here/bin/rlimit-wasi.wasm"
shasum -a 256 "$here/bin/"*
