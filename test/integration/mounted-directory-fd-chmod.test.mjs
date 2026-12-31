import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import wabtInit from 'wabt';
import { inProcessMount } from '../../dist/driver.js';
import { createNodeKernel, serveHostfsPort } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';
import { workspaceDriver } from '../../src/cloudflare/computer-driver.ts';
import { tmpfs } from '../../src/mount/tmpfs.ts';
import { memoryHost } from './hostfs-memory-host.mjs';
import { hostfsProxy } from './hostfs-proxy.mjs';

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
const AGE = `(call $check (call $times (local.get $fd)
  (i64.const 978307200000000000) (i64.const 978307200000000000) (i32.const 5)))`;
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
  (import "${wasi}" "fd_filestat_set_times" (func $times (param i32 i64 i64 i32) (result i32)))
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

async function install(kernel, ...names) {
  for (const name of names) {
    const base = join(import.meta.dirname, '../../node_modules/@ai-ecoverse', name);
    for (const entry of await fsp.readdir(base, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = join(entry.parentPath, entry.name);
      const to = `/node_modules/@ai-ecoverse/${name}/${relative(base, file)}`;
      await kernel.writeFile(to, await fsp.readFile(file));
    }
  }
}

const CAPABILITIES = {
  checkedMkdir: true,
  symlinks: true,
  chmod: true,
  owners: true,
  attrTtl: 0,
};

async function driverMount(
  t,
  kernel,
  target = '/mnt/m',
  options = {},
  capabilities = {},
  checked = true
) {
  const handlers = tmpfs();
  if (!checked) handlers.mount = undefined;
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

function counted(handlers) {
  const calls = [];
  for (const op of ['getattr', 'readdir', 'setattr']) {
    const run = handlers[op];
    handlers[op] = async (path, ...args) => {
      calls.push(`${op} ${path}`);
      return run(path, ...args);
    };
  }
  return calls;
}

function keyed(handlers) {
  const calls = counted(handlers);
  const { getattr, setattr } = handlers;
  handlers.getattr = async (...args) => {
    const attr = await getattr(...args);
    return attr.kind === 'directory' ? { ...attr, directoryKey: `key of ${attr.ino}` } : attr;
  };
  handlers.setattr = async (path, { directoryId, ...change }, ...more) => {
    const ino = directoryId === undefined ? {} : { directoryId: Number(directoryId.slice(7)) };
    return setattr(path, { ...change, ...ino }, ...more);
  };
  return calls;
}

function atChmod(change) {
  setTestSyscallHook(async (call) => {
    if (call.op !== 'fd-chmod') return;
    setTestSyscallHook(undefined);
    await change();
  });
}

function regranting(host, kernel) {
  let grants = 0;
  return {
    hostfs: async () => {
      grants++;
      return host.grant();
    },
    again: async (target = '/mnt/m') => {
      const before = grants;
      host.connection(before - 1).drop();
      for (const deadline = Date.now() + 20_000; Date.now() < deadline; await sleep(10)) {
        await kernel()
          .readFile(`${target}/d/none`)
          .catch(() => {});
        if (host.calls.some(({ connection }) => connection >= before)) return;
      }
      assert.fail('the folder was never granted again');
    },
  };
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

  test(`${route}: on a driver without checkedChmod, fd_chmod on a directory still works, also at its new name, and is ENOENT once another took its name before the check (#2726)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const { kernel, run } = await booted(t, extra, options);
    const mount = await driverMount(t, kernel, '/mnt/m', {}, {}, false);
    const [still, moved, early] = [{}, {}, {}];
    for (const kind of KINDS) {
      await mount.fresh();
      still[kind] = [await run(kind), ...(await mount.modes())];
      await mount.fresh();
      moved[kind] = [await run(kind, { steps: MOVE }), ...(await mount.modes())];
      await mount.fresh();
      atChmod(mount.replace);
      early[kind] = [await run(kind), ...(await mount.modes())];
    }
    assert.deepEqual(still, each(['ok', 'absent', '701', '755']));
    assert.deepEqual(moved, each(['ok', '701', '755', '755']));
    assert.deepEqual(early, each(['ENOENT', '755', '755', '755']));
  });

  for (const numbered of [true, false])
    test(`${route}: on a hostfs folder whose directories have a directoryKey ${numbered ? 'and an inode, fd_chmod changes the directory, also at its new name,' : 'but no inode, fd_chmod changes the directory'} and never changes one that took its name (#2726)`, {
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
      assert.deepEqual(got, each(opened));
    });

  test(`${route}: on a hostfs folder with checkedChmod, fd_chmod of an open directory or a preopen leaves alone one made again with the same inode, goes by the inode once the folder was granted again, and is ENOTSUP then without inodes (#2726)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const got = {};
    for (const numbered of [true, false]) {
      const host = memoryHost(serveHostfsPort, { binds: true, numbered });
      t.after(() => host.close());
      const { hostfs, again } = regranting(host, () => kernel);
      const { kernel, run } = await booted(t, extra, { ...options, hostfs });
      await kernel.writeFile('/vol/.keep', '');
      const changes = {
        remade: async (dir, target) => {
          host.remake(dir);
          await kernel.chmod(`${target}/${dir}`, 0o777);
        },
        again,
        replaced: async (dir, target) => {
          host.replace(dir);
          await again(target);
        },
      };
      for (const kind of [...KINDS, TOP])
        for (const [what, change] of Object.entries(changes)) {
          const [target, dir] = kind === TOP ? ['/vol', ''] : ['/mnt/m', 'd'];
          for (const name of host.list('')) host.remove(name);
          host.make('d');
          host.chmod(dir, 0o755);
          await kernel.mount({ type: 'hostfs', source: 'project', target });
          atChmod(() => (what === 'again' ? again(target) : change(dir, target)));
          const answer = await run(kind);
          const names = kind === TOP ? [''] : host.list('');
          const modes = names.map((name) => `${name || 'top'} ${host.mode(name)}`);
          got[`${kind}, ${numbered ? 'inodes' : 'no inodes'}, ${what}`] = [answer, ...modes];
          await kernel.umount(target);
        }
    }
    const wanted = {};
    for (const [what, answer, mode] of [
      ['inodes, remade', 'ENOENT', 777],
      ['inodes, again', 'ok', 701],
      ['inodes, replaced', 'ENOENT', 777],
      ['no inodes, remade', 'ENOENT', 777],
      ['no inodes, again', 'ENOTSUP', 755],
      ['no inodes, replaced', 'ENOTSUP', 777],
    ])
      wanted[`${TOP}, ${what}`] = [answer, `top ${mode}`];
    for (const kind of KINDS) {
      wanted[`${kind}, inodes, again`] = ['ok', 'd 701'];
      wanted[`${kind}, inodes, replaced`] = ['ENOENT', 'd 777', 'd-old 755'];
      wanted[`${kind}, inodes, remade`] = ['ENOENT', 'd 777'];
      wanted[`${kind}, no inodes, remade`] = ['ENOENT', 'd 777'];
      wanted[`${kind}, no inodes, again`] = ['ENOTSUP', 'd 755'];
      wanted[`${kind}, no inodes, replaced`] = ['ENOTSUP', 'd 777', 'd-old 755'];
    }
    assert.deepEqual(got, wanted);
  });

  test(`${route}: a directoryKey costs no lookup in the driver, neither when a program starts nor for fd_chmod (#2726)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const { kernel, run } = await booted(t, extra, options);
    await kernel.writeFile('/vol/.keep', '');
    const got = { keyed: {}, unkeyed: {} };
    for (const how of Object.keys(got))
      for (const kind of [...KINDS, TOP]) {
        const target = kind === TOP ? '/vol' : '/mnt/m';
        const mount = await driverMount(t, kernel, target);
        const calls = how === 'keyed' ? keyed(mount.handlers) : counted(mount.handlers);
        await mount.fresh();
        let started;
        atChmod(async () => {
          started = calls.length;
        });
        calls.length = 0;
        assert.equal(await run(kind), 'ok', `${kind}, ${how}`);
        got[how][kind] = [calls.slice(0, started), calls.slice(started)];
        await kernel.umount(target);
      }
    assert.deepEqual(got.keyed, got.unkeyed);
  });

  test(`${route}: on a linked folder with checkedChmod, fd_chmod works after the program gave the directory an older time than it was made at (#2726)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const dir = await fsp.mkdtemp(join(tmpdir(), 'slicc-older-time-'));
    t.after(() => fsp.rm(dir, { recursive: true, force: true }));
    const proxy = await hostfsProxy({
      folders: { project: dir },
      capabilities: { checkedChmod: true },
    });
    t.after(() => proxy.close());
    const { kernel, run } = await booted(t, extra, {
      ...options,
      hostfs: (name) => proxy.grant(name),
    });
    const got = {};
    for (const kind of KINDS) {
      await fsp.rm(join(dir, 'd'), { recursive: true, force: true });
      await fsp.mkdir(join(dir, 'd'), { mode: 0o755 });
      await kernel.mount({ type: 'hostfs', source: 'project', target: '/mnt/m' });
      const answer = await run(kind, { steps: AGE });
      const st = await fsp.stat(join(dir, 'd'));
      got[kind] = [answer, (st.mode & 0o7777).toString(8), st.mtimeMs];
      await kernel.umount('/mnt/m');
    }
    assert.deepEqual(got, each(['ok', '701', 978307200000]));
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

const EMSCRIPTEN = [
  ['glue', {}, false],
  ['kernel', { emscripten: 'kernel' }, false],
  ['JSPI', { emscripten: 'kernel', blocking: 'async' }, NO_JSPI],
];

for (const [name, options, skip] of EMSCRIPTEN)
  test(`Emscripten ${name}: fchmod on an open mounted directory that another one replaces between the check and the change changes neither (#2726)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const { kernel } = await booted(t, '', { users: 'off', ...options });
    for (const file of ['package.json', 'bin/fdtail', 'bin/fdtail.wasm'])
      await kernel.writeFile(
        `/node_modules/fdtail/${file}`,
        await fsp.readFile(new URL(`fixtures/fdtail/${file}`, import.meta.url))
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

for (const [name, options, skip] of EMSCRIPTEN)
  test(`Emscripten ${name}: on a hostfs folder with checkedChmod, fchmod and chmod of an open directory leave alone one made again with the same inode, go by the inode once the folder was granted again, and are ENOTSUP then without inodes (#2726)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const got = {};
    for (const numbered of [true, false]) {
      const host = memoryHost(serveHostfsPort, { binds: true, numbered });
      t.after(() => host.close());
      const { hostfs, again } = regranting(host, () => kernel);
      const { kernel } = await booted(t, '', { users: 'off', ...options, hostfs });
      await install(kernel, 'wasm-bash', 'wasm-coreutils');
      for (const file of ['package.json', 'bin/fdtail', 'bin/fdtail.wasm'])
        await kernel.writeFile(
          `/node_modules/fdtail/${file}`,
          await fsp.readFile(new URL(`fixtures/fdtail/${file}`, import.meta.url))
        );
      const changes = {
        remade: async (dir) => host.remake(dir),
        again: async () => again(),
        replaced: async (dir) => {
          host.replace(dir);
          await again();
        },
      };
      for (const [what, change] of Object.entries(changes)) {
        const mounted = async (run) => {
          for (const old of host.list('')) host.remove(old);
          await kernel.mount({ type: 'hostfs', source: 'project', target: '/mnt/m' });
          const answer = await run();
          const modes = host.list('').map((dir) => `${dir} ${host.mode(dir)}`);
          await kernel.umount('/mnt/m');
          return [answer, ...modes.filter((line) => !line.startsWith('go '))];
        };
        const label = `${numbered ? 'inodes' : 'no inodes'}, ${what}`;
        for (const [how, opens] of [
          ['chmod', 'exec 3< d'],
          ['chmod of the cwd', 'cd d; exec 3< .'],
        ])
          got[`${how}, ${label}`] = await mounted(async () => {
            atChmod(() => change('d'));
            const script = `mkdir -m 755 d; ${opens}; chmod -v 701 /dev/fd/3`;
            const r = await kernel.run(['bash', '-c', script], { cwd: '/mnt/m' });
            return `${r.stdout}${r.stderr}`;
          });
        got[`fchmod, ${label}`] = await mounted(async () => {
          const ready = Promise.withResolvers();
          const holder = kernel.run(['fdtail', 'peer-dir-metadata'], {
            cwd: '/mnt/m',
            onStdout: (text) => text.includes('ready') && ready.resolve(),
          });
          await Promise.race([ready.promise, holder]);
          atChmod(() => change('before'));
          await kernel.writeFile('/mnt/m/go', '');
          return (await holder).status;
        });
      }
    }
    const said = (text) => (typeof text === 'string' ? text.trim() : text);
    for (const answer of Object.values(got)) answer[0] = said(answer[0]);
    const done = "mode of '/dev/fd/3' changed from 0755 (rwxr-xr-x) to 0701 (rwx-----x)";
    const gone = got['chmod, inodes, remade'][0];
    assert.match(gone, /No such file or directory$/m);
    const unknown = got['chmod, no inodes, again'][0];
    assert.match(unknown, /nor referent has been changed$|: Not supported$/);
    for (const label of Object.keys(got).filter((name) => name.startsWith('chmod, '))) {
      const cwd = label.replace('chmod', 'chmod of the cwd');
      assert.deepEqual(got[cwd], got[label], cwd);
      delete got[cwd];
    }
    assert.deepEqual(got, {
      'chmod, inodes, remade': [gone, 'd 777'],
      'fchmod, inodes, remade': [4, 'before 777'],
      'chmod, inodes, again': [done, 'd 701'],
      'fchmod, inodes, again': [4, 'before 710'],
      'chmod, inodes, replaced': [gone, 'd 777', 'd-old 755'],
      'fchmod, inodes, replaced': [4, 'before 777', 'before-old 700'],
      'chmod, no inodes, remade': [gone, 'd 777'],
      'fchmod, no inodes, remade': [4, 'before 777'],
      'chmod, no inodes, again': [unknown, 'd 755'],
      'fchmod, no inodes, again': [4, 'before 700'],
      'chmod, no inodes, replaced': [unknown, 'd 777', 'd-old 755'],
      'fchmod, no inodes, replaced': [4, 'before 777', 'before-old 700'],
    });
  });

function diskWorkspace(root) {
  const at = (path) => join(root, path);
  const shown = (st) => ({
    isFile: st.isFile(),
    isDirectory: st.isDirectory(),
    isSymbolicLink: st.isSymbolicLink(),
    size: st.size,
    mode: st.mode,
    mtime: st.mtime,
  });
  return {
    stat: async (path) => shown(await fsp.stat(at(path))),
    lstat: async (path) => shown(await fsp.lstat(at(path))),
    readdir: (path) => fsp.readdir(at(path), { withFileTypes: true }),
    mkdir: async (path, options) => void (await fsp.mkdir(at(path), options)),
    chmod: (path, mode) => fsp.chmod(at(path), mode),
    rename: (from, to) => fsp.rename(at(from), at(to)),
    rm: (path, options) => fsp.rm(at(path), options),
  };
}

const COMMANDS = `cd /mnt/m
mkdir -m 2750 made; echo mkdir $?
mkdir there; install -d -m 700 there; echo install $?
rsync -a /tree/ copy/; echo rsync $?
chmod 711 /tree/a/b; rsync -a /tree/ copy/; echo again $?
rsync -a --chmod=D700 /tree/ private/; echo private $?`;

const FOLDERS = [
  ['a linked folder', 'project', {}],
  ['a linked folder with checkedChmod', 'project', { checkedChmod: true }],
  ['the workspace driver', undefined, {}],
];

for (const [folder, source, capabilities] of FOLDERS)
  for (const [host, options, skip] of [
    ['users off', { users: 'off' }, false],
    ['users on', { users: 'enforce' }, false],
    ["emscripten: 'kernel'", { emscripten: 'kernel' }, false],
    ['JSPI', { emscripten: 'kernel', blocking: 'async' }, NO_JSPI],
  ])
    test(`${host}: mkdir -m, install -d and rsync -a set the modes of directories on ${folder} (#2726)`, {
      ...TIMEOUT,
      skip,
    }, async (t) => {
      const dir = await fsp.mkdtemp(join(tmpdir(), 'slicc-directory-modes-'));
      t.after(() => fsp.rm(dir, { recursive: true, force: true }));
      const proxy = await hostfsProxy({ folders: { project: dir }, capabilities });
      t.after(() => proxy.close());
      const hostfs = (name) => proxy.grant(name);
      const { kernel } = await booted(t, '', { ...options, hostfs });
      await install(kernel, 'wasm-bash', 'wasm-coreutils', 'wasm-rsync');
      if (source) await kernel.mount({ type: 'hostfs', source, target: '/mnt/m' });
      else {
        const driver = workspaceDriver(diskWorkspace(dir));
        const { capabilities, served } = driver;
        const spec = { type: 'workspace', source: 'none', target: '/mnt/m' };
        await kernel.mount(inProcessMount(spec, { handlers: driver, capabilities, served }));
      }
      const tree = 'mkdir -p /tree/a/b; chmod 750 /tree/a; chmod 700 /tree/a/b';
      const r = await kernel.run(['bash', '-c', `${tree}; ${COMMANDS}`], { cwd: '/' });
      assert.deepEqual(r, {
        status: 0,
        stdout: 'mkdir 0\ninstall 0\nrsync 0\nagain 0\nprivate 0\n',
        stderr: '',
      });
      const modes = {};
      for (const name of ['made', 'there', 'copy/a', 'copy/a/b', 'private', 'private/a/b'])
        modes[name] = ((await fsp.stat(join(dir, name))).mode & 0o7777).toString(8);
      assert.deepEqual(modes, {
        made: '2750',
        there: '700',
        'copy/a': '750',
        'copy/a/b': '711',
        private: '700',
        'private/a/b': '700',
      });
    });
