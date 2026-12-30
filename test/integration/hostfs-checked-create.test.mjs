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
  const flags = { write: true, create: true, exclusive: true, mode: 0o644 };
  try {
    if (ctx.argv[1] === 'sync') ctx.sync.open(ctx.argv[2], flags).close();
    else await (await ctx.open(ctx.argv[2], flags)).close();
    await ctx.write(1, 'ok');
  } catch (err) {
    await ctx.write(1, err.code);
  }
}`;

const WAT = (extra) => `(module
  ${extra}
  (import "wasi_snapshot_preview1" "args_sizes_get" (func $sizes (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "args_get" (func $args (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "path_open" (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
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
    (call $exit (call $open (i32.const 3) (i32.const 0) (local.get $name) (local.get $length)
      (i32.const 5) (i64.const 64) (i64.const 0) (i32.const 0) (i32.const 8)))))`;

const WASI_CODES = { 0: 'ok', 2: 'EACCES', 20: 'EEXIST', 58: 'ENOTSUP', 72: 'ESTALE' };

const SAID = [
  ['Stale file handle', 'ESTALE'],
  ['Permission denied', 'EACCES'],
  ['File exists', 'EEXIST'],
  ['not supported', 'ENOTSUP'],
];

const WASIX_IMPORT = '(import "wasix_32v1" "proc_id" (func $pid (param i32) (result i32)))';

const ATTRIBUTES_KEPT_MS = 1000;

const probes = new Map();

async function wasiProbe(extra) {
  if (!probes.has(extra)) {
    const wabt = await wabtInit();
    const mod = wabt.parseWat('create-probe.wat', WAT(extra));
    probes.set(extra, new Uint8Array(mod.toBinary({}).buffer));
    mod.destroy();
  }
  return probes.get(extra);
}

async function setup(t, options, hosts) {
  const kernel = await createNodeKernel({ ...options, hostfs: async (source) => hosts[source]() });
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
    '/node_modules/create-js/package.json',
    JSON.stringify({ slicc: { commands: { 'create-js': { abi: 'js', module: 'main.mjs' } } } })
  );
  await kernel.writeFile('/node_modules/create-js/main.mjs', JS);
  for (const [name, extra] of [
    ['create-wasi', ''],
    ['create-wasix', WASIX_IMPORT],
  ]) {
    await kernel.writeFile(
      `/node_modules/${name}/package.json`,
      JSON.stringify({ slicc: { abi: 'wasi', commands: { [name]: { wasm: 'probe.wasm' } } } })
    );
    await kernel.writeFile(`/node_modules/${name}/probe.wasm`, await wasiProbe(extra));
  }
  if (options.users) await kernel.users.add({ name: 'cone' });
  const wasiCreate = async (command, path) => {
    const at = path.lastIndexOf('/');
    const r = await kernel.run([command, path.slice(at + 1)], { cwd: path.slice(0, at) });
    return WASI_CODES[r.status] ?? `status ${r.status}: ${r.stderr}`;
  };
  const create = {
    async js(path) {
      const r = await kernel.run(['create-js', 'async', path], { cwd: '/' });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout;
    },
    async 'sync-js'(path) {
      const r = await kernel.run(['create-js', 'sync', path], { cwd: '/' });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout;
    },
    wasi: (path) => wasiCreate('create-wasi', path),
    wasix: (path) => wasiCreate('create-wasix', path),
    async coreutils(path) {
      const r = await kernel.run(['touch', path], { cwd: '/' });
      if (r.status === 0) return 'ok';
      return SAID.find(([text]) => r.stderr.includes(text))?.[1] ?? r.stderr;
    },
  };
  return { kernel, create };
}

async function mounted(t, options, hosts) {
  const ready = await setup(t, options, hosts);
  for (const [source, target] of [
    ['project', '/mnt/h'],
    ['legacy', '/mnt/l'],
  ]) {
    if (!hosts[source]) continue;
    await ready.kernel.writeFile(`${target}/.keep`, '');
    await ready.kernel.mount({
      type: 'hostfs',
      source,
      target,
      options: { uid: '1000', gid: '1000' },
    });
  }
  return ready;
}

const opens = (host, path) => host.calls.filter((c) => c.op === 'open' && c.path === path);
const creates = (host, path) => opens(host, path).filter((c) => c.create);

function replacedBeforeEach(host, folder, name) {
  const keys = [];
  const swap = () => {
    keys.push(host.keyOf(folder));
    host.replace(folder);
    host.before(`${folder}/${name}`, swap);
  };
  host.before(`${folder}/${name}`, swap);
  return keys;
}

const RUNTIMES = [
  ['with its glue, JS, WASI and WASIX', {}, ['js', 'sync-js', 'wasi', 'wasix', 'coreutils']],
  ["with emscripten: 'kernel'", { emscripten: 'kernel' }, ['coreutils']],
  [
    'on the async (JSPI) host',
    { emscripten: 'kernel', blocking: 'async' },
    ['wasi', 'wasix', 'coreutils'],
  ],
];

for (const [name, options, routes] of RUNTIMES)
  test(`root creates a file below another user's hostfs mount when the grant has checkedCreate, and a legacy grant keeps refusing, ${name} (#2798)`, async (t) => {
    const host = memoryHost(serveHostfsPort, { creates: true });
    const legacy = memoryHost(serveHostfsPort);
    t.after(() => host.close());
    t.after(() => legacy.close());
    host.make('shared');
    legacy.make('shared');
    const { kernel, create } = await mounted(
      t,
      { ...options, users: 'enforce' },
      { project: () => host.grant(), legacy: () => legacy.grant() }
    );
    assert.equal((await kernel.mounts()).find((m) => m.target === '/mnt/h').state, 'ok');
    for (const route of routes) {
      host.make(`shared/${route}`);
      const parent = host.keyOf(`shared/${route}`);
      assert.equal(await create[route](`/mnt/h/shared/${route}/made`), 'ok', route);
      assert.deepEqual(
        creates(host, `shared/${route}/made`).map((c) => [c.parent, c.exclusive]),
        [[parent, true]],
        route
      );
      assert.deepEqual(host.list(`shared/${route}`), ['made'], route);
      const replaced = replacedBeforeEach(host, `shared/${route}`, 'late');
      assert.equal(await create[route](`/mnt/h/shared/${route}/late`), 'ESTALE', route);
      assert.equal(replaced[0], parent, route);
      const late = opens(host, `shared/${route}/late`);
      assert.equal(late.length, replaced.length, route);
      assert.deepEqual(
        late.filter((c, i) => !replaced.slice(0, i + 1).includes(c.parent) || !c.exclusive),
        [],
        route
      );
      assert.deepEqual(host.list(`shared/${route}`), [], route);
      assert.equal(await create[route](`/mnt/l/shared/${route}`), 'EACCES', route);
      assert.equal(await create[route](`/mnt/l/${route}`), 'ok', route);
      assert.deepEqual(opens(legacy, `shared/${route}`), [], route);
      assert.equal(
        opens(legacy, route).every((c) => c.parent === undefined),
        true,
        route
      );
    }
    assert.equal(host.held(), 0);
    assert.equal(legacy.held(), 0);
  });

for (const [name, options, routes] of RUNTIMES.filter(([, , all]) => all.includes('wasi')))
  test(`a WASI program whose folder is replaced makes its file in the new folder only after the kernel has looked at that one, ${name} (#2798)`, async (t) => {
    const host = memoryHost(serveHostfsPort, { creates: true });
    t.after(() => host.close());
    const { create } = await mounted(
      t,
      { ...options, users: 'enforce' },
      { project: () => host.grant() }
    );
    for (const route of routes.filter((r) => r.startsWith('wasi'))) {
      host.make(route);
      const old = host.keyOf(route);
      const late = `${route}/late`;
      let refused = false;
      host.before(late, () => host.replace(route));
      host.during(async ({ op, path }) => {
        if (op !== 'open' || path !== late || refused) return;
        refused = true;
        await new Promise((resolve) => setTimeout(resolve, ATTRIBUTES_KEPT_MS + 100));
      });
      assert.equal(await create[route](`/mnt/h/${late}`), 'ok', route);
      const calls = host.calls.filter((c) => c.path === route || (c.path === late && c.create));
      const looked = calls.findLastIndex((c) => c.op === 'stat');
      const asked = calls.flatMap((c, i) => (c.op === 'open' ? [[c.parent, i > looked]] : []));
      assert.deepEqual(
        asked,
        [
          [old, false],
          [host.keyOf(route), true],
        ],
        route
      );
      assert.deepEqual([host.list(route), host.list(`${route}-old`)], [['late'], []], route);
    }
  });

test("a checked hostfs create leaves a file that appeared meanwhile untouched, and the folder's owner creates as before (#2798)", async (t) => {
  const host = memoryHost(serveHostfsPort, { creates: true });
  t.after(() => host.close());
  host.make('p');
  const { kernel, create } = await mounted(
    t,
    { users: 'enforce' },
    { project: () => host.grant() }
  );
  host.before('p/raced', () => host.write('p/raced', 'keep me'));
  assert.equal(await create.js('/mnt/h/p/raced'), 'EEXIST');
  assert.equal(host.text('p/raced'), 'keep me');
  assert.equal(await create.js('/mnt/h/p/raced'), 'EEXIST');
  assert.equal(host.text('p/raced'), 'keep me');
  const r = await kernel.run(['touch', '/mnt/h/p/cone'], { cwd: '/', user: 'cone' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(host.list('p'), ['cone', 'raced']);
  assert.equal(host.held(), 0);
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

test('a hostfs checked create is advertised only on an explicit grant, refuses a foreign parent and FIFOs without reaching the host, and never retries by pathname (#2798)', async (t) => {
  const hosts = [
    memoryHost(serveHostfsPort, { creates: true }),
    memoryHost(serveHostfsPort, { creates: true }),
    memoryHost(serveHostfsPort),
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
  assert.equal(capabilities.checkedCreate, true);
  const before = (await client.ask({ op: 'getattr', path: '/p' })).result.directoryKey;
  const made = await client.ask({
    op: 'create-checked',
    path: '/p/one',
    parentId: before,
    kind: 'file',
  });
  assert.equal(made.errno, undefined);
  const fifo = await client.ask({
    op: 'create-checked',
    path: '/p/fifo',
    parentId: before,
    kind: 'fifo',
  });
  assert.equal(fifo.errno, 'EPERM');
  granting = 1;
  hosts[0].connection(0).drop();
  await regranted(client, hosts[1]);
  const foreign = await client.ask({
    op: 'create-checked',
    path: '/p/stale',
    parentId: before,
    kind: 'file',
  });
  assert.equal(foreign.errno, 'ESTALE');
  granting = 2;
  hosts[1].connection(0).drop();
  await regranted(client, hosts[2]);
  const legacy = await client.ask({
    op: 'create-checked',
    path: '/p/legacy',
    parentId: before,
    kind: 'file',
  });
  assert.equal(legacy.errno, 'ENOTSUP');
  assert.deepEqual(
    hosts.map((host) => host.list('p')),
    [['one'], [], []]
  );
  assert.deepEqual(
    hosts.map((host) =>
      host.calls.filter((c) => c.op === 'open').map(({ path, parent }) => [path, parent])
    ),
    [[['p/one', 'd2']], [], []]
  );
  assert.deepEqual(
    hosts.map((host) => host.held()),
    [0, 0, 0]
  );
});
