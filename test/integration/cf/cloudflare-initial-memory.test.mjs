import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { REPO } from './cloudflare-fixture/dev.mjs';
import { leb, named, section } from './message-wasm.mjs';

const STUB = `data:text/javascript,${encodeURIComponent(
  [
    'export class WorkerEntrypoint {}',
    'export class DurableObject {}',
    'export class RpcTarget {}',
  ].join('\n')
)}`;

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'cloudflare:workers') return { url: STUB, shortCircuit: true };
    return next(specifier, context);
  },
});

const { Images } = await import(join(REPO, 'dist/cloudflare.js'));

const PAGE = 65536;
const I32 = 0x7f;
const I64 = 0x7e;
const signature = (params, results) => [0x60, params.length, ...params, results.length, ...results];
const TYPES = [
  signature([I32, I32, I32, I32], [I32]),
  signature([I32, I32], [I32]),
  signature([I32], [I32]),
  signature([I32], []),
  signature([I32, I64, I32], [I32]),
  signature([], []),
];
const func = (type) => [0, type];
const memory = (flags, ...limits) => [2, flags, ...limits.flatMap(leb)];
const WASI = 'wasi_snapshot_preview1';

function wasm(imports, defined) {
  const funcs = imports.filter(([, , desc]) => desc[0] === 0).length;
  const entry = (module, field, desc) => [...named(module), ...named(field), ...desc];
  const exports = defined
    ? [2, ...named('memory'), 2, 0, ...named('_start'), 0, ...leb(funcs)]
    : [1, ...named('_start'), 0, ...leb(funcs)];
  const bytes = new Uint8Array([
    0x00,
    0x61,
    0x73,
    0x6d,
    1,
    0,
    0,
    0,
    ...section(1, [TYPES.length, ...TYPES.flat()]),
    ...section(2, [...leb(imports.length), ...imports.flatMap((i) => entry(...i))]),
    ...section(3, [1, 5]),
    ...(defined ? section(5, [1, ...defined]) : []),
    ...section(7, exports),
    ...section(10, [1, 2, 0, 0x0b]),
  ]);
  assert.ok(WebAssembly.validate(bytes));
  return bytes;
}

async function sized(bytes) {
  const images = new Images();
  const { image } = await images.register(bytes);
  return images.sizeOf(image);
}

describe('Images reads a program image initial memory from its wasm sections', () => {
  test('a memory imported after function imports with non-empty names counts its initial pages', async () => {
    const bytes = wasm([
      [WASI, 'fd_write', func(0)],
      [WASI, 'proc_exit', func(3)],
      ['env', 'memory', memory(0, 17)],
    ]);
    assert.deepEqual(await sized(bytes), { initial: 17 * PAGE, module: bytes.byteLength });
  });

  test('a module that defines its own memory after function imports counts that memory', async () => {
    const bytes = wasm(
      [
        [WASI, 'fd_write', func(0)],
        [WASI, 'random_get', func(1)],
      ],
      [0, 17]
    );
    assert.deepEqual(await sized(bytes), { initial: 17 * PAGE, module: bytes.byteLength });
  });

  test('an imported shared memory with a maximum counts its initial pages, not its maximum', async () => {
    const bytes = wasm([
      ['env', 'emscripten_check_blocking_allowed', func(5)],
      [WASI, 'fd_write', func(0)],
      ['env', 'memory', memory(3, 1024, 32768)],
    ]);
    assert.deepEqual(await sized(bytes), { initial: 1024 * PAGE, module: bytes.byteLength });
  });

  test('import names longer than 127 bytes, whose lengths take two bytes, keep the parser in place', async () => {
    const bytes = wasm([
      ['imports_'.repeat(17), 'field_'.repeat(25), func(3)],
      ['env', 'memory_'.repeat(20), memory(0, 17)],
    ]);
    assert.deepEqual(await sized(bytes), { initial: 17 * PAGE, module: bytes.byteLength });
  });
});
