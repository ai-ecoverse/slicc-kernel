import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, test } from 'node:test';
import wabtInit from 'wabt';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';
import { MemoryMeta } from '../../src/fs/meta.ts';
import {
  checkedOut,
  EMSCRIPTEN,
  FILES,
  GIT,
  PTHREAD,
  rowsOf,
  shift,
  still,
  WASIX,
} from './close-mtime.mjs';
import { faultyRoot, install } from './cut-guests.mjs';

const jspi = typeof WebAssembly.Suspending === 'function';

const hosts = [
  ['the default host', {}],
  ['the default host, users enforce', { users: 'enforce' }],
  ["emscripten: 'kernel'", { emscripten: 'kernel' }],
  ["blocking: 'async'", { emscripten: 'kernel', blocking: 'async' }, !jspi],
];

const JS = `export default async function main(ctx) {
  const [, how, path] = ctx.argv;
  const { open, fs } = how === 'sync' ? ctx.sync : ctx;
  const pause = () => new Promise((done) => setTimeout(done, 30));
  const times = async (name) => {
    const { mtimeMs, ctimeMs } = await fs.stat(name);
    return mtimeMs + ':' + ctimeMs + '\\n';
  };
  const file = await open(path, { write: true, create: true });
  const said = [await times('/dev/fd/' + file.fd)];
  await pause();
  await file.write(0, new Uint8Array(4));
  said.push(await times('/dev/fd/' + file.fd));
  await pause();
  await file.close();
  said.push(await times(path));
  await ctx.write(1, new TextEncoder().encode(said.join('')));
  return 0;
}`;

const WASI = `(module
  (import "wasi_snapshot_preview1" "path_open"
    (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_filestat_get" (func $fstat (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "path_filestat_get"
    (func $stat (param i32 i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "clock_time_get" (func $clock (param i32 i64 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_close" (func $close (param i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 1)
  (data (i32.const 0) "plain")
  (data (i32.const 16) "\\00\\04\\00\\00\\04\\00\\00\\00")
  (func $ok (param $err i32)
    (if (local.get $err) (then (call $exit (i32.add (i32.const 100) (local.get $err))))))
  (func $spin (local $end i64)
    (call $ok (call $clock (i32.const 0) (i64.const 1) (i32.const 32)))
    (local.set $end (i64.add (i64.load (i32.const 32)) (i64.const 30000000)))
    (loop $more
      (call $ok (call $clock (i32.const 0) (i64.const 1) (i32.const 32)))
      (br_if $more (i64.lt_u (i64.load (i32.const 32)) (local.get $end)))))
  (func $same (param $a i32) (param $b i32) (result i32)
    (i32.and
      (i64.eq (i64.load offset=48 (local.get $a)) (i64.load offset=48 (local.get $b)))
      (i64.eq (i64.load offset=56 (local.get $a)) (i64.load offset=56 (local.get $b)))))
  (func (export "_start") (local $fd i32)
    (call $ok (call $open (i32.const 3) (i32.const 1) (i32.const 0) (i32.const 5)
      (i32.const 1) (i64.const 0x1fffffff) (i64.const 0) (i32.const 0) (i32.const 8)))
    (local.set $fd (i32.load (i32.const 8)))
    (call $ok (call $fstat (local.get $fd) (i32.const 128)))
    (call $spin)
    (call $ok (call $write (local.get $fd) (i32.const 16) (i32.const 1) (i32.const 24)))
    (call $ok (call $fstat (local.get $fd) (i32.const 256)))
    (call $spin)
    (call $ok (call $close (local.get $fd)))
    (call $ok (call $stat (i32.const 3) (i32.const 1) (i32.const 0) (i32.const 5) (i32.const 384)))
    (if (call $same (i32.const 128) (i32.const 256)) (then (call $exit (i32.const 2))))
    (if (i32.eqz (call $same (i32.const 256) (i32.const 384)))
      (then (call $exit (i32.const 3))))))`;

async function boot(options) {
  const kernel = await createNodeKernel(options);
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  for (const file of FILES)
    await kernel.writeFile(
      `/node_modules/closetime/${file}`,
      await readFile(new URL(`fixtures/closetime/${file}`, import.meta.url))
    );
  return kernel;
}

const kernels = new Map();
after(() => Promise.all([...kernels.values()].map(async (kernel) => (await kernel).terminate())));

function booted(host, options) {
  if (!kernels.has(host)) kernels.set(host, boot(options));
  return kernels.get(host);
}

for (const [host, options, skip] of hosts) {
  const programs = [
    ['Emscripten', EMSCRIPTEN],
    ['WASIX', WASIX],
    ...(options.users ? [] : [['WASIX pthread', PTHREAD]]),
  ];
  for (const [kind, command] of programs)
    for (const { name, script, written } of rowsOf(command))
      test(`${kind}: ${name} keeps its times, with ${host} (#2962)`, { skip }, async () => {
        const kernel = await booted(host, options);
        const r = shift(await kernel.run(['bash', '-c', script], { cwd: '/tmp' }));
        assert.deepEqual(r, still(written, r));
      });

  test(`a file that can't be written back has an fstat, and its close fails, with ${host} (#2962)`, {
    skip,
  }, async (t) => {
    const full = ({ name }) => name === 'f';
    const root = faultyRoot(memoryRoot(), Array(50).fill(full));
    const kernel = await boot({ ...options, root });
    t.after(() => kernel.terminate());
    await kernel.writeFile('/tmp/f', 'old bytes');
    for (const command of ['closetime', 'closetime-wasix']) {
      const r = await kernel.run([command, 'update', 'f'], { cwd: '/tmp' });
      assert.deepEqual([r.status, r.stderr], [1, 'close: No space left on device\n'], command);
    }
  });
}

test('on tmpfs, a file written and closed keeps its times (#2962)', async () => {
  const kernel = await booted(...hosts[0]);
  await kernel.run(['mkdir', '-p', '/mnt/t'], { cwd: '/' });
  await kernel.mount({ type: 'tmpfs', source: 'tmpfs', target: '/mnt/t' });
  for (const command of [EMSCRIPTEN, WASIX])
    for (const { name, script, written } of rowsOf(command)) {
      const r = shift(await kernel.run(['bash', '-c', script], { cwd: '/mnt/t' }));
      assert.deepEqual(r, still(written, r), name);
    }
});

async function behind(t, ms) {
  const root = memoryRoot();
  const files = Object.getPrototypeOf(await root.getFileHandle('any', { create: true }));
  const { getFile } = files;
  t.mock.method(files, 'getFile', async function () {
    const at = await getFile.call(this);
    return new File([at], at.name, { lastModified: at.lastModified - ms });
  });
  return root;
}

function savedLate(ms) {
  const meta = new MemoryMeta();
  meta.updateMany = async (changes) => {
    await new Promise((done) => setTimeout(done, ms));
    for (const { path, change } of changes) await meta.update(path, change);
  };
  return meta;
}

for (const [kind, command] of [
  ['Emscripten', EMSCRIPTEN],
  ['WASIX', WASIX],
])
  test(`${kind}: a file keeps its times where the clock of the file system is 3 ms behind and metadata is saved 80 ms late (#2962)`, async (t) => {
    const kernel = await boot({ root: await behind(t, 3), meta: savedLate(80) });
    t.after(() => kernel.terminate());
    for (const { name, script, written } of rowsOf(command)) {
      const r = shift(await kernel.run(['bash', '-c', script], { cwd: '/tmp' }));
      assert.deepEqual(r, still(written, r), name);
    }
  });

test('git checkout leaves the times of its files as its index has them (#2962)', async () => {
  const kernel = await booted(...hosts[0]);
  await install(kernel, 'wasm-git');
  const r = checkedOut(await kernel.run(['bash', '-c', GIT], { cwd: '/tmp' }));
  assert.match(r.files, /^(?:ctime: \d+:\d+\nmtime: \d+:\d+\n){6}$/);
  assert.deepEqual(r, { status: 0, stderr: '', files: r.files, index: r.files });
});

test('WASI: a file made, written and closed keeps its times (#2962)', async () => {
  const kernel = await booted(...hosts[0]);
  const wabt = await wabtInit();
  const { buffer } = wabt.parseWat('plain.wat', WASI).toBinary({});
  await kernel.writeFile(
    '/node_modules/plaintime/package.json',
    '{"name":"plaintime","slicc":{"commands":{"plaintime":{"abi":"wasi","wasm":"plain.wasm"}}}}'
  );
  await kernel.writeFile('/node_modules/plaintime/plain.wasm', new Uint8Array(buffer));
  const r = await kernel.run(['plaintime'], { cwd: '/tmp' });
  assert.deepEqual(r, { status: 0, stdout: '', stderr: '' });
});

for (const how of ['async', 'sync'])
  test(`JS: a file made, written and closed with ctx${how === 'sync' ? '.sync' : ''} keeps its times (#2962)`, async () => {
    const kernel = await booted(...hosts[0]);
    await kernel.writeFile(
      '/node_modules/jstime/package.json',
      '{"name":"jstime","slicc":{"commands":{"jstime":{"abi":"js","module":"main.mjs"}}}}'
    );
    await kernel.writeFile('/node_modules/jstime/main.mjs', JS);
    const r = shift(await kernel.run(['jstime', how, `/tmp/js-${how}`], { cwd: '/' }));
    assert.deepEqual(r, still(true, r));
  });
