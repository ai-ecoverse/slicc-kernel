#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
if ! command -v wasixcc >/dev/null; then
  eval "$(bash "${INSTALL_WASIXCC:-install-wasixcc.sh}" "${WASIXCC_HOME:-$HOME/.wasixcc}")"
fi
export WASIXCC_SYSROOT_PREFIX="${WASIX_SYSROOT_42:?the unpacked @ai-ecoverse/wasix-sysroot 2025.9.30-42 package}"
export WASIXCC_WASM_EXCEPTIONS=legacy
features=(--enable-threads --enable-bulk-memory --enable-mutable-globals --enable-sign-ext
  --enable-nontrapping-float-to-int --enable-exception-handling)
mkdir -p "$here/bin" "$here/lib"
wasixcc -O2 -pthread "$here/loopsig.c" -o "$here/.loopsig.wasm"
wasm-opt --asyncify -O2 --strip-debug --strip-producers --pass-arg=asyncify-imports@wasix_32v1.proc_fork \
  "${features[@]}" "$here/.loopsig.wasm" -o "$here/bin/loopsig.wasm"
WASIXCC_PIC=yes wasixcc -O2 "$here/loopsig.c" -o "$here/.loopsig-pie.wasm"
wasm-opt --asyncify -O2 --strip-debug --strip-producers --pass-arg=asyncify-imports@wasix_32v1.proc_fork \
  "${features[@]}" "$here/.loopsig-pie.wasm" -o "$here/bin/loopsig-pie.wasm"
WASIXCC_PIC=yes WASIXCC_MODULE_KIND=shared-library wasixcc -O2 "$here/side.c" -o "$here/lib/libloopspin.so"
rm -f "$here/.loopsig.wasm" "$here/.loopsig-pie.wasm"
ls -la "$here/bin" "$here/lib"
shasum -a 256 "$here"/bin/*.wasm "$here"/lib/*.so
