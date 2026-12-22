import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import wabtInit from 'wabt';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';
import { setTestRootChannel, setTestSyscallHook } from '../../dist/testing.js';
import { install } from './cut-guests.mjs';

const TIMEOUT = { timeout: 60_000 };
const START = 'abcdef';
const SIZE = 9;
const RECORD = '0123456789ABCDEFGHIJZ';

const wasi = (open) => `(module
  (import "wasi_snapshot_preview1" "path_open"
    (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_allocate" (func $allocate (param i32 i64 i64) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 1)
  (data (i32.const 0) "f")
  (data (i32.const 16) "\\18\\00\\00\\00\\03\\00\\00\\00ok\\0a")
  (func (export "_start") (local $fd i32) (local $err i32)
    ${open}
    (local.set $err (call $allocate (local.get $fd) (i64.const 0) (i64.const ${SIZE})))
    (if (local.get $err) (then (call $exit (local.get $err))))
    (drop (call $write (i32.const 1) (i32.const 16) (i32.const 1) (i32.const 8)))))`;

const WASI = {
  allocfd: wasi('(local.set $fd (i32.const 0))'),
  allocown: wasi(`(if (call $open (i32.const 3) (i32.const 1) (i32.const 0) (i32.const 1)
      (i32.const 0) (i64.const 0x1fffffff) (i64.const 0) (i32.const 0) (i32.const 8))
      (then (call $exit (i32.const 1))))
    (local.set $fd (i32.load (i32.const 8)))`),
};

const RUNTIMES = {
  'a program in its glue': {
    shared: `fallocfd 7 0 ${SIZE}`,
    own: `ownalloc 3 0 ${SIZE} /tmp/f`,
  },
  'a WASI program': { shared: 'allocfd <&7', own: 'allocown' },
};

const DESCRIPTORS = {
  shared: {
    name: 'a descriptor it shares with its shell',
    grows: ({ op }) => op === 'fd-resize',
  },
  own: {
    name: 'a descriptor only it has',
    grows: ({ request }) => request === 'truncate',
  },
};

const WRITERS = {
  'the shell through the same descriptor': async ({ first }) => {
    await first.writeFile('/tmp/held', '');
    const wrote = () => first.readFile('/tmp/wrote').catch(() => undefined);
    while (!(await wrote())) await new Promise((r) => setTimeout(r, 5));
  },
  'another process that opened the file': ({ first }) => write(first),
  'a process in another tab': ({ second }) => write(second),
};

async function write(kernel) {
  const r = await kernel.run(['bash', '-c', `printf ${RECORD} 1<>f`], { cwd: '/tmp' });
  assert.deepEqual(r, { status: 0, stdout: '', stderr: '' });
}

async function tabs(t) {
  const root = memoryRoot();
  const channel = `slicc-kernel-dirs:fallocate-${crypto.randomUUID()}`;
  const boot = async () => {
    setTestRootChannel(channel);
    try {
      const kernel = await createNodeKernel({ root });
      t.after(() => kernel.terminate());
      return kernel;
    } finally {
      setTestRootChannel(undefined);
    }
  };
  const first = await boot();
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(first, name);
  const fixture = new URL('fixtures/fallocfd/', import.meta.url);
  const wasm = await readFile(new URL('bin/fallocfd.wasm', fixture));
  const glue = await readFile(new URL('bin/fallocfd', fixture), 'utf8');
  const main = 'function callMain(args=[]){';
  assert.ok(glue.includes(main));
  const opening = glue.replace(main, `${main}FS.open(args.pop(),2);`);
  for (const [name, source] of [
    ['fallocfd', glue],
    ['ownalloc', opening],
  ]) {
    const at = `/node_modules/${name}`;
    const commands = { [name]: { glue: 'main.js', wasm: 'main.wasm' } };
    await first.writeFile(`${at}/main.js`, source);
    await first.writeFile(`${at}/main.wasm`, wasm);
    await first.writeFile(
      `${at}/package.json`,
      JSON.stringify({ slicc: { abi: 'emscripten', commands } })
    );
  }
  const wabt = await wabtInit();
  for (const [name, wat] of Object.entries(WASI)) {
    const mod = wabt.parseWat(`${name}.wat`, wat);
    await first.writeFile(
      `/node_modules/${name}/main.wasm`,
      new Uint8Array(mod.toBinary({}).buffer)
    );
    mod.destroy();
    await first.writeFile(
      `/node_modules/${name}/package.json`,
      JSON.stringify({ slicc: { abi: 'wasi', commands: { [name]: { wasm: 'main.wasm' } } } })
    );
  }
  const stored = async () => {
    const file = await (await root.getDirectoryHandle('tmp')).getFileHandle('f');
    return (await file.getFile()).text();
  };
  return { first, second: await boot(), stored };
}

for (const [runtime, commands] of Object.entries(RUNTIMES))
  for (const [descriptor, { name, grows }] of Object.entries(DESCRIPTORS))
    for (const [writer, writes] of Object.entries(WRITERS)) {
      const through = writer.endsWith('the same descriptor');
      if (through && descriptor === 'own') continue;
      test(
        `fallocate by ${runtime} on ${name} keeps what ${writer} wrote past the new end while the call was on its way: neither the size nor a byte is lost`,
        TIMEOUT,
        async (t) => {
          const { first, second, stored } = await tabs(t);
          await first.writeFile('/tmp/f', START);
          const reached = Promise.withResolvers();
          const resume = Promise.withResolvers();
          setTestSyscallHook(async (call) => {
            if (!grows(call)) return;
            setTestSyscallHook(undefined);
            reached.resolve();
            await resume.promise;
          });
          t.after(() => setTestSyscallHook(undefined));
          t.after(() => resume.resolve());
          const script = [
            descriptor === 'shared' ? 'exec 7<>f' : ':',
            ...(through
              ? [
                  `${commands[descriptor]} & until [ -e held ]; do sleep 0.01; done`,
                  `printf ${RECORD} >&7; : > wrote; wait`,
                ]
              : [commands[descriptor]]),
          ].join('\n');
          const growing = first.run(['bash', '-c', script], { cwd: '/tmp' });
          const at = await Promise.race([reached.promise.then(() => 'held'), growing]);
          assert.equal(at, 'held', 'the call never reached the resize');
          await writes({ first, second });
          resume.resolve();
          assert.deepEqual(await growing, { status: 0, stdout: 'ok\n', stderr: '' });
          const left = await stored();
          assert.equal(
            left,
            RECORD,
            `the file holds ${left.length} bytes: ${JSON.stringify(left)}`
          );
        }
      );
    }

for (const [runtime, commands] of Object.entries(RUNTIMES))
  test(
    `fallocate by ${runtime} still grows a file nobody else writes, with zeros, and never shortens it`,
    TIMEOUT,
    async (t) => {
      const { first, stored } = await tabs(t);
      const zeros = '\0'.repeat(SIZE - START.length);
      for (const [descriptor, script] of [
        ['shared', `exec 7<>f; ${commands.shared}`],
        ['own', commands.own],
      ])
        for (const [before, after] of [
          [START, START + zeros],
          [RECORD, RECORD],
        ]) {
          await first.writeFile('/tmp/f', before);
          const r = await first.run(['bash', '-c', script], { cwd: '/tmp' });
          assert.deepEqual(r, { status: 0, stdout: 'ok\n', stderr: '' }, descriptor);
          assert.equal(await stored(), after, descriptor);
        }
    }
  );
