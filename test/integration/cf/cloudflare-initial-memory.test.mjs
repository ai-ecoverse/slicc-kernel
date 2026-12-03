import assert from 'node:assert/strict';
import { once } from 'node:events';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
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

const DIST = pathToFileURL(join(REPO, 'dist/cloudflare.js')).href;
const { Images } = await import(DIST);
const SIZER = `
import { registerHooks } from 'node:module';
import { parentPort } from 'node:worker_threads';
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === 'cloudflare:workers'
      ? { url: ${JSON.stringify(STUB)}, shortCircuit: true }
      : next(specifier, context),
});
const { Images } = await import(${JSON.stringify(DIST)});
parentPort.on('message', async (bytes) => {
  const images = new Images();
  const { image } = await images.register(bytes);
  parentPort.postMessage(images.sizeOf(image));
});
parentPort.postMessage('ready');
`;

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
const NOTHING = 5;
const MANY = [...TYPES, ...Array.from({ length: 64 }, () => signature([], []))];
const func = (type) => [0, type];
const memory = (flags, ...limits) => [2, flags, ...limits.flatMap(leb)];
const WASI = 'wasi_snapshot_preview1';
const NULLABLE = 0x63;
const NON_NULL = 0x64;

function s33(n) {
  const out = [];
  for (;;) {
    const byte = n & 0x7f;
    n >>= 7;
    if (n === 0 && (byte & 0x40) === 0) return [...out, byte];
    out.push(byte | 0x80);
  }
}

function sections(
  imports,
  { defined, memories = defined ? [defined] : [], types = TYPES, count = imports.length } = {}
) {
  const funcs = imports.filter(([, , desc]) => desc[0] === 0).length;
  const entry = (module, field, desc) => [...named(module), ...named(field), ...desc];
  const exports =
    memories.length > 0
      ? [2, ...named('memory'), 2, 0, ...named('_start'), 0, ...leb(funcs)]
      : [1, ...named('_start'), 0, ...leb(funcs)];
  return new Uint8Array([
    0x00,
    0x61,
    0x73,
    0x6d,
    1,
    0,
    0,
    0,
    ...section(1, [...leb(types.length), ...types.flat()]),
    ...section(2, [...leb(count), ...imports.flatMap((i) => entry(...i))]),
    ...section(3, [1, NOTHING]),
    ...(memories.length > 0 ? section(5, [memories.length, ...memories.flat()]) : []),
    ...section(7, exports),
    ...section(10, [1, 2, 0, 0x0b]),
  ]);
}

function wasm(imports, defined, types) {
  const bytes = sections(imports, { defined, types });
  assert.ok(WebAssembly.validate(bytes));
  return bytes;
}

async function sized(bytes) {
  const images = new Images();
  const { image } = await images.register(bytes);
  return images.sizeOf(image);
}

async function sizedWithin(ms, bytes, resourceLimits = {}) {
  const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(SIZER)}`), {
    resourceLimits,
  });
  let timer;
  try {
    await once(worker, 'message');
    worker.postMessage(bytes);
    const late = new Promise((resolve) => {
      timer = setTimeout(resolve, ms, `no answer within ${ms} ms`);
    });
    return await Promise.race([once(worker, 'message').then(([size]) => size), late]);
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}

const EMPTY_CUSTOM = [0, 1, 0];

function withEmptyCustomSections(bytes, count) {
  const out = new Uint8Array(bytes.length + EMPTY_CUSTOM.length * count);
  out.set(bytes.subarray(0, 8));
  for (let i = 0; i < count; i++) out.set(EMPTY_CUSTOM, 8 + EMPTY_CUSTOM.length * i);
  out.set(bytes.subarray(8), 8 + EMPTY_CUSTOM.length * count);
  return out;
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

  test('a (ref null $t) table imported before the memory keeps the parser in place', async () => {
    const bytes = wasm([
      [WASI, 'fd_write', func(0)],
      ['env', '__indirect_function_table', [1, NULLABLE, ...s33(NOTHING), 1, 1, 2]],
      ['env', 'memory', memory(0, 17)],
    ]);
    assert.deepEqual(await sized(bytes), { initial: 17 * PAGE, module: bytes.byteLength });
  });

  test('a (ref $t) global whose type index takes two bytes, imported before the memory, keeps the parser in place', async () => {
    const bytes = wasm(
      [
        [WASI, 'fd_write', func(0)],
        ['env', 'handler', [3, NON_NULL, ...s33(MANY.length - 1), 0]],
        ['env', 'memory', memory(0, 17)],
      ],
      undefined,
      MANY
    );
    assert.deepEqual(await sized(bytes), { initial: 17 * PAGE, module: bytes.byteLength });
  });

  test('an import count far larger than its section answers at once with no initial memory', async () => {
    const bytes = sections([[WASI, 'fd_write', func(0)]], { count: 2 ** 32 - 1 });
    assert.equal(WebAssembly.validate(bytes), false);
    assert.deepEqual(await sizedWithin(5000, bytes), { initial: 0, module: bytes.byteLength });
  });

  test('a module cut off in its last section gets no initial memory, though its memory came before the cut', async () => {
    const whole = wasm(
      [
        [WASI, 'fd_write', func(0)],
        [WASI, 'random_get', func(1)],
      ],
      [0, 17]
    );
    const bytes = whole.slice(0, -1);
    assert.equal(WebAssembly.validate(bytes), false);
    assert.deepEqual(await sized(bytes), { initial: 0, module: bytes.byteLength });
  });

  test('a module with a million empty custom sections counts its memory within a 24 MB heap', async () => {
    const bytes = withEmptyCustomSections(
      wasm([
        [WASI, 'fd_write', func(0)],
        ['env', 'memory', memory(0, 17)],
      ]),
      1_000_000
    );
    assert.ok(WebAssembly.validate(bytes));
    assert.deepEqual(await sizedWithin(30_000, bytes, { maxOldGenerationSizeMb: 24 }), {
      initial: 17 * PAGE,
      module: bytes.byteLength,
    });
  });

  test('a tag imported with a padded attribute before the memory keeps the parser in place', async () => {
    const bytes = wasm([
      [WASI, 'fd_write', func(0)],
      ['env', 'failure', [4, 0x80, 0x00, NOTHING]],
      ['env', 'memory', memory(0, 17)],
    ]);
    assert.deepEqual(await sized(bytes), { initial: 17 * PAGE, module: bytes.byteLength });
  });

  test('an import of unknown kind after the memory leaves the memory counted', async () => {
    const bytes = sections([
      [WASI, 'fd_write', func(0)],
      ['env', 'memory', memory(0, 17)],
      ['env', 'odd', [7, 0]],
    ]);
    assert.equal(WebAssembly.validate(bytes), false);
    assert.deepEqual(await sized(bytes), { initial: 17 * PAGE, module: bytes.byteLength });
  });

  test('a memory whose initial pages LEB sets bits past 32 gets no initial memory', async () => {
    const bytes = sections([
      [WASI, 'fd_write', func(0)],
      ['env', 'memory', [2, 0, 0x91, 0x80, 0x80, 0x80, 0x10]],
    ]);
    assert.equal(WebAssembly.validate(bytes), false);
    assert.deepEqual(await sized(bytes), { initial: 0, module: bytes.byteLength });
  });

  test('a program with two imported and two defined memories counts all four (#2228)', async () => {
    const bytes = sections(
      [
        [WASI, 'fd_write', func(0)],
        ['env', 'memory', memory(0, 17)],
        ['env', 'heap', memory(3, 8, 64)],
      ],
      {
        memories: [
          [0, 3],
          [1, 5, 9],
        ],
      }
    );
    assert.ok(WebAssembly.validate(bytes));
    assert.deepEqual(await sized(bytes), { initial: 33 * PAGE, module: bytes.byteLength });
  });

  test('an import of unknown kind after two memories leaves both counted (#2228)', async () => {
    const bytes = sections([
      ['env', 'memory', memory(0, 17)],
      ['env', 'heap', memory(0, 8)],
      ['env', 'odd', [7, 0]],
    ]);
    assert.equal(WebAssembly.validate(bytes), false);
    assert.deepEqual(await sized(bytes), { initial: 25 * PAGE, module: bytes.byteLength });
  });
});
