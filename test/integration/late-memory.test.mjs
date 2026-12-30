import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { WasiMemory } from '../../src/process/wasi/wasi-memory.ts';

const late = new URL('late-memory.mjs', import.meta.url).href;
const programs = fileURLToPath(new URL('late-memory-programs.mjs', import.meta.url));

async function inNewMemory(kind) {
  const args = ['--import', late, programs, kind];
  const { stdout } = await promisify(execFile)(process.execPath, args);
  return JSON.parse(stdout);
}

for (const [kind, what, out] of [
  ['write', 'writes from it', '(1000, 1000)'],
  ['read', 'reads into it', "(1, b'x')"],
  ['name', 'opens a file whose name lies in it', "['199999', 'one']"],
  ['sleep', 'sleeps on a semaphore in it', '0'],
  ['fork', 'gives it to a forked child', "(0, '199999')"],
])
  test(`a WASIX thread that sees new shared memory late ${what}`, async () => {
    assert.deepEqual(await inNewMemory(kind), [0, out, '']);
  });

test('a JS program that sees new shared memory late passes it to node:wasi, and a bad pointer is EFAULT', async () => {
  assert.deepEqual(await inNewMemory('js'), [0, '0 0 21', '']);
});

function lateMemory() {
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 3, shared: true });
  const old = memory.buffer;
  const seen = { grows: [], buffer: old };
  Object.defineProperty(memory, 'buffer', { get: () => seen.buffer });
  memory.grow = (pages) => {
    seen.grows.push(pages);
    WebAssembly.Memory.prototype.grow.call(memory, pages);
    seen.buffer = Object.getOwnPropertyDescriptor(WebAssembly.Memory.prototype, 'buffer').get.call(
      memory
    );
    return 0;
  };
  WebAssembly.Memory.prototype.grow.call(memory, 1);
  const mem = new WasiMemory();
  mem.bind(memory);
  const all = Object.getOwnPropertyDescriptor(WebAssembly.Memory.prototype, 'buffer');
  return { mem, seen, bytes: new Uint8Array(all.get.call(memory)) };
}

test('a name that crosses into new memory is read whole', () => {
  const { mem, bytes } = lateMemory();
  bytes.set(new TextEncoder().encode('/a/long/name'), 65536 - 5);
  assert.equal(mem.cString(65536 - 5), '/a/long/name');
});

test('only a range that does not fit looks at the memory again', () => {
  const { mem, seen } = lateMemory();
  mem.bytes(0, 65536);
  mem.words(65532);
  mem.view().setBigUint64(65528, 1n, true);
  mem.view().getUint32(0, true);
  assert.equal(mem.cString(0), '');
  assert.equal(mem.reaches(65536), true);
  assert.deepEqual(seen.grows, []);
  const view = mem.view();
  view.setUint32(65536, 7, true);
  assert.equal(view.getUint32(65536, true), 7);
  assert.deepEqual(seen.grows, [0]);
});

test('a pointer past the real end stays an error', () => {
  const end = 2 * 65536;
  const { mem } = lateMemory();
  assert.equal(mem.size(), end);
  assert.equal(mem.reaches(end + 1), false);
  assert.throws(() => mem.bytes(end, 1), RangeError);
  assert.throws(() => mem.view().getUint8(end), RangeError);
  assert.throws(() => mem.view().setUint32(end - 3, 1, true), RangeError);
  assert.throws(() => Atomics.load(mem.words(end), end >> 2), RangeError);
});
