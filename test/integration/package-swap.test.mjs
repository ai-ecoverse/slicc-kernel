import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';
import * as testing from '../../dist/testing.js';
import { scanCommands } from '../../src/commands.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { PackageSwaps } from '../../src/kernel/package-swaps.ts';
import { PAIR_FILES, PAIR_MANIFEST, PAIR_ROOT } from './pair-package.mjs';

const ASIDE = `${PAIR_ROOT}_pacquet-stage_1`;
const STAGE = `${PAIR_ROOT}_pacquet-stage_2`;
const WASM = `${PAIR_ROOT}/bin/pairtest.wasm`;
const LOCK = `slicc-kernel-replacing:v1:slicc-kernel:${PAIR_ROOT}`;
const BASH = new URL('../../node_modules/@ai-ecoverse/wasm-bash/', import.meta.url);

const SWAPPER = `export default async function main(ctx) {
  const [, dir, aside, stage, between] = ctx.argv;
  if(dir==='stamp'){
    for(const path of ctx.argv.slice(2))await ctx.fs.utimes(path,123456,123456);
    return;
  }
  await ctx.fs.rename(dir, aside);
  await ctx.umask();
  if (!stage) return;
  if (between) {
    const started = Date.now();
    let status;
    try {
      const child = await ctx.spawn({ argv: [between], stdout: 'null', stderr: 'null' });
      const done = await child.wait();
      status = done?.status ?? done;
    } catch (err) {
      status = err.code ?? err.message;
    }
    await ctx.write(1, 'child ' + status + ' after ' + (Date.now() - started) + '\\n');
  }
  await ctx.fs.rename(stage, dir);
  await ctx.fs.rm(aside, { recursive: true });
}
`;

async function swapKernel(t) {
  const kernel = await createNodeKernel({ root: memoryRoot() });
  t.after(() => kernel.terminate());
  t.after(() => testing.setTestSyscallHook(undefined));
  for (const [file, data] of PAIR_FILES(1)) await kernel.writeFile(`${PAIR_ROOT}/${file}`, data);
  for (const [file, data] of PAIR_FILES(2)) await kernel.writeFile(`${STAGE}/${file}`, data);
  await kernel.writeFile(
    '/node_modules/swapper/package.json',
    JSON.stringify({
      name: 'swapper',
      slicc: { commands: { swapper: { abi: 'js', module: 'swap.mjs' } } },
    })
  );
  await kernel.writeFile('/node_modules/swapper/swap.mjs', SWAPPER);
  for (const file of ['package.json', 'bin/bash', 'bin/bash.wasm']) {
    await kernel.writeFile(
      `/node_modules/@ai-ecoverse/wasm-bash/${file}`,
      await readFile(new URL(file, BASH))
    );
  }
  return kernel;
}

function pauseBetweenRenames() {
  const gate = Promise.withResolvers();
  const paused = Promise.withResolvers();
  let seen = 0;
  testing.setTestSyscallHook(async ({ op }) => {
    if (op !== 'proc-umask' || ++seen !== 1) return;
    paused.resolve();
    await gate.promise;
  });
  return { paused: paused.promise, release: () => gate.resolve() };
}

const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function locksOn(name) {
  const { held = [], pending = [] } = await navigator.locks.query();
  const on = (list) =>
    list
      .filter((lock) => lock.name === name)
      .map((lock) => lock.mode)
      .sort();
  return { held: on(held), pending: on(pending) };
}

const swaps = async (kernel) =>
  (
    await kernel.run(['bash', '-c', 'echo $(< /proc/sys/kernel/slicc_package_swaps)'], {
      cwd: '/',
    })
  ).stdout
    .trim()
    .split(' ')
    .map(Number);

test('a command scan overlapping a swap discards its staged path; aside and stage wait with the root', async () => {
  const fs = new OpfsFs(memoryRoot());
  for (const root of [PAIR_ROOT, STAGE]) {
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(root + '/package.json', PAIR_MANIFEST);
  }
  const swaps = new PackageSwaps(
    (p) => p === PAIR_ROOT,
    async () => () => {},
    () => {}
  );
  const writer = swaps.wrap(fs);
  const listed = Promise.withResolvers(),
    resume = Promise.withResolvers(),
    scanned = Promise.withResolvers();
  const view = Object.create(fs);
  let scans = 0;
  view.readdir = async (p) => {
    const names = await fs.readdir(p);
    if (++scans === 1) {
      listed.resolve();
      await resume.promise;
    }
    return names;
  };
  const catalog = swaps.scan(async () => {
    const commands = await scanCommands(view, '/node_modules');
    scanned.resolve(commands);
    return commands;
  });
  await listed.promise;
  await writer.rename(PAIR_ROOT, ASIDE);
  try {
    resume.resolve();
    assert.equal((await scanned.promise).get('pairtest').wasm, STAGE + '/bin/pairtest.wasm');
    for (const path of [ASIDE, STAGE + '/bin', PAIR_ROOT + '_tmp_x', '/node_modules/.pairtest-1'])
      assert.ok(swaps.waitFor(path), path);
    assert.equal(swaps.waitFor(PAIR_ROOT + '2/bin'), undefined);
  } finally {
    resume.resolve();
    await writer.rename(STAGE, PAIR_ROOT);
  }
  assert.equal((await catalog).get('pairtest').wasm, WASM);
});

test('a cold catalog retries at most once under successive sibling package moves', async () => {
  const fs = new OpfsFs(memoryRoot()),
    source = (n) => '/node_modules/.pairtest-new' + n,
    aside = (n) => '/node_modules/.aside' + n;
  for (const p of [PAIR_ROOT, source(1), source(2)]) {
    await fs.mkdir(p, { recursive: true });
    await fs.writeFile(p + '/package.json', PAIR_MANIFEST);
  }
  const events = [];
  const swaps = new PackageSwaps(
    (p) => p === PAIR_ROOT,
    async () => () => {},
    () => {}
  );
  const writer = swaps.wrap({
    resolvePath: fs.resolvePath.bind(fs),
    stat: fs.stat.bind(fs),
    rename: async (from, to) => {
      if (to === aside(2)) events.push('move');
      await fs.rename(from, to);
    },
  });
  const replace = async (n) => {
    await writer.rename(PAIR_ROOT, aside(n));
    await writer.rename(source(n), PAIR_ROOT);
  };
  const retry = Promise.withResolvers(),
    finish = Promise.withResolvers();
  let reads = 0;
  const scan = swaps.scan(async () => {
    const pass = ++reads;
    if (pass === 1) await replace(1);
    if (pass === 2) {
      retry.resolve();
      await finish.promise;
    }
    const commands = await scanCommands(fs, '/node_modules');
    if (pass === 2) events.push('scanned');
    return commands;
  });
  await retry.promise;
  const next = replace(2);
  await new Promise((resolve) => setImmediate(resolve));
  finish.resolve();
  const [catalog] = await Promise.all([scan, next]);
  assert.equal(catalog.get('pairtest').wasm, WASM);
  assert.equal(reads, 2);
  assert.deepEqual(events, ['scanned', 'move']);
});

test('moving a package out of its parent leaves unrelated execs free of a swap wait (#1707)', async (t) => {
  const kernel = await swapKernel(t);
  const [beforeCount, , beforeWaits] = await swaps(kernel);
  const move = await kernel.run(['swapper', PAIR_ROOT, '/tmp/pairtest'], { cwd: '/' });
  assert.equal(move.status, 0, move.stderr);
  const [count, , waits] = await swaps(kernel);
  assert.equal(waits, beforeWaits, 'an unrelated bash exec waited for the permanent move');
  assert.equal(count, beforeCount, 'the cross-directory move opened a swap gap');
});

test('execs in an unrelated package use the warm catalog while a sibling rename is open (#1707)', async (t) => {
  const kernel = await swapKernel(t);
  const shell = '/node_modules/@ai-ecoverse/wasm-bash/bin/bash';
  assert.equal((await kernel.run(['bash', '-c', ':'])).status, 0);
  const { paused, release } = pauseBetweenRenames();
  const swap = kernel.run(['swapper', PAIR_ROOT, ASIDE, STAGE], { cwd: '/' });
  await paused;
  try {
    for (const cmd of [shell, 'bash']) {
      const r = await kernel.run([cmd, '-c', ':'], { cwd: '/' });
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(
        (await locksOn(LOCK)).held,
        ['exclusive'],
        'unrelated exec waited out the swap'
      );
    }
  } finally {
    release();
    await swap;
  }
});

test('a process launched during a swap keeps timestamp updates and threaded writes working', async (t) => {
  const kernel = await swapKernel(t);
  const base = fileURLToPath(
    new URL('../../node_modules/@ai-ecoverse/wasix-python/', import.meta.url)
  );
  for (const entry of await readdir(base, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || entry.name.endsWith('.a')) continue;
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(
      '/node_modules/@ai-ecoverse/wasix-python/' + relative(base, file),
      await readFile(file)
    );
  }
  const warm = await kernel.run(['python3', '-c', 'import threading']);
  assert.equal(warm.status, 0, warm.stderr);
  await kernel.writeFile('/tmp/stamp', 'stamp');
  await kernel.writeFile('/tmp/thread-data', '');
  const { paused, release } = pauseBetweenRenames();
  const swap = kernel.run(['swapper', PAIR_ROOT, ASIDE, STAGE], { cwd: '/' });
  await paused;
  const started = Promise.withResolvers();
  const program = [
    'import os, threading',
    "os.utime('/tmp/stamp',(123456,123456))",
    'def write():',
    "    with open('/tmp/thread-data','wb') as f: f.write(b'new')",
    't=threading.Thread(target=write);t.start();t.join()',
    "print(int(os.stat('/tmp/stamp').st_mtime),open('/tmp/thread-data','rb').read().decode())",
  ].join('\n');
  const child = kernel.run(['python3', '-c', program], {
    cwd: '/tmp',
    onStarted: () => started.resolve(),
  });
  try {
    await Promise.race([started.promise, child]);
    assert.deepEqual((await locksOn(LOCK)).held, ['exclusive']);
  } finally {
    release();
  }
  assert.equal((await swap).status, 0);
  assert.deepEqual(await child, { status: 0, stdout: '123456 new\n', stderr: '' });
});

test('an exec by path or by name between the two renames of an in-kernel package swap waits for the rename in and runs the new pair, never ENOENT or the aside copy (#1705)', async (t) => {
  const kernel = await swapKernel(t);
  const stamped = await kernel.run([
    'swapper',
    'stamp',
    WASM,
    STAGE + '/bin/pairtest.wasm',
    PAIR_ROOT + '/host/pair.mjs',
    STAGE + '/host/pair.mjs',
  ]);
  assert.equal(stamped.status, 0, stamped.stderr);
  assert.equal((await kernel.run(['pairtest'], { cwd: '/' })).status, 1);
  const { paused, release } = pauseBetweenRenames();
  const swap = kernel.run(['swapper', PAIR_ROOT, ASIDE, STAGE], { cwd: '/' });
  await paused;
  const during = await locksOn(LOCK);
  const done = {};
  const byPath = kernel.run([WASM], { cwd: '/' }).then((r) => (done.byPath = r));
  const byName = kernel.run(['pairtest'], { cwd: '/' }).then((r) => (done.byName = r));
  await settle(300);
  const early = Object.keys(done);
  release();
  assert.deepEqual(await byPath, { status: 2, stdout: '', stderr: '' });
  assert.deepEqual(await byName, { status: 2, stdout: '', stderr: '' });
  assert.deepEqual(early, []);
  assert.deepEqual(during, { held: ['exclusive'], pending: [] });
  assert.deepEqual(await swap, { status: 0, stdout: '', stderr: '' });
  assert.deepEqual(await locksOn(LOCK), { held: [], pending: [] });
  const [count, longest, waits] = await swaps(kernel);
  assert.equal(count, 1);
  assert.ok(longest >= 250 && longest < 2000, String(longest));
  assert.ok(waits >= 2, String(waits));
});

test('a by-path node script with no pnpm marker does not wait for an unrelated package', async (t) => {
  const kernel = await swapKernel(t);
  const script = '/tmp/tools/gen.js';
  await kernel.writeFile(script, '#!/usr/bin/env node\n', { mode: 0o755 });
  await kernel.writeFile(
    '/node_modules/test-interpreter/package.json',
    JSON.stringify({ slicc: { commands: { node: { abi: 'js', module: 'main.mjs' } } } })
  );
  await kernel.writeFile(
    '/node_modules/test-interpreter/main.mjs',
    "export default async ctx=>{await ctx.write(1,ctx.argv.slice(1).join(' '));}"
  );
  const run = () => kernel.run([script], { cwd: '/' });
  const expected = { status: 0, stderr: '', stdout: script };
  assert.deepEqual(await run(), expected);
  const [, , before] = await swaps(kernel);
  const { paused, release } = pauseBetweenRenames();
  const swap = kernel.run(['swapper', PAIR_ROOT, ASIDE, STAGE], { cwd: '/' });
  await paused;
  try {
    assert.deepEqual(await run(), expected);
    assert.equal((await swaps(kernel))[2], before);
  } finally {
    release();
    await swap;
  }
});

test('a pnpm shim waits for its owner, and a program launched mid-swap can load a library from another package', async (t) => {
  const kernel = await swapKernel(t);
  const shim = '/tmp/bin/pairtest';
  await kernel.writeFile(
    shim,
    '#!/usr/bin/env node\n// pnpm-wasm-shim={"target":"../../node_modules/pairtest/bin/pairtest.wasm"}\n',
    { mode: 0o755 }
  );
  const fixture = new URL('fixtures/dlfork/', import.meta.url);
  for (const file of ['package.json', 'bin/dlfork.wasm'])
    await kernel.writeFile('/node_modules/dlfork/' + file, await readFile(new URL(file, fixture)));
  await kernel.writeFile(STAGE + '/lib.so', await readFile(new URL('lib/libdlside.so', fixture)));
  assert.equal((await kernel.run([shim])).status, 1);
  const { paused, release } = pauseBetweenRenames();
  const swap = kernel.run(['swapper', PAIR_ROOT, ASIDE, STAGE], { cwd: '/' });
  await paused;
  const done = [];
  const start = (argv) =>
    kernel.run(argv, { cwd: '/' }).then((r) => {
      done.push(argv[0]);
      return r;
    });
  const viaShim = start([shim]),
    dl = start(['dlfork', PAIR_ROOT + '/lib.so']);
  try {
    await settle(150);
    assert.deepEqual(done, []);
  } finally {
    release();
  }
  assert.equal((await swap).status, 0);
  const shimmed = await viaShim;
  assert.equal(shimmed.status, 2, shimmed.stderr);
  const loaded = await dl;
  assert.equal(loaded.status, 0, loaded.stderr);
  assert.match(loaded.stdout, /parent: add=47 count=42 inits=1/);
});

test('run and openTerminal do not create a package cwd between the two renames', async (t) => {
  const kernel = await swapKernel(t);
  const { paused, release } = pauseBetweenRenames();
  const swap = kernel.run(['swapper', PAIR_ROOT, ASIDE, STAGE], { cwd: '/' });
  await paused;
  const cwd = PAIR_ROOT + '/bin';
  const run = kernel.run(['./pairtest.wasm'], { cwd });
  const terminal = kernel.openTerminal(['./pairtest.wasm'], { cwd }).then((t) => t.exited);
  try {
    await settle(100);
    const modules = await kernel.root.getDirectoryHandle('node_modules');
    await assert.rejects(modules.getDirectoryHandle('pairtest'), { name: 'NotFoundError' });
  } finally {
    release();
  }
  assert.equal((await swap).status, 0);
  assert.equal((await run).status, 2);
  assert.equal(await terminal, 2);
});

test("a running shell's child that execs under a package mid-swap waits for the rename in and gets the new pair, as a pnpm lifecycle script would (#1705)", async (t) => {
  const kernel = await swapKernel(t);
  const shell = kernel.run(
    [
      'bash',
      '-c',
      ': > /tmp/ready; until [ -e /tmp/go ]; do :; done; pairtest; echo "pairtest $?"',
    ],
    { cwd: '/' }
  );
  for (let i = 0; i < 500; i++) {
    if (
      await kernel.readFile('/tmp/ready').then(
        () => true,
        () => false
      )
    )
      break;
    await settle(10);
  }
  const { paused, release } = pauseBetweenRenames();
  const swap = kernel.run(['swapper', PAIR_ROOT, ASIDE, STAGE], { cwd: '/' });
  await paused;
  const done = {};
  void shell.then(() => (done.shell = true));
  await kernel.writeFile('/tmp/go', '');
  await settle(300);
  const early = Object.keys(done);
  release();
  assert.deepEqual(await shell, { status: 0, stdout: 'pairtest 2\n', stderr: '' });
  assert.deepEqual(early, []);
  assert.equal((await swap).status, 0);
});

test('a swapper that execs under the package between its own two renames does not wait for ever: its child gives up after the 2 s bound, the swap completes and the next exec runs the new pair (#1705)', {
  timeout: 60_000,
}, async (t) => {
  const kernel = await swapKernel(t);
  const started = Date.now();
  const swap = await kernel.run(['swapper', PAIR_ROOT, ASIDE, STAGE, WASM], { cwd: '/' });
  const took = Date.now() - started;
  assert.equal(swap.status, 0, swap.stderr);
  const [, status, , after] = swap.stdout.trim().split(' ');
  assert.equal(status, 'ENOENT');
  assert.ok(Number(after) >= 1900, swap.stdout);
  assert.ok(took < 10_000, String(took));
  assert.deepEqual(await kernel.run(['pairtest'], { cwd: '/' }), {
    status: 2,
    stdout: '',
    stderr: '',
  });
  assert.deepEqual(await locksOn(LOCK), { held: [], pending: [] });
});
