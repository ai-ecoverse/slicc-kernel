import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';
import { setTestRootChannel } from '../../dist/testing.js';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { IN_PLACE_BYTES } from '../../src/fs/write-aside.ts';
import { install } from './cut-guests.mjs';
import { webkitDisk } from './webkit-opfs.mjs';

const HIDDEN = '/.slicc-unlinked';
const TIMEOUT = { timeout: 300_000 };
const JSPI = typeof WebAssembly.Suspending === 'function';
const SMALL = 'n'.repeat(2000);
const LARGE = 'n'.repeat(IN_PLACE_BYTES + 1);
const OLD = 'o'.repeat(3000);
const text = (bytes) => new TextDecoder().decode(bytes);

function kernels(disk, { peers = false, users = false } = {}) {
  const channel = `slicc-kernel-dirs:webkit-${crypto.randomUUID()}`;
  const meta = new MemoryMeta();
  return async (options) => {
    const tab = disk.tab(options);
    const fs = new OpfsFs(tab.root, meta, channel, {
      ranged: true,
      aside: true,
      holdFiles: true,
      locks: tab.locks,
    });
    if (users) fs.trackOwners();
    if (peers) await fs.peers().joined();
    return { fs, tab };
  };
}

test('every kind of write on the root leaves nothing behind, and no stream is opened', async () => {
  const disk = webkitDisk();
  const { fs, tab } = await kernels(disk)();
  await fs.mkdir('/d');
  await fs.writeFile('/d/f', SMALL);
  await fs.writeFile('/d/f', LARGE);
  await fs.writeFile('/d/f', 'short');
  await fs.copyFile('/d/f', '/d/copy', {});
  await fs.copyFile('/d/f', '/d/new', { exclusive: true });
  await fs.writeFile('/d/large', LARGE);
  await fs.copyFile('/d/large', '/d/copy', {});
  await fs.pwrite('/d/f', 5, new TextEncoder().encode(' and more'));
  await fs.append('/d/f', new TextEncoder().encode('.'), { alone: true });
  await fs.truncate('/d/f', 9);
  await fs.rename('/d/f', '/d/new');
  await fs.rm('/d/large');
  assert.equal(text(await fs.readFileBuffer('/d/new')), 'short and');
  assert.equal(text(await fs.readFileBuffer('/d/copy')), LARGE);
  assert.deepEqual(disk.names('/d'), ['/d/copy', '/d/new'].sort());
  assert.deepEqual(disk.names(HIDDEN), []);
  assert.deepEqual(disk.streams(), []);
  assert.equal(await fs.holdWrite('/d/new'), undefined);
  assert.ok(tab.state.names.includes('move'));
});

test('an overwritten file keeps its number, owner and mode', async () => {
  const disk = webkitDisk();
  const { fs } = await kernels(disk, { users: true })();
  await fs.writeFile('/f', OLD, { uid: 1000, gid: 1000, mode: 0o640 });
  const was = await fs.stat('/f');
  await fs.writeFile('/f', LARGE, { uid: 0, gid: 0, mode: 0o666 });
  const now = await fs.stat('/f');
  for (const field of ['ino', 'uid', 'gid', 'mode']) assert.equal(now[field], was[field], field);
  assert.equal(now.size, LARGE.length);
  assert.ok(now.mtime > was.mtime);
  assert.equal((await fs.stat(HIDDEN)).mode & 0o777, 0o700);
});

const PEERS = {
  removes: [(fs) => fs.rm('/d/f'), [undefined]],
  'renames it away': [(fs) => fs.rename('/d/f', '/d/g'), [undefined], '/d/g'],
  'renames another onto it': [(fs) => fs.rename('/d/x', '/d/f'), ['theirs', 'NEW']],
  'writes it whole': [(fs) => fs.writeFile('/d/f', 'peer'), ['peer', 'NEW']],
  'appends to it': [(fs) => fs.append('/d/f', new TextEncoder().encode('+')), ['NEW', 'NEW+']],
  'writes over its start': [
    (fs) => fs.pwrite('/d/f', 0, new TextEncoder().encode('+'), false, { create: false }),
    ['NEW', '+EW'],
  ],
  'reads it': [async (fs) => text(await fs.readFileBuffer('/d/f')), ['NEW']],
};
const WRITES = {
  'a small write over a file': [OLD, SMALL],
  'a large write over a file': [OLD, LARGE],
  'a write into an empty file': ['', SMALL],
};

for (const [write, [old, content]] of Object.entries(WRITES))
  for (const [does, [act, wanted, aside]] of Object.entries(PEERS))
    test(`${write} while another tab ${does}, at every step (#3093)`, async () => {
      for (let at = 1; ; at++) {
        const disk = webkitDisk();
        const start = kernels(disk, { peers: true });
        const other = await start();
        await other.fs.mkdir('/d');
        await other.fs.writeFile('/d/x', 'theirs');
        await other.fs.writeFile('/d/f', old);
        let peer;
        let armed = false;
        let steps = 0;
        let made = false;
        const { fs } = await start({
          before: async (name, path) => {
            if (!armed) return;
            made ||= name === 'make' && path === '/d/f';
            if (++steps !== at) return;
            peer = Promise.resolve(act(other.fs)).catch((err) => err);
            await new Promise((resolve) => setTimeout(resolve, 2));
          },
        });
        await other.fs.peers().joined();
        armed = true;
        const wrote = await fs.writeFile('/d/f', content).catch((err) => err);
        armed = false;
        if (!peer) {
          assert.equal(disk.text('/d/f'), content);
          assert.ok(at > 3);
          return;
        }
        const said = await peer;
        const step = `step ${at}: ${wrote?.message}, ${said?.message}`;
        if (wrote) assert.equal(wrote.code, 'ENOENT', wrote.stack);
        if (said instanceof Error) assert.fail(said.stack);
        const found = disk.text('/d/f');
        const all = wanted.map((one) =>
          one?.replace('NEW', content).replace('+EW', `+${content.slice(1)}`)
        );
        if (does === 'reads it') {
          assert.ok([old, content].includes(said), `${step}: read ${said.length} bytes`);
          assert.equal(found, content);
        } else if (made) assert.equal(found, content, step);
        else assert.ok(all.includes(found), `${step}: ${found?.length} ${found?.slice(0, 9)}`);
        if (aside) assert.ok([old, content].includes(disk.text(aside)), step);
        assert.deepEqual(disk.names(HIDDEN), [], step);
      }
    });

const REPLACED = {
  'a whole write': (fs) => fs.writeFile('/f', LARGE),
  'a rename': (fs) => fs.rename('/x', '/f'),
};
for (const [what, act] of Object.entries(REPLACED))
  for (const same of [true, false])
    test(`${what} in ${same ? 'the same' : 'another'} tab waits for a read that has begun`, async () => {
      const disk = webkitDisk();
      const start = kernels(disk, { peers: true });
      const other = await start();
      await other.fs.writeFile('/f', OLD);
      await other.fs.writeFile('/x', LARGE);
      let acting;
      let armed = false;
      const { fs } = await start({
        before: async (name) => {
          if (!armed || name !== 'bytes') return;
          armed = false;
          acting = act(same ? fs : other.fs);
          await new Promise((resolve) => setTimeout(resolve, 20));
        },
      });
      await other.fs.peers().joined();
      armed = true;
      assert.equal(text(await fs.readFileBuffer('/f')), OLD);
      await acting;
      assert.equal(text(await fs.readFileBuffer('/f')), LARGE);
    });

test('a copy whose source is replaced meanwhile fails and leaves no copy', async () => {
  const disk = webkitDisk();
  const start = kernels(disk);
  let armed = false;
  const { fs } = await start({
    before: async (name, path) => {
      if (!armed || name !== 'make' || path !== '/copy') return;
      armed = false;
      await fs.writeFile('/f', LARGE);
    },
  });
  await fs.writeFile('/f', OLD);
  armed = true;
  await assert.rejects(fs.copyFile('/f', '/copy', {}), { code: 'EIO' });
  assert.deepEqual(disk.names(), ['/f']);
});

test('a folder whose files have to be copied by a rename is there whole, and no stream is opened', async () => {
  const disk = webkitDisk();
  const { fs } = await kernels(disk)({
    before: async (name, path) => {
      if (name === 'move' && `${path}/`.startsWith('/old/'))
        throw new DOMException('refused', 'InvalidStateError');
    },
  });
  await fs.mkdir('/old');
  await fs.mkdir('/new');
  await fs.writeFile('/old/small', SMALL);
  await fs.writeFile('/old/large', LARGE);
  await fs.rename('/old', '/new');
  assert.equal(disk.text('/new/small'), SMALL);
  assert.equal(disk.text('/new/large'), LARGE);
  assert.deepEqual(disk.names('/old'), []);
  assert.deepEqual(disk.names(HIDDEN), []);
  assert.deepEqual(disk.streams(), []);
});

test('a root that no other tab can share takes the same turns', async () => {
  const disk = webkitDisk();
  const { root } = disk.tab();
  const fs = new OpfsFs(root, new MemoryMeta(), undefined, { ranged: true, aside: true });
  await fs.writeFile('/f', OLD);
  await Promise.all([
    fs.writeFile('/f', LARGE),
    fs.pwrite('/f', 0, new TextEncoder().encode('+')),
    fs.rename('/f', '/g'),
  ]);
  assert.ok([LARGE, `+${LARGE.slice(1)}`].includes(disk.text('/g')));
  assert.deepEqual(disk.names(), ['/g']);
});

test('a pwrite, an append and a truncate do not make a removed file again', async () => {
  const bytes = new TextEncoder().encode('back');
  for (const act of [
    (fs) => fs.pwrite('/f', 0, bytes),
    (fs) => fs.append('/f', bytes),
    (fs) => fs.truncate('/f', 2),
  ]) {
    const disk = webkitDisk();
    const start = kernels(disk, { peers: true });
    const other = await start();
    const { fs } = await start();
    await fs.writeFile('/f', 'old');
    await fs.pwrite('/f', 0, bytes);
    const page = disk.tab();
    await page.root.removeEntry('f');
    await assert.rejects(act(fs), { code: 'ENOENT' });
    assert.equal(disk.text('/f'), undefined);
    assert.ok(other);
  }
});

test('the next start removes what an ended tab left, and never what a living one is writing', async () => {
  const disk = webkitDisk(navigator.locks);
  const start = kernels(disk);
  const { fs } = await start();
  await fs.writeFile('/f', OLD);
  const reached = Promise.withResolvers();
  const go = Promise.withResolvers();
  let armed = false;
  const writer = await start({
    before: async (name) => {
      if (!armed || name !== 'move') return;
      reached.resolve();
      await go.promise;
    },
  });
  armed = true;
  const writing = writer.fs.writeFile('/f', LARGE);
  await reached.promise;
  const [mine] = disk.names(HIDDEN);
  const dead = await start({ dies: 1000 });
  await dead.fs.writeFile('/g', OLD);
  dead.tab.state.steps = 990;
  void dead.fs.writeFile('/g', LARGE).catch(() => {});
  while (!dead.tab.state.dead) await new Promise((resolve) => setTimeout(resolve, 1));
  assert.equal(disk.names(HIDDEN).length, 2);
  const kernel = await createKernelOn(disk);
  while (disk.names(HIDDEN).length > 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(disk.names(HIDDEN), [mine]);
  go.resolve();
  await writing;
  assert.equal(disk.text('/f'), LARGE);
  assert.equal(disk.text('/g'), OLD);
  assert.deepEqual(disk.names(HIDDEN), []);
  await kernel.terminate();
});

async function createKernelOn(disk, options = {}, tab = disk.tab()) {
  globalThis.FileSystemSyncAccessHandle = class {};
  setTestRootChannel(`slicc-kernel-dirs:webkit-${crypto.randomUUID()}`);
  try {
    return await createNodeKernel({ root: tab.root, ranged: true, ...options });
  } finally {
    setTestRootChannel(undefined);
    delete globalThis.FileSystemSyncAccessHandle;
  }
}

const running = [];
after(() => Promise.all(running.map((kernel) => kernel.terminate())));

const JS = `export default async function main(ctx) {
  const bytes = new TextEncoder().encode('from js');
  await ctx.fs.writeFile('/tmp/out', bytes);
  await ctx.fs.writeFile('/tmp/out', bytes);
  const file = await ctx.open('/tmp/out', { write: true, append: true });
  await file.write(0, bytes);
  await file.close();
  await ctx.fs.rename('/tmp/out', '/tmp/js');
  return 0;
}`;
const PYTHON = `
import os, shutil, sys, threading
def work():
    for _ in range(2):
        with open('/tmp/out', 'w') as f: f.write('from python' * 9000)
    with open('/tmp/out', 'a') as f: f.write('.')
    os.replace('/tmp/out', '/tmp/py')
    shutil.copyfile('/tmp/py', '/tmp/copy')
    os.truncate('/tmp/copy', 4)
if sys.argv[1:]:
    t = threading.Thread(target=work); t.start(); t.join()
else: work()
`;
const SHELL =
  'echo one > out; echo two > out; echo three >> out; cp out copy; cp in copy; mv copy out; rm in; cat out';
const HOSTS = [
  ['Emscripten in its glue', {}],
  ["emscripten: 'kernel'", { emscripten: 'kernel' }],
  ['the async host', { blocking: 'async', emscripten: 'kernel' }],
];

for (const [host, options] of HOSTS)
  test(`${host}: programs of every kind write without a stream`, {
    ...TIMEOUT,
    skip: options.blocking === 'async' && !JSPI && 'this Node has no JSPI',
  }, async () => {
    const disk = webkitDisk();
    const kernel = await createKernelOn(disk, options);
    running.push(kernel);
    for (const name of ['wasm-bash', 'wasm-coreutils', 'wasix-python']) await install(kernel, name);
    await kernel.writeFile(
      '/node_modules/jw/package.json',
      JSON.stringify({ name: 'jw', slicc: { commands: { jw: { abi: 'js', module: 'm.mjs' } } } })
    );
    await kernel.writeFile('/node_modules/jw/m.mjs', JS);
    await kernel.writeFile('/tmp/in', LARGE);
    const run = async (argv) => {
      const r = await kernel.run(argv, { cwd: '/tmp' });
      assert.equal(r.status, 0, `${argv[0]}: ${r.stderr}`);
      return r.stdout;
    };
    assert.equal(await run(['bash', '-c', SHELL]), LARGE);
    if (options.blocking !== 'async') {
      await run(['jw']);
      assert.equal(disk.text('/tmp/js'), 'from jsfrom js');
    }
    for (const thread of [[], ['thread']]) {
      await run(['python3', '-c', PYTHON, ...thread]);
      assert.equal(disk.text('/tmp/py'), `${'from python'.repeat(9000)}.`);
      assert.equal(disk.text('/tmp/copy'), 'from');
    }
    assert.deepEqual(disk.names(HIDDEN), []);
    assert.deepEqual(disk.streams(), []);
  });

const FILES = 300;

async function packed() {
  const dir = await mkdtemp(join(tmpdir(), 'slicc-webkit-'));
  await mkdir(join(dir, 'package'));
  await writeFile(join(dir, 'package/package.json'), '{"name":"many","version":"1.0.0"}');
  for (let i = 0; i < FILES; i++) await writeFile(join(dir, `package/f${i}.js`), `// ${i}\n`);
  execFileSync('tar', ['czf', join(dir, 'm.tgz'), '-C', dir, 'package']);
  const bytes = await readFile(join(dir, 'm.tgz'));
  await rm(dir, { recursive: true, force: true });
  return bytes;
}

test(
  'pnpm installs a package without a stream, and does not move each file into place',
  TIMEOUT,
  async () => {
    const disk = webkitDisk();
    const tab = disk.tab();
    const kernel = await createKernelOn(disk, {}, tab);
    running.push(kernel);
    for (const name of ['wasm-bash', 'wasm-coreutils', 'wasm-tls-engine', 'wasi-pnpm'])
      await install(kernel, name);
    await kernel.writeFile('/srv/m.tgz', await packed());
    tab.state.names.length = 0;
    const add =
      'mkdir -p /home/a && cd /home/a && echo {} > package.json && pnpm add file:/srv/m.tgz';
    const r = await kernel.run(['bash', '-c', add], { cwd: '/' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const count = (step) => tab.state.names.filter((name) => name === step).length;
    const found = await kernel.run(['bash', '-c', 'cat node_modules/many/f*.js | wc -l'], {
      cwd: '/home/a',
    });
    assert.equal(found.stdout.trim(), String(FILES));
    assert.deepEqual(disk.names(HIDDEN), []);
    assert.deepEqual(disk.streams(), []);
    const steps = { makes: count('make'), writes: count('write'), moves: count('move') };
    assert.ok(steps.moves < FILES / 3, JSON.stringify(steps));
  }
);
