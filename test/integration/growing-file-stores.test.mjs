import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import wabtInit from 'wabt';
import { createNodeKernel } from '../../dist/node.js';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { install } from './cut-guests.mjs';
import { smallDisk } from './full-disk.mjs';

const TIMEOUT = { timeout: 300_000 };
const JSPI = typeof WebAssembly.Suspending === 'function';
const OLD = 1000;
const LEFT = 700;
const [O, R] = ['o', 'r'].map((letter) => letter.charCodeAt(0));

const WRITES = {
  append: { at: 'end', length: 2000 },
  'write across the end': { at: 500, length: 2000 },
  'write past the end': { at: 1500, length: 2000 },
  'write of many pages': { at: OLD, length: 64 * 1024, count: 40 },
};
const REFUSED = ['append', 'write across the end', 'write past the end'];

const JS = `export default async function main(ctx) {
  const [, how, at, length, count] = ctx.argv;
  const flags = { write: true, append: at === 'end' };
  const bytes = new Uint8Array(Number(length)).fill(${R});
  const from = at === 'end' ? 0 : Number(at);
  try {
    const file = how === 'sync' ? ctx.sync.open('/tmp/f', flags) : await ctx.open('/tmp/f', flags);
    for (let i = 0; i < Number(count); i++) await file.write(from + i * bytes.length, bytes);
    await file.close();
  } catch (err) {
    await ctx.write(1, err.code);
  }
}`;

const PYTHON = `
import errno, os, sys, threading
at, length, count = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
said = []
def write():
    try:
        fd = os.open('/tmp/f', os.O_WRONLY | (os.O_APPEND if at == 'end' else 0))
        for i in range(count):
            if at == 'end': os.write(fd, b'r' * length)
            else: os.pwrite(fd, b'r' * length, int(at) + i * length)
        os.close(fd)
    except OSError as err: said.append(errno.errorcode[err.errno])
if sys.argv[4:]:
    t = threading.Thread(target=write); t.start(); t.join()
else: write()
print(''.join(said), end='')
`;

const WASI_ENOSPC = 51;
const wasi = ({ at, length, count = 1 }) => {
  const appends = at === 'end';
  return `(module
  (import "wasi_snapshot_preview1" "path_open"
    (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_pwrite"
    (func $pwrite (param i32 i32 i32 i64 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_close" (func $close (param i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 2)
  (data (i32.const 0) "f")
  (func $said (param $err i32)
    (if (local.get $err) (then (call $exit (local.get $err)))))
  (func (export "_start") (local $i i32) (local $fd i32)
    (memory.fill (i32.const 1024) (i32.const ${R}) (i32.const ${length}))
    (i32.store (i32.const 16) (i32.const 1024))
    (i32.store (i32.const 20) (i32.const ${length}))
    (call $said (call $open (i32.const 3) (i32.const 1) (i32.const 0) (i32.const 1)
      (i32.const 0) (i64.const 0x1fffffff) (i64.const 0) (i32.const ${appends ? 1 : 0}) (i32.const 8)))
    (local.set $fd (i32.load (i32.const 8)))
    (loop $more
      (call $said ${
        appends
          ? '(call $write (local.get $fd) (i32.const 16) (i32.const 1) (i32.const 24))'
          : `(call $pwrite (local.get $fd) (i32.const 16) (i32.const 1)
              (i64.extend_i32_u (i32.add (i32.const ${at})
                (i32.mul (local.get $i) (i32.const ${length})))) (i32.const 24))`
      })
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $more (i32.lt_u (local.get $i) (i32.const ${count}))))
    (call $said (call $close (local.get $fd)))))`;
};

const HOSTS = [
  ['Emscripten in its glue', {}],
  ["emscripten: 'kernel'", { emscripten: 'kernel' }],
  ['the async host', { blocking: 'async', emscripten: 'kernel' }],
];

const argsOf = ({ at, length, count = 1 }) => [at, length, count].map(String);
const said = (r) => r.stdout || (r.status ? `exit ${r.status}: ${r.stderr}` : '');

const PROGRAMS = {
  'an Emscripten program': {
    argv: (_, { at, length, count = 1 }) => [
      'dd',
      'if=/tmp/new',
      'of=/tmp/f',
      `bs=${length}`,
      `count=${count}`,
      'conv=notrunc',
      'status=none',
      ...(at === 'end' ? ['oflag=append'] : ['oflag=seek_bytes', `seek=${at}`]),
    ],
    said: ({ status, stderr }) => (/No space left on device/.test(stderr) ? 'ENOSPC' : status),
    done: 0,
  },
  'a WASI program': {
    argv: (name) => [`w-${name.replaceAll(' ', '-')}`],
    said: ({ status }) => (status === WASI_ENOSPC ? 'ENOSPC' : status),
    done: 0,
  },
  'a WASIX program': { argv: (_, write) => ['python3', '-c', PYTHON, ...argsOf(write)] },
  'a WASIX thread': { argv: (_, write) => ['python3', '-c', PYTHON, ...argsOf(write), 'thread'] },
  'a JS program': { argv: (_, write) => ['jwrite', 'async', ...argsOf(write)], js: true },
  'a JS program that blocks': {
    argv: (_, write) => ['jwrite', 'sync', ...argsOf(write)],
    js: true,
  },
};

async function command(kernel, name, abi, file, bytes) {
  const commands = { [name]: { abi, [abi === 'js' ? 'module' : 'wasm']: file } };
  await kernel.writeFile(
    `/node_modules/${name}/package.json`,
    JSON.stringify({ name, slicc: { commands } })
  );
  await kernel.writeFile(`/node_modules/${name}/${file}`, bytes);
}

const kernels = [];
after(() => Promise.all(kernels.map((kernel) => kernel.terminate())));

async function booted(options) {
  const disk = smallDisk({ handles: true });
  const kernel = await createNodeKernel({ root: disk.root, ranged: true, ...options });
  kernels.push(kernel);
  for (const name of ['wasm-coreutils', 'wasix-python']) await install(kernel, name);
  await command(kernel, 'jwrite', 'js', 'main.mjs', JS);
  const wabt = await wabtInit();
  for (const [name, write] of Object.entries(WRITES)) {
    const module = wabt.parseWat('write.wat', wasi(write));
    const wasm = new Uint8Array(module.toBinary({}).buffer);
    module.destroy();
    await command(kernel, `w-${name.replaceAll(' ', '-')}`, 'wasi', 'write.wasm', wasm);
  }
  await kernel.writeFile('/tmp/new', new Uint8Array(40 * 64 * 1024).fill(R));
  const written = async (program, name, left = {}) => {
    await kernel.writeFile('/tmp/f', new Uint8Array(OLD).fill(O));
    const states = [];
    if (left.quota) disk.leave(left.quota);
    if (left.blocks) disk.blocks = left.blocks;
    disk.seen = (file, bytes) => {
      if (file === 'f') states.push(bytes);
    };
    try {
      const r = await kernel.run(program.argv(name, WRITES[name]), { cwd: '/tmp' });
      return { said: (program.said ?? said)(r), stderr: r.stderr, states, stored: await stored() };
    } finally {
      disk.seen = () => undefined;
      disk.limit = disk.blocks = Number.POSITIVE_INFINITY;
    }
  };
  const stored = () => kernel.readFile('/tmp/f');
  return { written };
}

function finished({ at, length, count = 1 }) {
  const from = at === 'end' ? OLD : at;
  const bytes = new Uint8Array(from + length * count);
  bytes.fill(O, 0, OLD).fill(R, from);
  return bytes;
}

const holes = (bytes, { at }) => {
  const asked = at === 'end' ? OLD : Math.max(OLD, at);
  const own = bytes.length > asked ? bytes.subarray(asked).indexOf(0) : -1;
  return own >= 0 || bytes.subarray(0, OLD).includes(0);
};

const shown = (bytes) =>
  Buffer.from(bytes)
    .toString('latin1')
    .replace(/(.)\1*/gs, (run) => `${run.length}${run[0] === '\0' ? ' zeros' : run[0]} `)
    .trim();

const NAMED = new Map(Object.entries(PROGRAMS));
const booting = new Map();
const kernelOf = (host, options) => {
  if (!booting.has(host)) booting.set(host, booted(options));
  return booting.get(host);
};
const skipped = (options, { js }) => options.blocking === 'async' && (!JSPI || js === true);

for (const [host, options] of HOSTS)
  for (const [name, program] of NAMED) {
    const row = { ...TIMEOUT, skip: skipped(options, program) };

    test(
      `whenever its tab crashes, a file ${name} makes longer has no zeros the program didn't ask for (${host})`,
      row,
      async () => {
        const { written } = await kernelOf(host, options);
        for (const [what, write] of Object.entries(WRITES)) {
          const r = await written(program, what);
          assert.equal(r.said, program.done ?? '', `${what}: ${r.stderr}`);
          assert.equal(shown(r.stored), shown(finished(write)), what);
          assert.ok(r.states.length > 1, `${what}: ${r.states.length} states`);
          const torn = r.states.filter((bytes) => holes(bytes, write)).map(shown);
          assert.deepEqual(torn, [], what);
        }
      }
    );

    test(
      `a write that is refused halfway gives ${name} ENOSPC and leaves the file as it was (${host})`,
      row,
      async () => {
        const { written } = await kernelOf(host, options);
        for (const what of REFUSED)
          for (const [full, left] of [
            ['the quota', { quota: LEFT }],
            ['the disk', { blocks: LEFT }],
          ]) {
            const r = await written(program, what, left);
            assert.equal(r.said, 'ENOSPC', `${what}, ${full} is used up: ${r.stderr}`);
            assert.equal(shown(r.stored), `${OLD}o`, `${what}, ${full} is used up`);
          }
      }
    );
  }

test("a write that is refused leaves alone what a tab that hasn't heard of this one wrote past its end meanwhile", async () => {
  const disk = smallDisk({ handles: true });
  const fs = new OpfsFs(disk.root, new MemoryMeta(), undefined, { ranged: true });
  await fs.writeFile('/f', new Uint8Array(OLD).fill(O));
  const other = await (await disk.root.getFileHandle('f')).createSyncAccessHandle();
  const { at, length } = WRITES['write across the end'];
  disk.seen = (_, { length: size }) => {
    if (size < at + length) return;
    disk.seen = () => undefined;
    disk.blocks = 5;
    other.write(new Uint8Array(5).fill('x'.charCodeAt(0)), { at: size });
  };
  await assert.rejects(fs.pwrite('/f', at, new Uint8Array(length).fill(R)), { code: 'ENOSPC' });
  assert.equal(shown(await fs.readFileBuffer('/f')), `${OLD}o ${at + length - OLD}r 5x`);
});
