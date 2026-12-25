import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import wabtInit from 'wabt';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';
import { setTestRootChannel, setTestSyscallHook } from '../../dist/testing.js';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';

import { install } from './cut-guests.mjs';

const TIMEOUT = { timeout: 300_000 };
const JSPI = typeof WebAssembly.Suspending === 'function';
const LINE = 'a whole line\n';
const LINES = LINE.repeat(3);
const PAGE = 65536;

const PYTHON = `
import sys, threading
def show():
    with open('/tmp/log', 'rb') as f: sys.stdout.buffer.write(f.read())
if sys.argv[1:]:
    t = threading.Thread(target=show); t.start(); t.join()
else: show()
`;

const AGAIN = `
import os, sys, threading
def show():
    f = os.open('/tmp/log', os.O_RDONLY)
    first = os.read(f, 1 << 20)
    open('/tmp/read', 'w').close()
    while not os.path.exists('/tmp/written'): pass
    os.lseek(f, 0, os.SEEK_SET)
    print([len(first), first.count(0), os.read(f, 1 << 20).decode()], end='')
if sys.argv[1:]:
    t = threading.Thread(target=show); t.start(); t.join()
else: show()
`;

const JS = `export default async function main(ctx) {
  const [, how] = ctx.argv;
  const file = how === 'sync' ? ctx.sync.open('/tmp/log', { read: true }) : await ctx.open('/tmp/log', { read: true });
  await ctx.write(1, await file.read(0, 4096));
  await file.close();
  return 0;
}`;

const WASI = `(module
  (import "wasi_snapshot_preview1" "path_open"
    (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 1)
  (data (i32.const 0) "log")
  (data (i32.const 16) "\\00\\04\\00\\00\\00\\10\\00\\00")
  (func (export "_start")
    (if (call $open (i32.const 3) (i32.const 1) (i32.const 0) (i32.const 3)
      (i32.const 0) (i64.const 2) (i64.const 0) (i32.const 0) (i32.const 8))
      (then (call $exit (i32.const 1))))
    (if (call $read (i32.load (i32.const 8)) (i32.const 16) (i32.const 1) (i32.const 20))
      (then (call $exit (i32.const 2))))
    (drop (call $write (i32.const 1) (i32.const 16) (i32.const 1) (i32.const 24)))))`;

function stoppable(file) {
  const state = { during: undefined };
  const get = file.getFile.bind(file);
  file.getFile = async () => {
    const got = await get();
    const slice = got.slice.bind(got);
    got.slice = (...range) => {
      const part = slice(...range);
      const read = part.arrayBuffer.bind(part);
      part.arrayBuffer = async () => {
        const { during } = state;
        if (!during) return read();
        state.during = undefined;
        await during();
        return (await get()).slice(...range).arrayBuffer();
      };
      return part;
    };
    return got;
  };
  return state;
}

async function command(kernel, name, abi, file, bytes) {
  const commands = { [name]: { abi, [abi === 'js' ? 'module' : 'wasm']: file } };
  await kernel.writeFile(
    `/node_modules/${name}/package.json`,
    JSON.stringify({ name, slicc: { commands } })
  );
  await kernel.writeFile(`/node_modules/${name}/${file}`, bytes);
}

const HOSTS = [
  ['Emscripten in its glue', {}],
  ["emscripten: 'kernel'", { emscripten: 'kernel' }],
  ['the async host', { blocking: 'async', emscripten: 'kernel' }],
];

const PROGRAMS = [
  ['an Emscripten program', ['cat', 'log']],
  ['a WASI program', ['wread']],
  ['a WASIX program', ['python3', '-c', PYTHON]],
  ['a WASIX thread', ['python3', '-c', PYTHON, 'thread']],
  ['a JS program', ['jread']],
  ['a JS program that reads synchronously', ['jread', 'sync']],
  ["a program on its shell's descriptor", ['bash', '-c', 'cat < log']],
];
const HELD = new Set([
  'a WASIX thread',
  'a JS program',
  'a JS program that reads synchronously',
  "a program on its shell's descriptor",
]);

const READ_AT = new Set(['/tmp/log', '/']);

const CUTTERS = {
  'another program': (t, { kernel }, cut) => {
    setTestSyscallHook(async (call) => {
      if (call.request !== 'pread' || !READ_AT.has(call.path)) return;
      setTestSyscallHook(undefined);
      await cut(async (left) => {
        const r = await kernel.run(['truncate', '-s', String(left), 'log'], { cwd: '/tmp' });
        assert.deepEqual(r, { status: 0, stdout: '', stderr: '' });
      });
    });
    t.after(() => setTestSyscallHook(undefined));
  },
  'another tab': (_, { peer, state }, cut) => {
    state.during = () => cut((left) => peer.truncate('/tmp/log', left));
  },
};

const kernels = [];
after(() => Promise.all(kernels.map((kernel) => kernel.terminate())));

async function booted(options) {
  const root = memoryRoot();
  const channel = `slicc-kernel-dirs:cut-${crypto.randomUUID()}`;
  setTestRootChannel(channel);
  const kernel = await createNodeKernel({ root, ranged: true, ...options }).finally(() =>
    setTestRootChannel(undefined)
  );
  kernels.push(kernel);
  for (const name of ['wasm-bash', 'wasm-coreutils', 'wasix-python']) await install(kernel, name);
  const wasm = (await wabtInit()).parseWat('read.wat', WASI).toBinary({}).buffer;
  await command(kernel, 'wread', 'wasi', 'read.wasm', new Uint8Array(wasm));
  await command(kernel, 'jread', 'js', 'main.mjs', JS);
  await kernel.writeFile('/tmp/log', LINES);
  const state = stoppable(await (await root.getDirectoryHandle('tmp')).getFileHandle('log'));
  const peer = new OpfsFs(root, new MemoryMeta(), channel, { ranged: true });
  assert.ok(await peer.peers().joined());
  return { kernel, peer, state };
}

for (const [host, options] of HOSTS) {
  let boot;
  for (const [cutter, arm] of Object.entries(CUTTERS))
    for (const [program, argv] of PROGRAMS) {
      if (cutter === 'another program' && HELD.has(program)) continue;
      test(`${program} reads what is left, not zeros, of a file ${cutter} cuts between its open and its read (${host})`, {
        ...TIMEOUT,
        skip: options.blocking === 'async' && (!JSPI || argv[0] === 'jread'),
      }, async (t) => {
        boot ??= booted(options);
        const tabs = await boot;
        const read = [];
        for (const left of [LINE.length, 0]) {
          await tabs.kernel.writeFile('/tmp/log', LINES);
          let cuts = 0;
          arm(t, tabs, async (cut) => {
            await cut(left);
            cuts++;
          });
          const { status, stdout, stderr } = await tabs.kernel.run(argv, { cwd: '/tmp' });
          assert.equal(status, 0, stderr);
          assert.equal(cuts, 1, 'the file was not cut during the read');
          read.push(stdout);
        }
        assert.deepEqual(read, [LINE, '']);
      });
    }

  for (const [program, how, cutter] of [
    ['a WASIX program', [], 'another program'],
    ['a WASIX program', [], 'another tab'],
    ['a WASIX thread', ['thread'], 'another tab'],
  ])
    test(`${program} that read past the cut ${cutter} made in a file of three pages reads what is written there later through the same descriptor (${host})`, {
      ...TIMEOUT,
      skip: options.blocking === 'async' && !JSPI,
    }, async (t) => {
      boot ??= booted(options);
      const tabs = await boot;
      const { kernel } = tabs;
      const sh = (script) => kernel.run(['bash', '-c', script], { cwd: '/tmp' });
      assert.equal((await sh('rm -f read written')).status, 0);
      await kernel.writeFile('/tmp/log', 'x'.repeat(3 * PAGE));
      CUTTERS[cutter](t, tabs, (cut) => cut(PAGE + 5));
      const reading = kernel.run(['python3', '-c', AGAIN, ...how], { cwd: '/tmp' });
      const later = await sh(
        'until [ -e read ]; do sleep 0.01; done; printf new > log; : > written'
      );
      assert.deepEqual(later, { status: 0, stdout: '', stderr: '' });
      assert.deepEqual(await reading, {
        status: 0,
        stdout: `[${PAGE + 5}, 0, 'new']`,
        stderr: '',
      });
    });
}
