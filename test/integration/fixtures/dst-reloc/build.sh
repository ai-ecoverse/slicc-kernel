#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
clang="${CLANG:-clang}"
ld="${WASM_LD:-wasm-ld}"
"$clang" --target=wasm32 -Oz -fPIC -ffreestanding -c "$here/side.c" -o "$work/side.o"
"$clang" --target=wasm32 -Oz -fPIC -ffreestanding -c "$here/main.c" -o "$work/main.o"
"$ld" --shared --experimental-pic --no-entry --allow-undefined --export=side_count --export=observed --export=__wasm_call_ctors "$work/side.o" -o "$here/libreloc.so"
"$ld" --experimental-pic -pie --no-entry --allow-undefined --import-memory --export=main_value --export=_start --export=__wasm_apply_data_relocs "$work/main.o" "$here/libreloc.so" -o "$here/main.wasm"
