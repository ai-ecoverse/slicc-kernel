#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$here/bin"
version=$(emcc --version)
if [[ "$version" != *' 4.0.23-git (7a5d93b50f6a3a35e85a0d2fc9e667b8498e6aed)'* ]]; then
  printf '%s\n' 'sigwindow needs emcc 4.0.23-git at 7a5d93b50f6a3a35e85a0d2fc9e667b8498e6aed' >&2
  exit 1
fi
flags=(-O2 -g0 -Wall -Wextra -Werror -sFORCE_FILESYSTEM=1 -sINVOKE_RUN=0 -sEXIT_RUNTIME=1
  -sEXPORTED_RUNTIME_METHODS=FS,callMain)
emcc "${flags[@]}" -DSLICC_SIGACTION_HOOK "$here/sigwindow.c" -o "$work/sigwindow-em.js"
cp "$work/sigwindow-em.js" "$here/bin/sigwindow-em"
cp "$work/sigwindow-em.wasm" "$here/bin/sigwindow-em.wasm"
emcc "${flags[@]}" "$here/sigwindow.c" -o "$work/sigwindow-plain.js"
cp "$work/sigwindow-plain.js" "$here/bin/sigwindow-plain"
cp "$work/sigwindow-plain.wasm" "$here/bin/sigwindow-plain.wasm"
if ! command -v wasixcc >/dev/null; then
  eval "$(bash "${INSTALL_WASIXCC:-install-wasixcc.sh}" "${WASIXCC_HOME:-$HOME/.wasixcc}")"
fi
export WASIXCC_SYSROOT_PREFIX="${WASIX_SYSROOT_42:?the unpacked @ai-ecoverse/wasix-sysroot 2025.9.30-42 package}"
export WASIXCC_WASM_EXCEPTIONS=legacy
wasixcc -O2 -pthread "$here/sigwindow.c" -o "$work/sigwindow.wasm"
wasm-opt -O2 --strip-debug --strip-producers --enable-threads --enable-bulk-memory --enable-mutable-globals \
  --enable-sign-ext --enable-nontrapping-float-to-int --enable-exception-handling \
  "$work/sigwindow.wasm" -o "$here/bin/sigwindow.wasm"
ls -la "$here/bin"
shasum -a 256 "$here/bin/"*
