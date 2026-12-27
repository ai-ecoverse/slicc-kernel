import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import wabtInit from 'wabt';
import { createNodeKernel, serveHostfsPort } from '../../dist/node.js';
import { grantConnect, openHostfs } from '../../src/mount/hostfs.ts';
import { driverClient, memoryHost } from './hostfs-memory-host.mjs';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const TIMEOUT = { timeout: 180_000 };

const JS = `const data = new TextEncoder().encode('dat\\n');
export default async function main(ctx) {
  const [, what, path] = ctx.argv;
  const how = { write: true, create: true, mode: 0o666 };
  if (what === 'write') {
    const file = await ctx.open(path, how);
    await file.write(0, data);
    await file.close();
  }
  if (what === 'write-sync') {
    const file = ctx.sync.open(path, how);
    file.write(0, data);
    file.close();
  }
  if (what === 'chmod') await ctx.fs.chmod(path, 0o640);
  if (what === 'chmod-sync') ctx.sync.fs.chmod(path, 0o640);
}`;

const WASI_WRITER = `(module
  (import "wasi_snapshot_preview1" "path_open" (func $open
    (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 1)
  (data (i32.const 16) "wasi")
  (data (i32.const 32) "dat\\n")
  (data (i32.const 48) "\\20\\00\\00\\00\\04\\00\\00\\00")
  (func (export "_start")
    (local $failed i32)
    (local.set $failed (call $open (i32.const 3) (i32.const 0) (i32.const 16) (i32.const 4)
      (i32.const 1) (i64.const 64) (i64.const 0) (i32.const 0) (i32.const 0)))
    (if (i32.eqz (local.get $failed)) (then (local.set $failed
      (call $write (i32.load (i32.const 0)) (i32.const 48) (i32.const 1) (i32.const 8)))))
    (call $exit (local.get $failed))))`;

const PYTHON = {
  write: `import os, sys
fd = os.open(sys.argv[1], os.O_CREAT | os.O_WRONLY, 0o666)
os.write(fd, b'dat\\n')
os.close(fd)`,
  thread: `import sys, threading
def write():
    with open(sys.argv[1], 'w') as f: f.write('dat\\n')
thread = threading.Thread(target=write)
thread.start()
thread.join()`,
  chmod: `import os, sys
os.chmod(sys.argv[1], 0o640)`,
  fchmod: `import os, sys
os.fchmod(os.open(sys.argv[1], os.O_RDONLY), 0o640)`,
};

const WRITERS = {
  sh: ['bash', '-c', 'echo dat > "$0"'],
  python: ['python3', '-c', PYTHON.write],
  thread: ['python3', '-c', PYTHON.thread],
  wasi: ['wasi-writer'],
  js: ['asker', 'write'],
  'js-sync': ['asker', 'write-sync'],
};

const CHANGERS = {
  sh: ['chmod', '640'],
  'sh-symbolic': ['chmod', 'g+w,o-r'],
  python: ['python3', '-c', PYTHON.chmod],
  'python-fd': ['python3', '-c', PYTHON.fchmod],
  js: ['asker', 'chmod'],
  'js-sync': ['asker', 'chmod-sync'],
};

const HOSTS = [
  ['', {}],
  [" with emscripten: 'kernel'", { emscripten: 'kernel' }],
  [' in the async host', { blocking: 'async', emscripten: 'kernel' }],
];

const skipped = ({ blocking }) =>
  blocking === 'async' && typeof WebAssembly.Suspending !== 'function';

const routes = (named, { blocking }) =>
  Object.entries(named).filter(([name]) => blocking !== 'async' || !name.startsWith('js'));

async function install(kernel, name) {
  const base = new URL(`${name}/`, modules);
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(
      `/node_modules/@ai-ecoverse/${name}/${relative(fileURLToPath(base), file)}`,
      await readFile(file)
    );
  }
}

async function booted(t, options) {
  const host = memoryHost(serveHostfsPort, { keepsModes: true, creates: true });
  t.after(() => host.close());
  const kernel = await createNodeKernel({ ...options, hostfs: async () => host.grant() });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils', 'wasix-python']) await install(kernel, name);
  const command = async (name, slicc, file, bytes) => {
    await kernel.writeFile(`/node_modules/${name}/package.json`, JSON.stringify({ slicc }));
    await kernel.writeFile(`/node_modules/${name}/${file}`, bytes);
  };
  await command(
    'asker',
    { commands: { asker: { abi: 'js', module: 'main.mjs' } } },
    'main.mjs',
    JS
  );
  const wabt = await wabtInit();
  const wasi = wabt.parseWat('writer.wat', WASI_WRITER);
  await command(
    'wasi-writer',
    { abi: 'wasi', commands: { 'wasi-writer': { wasm: 'writer.wasm' } } },
    'writer.wasm',
    new Uint8Array(wasi.toBinary({}).buffer)
  );
  wasi.destroy();
  await kernel.writeFile('/mnt/h/.keep', '');
  await kernel.mount({ type: 'hostfs', source: 'h', target: '/mnt/h' });
  const run = async (...argv) => {
    const { status, stderr } = await kernel.run(argv, { cwd: '/mnt/h' });
    assert.deepEqual([argv, status, stderr], [argv, 0, '']);
  };
  const writeDuring = async (writer, file, change) => {
    let changed = 0;
    host.during(async ({ op }) => {
      if (op !== 'write' || changed++) return;
      await change();
    });
    await run('bash', '-c', 'umask 222; "$@"', 'bash', ...writer, file);
    host.during(() => {});
    assert.notEqual(changed, 0, file);
    assert.equal(host.text(file), 'dat\n', file);
    assert.equal(host.held(), 0, file);
    return host.mode(file);
  };
  return { host, kernel, run, writeDuring };
}

for (const users of ['enforce', 'off'])
  for (const [name, options] of HOSTS)
    test(`a chmod while a read-only file in a linked folder is written stays, with users: '${users}'${name}`, {
      ...TIMEOUT,
      skip: skipped(options),
    }, async (t) => {
      const { host, kernel, run, writeDuring } = await booted(t, { ...options, users });
      const modes = {};
      for (const [route, writer] of routes(WRITERS, options)) {
        const chmod = () => kernel.chmod(`/mnt/h/${route}`, 0o640);
        modes[`new, written by ${route}`] = await writeDuring(writer, route, chmod);
        if (route === 'sh' && users === 'off') continue;
        host.write(route, 'old!');
        host.chmod(route, 0o444);
        modes[`there, written by ${route}`] = await writeDuring(writer, route, chmod);
      }
      for (const [route, changer] of routes(CHANGERS, options)) {
        const file = `by-${route}`;
        const chmod = () => run(...changer, file);
        modes[`changed by ${route}`] = await writeDuring(WRITERS.python, file, chmod);
      }
      const want = (key) => (key.endsWith('symbolic') ? '460' : '640');
      assert.deepEqual(
        modes,
        Object.fromEntries(Object.keys(modes).map((key) => [key, want(key)]))
      );
    });

const FILE = '/file';
const WRITE = { op: 'open', path: FILE, write: true, create: false, truncate: true };

async function driver(t, options) {
  const host = memoryHost(serveHostfsPort, { keepsModes: true, ...options });
  t.after(() => host.close());
  const opened = await openHostfs(
    { type: 'hostfs', source: 'h', target: '/mnt/h' },
    grantConnect(async () => host.grant())
  );
  t.after(() => opened.dispose());
  const client = driverClient(opened.port);
  await client.hello();
  const ask = async (request) => {
    const { errno, result } = await client.ask(request);
    assert.equal(errno, undefined, `${request.op}: ${errno}`);
    return result;
  };
  const write = async () => {
    const fh = await ask({ ...WRITE, exclusive: false });
    await ask({ op: 'write', fh, offset: 0, bytes: new TextEncoder().encode('new') });
    await ask({ op: 'release', fh });
  };
  const seed = (mode) => {
    host.write('file', 'old');
    host.chmod('file', mode);
    host.calls.length = 0;
  };
  return { host, ask, write, seed, ops: () => host.calls.map(({ op }) => op) };
}

for (const [what, options, change] of [
  ['written', {}, (d) => d.write()],
  ['cut', { ranges: true }, (d) => d.ask({ op: 'setattr', path: FILE, size: 1 })],
])
  test(`a chmod wins at whichever step it comes while a read-only file in a linked folder is ${what}`, async (t) => {
    const d = await driver(t, options);
    let steps = 1;
    for (let at = 0; at < steps; at++)
      for (const mode of [0o600, 0o644, 0o440]) {
        d.seed(0o444);
        let step = 0;
        let chmod;
        d.host.during(() => {
          if (step++ === at) chmod = d.ask({ op: 'setattr', path: FILE, mode });
        });
        await change(d);
        await chmod;
        d.host.during(() => {});
        steps = Math.max(steps, step - 1);
        assert.deepEqual([at, d.host.mode('file')], [at, mode.toString(8)]);
      }
    assert.ok(steps >= 5, `${steps} steps`);
  });

test('a mode the user gives a file on the computer while it is written stays, except the very mode the kernel lent it', async (t) => {
  const { host, ask, write, seed } = await driver(t);
  for (const [mode, left] of [
    [0o600, '600'],
    [0o755, '755'],
    [0o400, '400'],
    [0o644, '444'],
  ]) {
    seed(0o444);
    host.during(({ op }) => op === 'write' && host.chmod('file', mode));
    await write();
    assert.equal(host.mode('file'), left);
  }
  seed(0o444);
  host.during(({ op }) => op === 'write' && host.write('file', 'another'));
  await write();
  assert.deepEqual([host.mode('file'), host.text('file')], ['666', 'another']);

  seed(0o444);
  let once = false;
  host.during(async ({ op }) => {
    if (op !== 'write' || once) return;
    once = true;
    host.write('file', 'two');
    host.chmod('file', 0o400);
    await write();
  });
  await write();
  assert.deepEqual([host.mode('file'), host.text('file')], ['400', 'new']);

  seed(0o444);
  const seen = [];
  host.during(async ({ op }) => {
    if (op !== 'write') return;
    const listed = await ask({ op: 'readdir', path: '/' });
    seen.push((await ask({ op: 'getattr', path: FILE })).mode, listed[0].attr.mode);
  });
  await write();
  assert.deepEqual(seen, [0o100444, 0o100444]);
  assert.deepEqual([host.mode('file'), host.text('file')], ['444', 'new']);
});

test('writing a file that needs no lent mode asks the computer nothing more', async (t) => {
  const { write, seed, ops } = await driver(t);
  seed(0o644);
  await write();
  assert.deepEqual(ops(), ['open', 'release']);
});

test('two programs that write one read-only file at once both write it, and it is read-only again after', async (t) => {
  const { host, write, seed } = await driver(t);
  seed(0o444);
  await Promise.all([write(), write(), write()]);
  assert.deepEqual([host.mode('file'), host.text('file'), host.held()], ['444', 'new', 0]);
});
