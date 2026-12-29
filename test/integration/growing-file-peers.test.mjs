import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import wabtInit from 'wabt';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';
import { setTestRootChannel } from '../../dist/testing.js';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { install } from './cut-guests.mjs';

const TIMEOUT = { timeout: 300_000 };
const JSPI = typeof WebAssembly.Suspending === 'function';
const LINE = 'a whole line\n';
const WHOLE_MS = 15_000;
const PARTS_MS = 3000;
const POLL_MS = 20;
const GLANCE_MS = 150;

function slowly(file) {
  let bytes = new Uint8Array(0);
  let shown;
  let lastModified = 0;
  let started;
  let ended;
  const state = {
    slow: false,
    next() {
      started = Promise.withResolvers();
      ended = Promise.withResolvers();
      state.slow = true;
      return started.promise;
    },
    end() {
      shown = undefined;
      ended.resolve();
    },
  };
  const resized = (size) => {
    const next = new Uint8Array(size);
    next.set(bytes.subarray(0, size));
    return next;
  };
  const written = (data, at) => {
    const next = new Uint8Array(Math.max(bytes.length, at + data.length));
    next.set(bytes);
    next.set(data, at);
    return next;
  };
  const part = (from, to) =>
    Object.assign(new File([bytes.slice(from, to)], file.name, { lastModified }), {
      arrayBuffer: async () => (shown ?? bytes).slice(from, to).buffer,
      slice: (start = 0, end = to - from) => part(from + start, Math.min(from + end, to)),
    });
  file.getFile = async () => part(0, (shown ?? bytes).length);
  file.createSyncAccessHandle = async () => ({
    getSize: () => bytes.length,
    flush() {},
    close() {},
    truncate(size) {
      bytes = resized(size);
      lastModified = Date.now();
    },
    write(data, { at }) {
      if (state.slow) {
        state.slow = false;
        shown = written(data.subarray(0, Math.ceil(data.length / 2)), at);
        started.resolve();
      }
      bytes = written(data, at);
      lastModified = Date.now();
      return data.length;
    },
  });
  const locks = {
    query: () => navigator.locks.query(),
    request: (name, ...rest) => {
      const run = rest.pop();
      return navigator.locks.request(name, ...rest, async (lock) => {
        const during = state.slow;
        await run(lock);
        if (during && !state.slow) await ended.promise;
      });
    },
  };
  return { state, locks };
}

const PYTHON = `
import sys, threading
def show():
    with open('/tmp/log', 'rb') as f: sys.stdout.buffer.write(f.read())
if sys.argv[1:]:
    t = threading.Thread(target=show); t.start(); t.join()
else: show()
`;

const JS = `export default async function main(ctx) {
  if (ctx.argv[1] === 'name') {
    await ctx.write(1, await ctx.fs.readFile('/tmp/log'));
    return 0;
  }
  const file = await ctx.open('/tmp/log', { read: true });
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

const COPIED = '/tmp/copied';
const PROGRAMS = [
  ['an Emscripten program', ['cat', 'log']],
  ['a WASI program', ['wread']],
  ['a WASIX program', ['python3', '-c', PYTHON]],
  ['a WASIX thread', ['python3', '-c', PYTHON, 'thread']],
  ['a JS program with the file open', ['jread']],
  ['a JS program that reads by name', ['jread', 'name'], 'whole'],
  ['a program that copies the file', ['copytest', 'copy', 'log', COPIED, '644', '0'], 'whole'],
  ['the embedder', undefined, 'whole'],
];

const kernels = [];
after(() => Promise.all(kernels.map((kernel) => kernel.terminate())));

const waiting = async () =>
  (await navigator.locks.query()).pending.filter(
    ({ name }) => name.startsWith('slicc-grow:') && name.endsWith(':/tmp/log')
  ).length;

async function readings(options, heard) {
  const root = memoryRoot();
  const channel = `slicc-kernel-dirs:growing-${crypto.randomUUID()}`;
  setTestRootChannel(channel);
  const kernel = await createNodeKernel({ root, ranged: true, ...options }).finally(() =>
    setTestRootChannel(undefined)
  );
  kernels.push(kernel);
  for (const name of ['wasm-bash', 'wasm-coreutils', 'wasix-python']) await install(kernel, name);
  const wasm = (await wabtInit()).parseWat('read.wat', WASI).toBinary({}).buffer;
  await command(kernel, 'wread', 'wasi', 'read.wasm', new Uint8Array(wasm));
  await command(kernel, 'jread', 'js', 'main.mjs', JS);
  for (const name of ['package.json', 'bin/copytest.wasm'])
    await kernel.writeFile(
      `/node_modules/copytest/${name}`,
      await readFile(new URL(`fixtures/copytest/${name}`, import.meta.url))
    );
  await kernel.writeFile('/tmp/log', '');
  const file = await (await root.getDirectoryHandle('tmp')).getFileHandle('log');
  const { state, locks } = slowly(file);
  const peer = new OpfsFs(root, new MemoryMeta(), heard ? channel : undefined, {
    ranged: true,
    locks,
  });
  if (heard) assert.ok(await peer.peers().joined());
  const line = new TextEncoder().encode(LINE);
  const append = () => peer.append('/tmp/log', line, heard ? {} : { alone: true });
  const text = async (path) => new TextDecoder().decode(await kernel.readFile(path));
  const read = async ([program, argv]) => {
    if (!argv) return [program, { status: 0, stdout: await text('/tmp/log') }];
    const r = await kernel.run(argv, { cwd: '/tmp' });
    if (argv.includes(COPIED) && r.status === 0) r.stdout = await text(COPIED);
    return [program, r];
  };
  const during = async (programs, ms) => {
    await peer.truncate('/tmp/log', 0);
    await append();
    const started = state.next();
    const writing = append();
    await started;
    await sleep(GLANCE_MS);
    let done = 0;
    const reading = Promise.all(programs.map((one) => read(one).finally(() => done++)));
    const until = Date.now() + ms;
    while (done + (await waiting()) < programs.length && Date.now() < until) await sleep(POLL_MS);
    state.end();
    await writing;
    return reading;
  };
  const parts = PROGRAMS.filter(([, , how]) => how !== 'whole');
  const whole = PROGRAMS.filter(([, , how]) => how === 'whole');
  return new Map([...(await during(whole, WHOLE_MS)), ...(await during(parts, PARTS_MS))]);
}

for (const [host, options] of HOSTS)
  for (const heard of [true, false]) {
    let read;
    for (const [program, argv, how] of PROGRAMS) {
      const whole = heard && how === 'whole';
      const who = heard ? 'another tab' : "a tab that hasn't heard of this one yet";
      const reads = whole
        ? 'gets the previous bytes or the finished write'
        : 'gets the first bytes or all of them, never zeros,';
      test(`${program} ${reads} of a file ${who} is making longer (${host})`, {
        ...TIMEOUT,
        skip: options.blocking === 'async' && (!JSPI || argv?.[0] === 'jread'),
      }, async () => {
        read ??= readings(options, heard);
        const { status, stdout, stderr } = (await read).get(program);
        assert.equal(status, 0, stderr);
        assert.ok(stdout.length >= LINE.length, JSON.stringify(stdout));
        if (whole) assert.match(stdout, new RegExp(`^(${LINE})+$`), JSON.stringify(stdout));
        else assert.equal(stdout, (LINE + LINE).slice(0, stdout.length));
      });
    }
  }
