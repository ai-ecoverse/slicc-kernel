import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import wabtInit from 'wabt';
import { createNodeKernel, serveHostfsPort } from '../../dist/node.js';
import { grantConnect, openHostfs } from '../../src/mount/hostfs.ts';
import { driverClient, memoryHost } from './hostfs-memory-host.mjs';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const WAITS_FOR_THE_WRITE = 2000;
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
  if (what === 'rename') await ctx.fs.rename(path, ctx.argv[3]);
  if (what === 'rename-sync') ctx.sync.fs.rename(path, ctx.argv[3]);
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

const WASI_RENAME = `(module
  (import "wasi_snapshot_preview1" "path_rename" (func $rename
    (param i32 i32 i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 1)
  (data (i32.const 0) "from/to")
  (func (export "_start") (call $exit (call $rename
    (i32.const 3) (i32.const 0) (i32.const 4) (i32.const 3) (i32.const 5) (i32.const 2)))))`;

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
  rename: `import os, sys
os.rename(sys.argv[1], sys.argv[2])`,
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

const RENAMERS = {
  sh: ['mv'],
  python: ['python3', '-c', PYTHON.rename],
  wasi: ['wasi-rename'],
  js: ['asker', 'rename'],
  'js-sync': ['asker', 'rename-sync'],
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
  for (const [name, wat] of [
    ['wasi-writer', WASI_WRITER],
    ['wasi-rename', WASI_RENAME],
  ]) {
    const wasi = wabt.parseWat(`${name}.wat`, wat);
    const slicc = { abi: 'wasi', commands: { [name]: { wasm: 'main.wasm' } } };
    await command(name, slicc, 'main.wasm', new Uint8Array(wasi.toBinary({}).buffer));
    wasi.destroy();
  }
  await kernel.writeFile('/mnt/h/.keep', '');
  await kernel.mount({ type: 'hostfs', source: 'h', target: '/mnt/h' });
  const run = async (...argv) => {
    const { status, stderr } = await kernel.run(argv, { cwd: '/mnt/h' });
    assert.deepEqual([argv, status, stderr], [argv, 0, '']);
  };
  const writeDuring = async (writer, file, change, left = file) => {
    let changed = 0;
    let changing;
    host.during(async ({ op }) => {
      if (op !== 'write' || changed++) return;
      changing = change();
      await Promise.race([changing, sleep(WAITS_FOR_THE_WRITE)]);
    });
    await run('bash', '-c', 'umask 222; "$@"', 'bash', ...writer, file);
    await changing;
    host.during(() => {});
    assert.notEqual(changed, 0, file);
    assert.equal(host.text(left), 'dat\n', left);
    assert.equal(host.held(), 0, left);
    return host.mode(left);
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

for (const users of ['enforce', 'off'])
  for (const [name, options] of HOSTS)
    for (const what of ['file', 'folder'])
      test(`a read-only file in a linked folder is read-only after ${what === 'file' ? 'it' : 'its folder'} is renamed while it is written, with users: '${users}'${name}`, {
        ...TIMEOUT,
        skip: skipped(options),
      }, async (t) => {
        const { host, run, writeDuring } = await booted(t, { ...options, users });
        const modes = {};
        const [file, left] = what === 'file' ? ['from', 'to'] : ['from/in', 'to/in'];
        const renaming = async (key, writer, renamer) => {
          if (what === 'folder') await run('mkdir', 'from');
          const rename = () =>
            run(...renamer, ...(renamer[0] === 'wasi-rename' ? [] : ['from', 'to']));
          modes[key] = await writeDuring(writer, file, rename, left);
          assert.deepEqual(host.list(''), ['to'], key);
          await run('rm', '-rf', 'to');
        };
        for (const [route, writer] of routes(WRITERS, options))
          if (route !== 'wasi') await renaming(`written by ${route}`, writer, RENAMERS.sh);
        for (const [route, renamer] of routes(RENAMERS, options))
          await renaming(`renamed by ${route}`, WRITERS.python, renamer);
        assert.deepEqual(modes, Object.fromEntries(Object.keys(modes).map((key) => [key, '444'])));
      });

const FILE = '/file';
const WRITE = { op: 'open', path: FILE, write: true, create: false, truncate: true };

async function driver(t, options) {
  const host = memoryHost(serveHostfsPort, { keepsModes: true, ...options });
  t.after(() => host.close());
  return driverOn(t, host);
}

async function driverOn(t, host) {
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
  const write = async (path = FILE) => {
    const fh = await ask({ ...WRITE, path, exclusive: false });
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
        steps = Math.max(steps, step - 2);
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

test('wherever a rename comes while a read-only file in a linked folder is written, no file is left writable', async (t) => {
  const { host, ask, write } = await driver(t);
  const files = { 'a/file': 0o444, 'b/file': 0o400 };
  const moves = [
    ['/a/file', '/a/new', { 'a/new': '444', 'b/file': '400' }],
    ['/a/file/', '/a/new', { 'a/new': '444', 'b/file': '400' }],
    ['/a', '/c', { 'c/file': '444', 'b/file': '400' }],
    ['/a/file', '/b/file', { 'b/file': '444' }],
    ['/b/file', '/a/file', { 'a/file': '400' }],
    ['/a/file', '/a/file', { 'a/file': '444', 'b/file': '400' }],
  ];
  const missed = (err) => assert.match(err.message, /ENOENT/);
  for (const [from, to, want] of moves) {
    let steps = 1;
    for (let at = 0; at < steps; at++) {
      for (const name of host.list('')) host.remove(name);
      for (const [path, mode] of Object.entries(files)) {
        host.make(path[0]);
        host.write(path, 'old');
        host.chmod(path, mode);
      }
      let step = 0;
      let moved;
      host.during(() => {
        if (step++ === at) moved = ask({ op: 'rename', from, to });
      });
      await Promise.all([write('/a/file').catch(missed), write('/b/file').catch(missed)]);
      await moved;
      host.during(() => {});
      steps = Math.max(steps, step - 2);
      const left = Object.keys(want).map((path) => [path, host.mode(path)]);
      assert.deepEqual([from, to, at, Object.fromEntries(left)], [from, to, at, want]);
      assert.equal(host.held(), 0);
    }
    assert.ok(steps >= 10, `${steps} steps`);
  }
});

test('a chmod of the new name wins too, whether it comes before or while the write ends', async (t) => {
  const { host, ask, seed } = await driver(t);
  for (const late of [false, true]) {
    seed(0o444);
    const fh = await ask({ ...WRITE, exclusive: false });
    const renamed = ask({ op: 'rename', from: FILE, to: '/moved' });
    if (!late) await renamed;
    const ended = late && ask({ op: 'release', fh });
    await ask({ op: 'setattr', path: '/moved', mode: 0o644 });
    await (ended || ask({ op: 'release', fh }));
    assert.equal(host.mode('moved'), '644');
  }
});

test('a rename in a linked folder asks the computer nothing more', async (t) => {
  const { ask, seed, ops } = await driver(t);
  seed(0o444);
  await ask({ op: 'rename', from: FILE, to: '/moved' });
  assert.deepEqual(ops(), ['rename']);
});

for (const step of ['stat', 'setattr'])
  test(`a write is not refused because another tab puts the mode of the read-only file back, after its own ${step}`, async (t) => {
    const host = memoryHost(serveHostfsPort, { keepsModes: true });
    t.after(() => host.close());
    const tab = await driverOn(t, host);
    const other = await driverOn(t, host);
    host.write('file', 'old');
    host.chmod('file', 0o444);
    const [asked, lent, opening, over] = Array.from({ length: 4 }, () => Promise.withResolvers());
    let opens = 0;
    host.during(async ({ op, connection }) => {
      if (connection !== 1) return;
      if (op === step) {
        asked.resolve();
        await lent.promise;
      }
      if (op === 'open' && ++opens === 2) {
        opening.resolve();
        await over.promise;
      }
    });
    const written = other.write();
    await asked.promise;
    const fh = await tab.ask({ ...WRITE, exclusive: false });
    lent.resolve();
    await opening.promise;
    await tab.ask({ op: 'release', fh });
    over.resolve();
    await written;
    assert.deepEqual([host.text('file'), host.mode('file'), host.held()], ['new', '444', 0]);
  });

test('a write the computer keeps refusing ends with its own error, and leaves the mode', async (t) => {
  const { host, write, seed, ops } = await driver(t);
  for (const [mode, rounds] of [
    [0o444, ['stat', 'setattr', 'open', 'setattr']],
    [0o644, ['stat', 'open']],
  ]) {
    seed(mode);
    host.during(({ op }) => {
      if (op === 'open') throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    });
    await assert.rejects(write(), /EPERM/);
    assert.deepEqual(ops(), ['open', ...rounds, ...rounds, ...rounds]);
    assert.equal(host.mode('file'), mode.toString(8));
  }
  seed(0o444);
  host.during(({ op }) => {
    if (op === 'setattr') throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
  });
  await assert.rejects(write(), /EPERM/);
  assert.deepEqual(ops(), ['open', 'stat', 'setattr', 'setattr']);
});

test('stat never shows the lent permission, at any step of a write or a rename, so chmod g+w does not keep it', async (t) => {
  const { host, ask, seed } = await driver(t);
  let at = 0;
  for (let reached = true; reached; at++) {
    host.during(() => {});
    if (host.list('').includes('moved')) host.remove('moved');
    seed(0o444);
    let step = 0;
    let changed;
    let looking = false;
    reached = false;
    host.during(async () => {
      if (looking || step++ !== at) return;
      looking = true;
      reached = true;
      const [name] = host.list('');
      const { mode } = await ask({ op: 'getattr', path: `/${name}` });
      const [listed] = await ask({ op: 'readdir', path: '/' });
      assert.deepEqual([at, mode, listed.attr.mode], [at, 0o100444, 0o100444]);
      changed = ask({ op: 'setattr', path: `/${name}`, mode: (mode | 0o020) & 0o777 }).then(
        () => '464',
        () => '444'
      );
      looking = false;
    });
    const fh = await ask({ ...WRITE, exclusive: false });
    await ask({ op: 'rename', from: FILE, to: '/moved' });
    await ask({ op: 'release', fh });
    const want = await changed;
    host.during(() => {});
    if (want) assert.deepEqual([at, host.mode('moved')], [at, want]);
  }
  assert.ok(at >= 15, `${at} steps`);
});

test('a computer without inode numbers also gets the mode back, and stat shows it meanwhile', async (t) => {
  const { host, ask, seed } = await driver(t, { inodes: false });
  seed(0o444);
  host.write('other', 'other');
  host.chmod('other', 0o644);
  const fh = await ask({ ...WRITE, exclusive: false });
  const modes = await Promise.all(
    [FILE, '/other'].map(async (path) => (await ask({ op: 'getattr', path })).mode & 0o777)
  );
  assert.deepEqual([modes, host.mode('file')], [[0o444, 0o644], '644']);
  await ask({ op: 'release', fh });
  assert.deepEqual([host.mode('file'), host.mode('other')], ['444', '644']);
});
