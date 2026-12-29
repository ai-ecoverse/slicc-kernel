import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';
import { install } from './fixtures/install-package.mjs';

const MB = 2 ** 20;
const GB = 1024 * MB;
const TIMEOUT = { timeout: 120_000 };

async function measured(script, emscripten = '') {
  const file = join(import.meta.dirname, 'fixtures/sparse-memory.mjs');
  const flags = ['--expose-gc', '--max-old-space-size=512'];
  const args = [...flags, file, script, emscripten];
  const { stdout } = await promisify(execFile)(process.execPath, args).catch((err) => err);
  assert.match(stdout, /^\{/, stdout);
  return JSON.parse(stdout);
}

for (const [mode, emscripten] of [
  ['with the Emscripten glue', ''],
  ["with emscripten: 'kernel'", 'kernel'],
])
  for (const [what, command] of [
    ['truncate to 1 GB', `truncate -s ${GB} /tmp/f`],
    [
      'a byte written 1 GB past the start',
      `printf x | dd of=/tmp/f bs=1 seek=${GB - 1} 2> /dev/null; test "$(tail -c 1 /tmp/f)" = x`,
    ],
  ])
    test(
      `${what} on the memory root, ${mode}, doesn't take that much memory (#2873)`,
      TIMEOUT,
      async () => {
        const { grown, ...said } = await measured(`${command} && stat -c %s /tmp/f`, emscripten);
        assert.deepEqual(said, { stdout: `${GB}\n`, stderr: '' });
        assert.ok(grown < 200, `${grown} MB more`);
      }
    );

const made = async (root, name) => root.getFileHandle(name, { create: true });
const change = async (file, op) => {
  const writable = await file.createWritable({ keepExistingData: true });
  await op(writable);
  await writable.close();
};
const bytes = async (file, from, length) => {
  const part = (await file.getFile()).slice(from, from + length);
  return new Uint8Array(await part.arrayBuffer());
};
const written = async (file) => {
  const all = await bytes(file, 0, Number.MAX_SAFE_INTEGER);
  const found = {};
  all.forEach((byte, at) => {
    if (byte !== 0) found[at] = byte;
  });
  return { size: all.length, found };
};
const byte = (n) => new Uint8Array([n]);
const put = (at, n) => (writable) => writable.write({ type: 'write', position: at, data: byte(n) });

test('writing into one gap of a file on the memory root leaves its other gaps, and those of other files, zero (#2873)', async () => {
  const root = memoryRoot();
  const [one, two] = [await made(root, 'one'), await made(root, 'two')];
  for (const file of [one, two]) await change(file, (w) => w.truncate(6 * MB + 7));
  await change(one, put(2 * MB + 5, 1));
  await change(one, put(4 * MB, 2));
  await change(one, (w) =>
    w.write({ type: 'write', position: 0, data: new Uint8Array(MB).fill(0).with(9, 3) })
  );
  await change(one, put(6 * MB + 6, 4));
  assert.deepEqual(await written(one), {
    size: 6 * MB + 7,
    found: { 9: 3, [2 * MB + 5]: 1, [4 * MB]: 2, [6 * MB + 6]: 4 },
  });
  assert.deepEqual(await written(two), { size: 6 * MB + 7, found: {} });
});

test('a write far past the end of a file on the memory root leaves zeros between, and keeps what was there (#2873)', async () => {
  const file = await made(memoryRoot(), 'f');
  await change(file, put(3, 1));
  await change(file, put(5 * MB + 1, 2));
  assert.deepEqual(await written(file), { size: 5 * MB + 2, found: { 3: 1, [5 * MB + 1]: 2 } });
});

test('a file on the memory root that shrinks and grows again has zeros where it was cut (#2873)', async () => {
  const file = await made(memoryRoot(), 'f');
  await change(file, (w) => w.truncate(4 * MB));
  for (const at of [10, MB + 10, MB + 20, 3 * MB]) await change(file, put(at, 7));
  await change(file, (w) => w.truncate(MB + 15));
  await change(file, (w) => w.truncate(5 * MB));
  assert.deepEqual(await written(file), { size: 5 * MB, found: { 10: 7, [MB + 10]: 7 } });
});

test('a copy of a file with gaps on the memory root is its own: a write to either one stays there (#2873)', async (t) => {
  const root = memoryRoot();
  const kernel = await createNodeKernel({ root });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasm-coreutils');
  const from = await made(root, 'from');
  await change(from, (w) => w.truncate(4 * MB));
  await change(from, put(MB, 1));
  const copied = await kernel.run(['cp', '/from', '/to'], { cwd: '/' });
  assert.deepEqual(copied, { status: 0, stdout: '', stderr: '' });
  const to = await root.getFileHandle('to');
  await change(to, put(3 * MB, 2));
  await change(from, put(2 * MB, 3));
  assert.deepEqual(await written(from), { size: 4 * MB, found: { [MB]: 1, [2 * MB]: 3 } });
  assert.deepEqual(await written(to), { size: 4 * MB, found: { [MB]: 1, [3 * MB]: 2 } });
});
