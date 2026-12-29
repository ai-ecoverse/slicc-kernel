import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import wabtInit from 'wabt';
import { inProcessMount } from '../../dist/driver.js';
import { attachKernel, createNodeKernel, memoryRoot, serveHostfsPort } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { tmpfs } from '../../src/mount/tmpfs.ts';
import { memoryHost } from './hostfs-memory-host.mjs';
import { hostfsProxy } from './hostfs-proxy.mjs';

const TIMEOUT = { timeout: 180_000 };
const JSPI =
  typeof WebAssembly.Suspending === 'function' && typeof WebAssembly.promising === 'function';
const NO_JSPI = JSPI ? false : 'this Node has no WebAssembly.Suspending (JSPI)';
const wasi = 'wasi_snapshot_preview1';
const ROOT = '/srv/w';
const MOUNT = '/mnt/m';
const WASIX = '(import "wasix_32v1" "proc_id" (func $pid (param i32) (result i32)))';
const DIRECTORY = '(i32.const 2) (i64.const 0) (i64.const 0) (i32.const 0) (i32.const 200)';
const OPENED = '(local.set $fd (i32.load (i32.const 200)))';
const at = (offset, length) => `(i32.const ${offset}) (i32.const ${length})`;
const open = (dir, name) => `(call $check (call $open ${dir} (i32.const 1) ${name} ${DIRECTORY}))`;

const PREOPEN = 'the cwd preopen';
const UNTRACKED = 'a directory opened without a tracked parent';
const HELD = 'a held directory, opened from its open parent';
const TOP = 'a top-level preopen';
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
const MAKE = `(call $check (call $mkdir (i32.const 3) ${at(0, 8)}))`;
const STEPS = {
  none: '',
  move: `(call $check (call $rename (i32.const 3) ${at(0, 8)} (i32.const 3) ${at(16, 10)})) ${MAKE}`,
  remove: `(call $check (call $rmdir (i32.const 3) ${at(0, 8)})) ${MAKE}`,
  outside: `(drop (call $mkdir (i32.const 3) ${at(40, 8)}))`,
};
const SHOW = '(call $show (local.get $fd))';

const program = (extra, base, steps) => `(module ${extra}
  (import "${wasi}" "path_open" (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "${wasi}" "path_rename" (func $rename (param i32 i32 i32 i32 i32 i32) (result i32)))
  (import "${wasi}" "path_create_directory" (func $mkdir (param i32 i32 i32) (result i32)))
  (import "${wasi}" "path_remove_directory" (func $rmdir (param i32 i32 i32) (result i32)))
  (import "${wasi}" "fd_prestat_get" (func $prestat (param i32 i32) (result i32)))
  (import "${wasi}" "fd_prestat_dir_name" (func $name (param i32 i32 i32) (result i32)))
  (import "${wasi}" "fd_filestat_get" (func $fstat (param i32 i32) (result i32)))
  (import "${wasi}" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (import "${wasi}" "proc_exit" (func $exit (param i32)))
  (import "guest" "show" (func $line (param i32 i32) (result i32)))
  (memory (export "memory") 1)
  (data (i32.const 0) "${base}/d") (data (i32.const 16) "${base}/old") (data (i32.const 32) "/vol")
  (data (i32.const 40) "/tmp/now")
  (func $check (param $err i32)
    (if (local.get $err) (then (call $exit (i32.add (i32.const 100) (local.get $err))))))
  (func $show (param $fd i32)
    (i32.store (i32.const 240) (i32.const 1024))
    (i32.store (i32.const 244)
      (call $line (local.get $fd) (call $fstat (local.get $fd) (i32.const 512))))
    (call $check (call $write (i32.const 1) (i32.const 240) (i32.const 1) (i32.const 248))))
  (func (export "_start") (local $fd i32)
    (local.set $fd (i32.const 3))
    ${steps}))`;

const guest = (name, a, w) => `export function ${name}(ctx) {
  const context = ${a} (fd) => {
    try {
      const st = ${w} ctx.fds.fstat(fd);
      return { ino: st.ino, mode: (st.mode & 0o777).toString(8), kind: st.kind };
    } catch (err) {
      return err.code ?? String(err);
    }
  };
  return { guest: { show: ${a} (fd, errno) => {
    const view = new DataView(ctx.memory().buffer);
    const wasi = errno === 0
      ? { ino: Number(view.getBigUint64(520, true)), nlink: Number(view.getBigUint64(536, true)), type: view.getUint8(528) }
      : errno;
    const shown = JSON.stringify({ wasi, ctx: ${w} context(fd) });
    const line = new TextEncoder().encode(shown + '\\n');
    new Uint8Array(ctx.memory().buffer).set(line, 1024);
    return line.length;
  } } };
}`;
const GUEST = [guest('createImports', '', ''), guest('createAsyncImports', 'async', 'await')].join(
  '\n'
);
const ROUTES = [
  ['WASI', '', {}, false],
  ['WASIX', WASIX, {}, false],
  ['WASIX, JSPI', WASIX, { blocking: 'async', emscripten: 'kernel' }, NO_JSPI],
].flatMap(([name, extra, options, skip]) =>
  ['off', 'enforce'].map((users) => [
    `${name}, users ${users === 'off' ? 'off' : 'on'}`,
    extra,
    { users, ...options },
    { ...TIMEOUT, skip },
  ])
);

async function booted(t, extra, options) {
  const kernel = await createNodeKernel(options);
  t.after(() => kernel.terminate());
  t.after(() => setTestSyscallHook(undefined));
  const wabt = await wabtInit();
  let made = 0;
  const prepare = async (kind, base, step, times = 1) => {
    const name = `fstat${++made}`;
    const shows = SHOW.repeat(times);
    const steps = `${OPENS[kind]} ${shows} ${STEPS[step]} ${shows}`;
    const mod = wabt.parseWat(`${name}.wat`, program(extra, base, steps));
    const commands = { [name]: { abi: 'wasi', wasm: 'main.wasm', imports: 'guest.mjs' } };
    await kernel.writeFile(
      `/node_modules/${name}/package.json`,
      JSON.stringify({ slicc: { commands } })
    );
    await kernel.writeFile(`/node_modules/${name}/guest.mjs`, GUEST);
    await kernel.writeFile(`/node_modules/${name}/main.wasm`, mod.toBinary({}).buffer);
    mod.destroy();
    return async () => {
      const r = await kernel.run([name], { cwd: kind === PREOPEN ? `${base}/d` : '/' });
      assert.deepEqual([r.status, r.stderr], [0, ''], `${kind}, ${step}`);
      return r.stdout
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
    };
  };
  const run = async (kind, base, step, change) => {
    const go = await prepare(kind, base, step);
    let changed = false;
    setTestSyscallHook(async (call) => {
      if (process.env.DBG) console.log(JSON.stringify(call));
      if (!change || changed || call.path !== '/tmp/now') return;
      changed = true;
      await change();
    });
    const [before, after] = await go();
    setTestSyscallHook(undefined);
    if (change) assert.equal(changed, true);
    assert.deepEqual([before.wasi.type, before.ctx.kind, before.ctx.mode], [3, 'dir', '711'], kind);
    assert.equal(before.ctx.ino, before.wasi.ino);
    if (typeof after.wasi === 'number') return [after.wasi, after.ctx];
    const seen = after.wasi.ino === before.wasi.ino ? 'the same inode' : 'another inode';
    assert.equal(after.ctx.ino, after.wasi.ino);
    return [seen, after.ctx.mode, `nlink ${after.wasi.nlink}`];
  };
  const { fs } = await attachKernel(await kernel.connect());
  for (const dir of ['/tmp', '/srv', ROOT, '/mnt', MOUNT, '/vol'])
    await fs.mkdir(dir).catch(() => {});
  return { kernel, fs, prepare, run };
}

const KINDS = [PREOPEN, UNTRACKED, HELD];
const each = (answer) => Object.fromEntries(KINDS.map((kind) => [kind, answer]));
const OPEN = ['the same inode', '711', 'nlink 1'];
const REMOVED = ['the same inode', '711', 'nlink 0'];
const OTHER = [44, 'ENOENT'];

async function dirAt(root, path) {
  let dir = root;
  for (const part of path.split('/').filter(Boolean))
    dir = await dir.getDirectoryHandle(part, { create: true });
  return dir;
}

for (const [route, extra, options, how] of ROUTES) {
  test(
    `${route}: fstat of a directory descriptor on the kernel's root describes the directory that was opened, after the program renamed or removed it and made its name again, and after the root replaced it behind the kernel (#2837)`,
    how,
    async (t) => {
      const root = memoryRoot();
      const { kernel, fs, run } = await booted(t, extra, { ...options, root });
      const fresh = async () => {
        for (const name of ['d', 'old']) await fs.rm(`${ROOT}/${name}`, true).catch(() => {});
        await fs.mkdir(`${ROOT}/d`);
        await kernel.chmod(`${ROOT}/d`, 0o711);
      };
      const replace = async () => {
        const parent = await dirAt(root, ROOT);
        await (await parent.getDirectoryHandle('d')).move(parent, 'old');
        await parent.getDirectoryHandle('d', { create: true });
        await kernel.chmod(`${ROOT}/d`, 0o700);
      };
      const got = { none: {}, move: {}, remove: {}, outside: {} };
      const found = ['another inode', '755', 'nlink 1'];
      for (const kind of KINDS)
        for (const step of ['none', 'move', 'remove']) {
          await fresh();
          got[step][kind] = await run(kind, ROOT, step);
        }
      for (const kind of KINDS) {
        await fresh();
        got.outside[kind] = await run(kind, ROOT, 'outside', replace);
      }
      await kernel.chmod('/vol', 0o711);
      const top = await run(TOP, ROOT, 'outside', async () => {
        await fs.rename('/vol', '/moved');
        await fs.mkdir('/vol');
      });
      assert.deepEqual(top, OTHER);
      assert.deepEqual(got, {
        none: each(OPEN),
        move: each(OPEN),
        remove: each(REMOVED),
        outside: { [PREOPEN]: OTHER, [UNTRACKED]: found, [HELD]: found },
      });
    }
  );

  for (const [driver, form] of [
    ['a driver that numbers its directories', {}],
    ['a driver with checkedChmod', { checkedChmod: true }],
    ['a driver that gives its directories no inode', { inodes: false }],
  ])
    test(
      `${route}: fstat of a directory descriptor on ${driver} describes the directory that was opened, also after the program renamed or removed it and made its name again (#2837)`,
      how,
      async (t) => {
        const { kernel, run } = await booted(t, extra, options);
        const mount = await driverMount(kernel, form);
        const noticed = async (change) => {
          await change();
          await kernel.chmod(`${MOUNT}/d`, 0o755).catch(() => {});
        };
        const unknown = form.inodes === false;
        const unmovable = unknown && options.users !== 'off';
        const got = { none: {}, move: {}, remove: {}, outside: {}, gone: {} };
        for (const kind of KINDS) {
          for (const step of unmovable ? ['none'] : ['none', 'move', 'remove']) {
            await mount.fresh();
            got[step][kind] = await run(kind, MOUNT, step);
          }
          await mount.fresh();
          got.outside[kind] = await run(kind, MOUNT, 'outside', () => noticed(mount.replace));
          await mount.fresh();
          got.gone[kind] = await run(kind, MOUNT, 'outside', () =>
            noticed(() => mount.handlers.rmdir('/d'))
          );
        }
        const moved = unknown ? ['another inode', '711', 'nlink 1'] : OPEN;
        assert.deepEqual(got, {
          none: each(OPEN),
          move: unmovable ? {} : each(moved),
          remove: unmovable ? {} : each(REMOVED),
          outside: each(unknown ? ['the same inode', '755', 'nlink 1'] : OTHER),
          gone: each(OTHER),
        });
      }
    );

  test(
    `${route}: fstat of an unchanged directory descriptor makes one lookup in the driver or the metadata store at most, and none when repeated (#2837)`,
    how,
    async (t) => {
      const store = new MemoryMeta();
      let reads = 0;
      const meta = new Proxy(store, {
        get(target, key) {
          const value = Reflect.get(target, key);
          if (typeof value !== 'function') return value;
          if (key !== 'get' && key !== 'fresh') return value.bind(target);
          return (paths) => {
            if (paths.some((path) => path.startsWith(`${ROOT}/d`))) reads++;
            return value.call(target, paths);
          };
        },
      });
      const { kernel, fs, prepare } = await booted(t, extra, { ...options, meta });
      await fs.mkdir(`${ROOT}/d`);
      const got = {};
      const costs = async (mount, bases) => {
        await mount.fresh();
        for (const kind of KINDS) for (const base of bases) await cost(mount, kind, base);
      };
      const cost = async (mount, kind, base) => {
        const counts = [];
        for (const times of [0, 1, 5]) {
          const go = await prepare(kind, base, 'none', times);
          reads = 0;
          mount.calls.length = 0;
          await go().catch(() => {});
          counts.push(base === ROOT ? reads : mount.calls.length);
        }
        got[`${kind} on ${base}`] = counts.map((n) => n - counts[0]);
      };
      await costs(await driverMount(kernel, {}), [ROOT, MOUNT]);
      const first = options.users === 'off' ? 1 : 2;
      const free = {
        [`${UNTRACKED} on ${ROOT}`]: [0, 0, 0],
        [`${UNTRACKED} on ${MOUNT}`]: [0, 0, 0],
      };
      const paid = (kind, n) => ({
        [`${kind} on ${ROOT}`]: [0, n, n],
        [`${kind} on ${MOUNT}`]: [0, 2 * n, 2 * n],
      });
      assert.deepEqual(got, {
        ...paid(PREOPEN, first),
        ...free,
        ...paid(HELD, options.users === 'off' ? 0 : first),
      });
      const checked = [];
      for (const keys of [false, true]) {
        await kernel.umount(MOUNT);
        await costs(await driverMount(kernel, { checkedChmod: true, keys }), [MOUNT]);
        checked.push({ ...got });
      }
      assert.deepEqual(checked[1], checked[0]);
    }
  );
}

for (const [route, extra, options, how] of ROUTES)
  test(
    `${route}: on a hostfs folder whose directories have a directoryKey but no inode, fstat of an open directory or the cwd preopen describes that one, also at its new name, and never another that took its name (#2837)`,
    how,
    async (t) => {
      const host = memoryHost(serveHostfsPort, { binds: true });
      t.after(() => host.close());
      const { kernel, run } = await booted(t, extra, {
        ...options,
        hostfs: async () => host.grant(),
      });
      let mounted = false;
      const fresh = async () => {
        if (mounted) await kernel.umount(MOUNT);
        for (const name of host.list('')) host.remove(name);
        host.make('d');
        host.chmod('d', 0o711);
        await kernel.mount({ type: 'hostfs', source: 'project', target: MOUNT });
        mounted = true;
      };
      const got = {};
      for (const kind of KINDS) {
        got[kind] = [];
        for (const [step, change] of [
          ['none'],
          ['move'],
          ['remove'],
          [
            'outside',
            async () => {
              host.replace('d');
              await kernel.chmod(`${MOUNT}/d`, 0o755);
            },
          ],
        ]) {
          await fresh();
          got[kind].push(await run(kind, MOUNT, step, change));
        }
      }
      const answers = [OPEN, ['another inode', '711', 'nlink 1'], REMOVED, OTHER];
      assert.deepEqual(got, each(answers));
    }
  );

for (const [route, extra, options, how] of ROUTES)
  test(
    `${route}: fstat of an open directory on a hostfs folder keeps answering when its directoryKey changes but its inode does not, as when a Mac moves a creation time (#2837)`,
    how,
    async (t) => {
      const host = memoryHost(serveHostfsPort, { binds: true, numbered: true });
      t.after(() => host.close());
      const { kernel, run } = await booted(t, extra, {
        ...options,
        hostfs: async () => host.grant(),
      });
      host.make('d');
      host.chmod('d', 0o711);
      await kernel.mount({ type: 'hostfs', source: 'project', target: MOUNT });
      const rekeyed = async () => {
        host.rekey('d');
        await kernel.chmod(`${MOUNT}/d`, 0o711);
      };
      const got = {};
      for (const kind of KINDS) got[kind] = await run(kind, MOUNT, 'outside', rekeyed);
      assert.deepEqual(got, each(OPEN));
    }
  );

async function answered(ask) {
  for (const deadline = Date.now() + 20_000; Date.now() < deadline; await sleep(20))
    if (await ask().catch(() => false)) return;
  assert.fail('the folder was never granted again');
}

for (const [route, extra, options, how] of ROUTES)
  test(
    `${route}: once a hostfs folder with checkedChmod is granted again, fstat of a directory opened before still describes it, and is ENOENT if its inode shows that it was replaced since (#2837)`,
    how,
    async (t) => {
      const got = {};
      for (const numbered of [true, false]) {
        const host = memoryHost(serveHostfsPort, { binds: true, numbered });
        t.after(() => host.close());
        let grants = 0;
        const { kernel, run } = await booted(t, extra, {
          ...options,
          hostfs: async () => {
            grants++;
            return host.grant();
          },
        });
        const again = async (mode) => {
          const before = grants;
          host.connection(before - 1).drop();
          await answered(async () => {
            await kernel.chmod(`${MOUNT}/d`, mode);
            return host.calls.some(
              ({ op, connection }) => op === 'setattr' && connection >= before
            );
          });
        };
        for (const kind of KINDS)
          for (const [name, replaced] of [
            ['same', false],
            ['replaced', true],
          ]) {
            for (const old of host.list('')) host.remove(old);
            host.make('d');
            host.chmod('d', 0o711);
            await kernel.mount({ type: 'hostfs', source: 'project', target: MOUNT });
            got[`${kind}, ${numbered ? 'inode' : 'no inode'}, ${name}`] = await run(
              kind,
              MOUNT,
              'outside',
              async () => {
                if (replaced) host.replace('d');
                await again(replaced ? 0o755 : 0o711);
              }
            );
            await kernel.umount(MOUNT);
          }
      }
      const wanted = {};
      for (const kind of KINDS) {
        wanted[`${kind}, inode, same`] = OPEN;
        wanted[`${kind}, inode, replaced`] = OTHER;
        wanted[`${kind}, no inode, same`] = OPEN;
        wanted[`${kind}, no inode, replaced`] = ['the same inode', '755', 'nlink 1'];
      }
      assert.deepEqual(got, wanted);
    }
  );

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

const EMSCRIPTEN = [
  ['with its glue', {}, false],
  ["with emscripten: 'kernel'", { emscripten: 'kernel' }, false],
  ['on the async (JSPI) host', { emscripten: 'kernel', blocking: 'async' }, NO_JSPI],
];

for (const [name, options, skip] of EMSCRIPTEN)
  test(`Emscripten ${name}: fstat of an open directory describes the directory that was opened, after the root replaced it behind the kernel and after a rename on a driver without inodes (#2837)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const root = memoryRoot();
    const { kernel } = await booted(t, '', { users: 'off', ...options, root });
    await install(kernel, 'wasm-bash', 'wasm-coreutils');
    await driverMount(kernel, { inodes: false });
    const shell = async (base, steps) => {
      const show = "stat -L -c '%a %h' /proc/self/fd/3";
      const script = `cd ${base}; mkdir -m 711 d; exec 3< d; ${show}; ${steps}; ${show}`;
      const r = await kernel.run(['bash', '-c', script], { cwd: '/' });
      return `${r.stdout}${r.stderr}`;
    };
    setTestSyscallHook(async (call) => {
      if (call.path !== '/tmp/now') return;
      setTestSyscallHook(undefined);
      const parent = await dirAt(root, ROOT);
      await (await parent.getDirectoryHandle('d')).move(parent, 'old');
      await parent.getDirectoryHandle('d', { create: true });
    });
    const outside = await shell(ROOT, 'mkdir /tmp/now');
    setTestSyscallHook(undefined);
    assert.deepEqual(
      [outside, await shell(MOUNT, 'mv d old; mkdir d')],
      ['711 1\n755 1\n', '711 1\n711 1\n']
    );
  });

const PACKAGES = `set -e
mkdir -p tree/a/b; echo one > tree/a/one; echo two > tree/a/b/two; chmod 750 tree/a
cp -a tree copy; mv copy moved; ls -lR moved > /dev/null
stat -c %a moved/a; (cd moved && cat a/b/two)
tar cf /tmp/t.tar tree; mkdir out; tar xf /tmp/t.tar -C out; cat out/tree/a/one
rsync -a tree/ synced/; rsync -a --delete tree/ synced/; cat synced/a/b/two
rm -r moved out; mkdir repo; cd repo
git init -q .; git config user.name t; git config user.email t@t
mkdir -p d/e; echo x > d/e/f; git add .; git commit -qm one; git mv d g; git status --short
git clean -fdq; rm -rf ../tree ../synced; ls ..; echo done`;

for (const [name, options, skip] of EMSCRIPTEN)
  test(`Emscripten ${name}: coreutils, tar, rsync and git work on a driver without inodes or checkedChmod (#2837)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const { kernel } = await booted(t, '', { users: 'off', ...options });
    await install(kernel, 'wasm-bash', 'wasm-coreutils', 'wasm-tar', 'wasm-rsync', 'wasm-git');
    await driverMount(kernel, { inodes: false });
    assert.deepEqual(await kernel.run(['bash', '-c', PACKAGES], { cwd: MOUNT }), {
      status: 0,
      stdout: '750\ntwo\none\ntwo\nR  d/e/f -> g/e/f\nrepo\ndone\n',
      stderr: '',
    });
  });

const STAYED = `cd repo; git init -q .; git config user.name t; git config user.email t@t
echo one > one; mkdir sub; echo two > sub/two; git add .; git commit -qm one; cd sub; exec 3< .
stat -L -c %i /proc/self/fd/3; mkdir /tmp/now
stat -L -c %i /proc/self/fd/3; stat -c %i .; pwd; ls; ls /proc/self/fd/3; ls -d ../one; cat two
echo three > three; mkdir made; git add .; git status --short; git commit -qm two; git log --format=%s
cd ..; ls; cd sub; rm three; git status --short; echo done`;

for (const [name, options, skip] of EMSCRIPTEN)
  for (const checkedChmod of [true, false])
    test(`Emscripten ${name}: a shell that stayed in a linked folder ${checkedChmod ? 'with' : 'without'} checkedChmod while it was granted again goes on there, with bash, ls, stat and git (#2837)`, {
      ...TIMEOUT,
      skip,
    }, async (t) => {
      const dir = await fsp.mkdtemp(join(tmpdir(), 'slicc-granted-again-'));
      t.after(() => fsp.rm(dir, { recursive: true, force: true }));
      await fsp.mkdir(join(dir, 'repo'));
      const proxy = await hostfsProxy({
        folders: { project: dir },
        capabilities: { checkedChmod },
      });
      t.after(() => proxy.close());
      const { kernel } = await booted(t, '', {
        users: 'off',
        ...options,
        hostfs: (n) => proxy.grant(n),
      });
      await install(kernel, 'wasm-bash', 'wasm-coreutils', 'wasm-git');
      await kernel.mount({ type: 'hostfs', source: 'project', target: MOUNT });
      let again = false;
      setTestSyscallHook(async (call) => {
        if (again || call.path !== '/tmp/now') return;
        again = true;
        await proxy.stop();
        proxy.revoke();
        await proxy.start();
        await answered(() => kernel.readFile(`${MOUNT}/repo/one`));
      });
      const r = await kernel.run(['bash', '-c', STAYED], { cwd: MOUNT });
      setTestSyscallHook(undefined);
      const { ino } = await fsp.stat(join(dir, 'repo/sub'));
      assert.equal(again, true);
      assert.deepEqual(r, {
        status: 0,
        stdout: [ino, ino, ino, `${MOUNT}/repo/sub`, 'two', 'two', '../one', 'two', 'A  three']
          .concat(['two', 'one', 'one', 'sub', ' D three', 'done', ''])
          .join('\n'),
        stderr: '',
      });
    });

async function driverMount(kernel, { checkedChmod = false, inodes = true, keys = false }) {
  const handlers = tmpfs();
  handlers.mount = undefined;
  const calls = [];
  const { getattr } = handlers;
  handlers.getattr = async (path) => {
    calls.push(`getattr ${path}`);
    const { ino, ...attr } = await getattr(path);
    if (keys && attr.kind === 'directory') attr.directoryKey = `key of ${ino}`;
    return inodes ? { ...attr, ino } : attr;
  };
  const { readdir } = handlers;
  handlers.readdir = async (path) => {
    calls.push(`readdir ${path}`);
    const list = await readdir(path);
    return inodes ? list : list.map(({ name, kind }) => ({ name, kind }));
  };
  const capabilities = { checkedMkdir: true, chmod: true, owners: true, attrTtl: 0, checkedChmod };
  await kernel.mount(
    inProcessMount({ type: 'memory', source: 'none', target: MOUNT }, { handlers, capabilities })
  );
  return {
    calls,
    handlers,
    fresh: async () => {
      for (const path of ['/old', '/d']) await handlers.rmdir(path).catch(() => {});
      await handlers.mkdir('/d');
      await handlers.setattr('/d', { mode: 0o711 });
    },
    replace: async () => {
      await handlers.rename('/d', '/old');
      await handlers.mkdir('/d');
    },
  };
}
