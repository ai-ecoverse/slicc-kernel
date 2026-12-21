import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import wabtInit from 'wabt';
import { attachKernel, createNodeKernel, memoryRoot } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { directoryRef } from '../../src/fs/types.ts';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const TIMEOUT = { timeout: 300_000 };
const JSPI =
  typeof WebAssembly.Suspending === 'function' && typeof WebAssembly.promising === 'function';
const NO_JSPI = JSPI ? false : 'this Node has no WebAssembly.Suspending (JSPI)';

async function install(kernel, name, skip) {
  const base = new URL(`${name}/`, modules);
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    const rel = relative(fileURLToPath(base), file);
    if (skip?.test(rel)) continue;
    await kernel.writeFile(`/node_modules/@ai-ecoverse/${name}/${rel}`, await readFile(file));
  }
}

async function booted(t, options = {}) {
  const root = memoryRoot();
  const kernel = await createNodeKernel({ root, ...options });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
  const py = (lines, options = {}) =>
    kernel.run(['python3', '-c', [...PRELUDE, ...lines].join('\n')], { cwd: '/', ...options });
  const made = await py([
    "for p in ['/w/a/d', '/w/b', '/top']: os.makedirs(p, exist_ok=True)",
    "for p in ['/w/a/d', '/top']: os.chmod(p, 0o755)",
  ]);
  assert.equal(made.status, 0, made.stderr);
  return { kernel, root, py };
}

const PRELUDE = [
  'import errno, os, stat, time',
  "m = lambda p: oct(stat.S_IMODE(os.stat(p).st_mode)) if os.path.exists(p) else 'absent'",
  'def ch(fd):',
  '    try:',
  '        os.fchmod(fd, 0o701)',
  "        return 'ok'",
  '    except OSError as e:',
  '        return errno.errorcode[e.errno]',
  'def wait():',
  "    print('ready', flush=True)",
  "    while not os.path.exists('/tmp/go'): time.sleep(0.01)",
  'def preopen(path):',
  '    for fd in range(3, 64):',
  "        if os.path.lexists(f'/proc/self/fd/{fd}') and os.readlink(f'/proc/self/fd/{fd}') == path:",
  '            return fd',
];

const OPEN = "fd = os.open('/w/a/d', os.O_RDONLY | os.O_DIRECTORY)";

async function dirAt(root, path) {
  let dir = root;
  for (const part of path.split('/').filter(Boolean)) dir = await dir.getDirectoryHandle(part);
  return dir;
}

async function paused(kernel, run, change) {
  let out = '';
  const ready = Promise.withResolvers();
  const ran = run({
    onStdout: (text) => {
      out += text;
      if (out.includes('ready\n')) ready.resolve();
    },
  });
  await Promise.race([ready.promise, ran]);
  await change();
  await kernel.writeFile('/tmp/go', '');
  const r = await ran;
  return { ...r, stdout: out.replace('ready\n', '') };
}

const ROUTES = [
  ['users off', { users: 'off' }, false],
  ['users on', { users: 'enforce' }, false],
  ['users on, JSPI', { users: 'enforce', blocking: 'async', emscripten: 'kernel' }, NO_JSPI],
];

for (const [route, options, skip] of ROUTES) {
  test(`WASIX, ${route}: fd_chmod on the cwd preopen changes the cwd the program had when it was moved away and its name made again, not the new directory; unmoved, it changes the cwd (#2726)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const { py } = await booted(t, options);
    const moved = await py(
      [
        "os.rename('/w/a/d', '/w/b/d'); os.mkdir('/w/a/d', 0o755)",
        "print(ch(3), m('/w/b/d'), m('/w/a/d'))",
      ],
      { cwd: '/w/a/d' }
    );
    assert.deepEqual(moved, { status: 0, stdout: 'ok 0o701 0o755\n', stderr: '' });
    const still = await py(["print(ch(3), m('/w/a/d'))"], { cwd: '/w/a/d' });
    assert.deepEqual(still, { status: 0, stdout: 'ok 0o701\n', stderr: '' });
  });

  test(`WASIX, ${route}: fd_chmod on a top-level preopen is ENOENT once that directory was moved away and made its name again, and both keep their modes; untouched, it changes it (#2726)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const { kernel, py } = await booted(t, options);
    const client = await attachKernel(await kernel.connect());
    const moved = await paused(
      kernel,
      (more) =>
        py(["fd = preopen('/top')", 'wait()', "print(ch(fd), m('/moved'), m('/top'))"], more),
      async () => {
        await client.fs.rename('/top', '/moved');
        await client.fs.mkdir('/top');
      }
    );
    assert.deepEqual(moved, { status: 0, stdout: 'ENOENT 0o755 0o755\n', stderr: '' });
    const still = await py(["fd = preopen('/top')", "print(ch(fd), m('/top'))"]);
    assert.deepEqual(still, { status: 0, stdout: 'ok 0o701\n', stderr: '' });
  });

  test(`WASIX, ${route}: fd_chmod on an open directory that the root moved away and replaced behind the kernel changes the directory it opened, at its new name (#2726)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const { kernel, root, py } = await booted(t, options);
    const r = await paused(
      kernel,
      (more) => py([OPEN, 'wait()', "print(ch(fd), m('/w/b/d'), m('/w/a/d'))"], more),
      async () => {
        await (await dirAt(root, 'w/a/d')).move(await dirAt(root, 'w/b'), 'd');
        await (await dirAt(root, 'w/a')).getDirectoryHandle('d', { create: true });
      }
    );
    assert.deepEqual(r, { status: 0, stdout: 'ok 0o701 0o755\n', stderr: '' });
  });

  test(`WASIX, ${route}: fd_chmod on an open directory that the root removed behind the kernel is ENOENT and leaves the directory made at its name alone (#2726)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const { kernel, root, py } = await booted(t, options);
    const r = await paused(
      kernel,
      (more) => py([OPEN, 'wait()', "print(ch(fd), m('/w/a/d'))"], more),
      async () => {
        const parent = await dirAt(root, 'w/a');
        await parent.removeEntry('d', { recursive: true });
        await parent.getDirectoryHandle('d', { create: true });
      }
    );
    assert.deepEqual(r, { status: 0, stdout: 'ENOENT 0o755\n', stderr: '' });
  });

  test(`WASIX, ${route}: a directory moved away and its name made again while the program opens it is not opened as the new directory, so fd_chmod never reaches it (#2726)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const { kernel, py } = await booted(t, options);
    const client = await attachKernel(await kernel.connect());
    let pid;
    let armed = false;
    setTestSyscallHook(async (call) => {
      if (call.pid !== pid || call.op !== 'fd-reserve' || !armed) return;
      armed = false;
      await client.fs.rename('/w/a/d', '/w/b/d');
      await client.fs.mkdir('/w/a/d');
    });
    t.after(() => setTestSyscallHook(undefined));
    const r = await paused(
      kernel,
      (more) =>
        py(
          [
            'wait()',
            'try:',
            `    ${OPEN}`,
            '    r = ch(fd)',
            'except OSError as e:',
            "    r = 'open ' + errno.errorcode[e.errno]",
            "print(r, m('/w/b/d'), m('/w/a/d'))",
          ],
          {
            ...more,
            onStarted: (p) => {
              pid = p;
            },
          }
        ),
      async () => {
        armed = true;
      }
    );
    assert.deepEqual(r, { status: 0, stdout: 'open ENOENT 0o755 0o755\n', stderr: '' });
  });

  test(`WASIX, ${route}: fd_chmod on an open directory the program removed changes its retained mode and not the directory made at its name (#2726)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const { py } = await booted(t, options);
    const r = await py([
      OPEN,
      "os.rmdir('/w/a/d'); os.mkdir('/w/a/d', 0o755)",
      "print(ch(fd), oct(stat.S_IMODE(os.fstat(fd).st_mode)), m('/w/a/d'))",
    ]);
    assert.deepEqual(r, { status: 0, stdout: 'ok 0o701 0o755\n', stderr: '' });
  });
}

test(
  'WASIX, users on: fd_chmod by a user who does not own the directory is EPERM on an open directory, the cwd preopen and a top-level preopen, and changes nothing (#2726)',
  TIMEOUT,
  async (t) => {
    const { kernel, py } = await booted(t, { users: 'enforce' });
    await kernel.users.add({ name: 'cone' });
    const r = await py(
      [OPEN, "print(ch(fd), ch(3), ch(preopen('/top')), m('/w/a/d'), m('/top'), m('/tmp'))"],
      { cwd: '/tmp', user: 'cone' }
    );
    assert.deepEqual(r, {
      status: 0,
      stdout: 'EPERM EPERM EPERM 0o755 0o755 0o1777\n',
      stderr: '',
    });
  }
);

const wasi = 'wasi_snapshot_preview1';
const at = (offset, s) => `(i32.const ${offset}) (i32.const ${s.length})`;

function program(steps) {
  return `(module
    (import "${wasi}" "path_open" (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
    (import "${wasi}" "path_rename" (func $rename (param i32 i32 i32 i32 i32 i32) (result i32)))
    (import "${wasi}" "path_create_directory" (func $mkdir (param i32 i32 i32) (result i32)))
    (import "${wasi}" "proc_exit" (func $exit (param i32)))
    (import "slicc_fs" "fd_chmod" (func $fchmod (param i32 i32) (result i32)))
    (memory (export "memory") 1)
    (data (i32.const 0) "/w/a/d") (data (i32.const 16) "/w/b/d")
    (func $check (param $err i32) (if (local.get $err) (then (call $exit (i32.add (i32.const 100) (local.get $err))))))
    (func (export "_start") (local $fd i32)
      (local.set $fd (i32.const 3))
      ${steps.open ? `(call $check (call $open (i32.const 3) (i32.const 1) ${at(0, '/w/a/d')} (i32.const 2) (i64.const 0) (i64.const 0) (i32.const 0) (i32.const 200))) (local.set $fd (i32.load (i32.const 200)))` : ''}
      ${steps.move ? `(call $check (call $rename (i32.const 3) ${at(0, '/w/a/d')} (i32.const 3) ${at(16, '/w/b/d')})) (call $check (call $mkdir (i32.const 3) ${at(0, '/w/a/d')}))` : ''}
      (call $exit (call $fchmod (local.get $fd) (i32.const 449)))))`;
}

async function wasiProgram(kernel, name, steps) {
  const wabt = await wabtInit();
  const mod = wabt.parseWat(`${name}.wat`, program(steps));
  await kernel.writeFile(
    `/node_modules/${name}/package.json`,
    JSON.stringify({ slicc: { abi: 'wasi', commands: { [name]: { wasm: 'main.wasm' } } } })
  );
  await kernel.writeFile(`/node_modules/${name}/main.wasm`, mod.toBinary({}).buffer);
  mod.destroy();
}

for (const [route, options] of [
  ['users off', { users: 'off' }],
  ['users on', { users: 'enforce' }],
]) {
  test(
    `WASI, ${route}: fd_chmod on the cwd preopen and on an opened directory changes the directory each one refers to, after the program moved it away and made its name again (#2726)`,
    TIMEOUT,
    async (t) => {
      const { kernel, py } = await booted(t, options);
      await wasiProgram(kernel, 'dotchmod', { move: true });
      await wasiProgram(kernel, 'heldchmod', { open: true, move: true });
      await wasiProgram(kernel, 'stillchmod', { open: true });
      const modes = async () => (await py(["print(m('/w/b/d'), m('/w/a/d'))"])).stdout.trim();
      const dot = await kernel.run(['dotchmod'], { cwd: '/w/a/d' });
      assert.deepEqual(dot, { status: 0, stdout: '', stderr: '' });
      const afterDot = await modes();
      await py(["import shutil; shutil.rmtree('/w/b/d')", "os.chmod('/w/a/d', 0o755)"]);
      const held = await kernel.run(['heldchmod'], { cwd: '/' });
      assert.deepEqual(held, { status: 0, stdout: '', stderr: '' });
      const afterHeld = await modes();
      await py(["import shutil; shutil.rmtree('/w/b/d')", "os.chmod('/w/a/d', 0o755)"]);
      const still = await kernel.run(['stillchmod'], { cwd: '/' });
      assert.deepEqual(still, { status: 0, stdout: '', stderr: '' });
      assert.deepEqual(
        [afterDot, afterHeld, await modes()],
        ['0o701 0o755', '0o701 0o755', 'absent 0o701']
      );
    }
  );

  test(
    `WASI, ${route}: fd_chmod on an opened directory the root moved away and replaced behind the kernel changes the directory it opened (#2726)`,
    TIMEOUT,
    async (t) => {
      const { kernel, root, py } = await booted(t, options);
      await wasiProgram(kernel, 'stillchmod', { open: true });
      let pid;
      let done = false;
      setTestSyscallHook(async (call) => {
        if (call.pid !== pid || call.op !== 'fd-chmod' || done) return;
        done = true;
        await (await dirAt(root, 'w/a/d')).move(await dirAt(root, 'w/b'), 'd');
        await (await dirAt(root, 'w/a')).getDirectoryHandle('d', { create: true });
      });
      t.after(() => setTestSyscallHook(undefined));
      const r = await kernel.run(['stillchmod'], {
        cwd: '/',
        onStarted: (p) => {
          pid = p;
        },
      });
      assert.deepEqual(r, { status: 0, stdout: '', stderr: '' });
      assert.equal(done, true);
      assert.equal((await py(["print(m('/w/b/d'), m('/w/a/d'))"])).stdout, '0o701 0o755\n');
    }
  );
}

async function fdtailKernel(t, options) {
  const root = memoryRoot();
  const kernel = await createNodeKernel({ root, ...options });
  t.after(() => kernel.terminate());
  for (const file of ['package.json', 'bin/fdtail', 'bin/fdtail.wasm'])
    await kernel.writeFile(
      `/node_modules/fdtail/${file}`,
      await readFile(new URL(`fixtures/fdtail/${file}`, import.meta.url))
    );
  await install(kernel, 'wasm-coreutils');
  return { kernel, root };
}

for (const [name, options, skip] of [
  ['glue', {}, false],
  ['kernel', { emscripten: 'kernel' }, false],
  ['JSPI', { emscripten: 'kernel', blocking: 'async' }, NO_JSPI],
]) {
  test(`Emscripten ${name}: fchmod on an open directory the root moved away and replaced behind the kernel changes the directory it opened, at its new name (#2726)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const { kernel, root } = await fdtailKernel(t, { users: 'off', ...options });
    const made = await kernel.run(['mkdir', '-p', '/work'], { cwd: '/' });
    assert.equal(made.status, 0, made.stderr);
    let out = '';
    const ready = Promise.withResolvers();
    const holder = kernel.run(['fdtail', 'peer-dir-metadata'], {
      cwd: '/work',
      onStdout(s) {
        out += s;
        if (out.includes('ready\n')) ready.resolve(true);
      },
    });
    assert.equal(await Promise.race([ready.promise, holder]), true);
    const work = await dirAt(root, 'work');
    await (await work.getDirectoryHandle('before')).move(work, 'after');
    await work.getDirectoryHandle('before', { create: true });
    await kernel.writeFile('/work/go', '');
    const r = await holder;
    const modes = await kernel.run(['stat', '-c', '%n %a', '/work/after', '/work/before'], {
      cwd: '/',
    });
    assert.deepEqual([r.status, modes.stdout], [4, '/work/after 710\n/work/before 700\n']);
  });
}

function withoutDirectoryIds(root) {
  Object.defineProperty(root, 'directoryIdAt', { value: undefined });
  return root;
}

async function sharedMeta(t, options, ids) {
  const memory = ids ? memoryRoot() : withoutDirectoryIds(memoryRoot());
  const meta = new MemoryMeta();
  const kernel = await createNodeKernel({ root: memory, meta, ...options });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
  const made = await kernel.run(
    [
      'python3',
      '-c',
      "import os\nfor p in ['/w/a/d', '/w/b']: os.makedirs(p)\nos.chmod('/w/a/d', 0o755)",
    ],
    { cwd: '/' }
  );
  assert.equal(made.status, 0, made.stderr);
  const peer = new OpfsFs(memory, meta);
  let armed = false;
  const update = meta.update.bind(meta);
  meta.update = async (path, change) => {
    if (armed && path === '/w/a/d') {
      armed = false;
      await peer.rename('/w/a/d', '/w/b/d');
      await peer.mkdir('/w/a/d');
      await peer.chmod('/w/a/d', 0o755);
    }
    return update(path, change);
  };
  const modes = async () =>
    Promise.all(['/w/b/d', '/w/a/d'].map(async (p) => (await peer.stat(p)).mode & 0o7777));
  return {
    kernel,
    peer,
    meta,
    arm: () => {
      armed = true;
    },
    modes,
  };
}

const HALF_DONE = [
  ['after both of its metadata writes', false],
  ['between its two metadata writes', true],
];

for (const [route, options, skip] of ROUTES)
  for (const [when, between] of HALF_DONE)
    test(`WASIX, ${route}: fd_chmod on an open directory, on the memory root, while another frontend's rename has moved the directory but not yet its metadata, which it moves ${when}, changes the directory, and the rename carries the new mode (#2726)`, {
      ...TIMEOUT,
      skip,
    }, async (t) => {
      const shared = await sharedMeta(t, options, true);
      const move = shared.meta.move.bind(shared.meta);
      const update = shared.meta.update.bind(shared.meta);
      const entered = Promise.withResolvers();
      const release = Promise.withResolvers();
      let renaming;
      let armed = false;
      shared.meta.move = async (...args) => {
        entered.resolve();
        await release.promise;
        return move(...args);
      };
      shared.meta.update = async (path, change) => {
        await update(path, change);
        if (!armed || !['/w/a/d', '/w/b/d'].includes(path)) return;
        armed = false;
        release.resolve();
        await renaming;
      };
      const r = await paused(
        shared.kernel,
        (more) =>
          shared.kernel.run(
            ['python3', '-c', [...PRELUDE, OPEN, 'wait()', 'print(ch(fd))'].join('\n')],
            {
              cwd: '/',
              ...more,
            }
          ),
        async () => {
          renaming = shared.peer.rename('/w/a/d', '/w/b/d');
          await entered.promise;
          armed = between;
        }
      );
      release.resolve();
      await renaming;
      assert.deepEqual(
        [r, (await shared.peer.stat('/w/b/d')).mode & 0o7777],
        [{ status: 0, stdout: 'ok\n', stderr: '' }, 0o701]
      );
    });

const PEER_ROWS = [
  ['the cwd preopen', true, 'fd = 3', '/w/a/d', 'ENOENT', [0o755, 0o755]],
  [
    'an open directory, on a root whose directories have no object ids, as on Chrome OPFS,',
    false,
    OPEN,
    '/',
    'ENOENT',
    [0o755, 0o755],
  ],
  [
    'an open directory, on the memory root, which follows the directory object,',
    true,
    OPEN,
    '/',
    'ok',
    [0o701, 0o755],
  ],
];

for (const [route, options, skip] of ROUTES)
  for (const [what, ids, open, cwd, errno, modes] of PEER_ROWS)
    test(`WASIX, ${route}: when another frontend on the same metadata renames the directory away and makes its name again between the identity check and the mode write, fd_chmod on ${what} ${errno === 'ok' ? 'changes the directory it opened' : 'is ENOENT and changes neither directory'} (#2726)`, {
      ...TIMEOUT,
      skip,
    }, async (t) => {
      const shared = await sharedMeta(t, options, ids);
      const r = await paused(
        shared.kernel,
        (more) =>
          shared.kernel.run(
            ['python3', '-c', [...PRELUDE, open, 'wait()', 'print(ch(fd))'].join('\n')],
            { cwd, ...more }
          ),
        async () => shared.arm()
      );
      assert.deepEqual(
        [r, await shared.modes()],
        [{ status: 0, stdout: `${errno}\n`, stderr: '' }, modes]
      );
    });

for (const [route, options] of [
  ['users off', { users: 'off' }],
  ['users on', { users: 'enforce' }],
])
  test(
    `WASI, ${route}: when another frontend on the same metadata renames an opened directory away and makes its name again between the identity check and the mode write, on a root whose directories have no object ids, fd_chmod is ENOENT and changes neither directory (#2726)`,
    TIMEOUT,
    async (t) => {
      const shared = await sharedMeta(t, options, false);
      await wasiProgram(shared.kernel, 'stillchmod', { open: true });
      let pid;
      setTestSyscallHook((call) => {
        if (call.pid === pid && call.op === 'fd-chmod') shared.arm();
      });
      t.after(() => setTestSyscallHook(undefined));
      const r = await shared.kernel.run(['stillchmod'], {
        cwd: '/',
        onStarted: (p) => {
          pid = p;
        },
      });
      assert.deepEqual([r.status, await shared.modes()], [44, [0o755, 0o755]]);
    }
  );

test('OpfsFs chmodIdentified writes the mode only while the entry at the path still has the identity the caller checked, in the same metadata write (#2726)', async () => {
  const root = memoryRoot();
  const meta = new MemoryMeta();
  const fs = new OpfsFs(root, meta);
  const peer = new OpfsFs(root, meta);
  await fs.mkdir('/a/d', { recursive: true });
  await fs.chmod('/a/d', 0o755);
  const st = await fs.stat('/a/d');
  const mode = async (p) => (await peer.stat(p)).mode & 0o7777;
  assert.equal(await fs.chmodIdentified('/a/d', 0o755, st), true);
  assert.equal(await fs.chmodIdentified('/a/d', 0o711, st), true);
  assert.equal(await mode('/a/d'), 0o711);
  const update = meta.update.bind(meta);
  meta.update = async (path, change) => {
    meta.update = update;
    await peer.rename('/a/d', '/a/e');
    await peer.mkdir('/a/d');
    await peer.chmod('/a/d', 0o755);
    return update(path, change);
  };
  await assert.rejects(fs.chmodIdentified('/a/d', 0o701, st), { code: 'ENOENT' });
  assert.deepEqual([await mode('/a/e'), await mode('/a/d')], [0o711, 0o755]);
  await assert.rejects(fs.chmodIdentified('/a/d', 0o755, st), { code: 'ENOENT' });
  assert.equal(await mode('/a/d'), 0o755);
});

async function rootFs(t, backend) {
  if (backend === 'memory') return { root: memoryRoot() };
  const { sqliteRoot } = await import('../../src/cloudflare/sqlite-root.ts');
  const { sqlStorage } = await import('./cf/sqlite-root-adapter.mjs');
  const sql = sqlStorage();
  t.after(() => sql.close());
  return { root: sqliteRoot(sql) };
}

for (const backend of ['memory', 'SQLite']) {
  test(`on the ${backend} root, chmodDirectory changes the mode of the directory a stat was taken from wherever it is now, is ENOENT once it is removed, and declines a reference it did not hand out (#2726)`, async (t) => {
    const { root } = await rootFs(t, backend);
    const fs = new OpfsFs(root, new MemoryMeta());
    assert.equal(typeof fs.chmodDirectory, 'function');
    await fs.mkdir('/a/d', { recursive: true });
    await fs.mkdir('/b');
    await fs.chmod('/a/d', 0o755);
    const ref = (await fs.stat('/a/d'))[directoryRef];
    const a = await root.getDirectoryHandle('a');
    await (await a.getDirectoryHandle('d')).move(await root.getDirectoryHandle('b'), 'd');
    await a.getDirectoryHandle('d', { create: true });
    const seen = [];
    const at = await fs.chmodDirectory(ref, (st, path) => {
      seen.push([path, st.isDirectory]);
      return 0o701;
    });
    const mode = async (p) => (await fs.stat(p)).mode & 0o7777;
    assert.deepEqual(
      [at, seen, await mode('/b/d'), await mode('/a/d')],
      ['/b/d', [['/b/d', true]], 0o701, 0o755]
    );
    await (await root.getDirectoryHandle('b')).removeEntry('d', { recursive: true });
    await assert.rejects(
      fs.chmodDirectory(ref, () => 0o700),
      (err) => err.code === 'ENOENT'
    );
    assert.equal(await fs.chmodDirectory({}, () => 0o700), undefined);
    assert.equal(await mode('/a/d'), 0o755);
  });
}
