import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import wabtInit from 'wabt';
import { attachKernel, createNodeKernel, memoryRoot } from '../../dist/node.js';
import { setTestRootChannel } from '../../dist/testing.js';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { HOSTS, install, program } from './packages.mjs';

const TIMEOUT = { timeout: 170_000 };
const DIR = '/work/d';
const KEPT = Array.from({ length: 30 }, (_, i) => `k${100 + i}`);
const GONE = [...'abcdefghij'].map((c) => `k105${c}`);

const NAMES = `export default async (ctx) => {
  const { fs } = ctx.argv[1] === 'sync' ? ctx.sync : ctx;
  await ctx.write(1, (await fs.readdir('${DIR}')).join('\\n'));
};`;

const PYTHON = `import os, sys, threading
names = lambda: print(*os.listdir('${DIR}'), sep='\\n')
if sys.argv[1:]:
    t = threading.Thread(target=names); t.start(); t.join()
else: names()`;

const SWEEP = `(module
  (import "env" "__syscall_openat" (func $openat (param i32 i32 i32 i32) (result i32)))
  (import "env" "__syscall_getdents64" (func $getdents (param i32 i32 i32) (result i32)))
  (import "env" "__syscall_unlinkat" (func $unlinkat (param i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write"
    (func $write (param i32 i32 i32 i32) (result i32)))
  (memory (export "memory") 2)
  (table (export "__indirect_function_table") 1 funcref)
  (global $sp (mut i32) (i32.const 65536))
  (data (i32.const 1024) ".\\00")
  (data (i32.const 1032) "\\n")
  (func (export "__wasm_call_ctors"))
  (func (export "__funcs_on_exit"))
  (func (export "fflush") (param i32) (result i32) (i32.const 0))
  (func (export "emscripten_stack_get_current") (result i32) (global.get $sp))
  (func (export "_emscripten_stack_restore") (param i32) (global.set $sp (local.get 0)))
  (func (export "_emscripten_stack_alloc") (param i32) (result i32)
    (global.set $sp (i32.and (i32.sub (global.get $sp) (local.get 0)) (i32.const -16)))
    (global.get $sp))
  (func $say (param $name i32) (local $end i32)
    (local.set $end (local.get $name))
    (block $done (loop $more
      (br_if $done (i32.eqz (i32.load8_u (local.get $end))))
      (local.set $end (i32.add (local.get $end) (i32.const 1)))
      (br $more)))
    (i32.store (i32.const 1040) (local.get $name))
    (i32.store (i32.const 1044) (i32.sub (local.get $end) (local.get $name)))
    (i32.store (i32.const 1048) (i32.const 1032))
    (i32.store (i32.const 1052) (i32.const 1))
    (drop (call $write (i32.const 1) (i32.const 1040) (i32.const 2) (i32.const 1056))))
  (func (export "__main_argc_argv") (param $argc i32) (param $argv i32) (result i32)
    (local $fd i32) (local $n i32) (local $at i32) (local $arg i32)
    (local.set $fd
      (call $openat (i32.const -100) (i32.const 1024) (i32.const 0x10000) (i32.const 0)))
    (local.set $arg (i32.const 1))
    (block $end (loop $batch
      (local.set $n (call $getdents (local.get $fd) (i32.const 2048) (i32.const 1120)))
      (br_if $end (i32.le_s (local.get $n) (i32.const 0)))
      (local.set $at (i32.const 0))
      (loop $entry
        (call $say (i32.add (i32.const 2067) (local.get $at)))
        (local.set $at (i32.add (local.get $at) (i32.const 280)))
        (br_if $entry (i32.lt_s (local.get $at) (local.get $n))))
      (block $removed (loop $remove
        (br_if $removed (i32.ge_s (local.get $arg) (local.get $argc)))
        (if (call $unlinkat (i32.const -100)
          (i32.load (i32.add (local.get $argv) (i32.shl (local.get $arg) (i32.const 2))))
          (i32.const 0)) (then (return (i32.const 1))))
        (local.set $arg (i32.add (local.get $arg) (i32.const 1)))
        (br $remove)))
      (br $batch)))
    (i32.sub (i32.const 0) (local.get $n))))`;

const SCAN = `import os, sys
with os.scandir('.') as entries:
    print(next(entries).name)
    for name in sys.argv[1:]: os.unlink(name)
    for entry in entries: print(entry.name)`;

async function sweeper(kernel) {
  const wabt = await wabtInit();
  const module = wabt.parseWat('sweep.wat', SWEEP);
  await kernel.writeFile('/node_modules/sweep/sweep.wasm', module.toBinary({}).buffer);
  module.destroy();
  const glue = new URL('fixtures/dirreopen/bin/dirreopen', import.meta.url);
  await kernel.writeFile('/node_modules/sweep/sweep', await readFile(glue));
  const commands = { sweep: { glue: 'sweep', wasm: 'sweep.wasm' } };
  await kernel.writeFile(
    '/node_modules/sweep/package.json',
    JSON.stringify({ name: 'sweep', slicc: { abi: 'emscripten', commands } })
  );
}

async function folder(t, { by, ...options } = {}, packages = []) {
  const root = memoryRoot();
  const meta = new MemoryMeta();
  const channel = crypto.randomUUID();
  setTestRootChannel(channel);
  const kernel = await createNodeKernel({ root, meta, ...options }).finally(() =>
    setTestRootChannel(undefined)
  );
  t.after(() => kernel.terminate());
  await install(kernel, 'wasm-bash', 'wasm-coreutils', ...packages);
  let remove = async () => {
    const r = await kernel.run(['rm', ...GONE], { cwd: DIR });
    assert.deepEqual([r.status, r.stderr], [0, '']);
  };
  if (by === 'another tab') {
    const other = new OpfsFs(root, meta, channel, { ranged: true });
    await other.exists('/');
    assert.ok(await other.peers().joined());
    remove = async () => {
      for (const name of GONE) await other.rm(`${DIR}/${name}`);
    };
  }
  const fill = (names) =>
    Promise.all(names.map((name) => kernel.writeFile(`${DIR}/${name}`, name)));
  await fill(KEPT);
  const dir = await (await root.getDirectoryHandle('work')).getDirectoryHandle('d');
  let armed = false;
  let reads = 0;
  const { values } = dir;
  dir.values = async function* () {
    reads++;
    yield* values.call(this);
    if (!armed) return;
    armed = false;
    await remove();
  };
  const during = async (work) => {
    await fill(GONE);
    reads = 0;
    armed = true;
    const done = await work();
    assert.equal(armed, false, 'the files went while the folder was being listed');
    return { done, reads };
  };
  const there = async () => {
    const r = await kernel.run(['ls', DIR], { cwd: '/' });
    return r.stdout.split('\n').filter(Boolean);
  };
  return { kernel, fill, during, there };
}

const kept = (names) =>
  names
    .map((path) => path.slice(path.lastIndexOf('/') + 1))
    .filter((name) => KEPT.includes(name))
    .sort();
const keptIn = (r) => kept(r.stdout.split(/\s+/));

const EMSCRIPTEN = [
  ['a glob', ['bash', '-c', 'printf "%s\\n" *']],
  ['ls', ['ls']],
  ['ls -U', ['ls', '-U']],
];
const OTHERS = [
  ['WASI rg --files', ['rg', '--files', DIR]],
  ['WASIX os.listdir', ['python3', '-c', PYTHON]],
  ['WASIX os.listdir on a pthread', ['python3', '-c', PYTHON, 'thread']],
];
const JS = [
  ['a JS program', ['names', 'async']],
  ['a JS program with ctx.sync', ['names', 'sync']],
];

for (const by of ['another tab', 'another program in the tab'])
  for (const { name, options, js, skip } of HOSTS) {
    test(`a listing names every file that stays, once each, while ${by} removes others from the folder (${name}, #2864)`, {
      ...TIMEOUT,
      skip,
    }, async (t) => {
      const packages = ['wasi-ripgrep', 'wasix-python'];
      const { kernel, during } = await folder(t, { by, ...options }, packages);
      if (js) await program(kernel, 'names', NAMES);
      const client = await attachKernel(await kernel.connect());
      for (const [label, argv] of [...EMSCRIPTEN, ...OTHERS, ...(js ? JS : [])]) {
        const cwd = argv[0] === 'ls' || argv[0] === 'bash' ? DIR : '/';
        const { done, reads } = await during(() => kernel.run(argv, { cwd }));
        assert.deepEqual(keptIn(done), KEPT, `${label}: ${done.stderr}`);
        assert.equal(reads, 1, `${label} reads the folder once`);
      }
      const { done, reads } = await during(() => client.fs.readdir(DIR));
      assert.deepEqual([kept(done), reads], [KEPT, 1], "a client's readdir");
    });

    test(`cp -r, tar and rm -r leave no file of a folder out while ${by} removes others from it (${name}, #2864)`, {
      ...TIMEOUT,
      skip,
    }, async (t) => {
      const { during, kernel, there } = await folder(t, { by, ...options }, ['wasm-tar']);
      const run = (argv, cwd = DIR) => kernel.run(argv, { cwd });
      await during(() => run(['cp', '-r', '.', '/work/copy']));
      assert.deepEqual(keptIn(await run(['ls', '/work/copy'])), KEPT);
      await during(() => run(['tar', 'cf', '/work/d.tar', '.']));
      assert.deepEqual(keptIn(await run(['tar', 'tf', '/work/d.tar'])), KEPT);
      const { done } = await during(() => run(['rm', '-rf', DIR], '/'));
      assert.deepEqual([done.status, done.stderr], [0, '']);
      assert.deepEqual(await there(), []);
    });
  }

test(
  `a listing by a user names every file that stays while another program removes others from the folder (users: enforce, #2864)`,
  TIMEOUT,
  async (t) => {
    const { kernel, during } = await folder(t, { users: 'enforce' });
    await kernel.users.add({ name: 'cone' });
    for (const [label, argv] of EMSCRIPTEN) {
      const { done } = await during(() => kernel.run(argv, { cwd: DIR, user: 'cone' }));
      assert.deepEqual(keptIn(done), KEPT, `${label}: ${done.stderr}`);
    }
  }
);

for (const { name, options, skip } of HOSTS)
  test(`a program that removes files it has not reached yet still lists every file that stays (${name}, #2864)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const { fill, kernel, there } = await folder(t, options, ['wasix-python']);
    await sweeper(kernel);
    for (const argv of [['sweep'], ['python3', '-c', SCAN]]) {
      await fill(GONE);
      const r = await kernel.run([...argv, ...GONE], { cwd: DIR });
      assert.deepEqual([r.status, r.stderr], [0, ''], argv[0]);
      assert.deepEqual(keptIn(r), KEPT, argv[0]);
      assert.deepEqual(await there(), KEPT, argv[0]);
    }
  });

test(
  'git clean -fd removes a folder it lists while another program removes files from it (#2864)',
  TIMEOUT,
  async (t) => {
    const { during, kernel, there } = await folder(t, {}, ['wasm-git']);
    const init = await kernel.run(['git', 'init', '-q'], { cwd: '/work' });
    assert.equal(init.status, 0, init.stderr);
    const { done } = await during(() => kernel.run(['git', 'clean', '-fdq'], { cwd: '/work' }));
    assert.equal(done.status, 0, done.stderr);
    assert.deepEqual(await there(), []);
  }
);
