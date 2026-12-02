import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';
import { HeldPaths } from '../../src/mount/mount-fs.ts';
import { dispatchSyncFs } from '../../src/realm/sync-fs-dispatch.ts';
import { mintSyncFsToken, revokeSyncFsToken } from '../../src/realm/sync-fs-token-registry.ts';
import { HOLD_READ, HOLD_WRITE } from '../../src/realm/sync-fs-wire.ts';

const fixture = new URL('fixtures/pathfd/', import.meta.url);
const FILES = ['bin/pathfd', 'bin/pathfd.wasm', 'package.json'];
const MODES = [
  ['glue', {}],
  ['kernel', { emscripten: 'kernel' }],
  ['JSPI', { emscripten: 'kernel', blocking: 'async' }],
];
const CALLS = [
  'ordinary',
  'writer futimens',
  'ordinary close',
  'read',
  'write',
  'pread',
  'pwrite',
  'lseek',
  'ftruncate',
  'fchmod',
  'fchown',
  'fsync',
  'mmap',
  'ioctl',
  'setfl',
  'fstat',
  'getfl',
  'setfd',
  'getfd',
  'dup',
  'dup2',
  'dirfd',
  'fchdir',
  'close',
];
const ROOTS = { '/srv/open': ['open\n', 0o644], '/srv/private': ['private\n', 0o600] };
const decoder = new TextDecoder();

test('each kernel hold admits only its own open mode before dispatch to storage', async (t) => {
  const holds = new HeldPaths();
  const token = mintSyncFsToken({
    cwd: '/',
    fs: { resolvePath: (_, path) => path },
    hold: holds.hold.bind(holds),
    accessOf: holds.accessOf.bind(holds),
    heldAt: holds.pathOf.bind(holds),
  });
  t.after(() => revokeSyncFsToken(token));
  const path = '/sample';
  const ask = (req) => dispatchSyncFs({ token, path, ...req });
  const open = async (access) => {
    const reply = await ask({ op: 'hold', mode: 3 | access });
    assert.equal(reply.ok, true);
    return reply.json;
  };
  const reader = await open(HOLD_READ);
  const writer = await open(HOLD_WRITE);
  assert.notEqual(reader, writer);
  assert.equal(
    (await ask({ handle: reader, op: 'pwrite', body: new Uint8Array() })).errno,
    'EBADF'
  );
  assert.equal((await ask({ handle: writer, op: 'pread', length: 0 })).errno, 'EBADF');
  for (const handle of [writer, reader])
    assert.equal((await ask({ handle, op: 'hold', mode: 2 })).ok, true);
});

async function boot(t, options) {
  const kernel = await createNodeKernel({ users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  for (const file of FILES) {
    await kernel.writeFile(`/node_modules/pathfd/${file}`, await readFile(new URL(file, fixture)));
  }
  await kernel.users.add({ name: 'cone' });
  return kernel;
}

async function rooted(kernel, files) {
  for (const [path, [text, mode]] of Object.entries(files)) {
    await kernel.writeFile(path, text, { mode });
  }
}

async function unchanged(kernel, files) {
  for (const [path, [text]] of Object.entries(files)) {
    assert.deepEqual(
      new Uint8Array(await kernel.readFile(path)),
      new TextEncoder().encode(text),
      path
    );
  }
}

const asCone = (kernel, argv) => kernel.run(argv, { user: 'cone', cwd: '/home/cone' });
const lines = (run) => run.stdout.trimEnd().split('\n');

for (const [name, options] of MODES) {
  const skip = options.blocking !== undefined && typeof WebAssembly.Suspending !== 'function';

  test(`an Emscripten program in ${name} mode gets EBADF from each call Linux refuses on an O_PATH descriptor, and the calls Linux allows succeed with O_PATH kept`, {
    skip,
  }, async (t) => {
    const kernel = await boot(t, options);
    const run = await asCone(kernel, ['pathfd', 'calls']);
    assert.deepEqual(
      lines(run),
      CALLS.map((call) => `${call} ok`),
      run.stderr
    );
    assert.equal(run.status, 0, run.stderr);
    assert.equal(decoder.decode(await kernel.readFile('/home/cone/sample')), 'sample\n');
  });

  test(`a non-root Emscripten program in ${name} mode can open root's 0644 and 0600 files with O_PATH, gets EBADF reading and writing them, and leaves them unchanged`, {
    skip,
  }, async (t) => {
    const kernel = await boot(t, options);
    await rooted(kernel, ROOTS);
    const run = await asCone(kernel, ['pathfd', 'guarded']);
    const rows = Object.keys(ROOTS).flatMap((path) =>
      ['metadata', 'open', 'read', 'write', 'close'].map((row) => `${path} ${row} ok`)
    );
    assert.deepEqual(lines(run), rows, run.stderr);
    assert.equal(run.status, 0, run.stderr);
    await unchanged(kernel, ROOTS);
  });
}
