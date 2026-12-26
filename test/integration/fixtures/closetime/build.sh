#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
sysroot="${WASIX_SYSROOT_50:?the unpacked @ai-ecoverse/wasix-sysroot 2025.9.30-50 package}/sysroot"
llvm="${WASIX_LLVM:?an LLVM 21 bin directory with clang and wasm-ld, e.g. ~/.wasixcc/llvm/bin}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$here/bin"
if ! command -v emcc >/dev/null; then
  (cd "$work" && npm install --no-save --no-package-lock --ignore-scripts emsdk@0.4.0 >/dev/null)
  (cd "$work" && node node_modules/emsdk/dist/postinstall.js)
  eval "$(cd "$work" && node -e 'const e=require("emsdk"); for (const [k,v] of Object.entries(e.env())) console.log(`export ${k}=${JSON.stringify(String(v))}`)')"
fi
emcc -O2 -Wall -Wextra -Werror "$here/closetime.c" -o "$work/closetime.js" \
  -sALLOW_MEMORY_GROWTH=1 -sFORCE_FILESYSTEM=1 -sINVOKE_RUN=0 -sEXIT_RUNTIME=1 \
  -sEXPORTED_RUNTIME_METHODS=FS,callMain -sENVIRONMENT=web,worker,node
cp "$work/closetime.js" "$here/bin/closetime"
cp "$work/closetime.wasm" "$here/bin/closetime.wasm"
"$llvm/clang" --target=wasm32-wasip1 --sysroot="$sysroot" -Oz -matomics -mbulk-memory -mmutable-globals -pthread \
  -ftls-model=local-exec -D_WASI_EMULATED_MMAN -fuse-ld="$llvm/wasm-ld" -nodefaultlibs \
  -Wl,--shared-memory,--max-memory=67108864,--import-memory,--export=__stack_pointer,--export=__heap_base,--export=__data_end,--strip-all \
  "$here/closetime.c" -o "$here/bin/closetime-wasix.wasm" -lwasi-emulated-mman -lc "$sysroot/lib/wasm32-wasip1/libclang_rt.builtins-wasm32.a"
shasum -a 256 "$here/bin/"*
