import { isRefusal } from '../src/process/emscripten/errno.ts';
import { FIND_CATCH } from '../src/process/emscripten/exceptions.ts';
import { INVOKE } from '../src/process/emscripten/longjmp.ts';
import { buildImports } from '../src/process/emscripten/runtime.ts';

const EMPTY = new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0));

const stub = () => new Proxy(stub, { get: stub, apply: stub });

export function emscriptenImports() {
  const { env, wasi_snapshot_preview1: wasi } = buildImports(stub(), stub(), EMPTY);
  const names = (table) => Object.keys(table).sort();
  return {
    env: names(env),
    wasi_snapshot_preview1: names(wasi),
    prefixes: { env: [FIND_CATCH, INVOKE] },
    unsupported: { env: names(env).filter((name) => isRefusal(env[name])) },
  };
}
