import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import wabtInit from 'wabt';
import { inProcessMount } from '../../dist/driver.js';
import { createNodeKernel, serveHostfsPort } from '../../dist/node.js';
import { grantConnect, openHostfs } from '../../src/mount/hostfs.ts';
import { tmpfs } from '../../src/mount/tmpfs.ts';
import { driverClient, memoryHost } from './hostfs-memory-host.mjs';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const TIMEOUT = { timeout: 180_000 };

const JS = `export default async function main(ctx) {
  for (const [name, fs] of [['js', ctx.fs], ['js-sync', ctx.sync.fs]]) {
    await fs.mkdir(name + '-777', { recursive: false });
    await fs.mkdir(name + '-700', { recursive: false, mode: 0o700 });
    await fs.mkdir(name + '-p-777/in-777/leaf-750', { recursive: true, mode: 0o750 });
  }
}`;

const WASI = `(module
  (import "wasi_snapshot_preview1" "path_create_directory" (func $mkdir (param i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 1)
  (data (i32.const 0) "wasi-777")
  (func (export "_start") (call $exit (call $mkdir (i32.const 3) (i32.const 0) (i32.const 8)))))`;

const PYTHON = `import os, threading
os.mkdir('py-777')
os.mkdir('py-700', 0o700)
os.makedirs('py-p-777/in-777/leaf-750', 0o750)
thread = threading.Thread(target=lambda: os.mkdir('py-thread-770', 0o770))
thread.start()
thread.join()`;

const SHELL = `set -e; umask $1; mkdir sh-777; mkdir -p sh-p-777/in-777/leaf-777
mkdir -m 711 sh-exact-711; mkdir -p -m 700 sh-m-777/in-777/leaf-exact-700
wasi-mkdir; python3 -c "$2"`;

const HOSTS = [
  ['', {}],
  [" with emscripten: 'kernel'", { emscripten: 'kernel' }],
  [' in the async host', { blocking: 'async', emscripten: 'kernel' }],
];

const COMPUTERS = {
  'takes the mode': { folders: { takes: true, umask: 0o022 } },
  'takes the mode and says so': { folders: { takes: true, reports: true, umask: 0o022 } },
  'ignores the mode': { folders: { umask: 0o022 } },
  'ignores the mode and checks no parent': { checked: false, folders: { umask: 0o022 } },
  'refuses the mode': { folders: { refuses: true, umask: 0o022 } },
  'is open to the group, with users': { folders: { umask: 0o002 } },
  'is private, with users': { folders: { takes: true, umask: 0o077 } },
};

const skipped = ({ blocking }) =>
  blocking === 'async' && typeof WebAssembly.Suspending !== 'function';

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

async function command(kernel, name, slicc, file, bytes) {
  await kernel.writeFile(`/node_modules/${name}/package.json`, JSON.stringify({ slicc }));
  await kernel.writeFile(`/node_modules/${name}/${file}`, bytes);
}

async function booted(t, options, hosts = {}) {
  const kernel = await createNodeKernel({
    users: 'enforce',
    ...options,
    hostfs: async (source) => hosts[source].grant(),
  });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils', 'wasix-python']) await install(kernel, name);
  const js = { commands: { asker: { abi: 'js', module: 'main.mjs' } } };
  await command(kernel, 'asker', js, 'main.mjs', JS);
  const wabt = await wabtInit();
  const wasi = wabt.parseWat('mkdir.wat', WASI);
  const slicc = { abi: 'wasi', commands: { 'wasi-mkdir': { wasm: 'mkdir.wasm' } } };
  await command(
    kernel,
    'wasi-mkdir',
    slicc,
    'mkdir.wasm',
    new Uint8Array(wasi.toBinary({}).buffer)
  );
  wasi.destroy();
  const run = async (cwd, ...argv) => {
    const { status, stderr } = await kernel.run(argv, { cwd });
    assert.deepEqual([cwd, status, stderr], [cwd, 0, '']);
  };
  return { kernel, run };
}

function modesUnder(host, path) {
  return host.list(path).flatMap((name) => {
    const at = `${path}/${name}`;
    return [[at, host.mode(at)], ...modesUnder(host, at)];
  });
}

function wanted(path, umask) {
  const mode = Number.parseInt(path.slice(-3), 8);
  return (path.includes('exact') ? mode : mode & ~umask).toString(8);
}

for (const users of ['enforce', 'off'])
  for (const [name, options] of HOSTS)
    test(`a new folder in a linked folder has the mode its program asked for, less its umask, with users: '${users}'${name}`, {
      ...TIMEOUT,
      skip: skipped(options),
    }, async (t) => {
      const hosts = {};
      for (const [source, how] of Object.entries(COMPUTERS)) {
        if (users === 'off' && source.endsWith('with users')) continue;
        hosts[source] = memoryHost(serveHostfsPort, how);
        t.after(() => hosts[source].close());
      }
      const { kernel, run } = await booted(t, { ...options, users }, hosts);
      for (const [n, [source, host]] of Object.entries(hosts).entries()) {
        const target = `/mnt/h${n}`;
        await kernel.writeFile(`${target}/.keep`, '');
        host.chmod('', 0o755);
        await kernel.mount({ type: 'hostfs', source, target });
        for (const umask of ['022', '077', '002']) {
          host.make(umask);
          host.chmod(umask, 0o755);
          const at = `${target}/${umask}`;
          await run(at, 'bash', '-c', SHELL, 'bash', umask, PYTHON);
          if (options.blocking !== 'async') await run(at, 'bash', '-c', 'umask $0; asker', umask);
          const modes = modesUnder(host, umask);
          assert.equal(modes.length, options.blocking === 'async' ? 15 : 25);
          const want = modes.map(([path]) => [path, wanted(path, Number.parseInt(umask, 8))]);
          assert.deepEqual([source, modes], [source, want]);
        }
      }
    });

async function driver(t, options) {
  const host = memoryHost(serveHostfsPort, options);
  t.after(() => host.close());
  const opened = await openHostfs(
    { type: 'hostfs', source: 'h', target: '/mnt/h' },
    grantConnect(async () => host.grant())
  );
  t.after(() => opened.dispose());
  const client = driverClient(opened.port);
  await client.hello();
  return {
    host,
    async mkdir(path, how = {}) {
      host.calls.length = 0;
      const { errno } = await client.ask({ op: 'mkdir', path: `/${path}`, ...how });
      assert.equal(errno, undefined);
      return host.calls.map(({ op, mode }) =>
        mode === undefined ? op : `${op} ${mode.toString(8)}`
      );
    },
    ask: client.ask,
  };
}

test('a mkdir asks the computer only what it still has to know or set', async (t) => {
  const umask = 0o022;
  for (const [folders, first, second] of [
    [{ takes: true, reports: true }, ['mkdir 700'], ['mkdir 700']],
    [{ takes: true }, ['mkdir 700', 'stat'], ['mkdir 700', 'stat']],
    [{}, ['mkdir 700', 'stat', 'setattr 700'], ['mkdir 700', 'stat', 'setattr 700']],
    [{ reports: true }, ['mkdir 700', 'setattr 700'], ['mkdir 700', 'setattr 700']],
    [
      { refuses: true },
      ['mkdir 700', 'mkdir', 'stat', 'setattr 700'],
      ['mkdir', 'stat', 'setattr 700'],
    ],
    [{ chmods: false }, ['mkdir 700'], ['mkdir 700']],
  ]) {
    const { host, mkdir } = await driver(t, { folders: { umask, ...folders } });
    assert.deepEqual([folders, await mkdir('one', { mode: 0o700 })], [folders, first]);
    assert.deepEqual([folders, await mkdir('two', { mode: 0o700 })], [folders, second]);
    assert.deepEqual([folders, await mkdir('plain')], [folders, ['mkdir']]);
    for (const name of ['one', 'two'])
      assert.equal(host.mode(name), folders.chmods === false ? '755' : '700');
    assert.equal(host.mode('plain'), '755');
  }
});

test('a new folder keeps the set-group-ID bit it got from the folder above', async (t) => {
  const { host, mkdir } = await driver(t, { folders: { umask: 0o022 } });
  host.chmod('', 0o2775);
  assert.deepEqual(await mkdir('same', { mode: 0o755 }), ['mkdir 755', 'stat']);
  assert.deepEqual(await mkdir('other', { mode: 0o750 }), ['mkdir 750', 'stat', 'setattr 2750']);
  assert.deepEqual([host.mode('same'), host.mode('other')], ['2755', '2750']);
});

test('a computer that cannot set modes still gets new folders, and any other failure to set one is reported', async (t) => {
  const { host, ask } = await driver(t, { folders: { umask: 0o022 } });
  for (const [code, errno] of [
    ['EPERM', undefined],
    ['ENOTSUP', undefined],
    ['EIO', 'EIO'],
  ]) {
    host.during(({ op }) => {
      if (op === 'setattr') throw Object.assign(new Error(code), { code });
    });
    const reply = await ask({ op: 'mkdir', path: `/${code}`, mode: 0o700 });
    assert.deepEqual([code, reply.errno, host.mode(code)], [code, errno, '755']);
  }
  host.during(({ op }) => {
    if (op !== 'stat') return;
    host.during(() => {});
    host.remove('swapped');
    host.write('swapped', '');
  });
  const reply = await ask({ op: 'mkdir', path: '/swapped', mode: 0o700 });
  assert.deepEqual([reply.errno, host.mode('swapped')], ['ESTALE', '666']);
});

test(
  'a driver that keeps no owners is asked for the mode of a new folder and its parents, and for no owner',
  TIMEOUT,
  async (t) => {
    const { kernel, run } = await booted(t, {});
    for (const [name, options, modes] of [
      ['plain', {}, [0o700, 0o755, 0o701]],
      ['shut', { noother: '' }, [0o700, 0o755, 0o700]],
    ]) {
      const real = tmpfs();
      const asked = [];
      const handlers = {
        ...real,
        mkdir: (path, owner, id) => {
          asked.push([path, owner]);
          return real.mkdir(path, owner, id);
        },
      };
      const target = `/mnt/${name}`;
      await kernel.writeFile(`${target}/.keep`, '');
      const spec = { type: 'test', source: 'none', target, options: { ...options, uid: '7' } };
      const capabilities = { chmod: true, symlinks: true };
      await kernel.mount(inProcessMount(spec, { handlers, capabilities }));
      await run(target, 'bash', '-c', 'umask 077; mkdir a; umask 022; mkdir b; umask 076; mkdir c');
      const want = ['/a', '/b', '/c'].map((path, n) => [path, { mode: modes[n] }]);
      assert.deepEqual(asked, want);
      for (const [path, { mode }] of want) {
        const attr = await real.getattr(path);
        assert.deepEqual([path, attr.mode, attr.uid], [path, 0o40000 | mode, 7]);
      }
    }
  }
);
