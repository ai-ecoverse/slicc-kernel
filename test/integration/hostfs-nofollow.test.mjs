import assert from 'node:assert/strict';
import fs from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import wabtInit from 'wabt';
import { inProcessMount } from '../../dist/driver.js';
import { attachKernel, createNodeKernel, serveHostfsPort } from '../../dist/node.js';
import { linkHost } from './hostfs-link-host.mjs';

const JSPI = typeof WebAssembly.Suspending === 'function';
const TIMEOUT = { timeout: 300_000 };
const MOUNT = '/mnt/p';
const MORE = 120;

const JS = `export default async function main(ctx) {
  const [, how, op, dir] = ctx.argv;
  const on = how === 'sync' ? ctx.sync : ctx;
  const put = async (path, flags) => {
    const file = await on.open(path, { write: true, ...flags });
    try { await file.write(0, new TextEncoder().encode('new')); } finally { await file.close(); }
  };
  const ops = {
    read: async () => ctx.write(1, new TextDecoder().decode(await on.fs.readFile(dir + '/f'))),
    write: () => on.fs.writeFile(dir + '/f', 'new'),
    'write in place': () => put(dir + '/f', {}),
    create: () => put(dir + '/made', { create: true, exclusive: true, mode: 0o444 }),
    mkdir: () => on.fs.mkdir(dir + '/made'),
    chmod: () => on.fs.chmod(dir + '/f', 0o600),
    rename: () => on.fs.rename(dir + '/f', dir + '/made'),
    remove: () => on.fs.unlink(dir + '/f'),
  };
  try { await ops[op](); } catch (err) { await ctx.write(1, String(err.code ?? err)); }
}`;

const PYTHON = {
  read: "print(open(d + '/f').read())",
  write: "open(d + '/f', 'w').write('new')",
  'write in place': "open(d + '/f', 'r+').write('new')",
  create: "open(d + '/made', 'x').write('new')",
  mkdir: "os.mkdir(d + '/made')",
  chmod: "os.chmod(d + '/f', 0o600)",
  rename: "os.rename(d + '/f', d + '/made')",
  remove: "os.remove(d + '/f')",
};

const HELD = {
  ...PYTHON,
  'chmod an open file': "f = open(d + '/f', 'r+'); os.fchmod(f.fileno(), 0o600)",
  'times of an open file': "f = open(d + '/f', 'r+'); os.utime(f.fileno(), (1, 2))",
};

const SHELL = {
  read: 'cat $d/f',
  write: 'printf new > $d/f',
  'write in place': 'printf new >> $d/f',
  create: 'set -C; printf new > $d/made',
  mkdir: 'mkdir $d/made',
  chmod: 'chmod 600 $d/f',
  rename: 'mv $d/f $d/made',
  remove: 'rm $d/f',
};

const CLIENT = {
  read: async (c, d) => new TextDecoder().decode(await c.fs.readFile(`${d}/f`)),
  write: (c, d) => c.fs.writeFile(`${d}/f`, 'new'),
  create: (c, d) => c.fs.writeFile(`${d}/made`, 'new'),
  mkdir: (c, d) => c.fs.mkdir(`${d}/made`),
  rename: (c, d) => c.fs.rename(`${d}/f`, `${d}/made`),
  remove: (c, d) => c.fs.rm(`${d}/f`),
};

const WASI = `(module
  (import "wasi_snapshot_preview1" "path_open" (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 1)
  (data (i32.const 16) "f")
  (data (i32.const 32) "new")
  (func (export "_start")
    (local $r i32)
    (local.set $r (call $open (i32.const 3) (i32.const 0) (i32.const 16) (i32.const 1) (i32.const 0) (i64.const 64) (i64.const 0) (i32.const 0) (i32.const 64)))
    (if (local.get $r) (then (call $exit (local.get $r))))
    (i32.store (i32.const 72) (i32.const 32))
    (i32.store (i32.const 76) (i32.const 3))
    (call $exit (call $write (i32.load (i32.const 64)) (i32.const 72) (i32.const 1) (i32.const 80)))))`;

const said = ({ stdout, stderr }) => stdout + stderr;
const program = (ops, argv) =>
  Object.fromEntries(
    Object.keys(ops).map((op) => [op, async (c, d) => said(await c.run(argv(op, d), { cwd: '/' }))])
  );
const js = (how) => program({ ...PYTHON }, (op, d) => ['link-js', how, op, d]);
const shell = program(SHELL, (op, d) => ['bash', '-c', `d=${d}; ${SHELL[op]}`]);
const many = (op, dirs) => `import os, sys
for d in ${JSON.stringify(dirs)}:
    try:
        ${HELD[op]}
    except OSError as e:
        print(e)
    print(end='\\0', flush=True)`;
const python = Object.fromEntries(
  Object.keys(HELD).map((op) => {
    const all = async (c, dirs) => {
      const { stdout, stderr } = await c.run(['python3', '-c', many(op, dirs)], { cwd: '/' });
      const each = stdout.split('\0').slice(0, -1);
      assert.equal(each.length, dirs.length, stderr);
      return each;
    };
    return [op, Object.assign(async (c, d) => (await all(c, [d]))[0], { all })];
  })
);
const wasi = { 'write in place': async (c, d) => said(await c.run(['link-wasi'], { cwd: d })) };

const ROUTES = [
  ['a client', CLIENT, {}],
  ['a JS program', js('async'), {}],
  ['a JS program on a host that writes whole files', js('async'), { ranges: false }],
  ['a JS program through ctx.sync', js('sync'), {}],
  ['a WASI program', wasi, {}],
  ['a WASIX program', python, { packages: ['wasix-python'] }],
  ['an Emscripten program with the glue', shell, {}],
  ['an Emscripten program run by the kernel', shell, { options: { emscripten: 'kernel' } }],
  [
    'an Emscripten program on the async (JSPI) host',
    shell,
    { options: { emscripten: 'kernel', blocking: 'async' } },
  ],
  [
    'a WASIX program on the async (JSPI) host',
    python,
    { packages: ['wasix-python'], options: { emscripten: 'kernel', blocking: 'async' } },
  ],
];

async function install(kernel, name) {
  const base = fileURLToPath(new URL(`../../node_modules/@ai-ecoverse/${name}/`, import.meta.url));
  for (const e of await readdir(base, { recursive: true, withFileTypes: true })) {
    const path = join(e.parentPath, e.name);
    const file = relative(base, path);
    if (!e.isFile() || /^lib\/libpython[^/]*\.a$/.test(file)) continue;
    await kernel.writeFile(`/node_modules/@ai-ecoverse/${name}/${file}`, await readFile(path));
  }
}

async function command(kernel, name, described, file, bytes) {
  const manifest = { name, slicc: { commands: { [name]: described } } };
  await kernel.writeFile(`/node_modules/${name}/package.json`, JSON.stringify(manifest));
  await kernel.writeFile(`/node_modules/${name}/${file}`, bytes);
}

async function linked(t, { nofollow = true, ranges, options = {}, packages = [] } = {}) {
  const host = linkHost(t, serveHostfsPort, { nofollow, ranges });
  const kernel = await createNodeKernel({ users: 'enforce', hostfs: host.connect, ...options });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils', ...packages]) await install(kernel, name);
  const mod = (await wabtInit()).parseWat('link-wasi.wat', WASI);
  await command(kernel, 'link-js', { abi: 'js', module: 'main.mjs' }, 'main.mjs', JS);
  await command(
    kernel,
    'link-wasi',
    { abi: 'wasi', wasm: 'main.wasm' },
    'main.wasm',
    new Uint8Array(mod.toBinary({}).buffer)
  );
  mod.destroy();
  await kernel.users.add({ name: 'cone' });
  await kernel.run(['mkdir', '-p', MOUNT], { cwd: '/' });
  await kernel.mount({
    type: 'hostfs',
    source: 'project',
    target: MOUNT,
    options: { uid: '1000', gid: '1000' },
  });
  for (const name of ['work', 'other']) fs.mkdirSync(join(host.top, name));
  const connect = async (folders) =>
    attachKernel(await kernel.connect({ user: 'cone', ...(folders && { folders }) }));
  return { kernel, host, connect };
}

let runs = 0;

function prepared(host, at) {
  const name = `r${runs++}`;
  const dir = join(host.top, 'work', name);
  const other = join(host.top, 'other', name);
  for (const [path, text] of [
    [join(dir, 'a'), 'mine'],
    [other, 'theirs'],
  ]) {
    fs.mkdirSync(path, { recursive: true });
    fs.writeFileSync(join(path, 'f'), text);
    fs.chmodSync(join(path, 'f'), 0o644);
  }
  const run = { at, steps: 0, path: `${MOUNT}/work/${name}/a` };
  run.before = (call) => {
    if (![call.path, call.from].some((path) => path?.split('/').includes(name))) return;
    if (++run.steps !== at) return;
    fs.renameSync(join(dir, 'a'), join(dir, 'b'));
    fs.symlinkSync(`../../other/${name}`, join(dir, 'a'));
  };
  run.seen = () =>
    fs.readdirSync(other).map((file) => {
      const path = join(other, file);
      const { mode } = fs.statSync(path);
      return `${file} ${fs.readFileSync(path)} ${(mode & 0o777).toString(8)}`;
    });
  return run;
}

async function swappedAt({ host }, client, act, steps) {
  const all = steps.map((at) => prepared(host, at));
  host.before = (call) => {
    for (const run of all) run.before(call);
  };
  const says = [];
  if (act.all)
    says.push(
      ...(await act.all(
        client,
        all.map(({ path }) => path)
      ))
    );
  else
    for (const { path } of all) says.push(await act(client, path).catch((err) => String(err.code)));
  host.before = () => {};
  return all.map((run, i) => ({ at: run.at, steps: run.steps, says: says[i], seen: run.seen() }));
}

const swapped = async (k, client, act, at) => (await swappedAt(k, client, act, [at]))[0];

const LIST = [`${MOUNT}/work`, '/usr', '/bin', '/etc', '/node_modules'];
const CHANGES = new Set(['open', 'setattr', 'mkdir', 'rename', 'unlink']);

const plain = ({ host }) =>
  host.calls.filter(
    ({ op, path, from, nofollow }) =>
      CHANGES.has(op) && (path ?? from).startsWith('work/') && !nofollow
  );

for (const [who, ops, setup] of ROUTES)
  test(`a folder in a linked folder that becomes a link before any call of the kernel isn't followed for ${who}`, {
    ...TIMEOUT,
    skip: setup.options?.blocking && !JSPI ? 'this Node has no WebAssembly.Suspending' : false,
  }, async (t) => {
    const k = await linked(t, setup);
    const client = await k.connect(LIST);
    const followed = [];
    for (const [op, act] of Object.entries(ops)) {
      const first = await swapped(k, client, act, 0);
      assert.ok(
        first.steps > 0 && first.steps < MORE,
        `${op}: ${first.steps} calls, and it said ${JSON.stringify(first.says)}`
      );
      assert.ok(op !== 'read' || first.says.includes('mine'), `${op}: ${first.says}`);
      const steps = Array.from({ length: first.steps }, (_, n) => n + 1);
      const all = await swappedAt(k, client, act, steps);
      const reached = all.filter((got) => got.steps >= got.at).length;
      assert.ok(reached > steps.length / 2, `${op}: ${reached} of ${steps.length} became a link`);
      for (const got of all) {
        const same = got.seen.join() === 'f theirs 644' && !`${got.says}`.includes('theirs');
        if (!same) followed.push({ op, ...got });
      }
    }
    assert.deepEqual(followed, []);
    assert.deepEqual(plain(k), []);
    const user = await k.connect();
    for (const act of Object.values(ops)) await swapped(k, user, act, 0);
    assert.deepEqual(plain(k), [], 'without a list');
  });

test(
  'a host that says nothing about links is asked as before, and its mount says that it follows links',
  TIMEOUT,
  async (t) => {
    for (const nofollow of [false, true]) {
      const k = await linked(t, { nofollow });
      const mount = (await k.kernel.mounts()).find(({ target }) => target === MOUNT);
      assert.equal(mount.followsLinks, nofollow ? undefined : true);
      const client = await k.connect(LIST);
      await swapped(k, client, CLIENT.write, 0);
      assert.equal(
        k.host.calls.some((call) => call.nofollow),
        nofollow
      );
    }
  }
);

test(
  'a link that stays is followed as before, by users and without users, and costs the host no more calls than one that does not ask',
  TIMEOUT,
  async (t) => {
    for (const users of ['enforce', 'off']) {
      const costs = [];
      for (const nofollow of [false, true]) {
        const k = await linked(t, { nofollow, options: { users } });
        fs.mkdirSync(join(k.host.top, 'work/real'));
        fs.writeFileSync(join(k.host.top, 'work/real/f'), 'through the link');
        fs.symlinkSync('real', join(k.host.top, 'work/link'));
        const run = users === 'off' ? k.kernel : await k.connect();
        t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
        k.host.calls.length = 0;
        const { stdout, stderr } = await run.run(
          ['bash', '-c', 'cd work/link && cat f && printf more >> f && cat f && ls ../link/'],
          { cwd: MOUNT }
        );
        t.mock.timers.reset();
        assert.deepEqual([stdout, stderr], ['through the linkthrough the linkmoref\n', '']);
        costs.push(k.host.calls.length);
      }
      assert.ok(costs[1] <= costs[0], `${users}: ${costs.join(' and ')} calls`);
    }
  }
);

test(
  'a package driver that declares nofollow gets such calls in handlers of their own, and one that never follows links says so once',
  TIMEOUT,
  async (t) => {
    const { kernel, connect } = await linked(t);
    const file = { kind: 'file', size: 4, mtime: 0, mode: 0o100644, uid: 1000, gid: 1000, ino: 2 };
    const handlersFor = (kind) => ({
      getattr: async (path) => {
        return path === '/' ? { ...file, kind: 'directory', mode: 0o40755, ino: 1 } : file;
      },
      readdir: async () => [{ name: 'f', kind: 'file' }],
      open: async () => (kind === 'none' ? 2 : 1),
      read: async (fh, offset) => new TextEncoder().encode(offset ? '' : ['open', 'none'][fh - 1]),
      release: async () => {},
    });
    const client = await connect(['/mnt/d', '/usr', '/bin']);
    await kernel.run(['mkdir', '-p', '/mnt/d'], { cwd: '/' });
    for (const [nofollow, kind, follows] of [
      [undefined, 'open', true],
      [true, 'none', undefined],
      ['always', 'open', undefined],
    ]) {
      const handlers = { ...handlersFor('open'), nofollow: handlersFor('none') };
      const spec = { type: 'links', source: 'none', target: '/mnt/d' };
      const capabilities = { symlinks: true, ...(nofollow && { nofollow }) };
      await kernel.mount(inProcessMount(spec, { handlers, capabilities }));
      const mount = (await kernel.mounts()).find(({ target }) => target === '/mnt/d');
      assert.equal(mount.followsLinks, follows);
      assert.equal(new TextDecoder().decode(await client.fs.readFile('/mnt/d/f')), kind);
      await kernel.umount('/mnt/d');
    }
  }
);
