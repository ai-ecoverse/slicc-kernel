import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';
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
  assert.equal((await ask({ handle: reader, op: 'hold', mode: 1 })).errno, 'EBADF');
  assert.equal((await ask({ handle: writer, op: 'hold', mode: 1 })).ok, true);
  holds.renamed(path, '/moved');
  assert.equal(holds.get('/moved'), 1);
  assert.equal((await ask({ handle: writer, op: 'hold', mode: 0 })).ok, true);
  assert.equal(holds.has('/moved'), false);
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
async function forking(t, run, expected = 1) {
  const calls = { 'proc-fork': 0, 'fd-detached-group': 0 };
  setTestSyscallHook(({ op }) => {
    if (op in calls) calls[op]++;
  });
  t.after(() => setTestSyscallHook(undefined));
  const result = await run();
  setTestSyscallHook(undefined);
  if (expected === 'some') assert.ok(calls['proc-fork'] > 0, 'kernel forks, not emulated ones');
  else assert.equal(calls['proc-fork'], expected, 'kernel forks, not emulated ones');
  return Object.assign(result, { promotions: calls['fd-detached-group'] });
}
const lines = (run) => run.stdout.trimEnd().split('\n');

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);

async function installPackage(kernel, name) {
  const base = new URL(`${name}/`, modules);
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    const rel = relative(fileURLToPath(base), file);
    await kernel.writeFile(`/node_modules/@ai-ecoverse/${name}/${rel}`, await readFile(file));
  }
}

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

  test(`descriptor round trips in ${name} mode`, { skip }, async (t) => {
    const kernel = await boot(t, { ...options, ranged: true });
    await kernel.writeFile('/home/cone/trips', new Uint8Array(4096), { mode: 0o666 });
    const measure = async (kind, n) => {
      let preads = 0;
      setTestSyscallHook(({ op }) => {
        if (op === 'fd-pread') preads++;
      });
      try {
        const run = await asCone(kernel, ['pathfd', 'trips', kind, String(n)]);
        assert.equal(run.status, 0, run.stderr + run.stdout);
        assert.match(run.stdout, /^\d+\n$/);
        return [Number(run.stdout), preads];
      } finally {
        setTestSyscallHook(undefined);
      }
    };
    for (const kind of ['one', 'two', 'write', 'open']) {
      const [base, zero] = await measure(kind, 0),
        [fs, reads] = await measure(kind, 32);
      console.log('trips:', name, kind, 'sync-fs', fs - base, 'fd-pread', reads - zero);
      if (kind === 'open') assert.ok(fs - base <= 5 * 32, 'each open still owns its hold');
      else {
        assert.ok(fs - base <= 4, 'file I/O should be buffered');
        assert.equal(reads - zero, 0);
      }
    }
  });

  test(`independent opens in ${name} mode retain their own rights and Linux status flags`, {
    skip,
  }, async (t) => {
    const kernel = await boot(t, options);
    const run = await asCone(kernel, ['pathfd', 'contracts']);
    assert.deepEqual(
      lines(run),
      [
        'read-only',
        'write-only',
        'setfl access',
        'clear setfl',
        'getdents',
        'fdatasync',
        'futimens',
        'poll',
        'mixed poll',
        'reopen',
      ].map((row) => row + ' ok'),
      run.stderr
    );
    assert.equal(run.status, 0);
  });

  for (const transition of ['spawn', 'fork', 'exec'])
    test(`${transition} preserves shared detached bytes and offsets in ${name} mode`, {
      skip,
    }, async (t) => {
      const k = await boot(t, options);
      const r = await asCone(k, ['pathfd', 'transition', transition]);
      assert.equal(r.status, 0, r.stderr);
    });
  for (const mode of ['restricted-fork', 'special-chmod'])
    test(`${mode} preserves held metadata in ${name} mode`, { skip }, async (t) => {
      const k = await boot(t, options);
      const r = await asCone(k, ['pathfd', mode]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
    });
  test(`unpromoted chmod and a close-on-exec writer stay on the held inode in ${name} mode`, {
    skip,
  }, async (t) => {
    const k = await boot(t, options);
    const r = await asCone(k, ['pathfd', 'prepromotion']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(lines(r), ['before promotion ok', 'chmod alias ok', 'cloexec writer ok']);
  });
  test(`fstat on a linked O_PATH fd sees the pending file size in ${name} mode`, {
    skip,
  }, async (t) => {
    const k = await boot(t, options);
    const r = await asCone(k, ['pathfd', 'named-metadata']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(lines(r), ['pending size ok', 'pending times ok']);
  });

  test(`parent and child share a procfs file's open description after fork, and independent opens stay independent, in ${name} mode (#2453)`, {
    skip,
  }, async (t) => {
    const kernel = await boot(t, options);
    const glue = name === 'glue';
    const run = await forking(
      t,
      () => asCone(kernel, ['pathfd', 'fork-proc', ...(glue ? ['names'] : [])]),
      2
    );
    assert.deepEqual(
      lines(run),
      [
        'child descriptors',
        'child rights',
        ...(glue ? ['child name', 'child metadata'] : []),
        'child offset',
        'child setfl',
        'child offset seen',
        'child setfl seen',
        'parent independent',
        'parent moves',
        'parent offset seen',
        'parent setfl seen',
        'child independent',
        'child contents',
        'child close',
        'child',
        'parent descriptors',
        'parent name',
        'parent offset',
        'parent pread',
        'second fork',
        'released',
      ].map((r) => `${r} ok`),
      run.stderr
    );
    assert.equal(run.status, 0, run.stderr);
    if (glue) assert.equal(run.promotions, 2, 'one promotion per open description');
  });

  if (name === 'glue')
    test(`parent and child share a sysfs file's open description after fork, with its read-only rights, in ${name} mode (#2453)`, async (t) => {
      const devices = {
        open() {
          throw new Error('no port in this test');
        },
      };
      const kernel = await boot(t, { ...options, devices });
      await kernel.devices.add({ path: 'ttyUSB3' });
      const path = '/sys/class/tty/ttyUSB3/dev';
      const read = await forking(t, () => asCone(kernel, ['pathfd', 'fork-sys', path]));
      assert.deepEqual(
        lines(read),
        ['child sysfs ok', 'child sysfs metadata ok', 'child ok', 'parent sysfs ok'],
        read.stderr
      );
      const write = await forking(t, () =>
        kernel.run(['pathfd', 'fork-sys-write', path], { cwd: '/' })
      );
      assert.deepEqual(
        lines(write),
        ['child write ok', 'child ok', 'parent write ok'],
        write.stderr
      );
      assert.deepEqual([read.promotions, write.promotions], [1, 1]);
    });

  test(`a program spawned with a procfs file on stdin gets its remaining bytes and leaves the shell's place in ${name} mode (#2453)`, {
    skip,
  }, async (t) => {
    const kernel = await boot(t, options);
    for (const pkg of ['wasm-bash', 'wasm-coreutils']) await installPackage(kernel, pkg);
    const script = [
      'mapfile -t all < /proc/self/status',
      'n=0; ran=0',
      'while read -r line; do n=$((n+1)); ls / >/dev/null && ran=$((ran+1)); done < /proc/self/status',
      'echo "${#all[@]} $n $ran"',
      '{ read -r first; head -n 1; read -r next; } < /proc/self/status',
      'printf "%s\\n" "$first" "$next" "${all[0]}" "${all[1]}"',
    ].join('\n');
    const run = await forking(t, () => asCone(kernel, ['bash', '-c', script]), 'some');
    assert.equal(run.status, 0, run.stderr);
    const [counts, spawned, first, next, line0, line1] = lines(run);
    const [all, n, ran] = counts.split(' ').map(Number);
    assert.ok(all > 10, run.stdout);
    assert.deepEqual([n, ran], [all, all]);
    assert.deepEqual([first, spawned], [line0, line1]);
    if (name === 'glue')
      assert.equal(next, line1, 'the input bytes are a copy, not the description');
  });

  test(`promoting a deleted file in ${name} mode preserves its bytes and distinct offsets`, {
    skip,
  }, async (t) => {
    const kernel = await boot(t, options);
    const run = await asCone(kernel, ['pathfd', 'shared-metadata']);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.deepEqual(lines(run), [
      'shared size ok',
      'shared bytes ok',
      'dup offset ok',
      'held chmod ok',
      'fchmod still denied ok',
      'reopen reference ok',
      'only reference ok',
    ]);
  });

  test(`a metadata-only reopen in ${name} mode tracks the held inode, not its replacement`, {
    skip,
  }, async (t) => {
    const kernel = await boot(t, options);
    const run = await asCone(kernel, ['pathfd', 'metadata']);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.deepEqual(lines(run), [
      'reference ok',
      'write after source close ok',
      'times ok',
      'not replacement ok',
      'spawn ok',
      'last reference ok',
    ]);
  });

  test(`reopening an unlinked file in ${name} mode holds the same file with an independent offset`, {
    skip,
  }, async (t) => {
    const kernel = await boot(t, options);
    const run = await asCone(kernel, ['pathfd', 'deleted']);
    assert.deepEqual(
      lines(run),
      ['dev fd ok', 'proc fd ok', 'stdin ok', 'child stdin ok', 'spawn deleted ok', 'last hold ok'],
      run.stderr
    );
    assert.equal(run.status, 0);
    assert.equal(decoder.decode(await kernel.readFile('/home/cone/deleted')), 'replaced');
  });

  test(`deleted regular files reopen according to their inode permissions in ${name} mode`, {
    skip,
  }, async (t) => {
    const kernel = await boot(t, options);
    const run = await asCone(kernel, ['pathfd', 'deleted-modes']);
    assert.deepEqual(
      lines(run),
      [
        'read via writer',
        'read-write append',
        'separate offsets',
        'same inode',
        'read-only truncate',
        'denied write',
        'denied truncate',
        'denial unchanged',
      ].map((row) => row + ' ok'),
      run.stderr
    );
    assert.equal(run.status, 0);
    assert.equal(decoder.decode(await kernel.readFile('/home/cone/detached')), 'new');
  });

  test(`a spawned child in ${name} mode inherits O_PATH and sees the parent's unflushed bytes`, {
    skip,
  }, async (t) => {
    const kernel = await boot(t, options);
    const run = await asCone(kernel, ['pathfd', 'spawn']);
    assert.deepEqual(
      lines(run),
      ['exec flags ok', 'child bytes ok', 'child reopen ok', 'spawn ok'],
      run.stderr
    );
    assert.equal(run.status, 0);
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
