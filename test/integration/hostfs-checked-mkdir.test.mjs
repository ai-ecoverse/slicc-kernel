import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import wabtInit from 'wabt';
import { createNodeKernel, serveHostfsPort } from '../../dist/node.js';
import { grantConnect, openHostfs } from '../../src/mount/hostfs.ts';
import { DRIVER_PROTOCOL } from '../../src/mount/protocol.ts';
import { memoryHost } from './hostfs-memory-host.mjs';

const coreutils = new URL('../../node_modules/@ai-ecoverse/wasm-coreutils/', import.meta.url);

const JS = `export default async function main(ctx) {
  try {
    await (ctx.argv[1] === 'sync' ? ctx.sync.fs : ctx.fs).mkdir(ctx.argv[2], { recursive: false });
    await ctx.write(1, 'ok');
  } catch (err) {
    await ctx.write(1, err.code);
  }
}`;

const WAT = (extra) => `(module
  ${extra}
  (import "wasi_snapshot_preview1" "args_sizes_get" (func $sizes (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "args_get" (func $args (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "path_create_directory" (func $mkdir (param i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 1)
  (func (export "_start")
    (local $name i32) (local $length i32)
    (drop (call $sizes (i32.const 0) (i32.const 4)))
    (drop (call $args (i32.const 16) (i32.const 256)))
    (local.set $name (i32.load (i32.const 20)))
    (block $done
      (loop $scan
        (br_if $done (i32.eqz (i32.load8_u (i32.add (local.get $name) (local.get $length)))))
        (local.set $length (i32.add (local.get $length) (i32.const 1)))
        (br $scan)))
    (call $exit (call $mkdir (i32.const 3) (local.get $name) (local.get $length)))))`;

const WASI_CODES = { 0: 'ok', 2: 'EACCES', 20: 'EEXIST', 58: 'ENOTSUP', 72: 'ESTALE' };

const SAID = [
  ['Stale file handle', 'ESTALE'],
  ['Permission denied', 'EACCES'],
  ['File exists', 'EEXIST'],
  ['not supported', 'ENOTSUP'],
];

const probes = new Map();

async function wasiProbe(extra) {
  if (!probes.has(extra)) {
    const wabt = await wabtInit();
    const mod = wabt.parseWat('mkdir-probe.wat', WAT(extra));
    probes.set(extra, new Uint8Array(mod.toBinary({}).buffer));
    mod.destroy();
  }
  return probes.get(extra);
}

const WASIX_IMPORT = '(import "wasix_32v1" "proc_id" (func $pid (param i32) (result i32)))';

async function setup(t, options, hosts) {
  const kernel = await createNodeKernel({
    ...options,
    hostfs: async (source) => hosts[source](),
  });
  t.after(() => kernel.terminate());
  const entries = await readdir(coreutils, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(
      `/node_modules/@ai-ecoverse/wasm-coreutils/${relative(fileURLToPath(coreutils), file)}`,
      await readFile(file)
    );
  }
  await kernel.writeFile(
    '/node_modules/mkdir-js/package.json',
    JSON.stringify({ slicc: { commands: { 'mkdir-js': { abi: 'js', module: 'main.mjs' } } } })
  );
  await kernel.writeFile('/node_modules/mkdir-js/main.mjs', JS);
  for (const [name, extra] of [
    ['mkdir-wasi', ''],
    ['mkdir-wasix', WASIX_IMPORT],
  ]) {
    await kernel.writeFile(
      `/node_modules/${name}/package.json`,
      JSON.stringify({ slicc: { abi: 'wasi', commands: { [name]: { wasm: 'probe.wasm' } } } })
    );
    await kernel.writeFile(`/node_modules/${name}/probe.wasm`, await wasiProbe(extra));
  }
  if (options.users) await kernel.users.add({ name: 'bob' });
  const user = options.users ? { user: 'bob' } : {};
  const wasiMkdir = async (command, path) => {
    const at = path.lastIndexOf('/');
    const r = await kernel.run([command, path.slice(at + 1)], { cwd: path.slice(0, at), ...user });
    return WASI_CODES[r.status] ?? `status ${r.status}: ${r.stderr}`;
  };
  const mkdir = {
    async js(path) {
      const r = await kernel.run(['mkdir-js', 'async', path], { cwd: '/', ...user });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout;
    },
    async 'sync-js'(path) {
      const r = await kernel.run(['mkdir-js', 'sync', path], { cwd: '/', ...user });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout;
    },
    wasi: (path) => wasiMkdir('mkdir-wasi', path),
    wasix: (path) => wasiMkdir('mkdir-wasix', path),
    async coreutils(path) {
      const r = await kernel.run(['mkdir', path], { cwd: '/', ...user });
      if (r.status === 0) return 'ok';
      return SAID.find(([text]) => r.stderr.includes(text))?.[1] ?? r.stderr;
    },
  };
  return { kernel, mkdir };
}

async function mounted(t, options, hosts) {
  const ready = await setup(t, options, hosts);
  for (const [source, target] of [
    ['project', '/mnt/h'],
    ['legacy', '/mnt/l'],
  ]) {
    if (!hosts[source]) continue;
    await ready.kernel.writeFile(`${target}/.keep`, '');
    await ready.kernel.mount({ type: 'hostfs', source, target });
  }
  return ready;
}

const mkdirs = (host, path) => host.calls.filter((c) => c.op === 'mkdir' && c.path === path);

const RUNTIMES = [
  ['with its glue, JS, WASI and WASIX', {}, ['js', 'sync-js', 'wasi', 'wasix', 'coreutils']],
  ["with emscripten: 'kernel'", { emscripten: 'kernel' }, ['coreutils']],
  [
    'on the async (JSPI) host',
    { emscripten: 'kernel', blocking: 'async' },
    ['wasi', 'wasix', 'coreutils'],
  ],
];

for (const users of ['enforce', 'report'])
  for (const [name, options, routes] of RUNTIMES)
    test(`a hostfs grant with checkedMkdir creates under the checked parent and refuses a replaced one, ${name}, users ${users} (#2300)`, async (t) => {
      const host = memoryHost(serveHostfsPort);
      const legacy = memoryHost(serveHostfsPort, { checked: false });
      t.after(() => host.close());
      t.after(() => legacy.close());
      host.make('shared');
      legacy.make('shared');
      const { kernel, mkdir } = await mounted(
        t,
        { ...options, users },
        { project: () => host.grant(), legacy: () => legacy.grant() }
      );
      const mount = (await kernel.mounts()).find((m) => m.target === '/mnt/h');
      assert.equal(mount.state, 'ok');
      for (const route of routes) {
        host.make(`shared/${route}`);
        const parent = host.keyOf(`shared/${route}`);
        assert.equal(await mkdir[route](`/mnt/h/shared/${route}/made`), 'ok', route);
        assert.deepEqual(
          mkdirs(host, `shared/${route}/made`).map((c) => c.parent),
          [parent],
          route
        );
        host.before(`shared/${route}/late`, () => host.replace(`shared/${route}`));
        assert.equal(await mkdir[route](`/mnt/h/shared/${route}/late`), 'ESTALE', route);
        assert.deepEqual(
          mkdirs(host, `shared/${route}/late`).map((c) => c.parent),
          [parent],
          route
        );
        assert.deepEqual(host.list(`shared/${route}`), [], route);
        assert.deepEqual(host.list(`shared/${route}-old`), ['made'], route);
        const nested = `/mnt/l/shared/${route}`;
        assert.equal(await mkdir[route](nested), users === 'enforce' ? 'EACCES' : 'ok', route);
        assert.equal(await mkdir[route](`/mnt/l/${route}`), 'ok', route);
        assert.deepEqual(
          legacy.calls.filter(
            (c) => c.op === 'mkdir' && [`shared/${route}`, route].includes(c.path)
          ),
          [
            ...(users === 'enforce'
              ? []
              : [{ connection: 0, op: 'mkdir', path: `shared/${route}` }]),
            { connection: 0, op: 'mkdir', path: route },
          ],
          route
        );
      }
    });

test('without users, a checked hostfs grant still gets the parent identity with every mkdir (#2300)', async (t) => {
  const host = memoryHost(serveHostfsPort);
  t.after(() => host.close());
  host.make('p');
  const { mkdir } = await mounted(t, {}, { project: () => host.grant() });
  for (const route of ['js', 'wasi', 'coreutils'])
    assert.equal(await mkdir[route](`/mnt/h/p/${route}`), 'ok', route);
  assert.deepEqual(
    host.calls.filter((c) => c.op === 'mkdir'),
    ['js', 'wasi', 'coreutils'].map((route) => ({
      connection: 0,
      op: 'mkdir',
      path: `p/${route}`,
      parent: host.keyOf('p'),
    }))
  );
});

async function settle(kernel, states) {
  const seen = [];
  for (const deadline = Date.now() + 20_000; Date.now() < deadline; ) {
    const { state } = (await kernel.mounts()).find((m) => m.target === '/mnt/h');
    if (seen.at(-1) !== state) seen.push(state);
    if (states.every((s, i) => seen[seen.length - states.length + i] === s)) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`the mount went ${seen.join(' → ')}`);
}

test('after a regrant, a checked hostfs mkdir goes to the new folder with its own parent identity (#2300)', async (t) => {
  const first = memoryHost(serveHostfsPort);
  const second = memoryHost(serveHostfsPort);
  t.after(() => first.close());
  t.after(() => second.close());
  first.make('p');
  second.make('p');
  assert.equal(first.keyOf('p'), second.keyOf('p'));
  const grants = [
    () => first.grant(),
    async () => {
      throw Object.assign(new Error('the host is restarting'), { code: 'ENOTCONN' });
    },
  ];
  const { kernel, mkdir } = await mounted(
    t,
    { users: 'enforce' },
    { project: () => (grants.shift() ?? (() => second.grant()))() }
  );
  assert.equal(await mkdir.coreutils('/mnt/h/p/before'), 'ok');
  const asked = first.calls.length;
  first.connection(0).drop();
  await settle(kernel, ['nomedium', 'ok']);
  assert.equal(await mkdir.coreutils('/mnt/h/p/after'), 'ok');
  assert.equal(await mkdir.js('/mnt/h/p/also'), 'ok');
  assert.equal(first.calls.length, asked);
  assert.deepEqual(first.list('p'), ['before']);
  assert.deepEqual(second.list('p'), ['after', 'also']);
  assert.deepEqual(
    second.calls.filter((c) => c.op === 'mkdir'),
    ['after', 'also'].map((name) => ({
      connection: 0,
      op: 'mkdir',
      path: `p/${name}`,
      parent: second.keyOf('p'),
    }))
  );
  second.before('p/late', () => second.replace('p'));
  assert.equal(await mkdir.wasi('/mnt/h/p/late'), 'ESTALE');
  assert.deepEqual(second.list('p'), []);
  assert.deepEqual(second.list('p-old'), ['after', 'also']);
});

test('a hostfs mount that came up without a grant keeps the legacy checks after a checked host arrives (#2300)', async (t) => {
  const host = memoryHost(serveHostfsPort);
  t.after(() => host.close());
  host.make('shared');
  let down = true;
  const { kernel, mkdir } = await mounted(
    t,
    { users: 'enforce' },
    {
      project: async () => {
        if (down) throw Object.assign(new Error('the host is not there yet'), { code: 'ENOTCONN' });
        return host.grant();
      },
    }
  );
  assert.equal((await kernel.mounts()).find((m) => m.target === '/mnt/h').state, 'nomedium');
  down = false;
  await settle(kernel, ['ok']);
  assert.equal(await mkdir.coreutils('/mnt/h/shared/nested'), 'EACCES');
  assert.equal(await mkdir.wasi('/mnt/h/top'), 'ok');
  assert.deepEqual(
    host.calls.filter((c) => c.op === 'mkdir'),
    [{ connection: 0, op: 'mkdir', path: 'top' }]
  );
});

function driverClient(port) {
  const waiting = new Map();
  const invalidated = [];
  let hello;
  let next = 0;
  port.addEventListener('message', ({ data }) => {
    if (data.hello) hello(data.hello);
    else if (data.invalidate) invalidated.push(data.invalidate);
    else waiting.get(data.id)?.(data);
  });
  port.start?.();
  return {
    invalidated,
    hello: () =>
      new Promise((resolve) => {
        hello = resolve;
        port.postMessage({
          hello: { protocol: DRIVER_PROTOCOL, mount: { source: 'project', options: {} } },
        });
      }),
    ask: (request) =>
      new Promise((resolve) => {
        const id = ++next;
        waiting.set(id, (reply) => {
          waiting.delete(id);
          resolve(reply);
        });
        port.postMessage({ id, ...request });
      }),
  };
}

async function regranted(client, host) {
  const seen = client.invalidated.length;
  for (const deadline = Date.now() + 10_000; Date.now() < deadline; ) {
    const opened = host.connection(0)?.opened;
    if (opened) {
      await opened;
      for (; Date.now() < deadline; await new Promise((r) => setTimeout(r, 5)))
        if (client.invalidated.length > seen) return;
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail('the folder was never granted again');
}

test('a hostfs parent identity is refused once the folder is granted again, by a checked or a legacy host, and never reaches either (#2300)', async (t) => {
  const hosts = [
    memoryHost(serveHostfsPort),
    memoryHost(serveHostfsPort),
    memoryHost(serveHostfsPort, { checked: false }),
  ];
  for (const host of hosts) {
    t.after(() => host.close());
    host.make('p');
  }
  let granting = 0;
  const driver = await openHostfs(
    { type: 'hostfs', source: 'project', target: '/mnt/h' },
    grantConnect(async () => hosts[granting].grant()),
    { backoffMs: [10, 10] }
  );
  t.after(() => driver.dispose());
  const client = driverClient(driver.port);
  const { capabilities } = await client.hello();
  assert.equal(capabilities.checkedMkdir, true);
  const before = (await client.ask({ op: 'getattr', path: '/p' })).result.directoryKey;
  assert.equal(typeof before, 'string');
  const [listed] = (await client.ask({ op: 'readdir', path: '/' })).result;
  assert.equal(listed.attr.directoryKey, before);
  assert.equal(
    (await client.ask({ op: 'mkdir', path: '/p/one', parentId: before })).errno,
    undefined
  );
  granting = 1;
  hosts[0].connection(0).drop();
  await regranted(client, hosts[1]);
  const stale = await client.ask({ op: 'mkdir', path: '/p/stale', parentId: before });
  assert.equal(stale.errno, 'ESTALE');
  const after = (await client.ask({ op: 'getattr', path: '/p' })).result.directoryKey;
  assert.equal(typeof after, 'string');
  assert.notEqual(after, before);
  assert.equal(
    (await client.ask({ op: 'mkdir', path: '/p/two', parentId: after })).errno,
    undefined
  );
  granting = 2;
  hosts[1].connection(0).drop();
  await regranted(client, hosts[2]);
  const legacy = await client.ask({ op: 'mkdir', path: '/p/three', parentId: after });
  assert.equal(legacy.errno, 'ENOTSUP');
  assert.equal((await client.ask({ op: 'getattr', path: '/p' })).result.directoryKey, undefined);
  assert.equal((await client.ask({ op: 'mkdir', path: '/p/plain' })).errno, undefined);
  assert.deepEqual(
    hosts.map((host) => host.list('p')),
    [['one'], ['two'], ['plain']]
  );
  assert.deepEqual(
    hosts.map((host) =>
      host.calls.filter((c) => c.op === 'mkdir').map(({ path, parent }) => [path, parent])
    ),
    [[['p/one', 'd2']], [['p/two', 'd2']], [['p/plain', undefined]]]
  );
});
