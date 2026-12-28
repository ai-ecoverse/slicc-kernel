import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import wabtInit from 'wabt';
import { inProcessMount } from '../../dist/driver.js';
import { createNodeKernel, serveHostfsPort } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';
import { tmpfs } from '../../src/mount/tmpfs.ts';
import { memoryHost } from './hostfs-memory-host.mjs';

const TIMEOUT = { timeout: 180_000 };
const JSPI =
  typeof WebAssembly.Suspending === 'function' && typeof WebAssembly.promising === 'function';
const NO_JSPI = JSPI ? false : 'this Node has no WebAssembly.Suspending (JSPI)';
const wasi = 'wasi_snapshot_preview1';
const WASIX = '(import "wasix_32v1" "proc_id" (func $pid (param i32) (result i32)))';
const ERRNO = { 0: 'ok', 44: 'ENOENT', 58: 'ENOTSUP', 63: 'EPERM', 69: 'EROFS' };
const DIRECTORY = '(i32.const 2) (i64.const 0) (i64.const 0) (i32.const 0) (i32.const 200)';
const OPENED = '(local.set $fd (i32.load (i32.const 200)))';
const at = (offset, length) => `(i32.const ${offset}) (i32.const ${length})`;
const open = (dir, name) => `(call $check (call $open ${dir} (i32.const 1) ${name} ${DIRECTORY}))`;

const PREOPEN = 'the cwd preopen';
const UNTRACKED = 'a directory opened without a tracked parent';
const HELD = 'a held directory, opened from its open parent';
const TOP = 'the top-level preopen';

const OPENS = {
  [PREOPEN]: '',
  [UNTRACKED]: `${open('(i32.const 3)', at(0, 8))} ${OPENED}`,
  [HELD]: `${open('(i32.const 3)', at(0, 6))} ${OPENED} ${open('(local.get $fd)', at(7, 1))} ${OPENED}`,
  [TOP]: `(block $found (loop $next
    (local.set $fd (i32.add (local.get $fd) (i32.const 1)))
    (call $check (call $prestat (local.get $fd) (i32.const 208)))
    (br_if $next (i32.ne (i32.load (i32.const 212)) (i32.const 4)))
    (call $check (call $name (local.get $fd) (i32.const 216) (i32.const 4)))
    (br_if $next (i32.ne (i32.load (i32.const 216)) (i32.load (i32.const 32))))))`,
};
const MOVE = `(call $check (call $rename (i32.const 3) ${at(0, 8)} (i32.const 3) ${at(16, 10)}))
  (call $check (call $mkdir (i32.const 3) ${at(0, 8)}))`;
const REMOVE = `(call $check (call $rmdir (i32.const 3) ${at(0, 8)}))
  (call $check (call $mkdir (i32.const 3) ${at(0, 8)}))`;

const program = (extra, steps) => `(module ${extra}
  (import "${wasi}" "path_open" (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "${wasi}" "path_rename" (func $rename (param i32 i32 i32 i32 i32 i32) (result i32)))
  (import "${wasi}" "path_create_directory" (func $mkdir (param i32 i32 i32) (result i32)))
  (import "${wasi}" "path_remove_directory" (func $rmdir (param i32 i32 i32) (result i32)))
  (import "${wasi}" "fd_prestat_get" (func $prestat (param i32 i32) (result i32)))
  (import "${wasi}" "fd_prestat_dir_name" (func $name (param i32 i32 i32) (result i32)))
  (import "${wasi}" "proc_exit" (func $exit (param i32)))
  (import "slicc_fs" "fd_chmod" (func $fchmod (param i32 i32) (result i32)))
  (memory (export "memory") 1)
  (data (i32.const 0) "/mnt/m/d") (data (i32.const 16) "/mnt/m/old") (data (i32.const 32) "/vol")
  (func $check (param $err i32)
    (if (local.get $err) (then (call $exit (i32.add (i32.const 100) (local.get $err))))))
  (func (export "_start") (local $fd i32)
    (local.set $fd (i32.const 3))
    ${steps}
    (call $exit (call $fchmod (local.get $fd) (i32.const 449)))))`;

const RUNTIMES = [
  ['WASI', '', {}, false],
  ['WASIX', WASIX, {}, false],
  ['WASIX, JSPI', WASIX, { blocking: 'async', emscripten: 'kernel' }, NO_JSPI],
];
const ROUTES = RUNTIMES.flatMap(([name, extra, options, skip]) =>
  ['off', 'enforce'].map((users) => [
    `${name}, users ${users === 'off' ? 'off' : 'on'}`,
    extra,
    { users, ...options },
    skip,
  ])
);

async function booted(t, extra, options) {
  const kernel = await createNodeKernel(options);
  t.after(() => kernel.terminate());
  const wabt = await wabtInit();
  let made = 0;
  const run = async (kind, { steps = '', ...more } = {}) => {
    const name = `chmod${++made}`;
    const mod = wabt.parseWat(`${name}.wat`, program(extra, `${OPENS[kind]} ${steps}`));
    await kernel.writeFile(
      `/node_modules/${name}/package.json`,
      JSON.stringify({ slicc: { abi: 'wasi', commands: { [name]: { wasm: 'main.wasm' } } } })
    );
    await kernel.writeFile(`/node_modules/${name}/main.wasm`, mod.toBinary({}).buffer);
    mod.destroy();
    const cwd = kind === PREOPEN ? '/mnt/m/d' : '/';
    const r = await kernel.run([name], { cwd, ...more });
    assert.equal(r.stderr, '');
    return ERRNO[r.status] ?? `status ${r.status}`;
  };
  await kernel.writeFile('/mnt/m/.keep', '');
  return { kernel, run };
}

const CAPABILITIES = {
  checkedMkdir: true,
  symlinks: true,
  chmod: true,
  owners: true,
  attrTtl: 0,
};

async function driverMount(t, kernel, target = '/mnt/m', options = {}, capabilities = {}) {
  const handlers = tmpfs();
  const { setattr } = handlers;
  let before;
  handlers.setattr = async (...args) => {
    const change = before;
    before = undefined;
    await change?.();
    return setattr(...args);
  };
  await kernel.mount(
    inProcessMount(
      { type: 'memory', source: 'none', target, options },
      { handlers, capabilities: { ...CAPABILITIES, ...capabilities } }
    )
  );
  t.after(() => setTestSyscallHook(undefined));
  const mode = async (path) =>
    handlers.getattr(path).then(
      (attr) => (attr.mode & 0o7777).toString(8),
      () => 'absent'
    );
  const replace = async () => {
    await handlers.rename('/d', '/old');
    await handlers.mkdir('/d');
  };
  return {
    handlers,
    replace,
    modes: async () => [await mode('/old'), await mode('/d'), await mode('/')],
    fresh: async () => {
      for (const path of ['/old', '/d']) await handlers.rmdir(path).catch(() => {});
      await handlers.mkdir('/d');
    },
    beforeSet: (change) => {
      before = change;
    },
  };
}

function atChmod(change) {
  setTestSyscallHook(async (call) => {
    if (call.op !== 'fd-chmod') return;
    setTestSyscallHook(undefined);
    await change();
  });
}

const KINDS = [PREOPEN, UNTRACKED, HELD];
const each = (answer) => Object.fromEntries(KINDS.map((kind) => [kind, answer]));

for (const [route, extra, options, skip] of ROUTES) {
  test(`${route}: fd_chmod on a mounted directory changes the directory the descriptor refers to, also after the program renamed it and made its name again (#2726)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const { kernel, run } = await booted(t, extra, options);
    const mount = await driverMount(t, kernel);
    const [still, moved] = [{}, {}];
    for (const kind of KINDS) {
      await mount.fresh();
      still[kind] = [await run(kind), ...(await mount.modes())];
      await mount.fresh();
      moved[kind] = [await run(kind, { steps: MOVE }), ...(await mount.modes())];
    }
    assert.deepEqual(still, each(['ok', 'absent', '701', '755']));
    assert.deepEqual(moved, each(['ok', '701', '755', '755']));
    await kernel.writeFile('/vol/.keep', '');
    const top = await driverMount(t, kernel, '/vol');
    assert.deepEqual([await run(TOP), ...(await top.modes())], ['ok', 'absent', 'absent', '701']);
  });

  test(`${route}: when a mounted directory is renamed on the driver's side and another takes its name, before fd_chmod or between its check and the change, fd_chmod is ENOENT and changes neither (#2726)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const { kernel, run } = await booted(t, extra, options);
    const mount = await driverMount(t, kernel);
    const [early, late] = [{}, {}];
    for (const kind of KINDS) {
      await mount.fresh();
      atChmod(mount.replace);
      early[kind] = [await run(kind), ...(await mount.modes())];
      await mount.fresh();
      mount.beforeSet(mount.replace);
      late[kind] = [await run(kind), ...(await mount.modes())];
    }
    assert.deepEqual(early, each(['ENOENT', '755', '755', '755']));
    assert.deepEqual(late, each(['ENOENT', '755', '755', '755']));
  });

  test(`${route}: on a driver without checkedChmod, fd_chmod on a directory is ENOTSUP and changes nothing (#2726)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const { kernel, run } = await booted(t, extra, options);
    const handlers = tmpfs();
    handlers.mount = () => CAPABILITIES;
    await handlers.mkdir('/d');
    await kernel.mount(
      inProcessMount({ type: 'plain', source: 'none', target: '/mnt/m' }, { handlers })
    );
    const got = {};
    for (const kind of KINDS)
      got[kind] = [await run(kind), ((await handlers.getattr('/d')).mode & 0o777).toString(8)];
    assert.deepEqual(got, each(['ENOTSUP', '755']));
  });

  for (const numbered of [true, false])
    test(`${route}: on a hostfs folder whose directories have a directoryKey ${numbered ? 'and an inode, fd_chmod changes the directory, also at its new name,' : 'but no inode, fd_chmod changes an open directory, is ENOTSUP on the cwd preopen,'} and never changes one that took its name (#2726)`, {
      ...TIMEOUT,
      skip,
    }, async (t) => {
      const host = memoryHost(serveHostfsPort, { binds: true, numbered });
      t.after(() => host.close());
      t.after(() => setTestSyscallHook(undefined));
      const hostfs = async () => host.grant();
      const { kernel, run } = await booted(t, extra, { ...options, hostfs });
      let mounted = false;
      const fresh = async () => {
        if (mounted) await kernel.umount('/mnt/m');
        for (const name of host.list('')) host.remove(name);
        host.make('d');
        host.chmod('d', 0o755);
        await kernel.mount({ type: 'hostfs', source: 'project', target: '/mnt/m' });
        mounted = true;
      };
      const got = {};
      for (const kind of KINDS) {
        await fresh();
        const still = [await run(kind), host.mode('d')];
        await fresh();
        atChmod(async () => host.replace('d'));
        const replaced = [await run(kind), host.mode('d-old'), host.mode('d')];
        await fresh();
        host.during(({ op }) => {
          if (op !== 'setattr') return;
          host.during(() => {});
          host.replace('d');
        });
        const late = [
          await run(kind),
          ...host.list('').map((name) => `${name} ${host.mode(name)}`),
        ];
        host.during(() => {});
        await fresh();
        const moved = [
          await run(kind, { steps: MOVE }),
          host.mode('old'),
          host.mode('d') === '701',
        ];
        got[kind] = { still, replaced, late, moved };
      }
      const replaced = ['ENOENT', '755', '777'];
      const lost = ['ENOENT', '755', false];
      const opened = {
        still: ['ok', '701'],
        replaced,
        late: ['ENOENT', 'd 777', 'd-old 755'],
        moved: numbered ? ['ok', '701', false] : lost,
      };
      const unknown = {
        still: ['ENOTSUP', '755'],
        replaced: ['ENOTSUP', '755', '777'],
        late: ['ENOTSUP', 'd 755'],
        moved: lost,
      };
      assert.deepEqual(got, {
        [PREOPEN]: numbered ? opened : unknown,
        [UNTRACKED]: opened,
        [HELD]: opened,
      });
    });

  test(`${route}: fd_chmod on a mounted directory keeps EROFS on a read-only mount and the retained mode of a removed directory${options.users === 'off' ? '' : ', and EPERM for a user who does not own it'} (#2726)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const { kernel, run } = await booted(t, extra, options);
    const mount = await driverMount(t, kernel);
    await mount.fresh();
    assert.deepEqual(
      [await run(UNTRACKED, { steps: REMOVE }), ...(await mount.modes())],
      ['ok', 'absent', '755', '755']
    );
    if (options.users !== 'off') {
      await kernel.users.add({ name: 'bob' });
      const got = {};
      for (const kind of KINDS)
        got[kind] = [await run(kind, { user: 'bob' }), ...(await mount.modes())];
      assert.deepEqual(got, each(['EPERM', 'absent', '755', '755']));
    }
    await kernel.umount('/mnt/m');
    const ro = await driverMount(t, kernel, '/mnt/m', { ro: '' });
    await ro.fresh();
    const got = {};
    for (const kind of KINDS) got[kind] = [await run(kind), ...(await ro.modes())];
    assert.deepEqual(got, each(['EROFS', 'absent', '755', '755']));
  });
}

for (const [name, options, skip] of [
  ['glue', {}, false],
  ['kernel', { emscripten: 'kernel' }, false],
  ['JSPI', { emscripten: 'kernel', blocking: 'async' }, NO_JSPI],
])
  test(`Emscripten ${name}: fchmod on an open mounted directory that another one replaces between the check and the change changes neither (#2726)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const { kernel } = await booted(t, '', { users: 'off', ...options });
    for (const file of ['package.json', 'bin/fdtail', 'bin/fdtail.wasm'])
      await kernel.writeFile(
        `/node_modules/fdtail/${file}`,
        await readFile(new URL(`fixtures/fdtail/${file}`, import.meta.url))
      );
    const { handlers, beforeSet } = await driverMount(t, kernel);
    let out = '';
    const ready = Promise.withResolvers();
    const holder = kernel.run(['fdtail', 'peer-dir-metadata'], {
      cwd: '/mnt/m',
      onStdout(s) {
        out += s;
        if (out.includes('ready\n')) ready.resolve(true);
      },
    });
    assert.equal(await Promise.race([ready.promise, holder]), true);
    let replaced = false;
    beforeSet(async () => {
      replaced = true;
      await handlers.rename('/before', '/after');
      await handlers.mkdir('/before');
    });
    await kernel.writeFile('/mnt/m/go', '');
    const r = await holder;
    const modes = [];
    for (const path of ['/after', '/before'])
      modes.push(((await handlers.getattr(path)).mode & 0o777).toString(8));
    assert.deepEqual([r.status, replaced, modes], [4, true, ['700', '755']]);
  });
