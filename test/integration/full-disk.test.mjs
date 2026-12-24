import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import wabtInit from 'wabt';
import { createNodeKernel } from '../../dist/node.js';
import { smallDisk } from './full-disk.mjs';

const TIMEOUT = { timeout: 300_000 };
const JSPI = typeof WebAssembly.Suspending === 'function';
const ROOM = 10_000;
const PART = 500;
const PROOF_AGES_MS = 50;
const NO_SPACE = /No space left on device/;

const JS = `export default async function main(ctx) {
  const [, how, path] = ctx.argv;
  const said = [];
  const tried = async (what, op) => {
    try { await op(); said.push(what); } catch (err) { said.push(what + ' ' + err.code); }
  };
  const flags = { write: true, create: true };
  let file;
  let at = 0;
  await tried('open', async () => {
    file = how === 'sync' ? ctx.sync.open(path, flags) : await ctx.open(path, flags);
  });
  if (file) {
    await tried('write', async () => {
      const bytes = new Uint8Array(1000).fill(7);
      while (at < 20_000) at += await file.write(at, bytes);
    });
    await tried('sync', () => file.sync());
    await tried('close', () => file.close());
    said.push(at, (await ctx.fs.stat(path)).size);
  }
  await ctx.write(1, said.join(', '));
}`;

const PYTHON = `
import errno, os, sys, threading
path = sys.argv[1]
said = []
def tried(what, op):
    try:
        op()
        said.append(what)
    except OSError as err: said.append(what + ' ' + errno.errorcode[err.errno])
def grow():
    fd = []
    at = [0]
    def write():
        while at[0] < 20000: at[0] += os.write(fd[0], b'x' * 1000)
    tried('open', lambda: fd.append(os.open(path, os.O_WRONLY | os.O_CREAT)))
    if fd:
        tried('write', write)
        tried('sync', lambda: os.fsync(fd[0]))
        tried('close', lambda: os.close(fd[0]))
        said.extend([str(at[0]), str(os.stat(path).st_size)])
if sys.argv[2:]:
    t = threading.Thread(target=grow); t.start(); t.join()
else: grow()
print(', '.join(said), end='')
`;

const WASI = `(module
  (import "wasi_snapshot_preview1" "path_open"
    (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_sync" (func $sync (param i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_close" (func $close (param i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 1)
  (data (i32.const 0) "wasi")
  (data (i32.const 16) "\\00\\04\\00\\00\\e8\\03\\00\\00")
  (func (export "_start") (local $n i32) (local $err i32)
    (local.set $err (call $open (i32.const 3) (i32.const 1) (i32.const 0) (i32.const 4)
      (i32.const 1) (i64.const 0x1fffffff) (i64.const 0) (i32.const 0) (i32.const 8)))
    (if (local.get $err) (then (call $exit (i32.add (i32.const 100) (local.get $err)))))
    (block $end (loop $more
      (local.set $err
        (call $write (i32.load (i32.const 8)) (i32.const 16) (i32.const 1) (i32.const 24)))
      (br_if $end (local.get $err))
      (local.set $n (i32.add (local.get $n) (i32.const 1)))
      (br_if $more (i32.lt_u (local.get $n) (i32.const 20)))))
    (if (call $sync (i32.load (i32.const 8))) (then (call $exit (i32.const 2))))
    (if (call $close (i32.load (i32.const 8))) (then (call $exit (i32.const 3))))
    (call $exit (local.get $err))))`;
const WASI_ENOSPC = 51;

const packaged = new Map();
function packageFiles(name) {
  if (!packaged.has(name)) {
    const base = fileURLToPath(
      new URL(`../../node_modules/@ai-ecoverse/${name}/`, import.meta.url)
    );
    const read = async () => {
      const files = [];
      for (const e of await readdir(base, { recursive: true, withFileTypes: true })) {
        const path = join(e.parentPath, e.name);
        const file = relative(base, path);
        if (e.isFile() && !/^lib\/libpython[^/]*\.a$/.test(file))
          files.push([`/node_modules/@ai-ecoverse/${name}/${file}`, await readFile(path)]);
      }
      return files;
    };
    packaged.set(name, read());
  }
  return packaged.get(name);
}

let program;
async function wasiProgram() {
  program ??= wabtInit().then(
    (wabt) => new Uint8Array(wabt.parseWat('grow.wat', WASI).toBinary({}).buffer)
  );
  return program;
}

async function command(kernel, name, abi, file, bytes) {
  const commands = { [name]: { abi, [abi === 'js' ? 'module' : 'wasm']: file } };
  await kernel.writeFile(
    `/node_modules/${name}/package.json`,
    JSON.stringify({ name, slicc: { commands } })
  );
  await kernel.writeFile(`/node_modules/${name}/${file}`, bytes);
}

async function started(t, options = {}, packages = ['wasm-bash', 'wasm-coreutils']) {
  const { drops, handles, ...rest } = options;
  const disk = smallDisk({ drops, handles });
  const kernel = await createNodeKernel({ root: disk.root, ...rest });
  t.after(() => kernel.terminate());
  for (const name of packages)
    for (const [path, bytes] of await packageFiles(name)) await kernel.writeFile(path, bytes);
  await command(kernel, 'grow', 'js', 'main.mjs', JS);
  await command(kernel, 'wgrow', 'wasi', 'grow.wasm', await wasiProgram());
  const within = async (room, argv) => {
    disk.limit = Number.POSITIVE_INFINITY;
    await kernel.run(['bash', '-c', 'rm -rf /tmp/*; echo kept > /tmp/old'], { cwd: '/' });
    disk.leave(room);
    await sleep(PROOF_AGES_MS);
    return kernel.run(argv, { cwd: '/tmp' });
  };
  return {
    kernel,
    disk,
    within,
    sh: (room, script) => within(room, ['bash', '-c', script]),
    size: async (path) => (await kernel.readFile(path)).length,
  };
}

const HOSTS = [
  ['a program in its Emscripten glue', {}],
  ["an Emscripten program with emscripten: 'kernel'", { emscripten: 'kernel' }],
  ['the async host', { blocking: 'async', emscripten: 'kernel' }],
];

const ROOTS = [
  ['a root written in parts', { ranged: true }],
  ['a root written whole', { ranged: false }],
  ['a root whose access handles store the part that fits', { ranged: true, handles: true }],
];

const skipped = (options) => ({ ...TIMEOUT, skip: options.blocking === 'async' && !JSPI });

for (const [name, options] of HOSTS)
  for (const [kind, root] of ROOTS)
    test(
      `${name} gets ENOSPC from the write that does not fit, and the file has what the others stored, on ${kind}`,
      skipped(options),
      async (t) => {
        const { sh, size } = await started(t, { ...options, ...root });
        const echo = await sh(3, 'echo hello > f');
        assert.equal(echo.status, 1);
        assert.match(echo.stderr, NO_SPACE);
        assert.equal(await size('/tmp/f'), 0);

        const dd = await sh(ROOM + PART, 'dd if=/dev/zero bs=1000 count=20 > f');
        assert.match(dd.stderr, /error writing 'standard output': No space/);
        assert.match(dd.stderr, /10\+0 records out/);
        assert.equal(await size('/tmp/f'), ROOM);

        const own = await sh(ROOM + PART, 'dd if=/dev/zero of=f bs=1000 count=20');
        assert.match(own.stderr, /error writing 'f': No space/);
        assert.match(own.stderr, /10\+0 records out/);
        assert.equal(await size('/tmp/f'), ROOM);

        for (const to of ['> f', '>> f', '>> old']) {
          const loop = `for i in 1 2 3 4; do printf %04000d 0 && echo ok >&2; done ${to}`;
          const many = await sh(ROOM, loop);
          assert.match(many.stderr, NO_SPACE, to);
          assert.equal(many.stderr.match(/^ok$/gm)?.length, 2, `${to}: ${many.stderr}`);
          const stored = await size(`/tmp/${to.split(' ')[1]}`);
          assert.ok(stored >= 8000 && stored <= ROOM + 5, `${to}: ${stored}`);
        }

        const cut = await sh(ROOM, `truncate -s ${ROOM} f && ! truncate -s ${ROOM + 1} f`);
        assert.deepEqual([cut.status, NO_SPACE.test(cut.stderr)], [0, true]);
        assert.equal(await size('/tmp/f'), ROOM);

        const listed = await sh(3, 'ls -l; : *; echo more >> old');
        assert.equal(listed.status, 1);
        assert.match(listed.stderr, NO_SPACE);
        assert.equal(await size('/tmp/old'), 5);
      }
    );

for (const [name, options] of HOSTS)
  test(
    `a new file is refused with ENOSPC, not EIO, when nothing is left, on ${name}`,
    skipped(options),
    async (t) => {
      const { sh, within, kernel } = await started(t, options);
      for (const script of [
        ': > new',
        ': >> new',
        'set -C; : > new',
        'touch new',
        'dd if=/dev/null of=new',
        'cp old new',
        'tee new < old',
        'mkfifo new',
        'mkdir new',
        'mktemp ./new.XXXXXX',
      ]) {
        const r = await sh(0, script);
        assert.notEqual(r.status, 0, script);
        assert.match(r.stderr, NO_SPACE, script);
      }
      assert.equal((await within(0, ['wgrow'])).status, 100 + WASI_ENOSPC);
      if (options.blocking !== 'async')
        for (const how of ['async', 'sync'])
          assert.equal((await within(0, ['grow', how, '/tmp/js'])).stdout, 'open ENOSPC');
      await assert.rejects(kernel.writeFile('/tmp/page', ''), { code: 'ENOSPC' });
    }
  );

for (const [name, options] of [
  [HOSTS[0][0], HOSTS[0][1]],
  [HOSTS[2][0], HOSTS[2][1]],
  [ROOTS[2][0], ROOTS[2][1]],
  [`${HOSTS[2][0]} and ${ROOTS[2][0]}`, { ...HOSTS[2][1], ...ROOTS[2][1] }],
])
  test(
    `WASI, WASIX, pthread and JS programs get ENOSPC from the write that does not fit, and their sync and close lose nothing, on ${name}`,
    skipped(options),
    async (t) => {
      const { within, size } = await started(t, options, [
        'wasm-bash',
        'wasm-coreutils',
        'wasix-python',
      ]);
      const python = (room, path, ...more) =>
        within(room, ['python3', '-c', PYTHON, path, ...more]);
      for (const more of [[], ['thread']]) await python(1e9, '/tmp/warm', ...more);

      assert.equal((await within(ROOM + PART, ['wgrow'])).status, WASI_ENOSPC);
      assert.equal(await size('/tmp/wasi'), ROOM);
      const exact = `open, write ENOSPC, sync, close, ${ROOM}, ${ROOM}`;
      for (const more of [[], ['thread']]) {
        const r = await python(ROOM + PART, '/tmp/py', ...more);
        assert.equal(r.stdout, exact, r.stderr);
        assert.equal((await python(0, '/tmp/py', ...more)).stdout, 'open ENOSPC');
      }
      for (const how of options.blocking === 'async' ? [] : ['async', 'sync'])
        assert.equal((await within(ROOM + PART, ['grow', how, '/tmp/js'])).stdout, exact);
    }
  );

test(
  'a root that keeps fewer bytes than it was given, and says nothing, is a full disk for a small file too',
  TIMEOUT,
  async (t) => {
    const { sh, within, kernel, size } = await started(t, { drops: true });
    const echo = await sh(3, 'echo hello > f');
    assert.match(echo.stderr, NO_SPACE);
    assert.equal(echo.status, 1);
    const said = (await within(ROOM + 500, ['grow', 'async', '/tmp/js'])).stdout;
    assert.match(said, /^open, write ENOSPC, sync, close, 10000, /);
    assert.match((await sh(2, 'cp old new')).stderr, NO_SPACE);
    await assert.rejects(kernel.writeFile('/tmp/page', 'hello'), { code: 'ENOSPC' });
    assert.equal(await size('/tmp/old'), 5);
  }
);

for (const [name, options] of HOSTS)
  test(
    `asking for room leaves every other file alone, also one called .slicc-room, and leaves nothing behind, on ${name}`,
    skipped(options),
    async (t) => {
      const { kernel, disk } = await started(t, options);
      const sh = (script) => kernel.run(['bash', '-c', script], { cwd: '/' });
      const rooms = async () => {
        const { stdout } = await sh('ls -A /');
        return stdout.split('\n').filter((file) => file.includes('room'));
      };
      const trial = (id) => `.slicc-room-00000000-0000-4000-8000-${String(id).padStart(12, '0')}`;
      const put = async (file, bytes) => {
        const handle = await disk.root.getFileHandle(file, { create: true });
        const writable = await handle.createWritable();
        await writable.write(bytes);
        await writable.close();
      };
      await put(trial(1), '');
      await put(trial(2), new Uint8Array(4 * 1024 * 1024));
      await put(trial(3), 'data');
      const made = await sh(
        `echo mine > .slicc-room; mkdir /tmp/d; for f in .slicc-room ${trial(4)}; do echo yours > /tmp/d/$f; done`
      );
      assert.deepEqual([made.status, made.stderr], [0, '']);
      assert.deepEqual(await rooms(), ['.slicc-room', trial(3)]);

      const wrote = await sh('seq 1 300000 > /tmp/big; seq 1 300000 | tail -c 3 >> /tmp/big');
      assert.deepEqual([wrote.status, wrote.stderr], [0, '']);
      assert.equal((await sh('cat .slicc-room /tmp/d/.slicc-room')).stdout, 'mine\nyours\n');
      assert.deepEqual(await rooms(), ['.slicc-room', trial(3)]);
      assert.equal((await sh('ls -A /tmp/d')).stdout, `.slicc-room\n${trial(4)}\n`);
      const gone = await sh('rm -r /tmp/d && rm .slicc-room');
      assert.deepEqual([gone.status, gone.stderr], [0, '']);
      assert.deepEqual(await rooms(), [trial(3)]);

      const left = [...disk.names()].filter((file) => file.startsWith('.slicc-room'));
      assert.deepEqual(left, [trial(3)]);
    }
  );
