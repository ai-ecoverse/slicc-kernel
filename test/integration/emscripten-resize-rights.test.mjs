import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { compileFunction } from 'node:vm';
import { createNodeKernel } from '../../dist/node.js';
import { directoryAliases } from '../../src/realm/live-directory.ts';
import { createLiveVfsPlugin, finalDots } from '../../src/realm/live-vfs-fs.ts';
import { createSyncSabTransport } from '../../src/realm/sync-sab-bridge.ts';
import {
  encodeSabResult,
  SAB_I_CHUNK,
  SAB_I_SEQ,
  SAB_I_STATE,
  SAB_I_STATUS,
  SAB_I_TOTAL,
  SAB_STATE_READY,
  sabViews,
} from '../../src/realm/sync-sab-wire.ts';

async function glueFs() {
  const glue = await readFile(new URL('fixtures/dotaccess/bin/dotaccess', import.meta.url), 'utf8');
  const load = compileFunction(`${glue}\nreturn FS;`, ['Module', 'require', '__dirname']);
  return load({ instantiateWasm: () => ({}) }, createRequire(import.meta.url), '.');
}

test('opening, checking and closing a glue directory lease does not refetch unrelated directory metadata with an idle peer', async (t) => {
  const fs = await glueFs();
  t.mock.method(performance, 'now', () => 1000);
  const counts = new Map();
  let generation = 0;
  const bridge = {
    changes: {
      foreign: () => true,
      now: () => generation,
      renames: () => 0,
      changedSince: () => ({ now: 0, changed: false }),
    },
    fromDirectory: () => bridge,
    stat: () => ({ isDirectory: true, isFile: false, size: 0, mode: 0o755, ino: 1 }),
    lstat(path) {
      counts.set(path, (counts.get(path) ?? 0) + 1);
      return { ...this.stat(), ino: path === '/w/other' ? 2 : 3 };
    },
  };
  const sab = new SharedArrayBuffer(65536);
  const { header, window } = sabViews(sab);
  const ops = [];
  const transport = createSyncSabTransport(sab, {
    postMessage({ id, req }) {
      ops.push(req.op);
      const value =
        req.op === 'fd-reserve'
          ? 9
          : req.op === 'fd-directory-route'
            ? { root: '/w/held', id: '0:3' }
            : req.op === 'fd-directory-state'
              ? { path: '/w/held', stat: { ...bridge.stat(), ino: 3, mtimeMs: generation } }
              : null;
      const { status, payload } = encodeSabResult({ ok: true, kind: 'json', json: value });
      window.set(payload);
      header[SAB_I_CHUNK] = header[SAB_I_TOTAL] = payload.length;
      header[SAB_I_STATUS] = status;
      header[SAB_I_SEQ] = id;
      header[SAB_I_STATE] = SAB_STATE_READY;
    },
  });
  fs.mkdir('/w');
  fs.mount(createLiveVfsPlugin(fs), { root: '/w', bridge }, '/w');
  directoryAliases(fs, transport, 1);
  fs.stat('/w/other');
  const before = counts.get('/w/other');
  const dir = fs.open('/w/held', 'r');
  fs.stat('/w/other');
  dir.sliccDirectory.current();
  assert.equal(dir.sliccDirectory.name(), '/w/held');
  for (generation = 1; generation <= 3; generation++) {
    assert.equal(dir.sliccDirectory.stat().mtimeMs, generation);
    fs.stat('/w/other');
  }
  fs.close(dir);
  fs.stat('/w/other');
  assert.deepEqual(ops, [
    'fd-reserve',
    'fd-directory-route',
    'fd-directory-state',
    'fd-directory-state',
    'fd-directory-state',
    'fd-directory-state',
    'fd-close',
  ]);
  assert.equal(counts.get('/w/other'), before);
  transport.call({ op: 'fd-directory-state', fd: 6 }, 1000, 'ordinary directory state');
  fs.stat('/w/other');
  assert.equal(counts.get('/w/other'), before + 1);
  transport.call({ op: 'fd-close', fd: 6 }, 1000, 'close ordinary file');
  fs.stat('/w/other');
  assert.equal(counts.get('/w/other'), before + 2);
});

test('a glue directory lease reuses verified metadata and spelling only within an unchanged cache window', async (t) => {
  const fs = await glueFs();
  let now = 100,
    generation = 0,
    moves = 0,
    root = '/w/d',
    mode = 0o755;
  t.mock.method(performance, 'now', () => now);
  const st = () => ({ isDirectory: true, isFile: false, size: 0, mode, ino: 17 });
  const bridge = {
    fromDirectory: () => bridge,
    changes: { now: () => generation, renames: () => moves },
    stat: st,
    lstat: st,
  };
  const seen = [];
  directoryAliases(
    fs,
    {
      call(req) {
        seen.push(req.op);
        if (req.op === 'fd-directory-route' && !root) return { ok: false, errno: 'ENOENT' };
        const json =
          req.op === 'fd-reserve'
            ? 5
            : req.op === 'fd-directory-route'
              ? { id: '0:17', root }
              : { stat: st() };
        return { ok: true, kind: 'json', json };
      },
    },
    9
  );
  const dir = fs.sliccDirectoryHold(root, st(), bridge);
  for (let i = 0; i < 12; i++) {
    assert.equal(dir.spelling(), '/w/d');
    assert.equal(dir.stat().mode, 0o755);
  }
  assert.deepEqual(seen, ['fd-reserve', 'fd-directory-route', 'fd-directory-state']);
  root = '/w/moved';
  moves++;
  mode = 0o700;
  generation++;
  assert.equal(dir.spelling(), root);
  assert.equal(dir.stat().mode, 0o700);
  now += 101;
  assert.equal(dir.stat().mode, 0o700);
  root = '';
  assert.throws(() => dir.spelling(), { errno: 44 });
  assert.throws(() => dir.spelling(), { errno: 44 });
  dir.release();
});

test('the dirfd walker can use a named child stat but still sends mutations through the held directory', async (t) => {
  const fs = await glueFs();
  t.mock.method(performance, 'now', () => 100);
  const raw = { uid: 1, gid: 2, size: 0, isFile: false, isDirectory: true, mode: 0o755, ino: 7 };
  let gen = 0,
    childIno = 11;
  const reads = [],
    mutations = [];
  const changes = {
    now: () => gen,
    foreign: () => false,
    renames: () => 0,
    changedSince: () => ({ now: gen, changed: false }),
  };
  const file = () => ({ ...raw, ino: childIno, mode: 0o640, isFile: true, isDirectory: false });
  const bridge = {
    owners: true,
    changes,
    stat: () => raw,
    lstat: (p) => (p.endsWith('/leaf') ? file() : raw),
    fromDirectory: (route) => ({
      ...bridge,
      lstat(p) {
        reads.push(p);
        return file();
      },
      chmod(p, mode) {
        mutations.push([route.fd, p, mode]);
      },
    }),
  };
  fs.mkdir('/w');
  fs.mount(createLiveVfsPlugin(fs), { root: '/w', bridge }, '/w');
  directoryAliases(
    fs,
    {
      call: (r) => ({
        ok: true,
        kind: 'json',
        json:
          r.op === 'fd-reserve'
            ? 9
            : r.op === 'fd-directory-route'
              ? { root: '/w/d', id: '0:7' }
              : { stat: raw },
      }),
    },
    1
  );
  finalDots(fs);
  fs.sliccCred = { ruid: 1, euid: 1, rgid: 2, egid: 2, groups: [2] };
  const dir = fs.open('/w/d', 'r'),
    name = '/dev/fd/' + dir.fd + '/leaf';
  const plain = fs.lookupPath('/w/d/leaf').node;
  assert.equal(fs.stat(name).ino, 11);
  assert.deepEqual(reads, []);
  fs.chmod(name, 0o600);
  assert.deepEqual(mutations, [[9, '/w/d/leaf', 0o600]]);
  const scoped = fs.lookupPath(name).node;
  assert.notEqual(scoped, plain);
  fs.hashRemoveNode(scoped);
  childIno = 12;
  gen++;
  assert.equal(fs.stat(name).ino, 12);
  assert.deepEqual(reads, ['/w/d/leaf']);
  fs.close(dir);
});

test('the Emscripten filesystem requests write access for a pathname resize even when the file is already open', async () => {
  const fs = await glueFs();
  const checks = [];
  let refuse = false;
  let contents = Uint8Array.of(1, 2, 3, 4);
  const stat = (path) => ({
    isDirectory: path === '/work',
    isFile: path !== '/work',
    mode: path === '/work' ? 0o755 : 0o600,
    size: path === '/work' ? 0 : contents.length,
    uid: 1000,
    gid: 1000,
    ino: 10,
  });
  const bridge = {
    owners: true,
    stat,
    lstat: stat,
    readFile: () => contents.slice(),
    writeFile: (_path, bytes) => {
      assert.equal(refuse, false, 'a refused resize must never reach writeback');
      contents = bytes.slice();
    },
    hold: () => 4,
    resizeAccess(path, handle) {
      assert.equal(handle, 4);
      this.access(path, 2, 'open');
    },
    access: (path, bits, kind) => {
      checks.push([path, bits, kind]);
      if (refuse && bits & 2) throw Object.assign(new Error('refused'), { code: 'EACCES' });
    },
  };
  fs.mkdir('/work');
  fs.mount(createLiveVfsPlugin(fs), { root: '/work', bridge }, '/work');
  const reader = fs.open('/work/value', 'r');
  checks.length = 0;
  fs.truncate('/work/value', 2);
  fs.close(reader);
  assert.deepEqual(
    checks.filter(([, bits]) => bits & 2),
    [['/work/value', 2, 'open']]
  );
  assert.deepEqual([...contents], [1, 2]);
  const writer = fs.open('/work/value', 'r+');
  checks.length = 0;
  fs.ftruncate(writer.fd, 1);
  fs.close(writer);
  assert.deepEqual(
    checks.filter(([, bits]) => bits & 2),
    []
  );
  assert.deepEqual([...contents], [1]);
  const held = fs.open('/work/value', 'r+');
  refuse = true;
  assert.throws(() => fs.truncate('/work/value', 1), { errno: 2 });
  assert.equal(held.node.live.dirty, false);
  fs.close(held);
  assert.deepEqual([...contents], [1]);
});

test('fchmod on a detached read-only inode still gives EROFS when users are off', async () => {
  const fs = await glueFs();
  let gone = false;
  const stat = (path) => ({
    isDirectory: path === '/work',
    isFile: path !== '/work',
    size: 3,
    ino: 8,
    mode: 0o644,
    readonly: true,
  });
  const bridge = {
    owners: false,
    stat,
    lstat: stat,
    readFile: () => Uint8Array.of(1, 2, 3),
    unlink: () => {
      gone = true;
    },
    chmod: assert.fail,
  };
  fs.mkdir('/work');
  fs.mount(createLiveVfsPlugin(fs), { root: '/work', bridge }, '/work');
  const stream = fs.open('/work/value', 'r');
  fs.unlink('/work/value');
  assert.equal(gone, true);
  assert.equal(stream.node.live.orphan, true);
  const before = stream.node.mode;
  assert.throws(() => fs.fchmod(stream.fd, 0o600), { errno: 69 });
  assert.equal(stream.node.mode, before);
  fs.close(stream);
});

for (const op of ['truncate', 'open with O_TRUNC']) {
  test(`a cached file is not resized after the backend replaces the name: ${op}`, async () => {
    const fs = await glueFs();
    const files = new Map([
      [7, Uint8Array.of(1, 2, 3)],
      [8, Uint8Array.of(4, 5, 6)],
    ]);
    let current = 7;
    const st = (path) => ({
      isFile: path !== '/work',
      isDirectory: path === '/work',
      ino: current,
      mode: 0o777,
      size: 3,
    });
    const checked = [];
    const bridge = {
      owners: true,
      stat: st,
      lstat: st,
      readFile: () => files.get(current).slice(),
      writeFile: () => assert.fail('unexpected pathname writeback'),
      hold: () => current,
      access() {},
      resizeAccess(path, handle) {
        checked.push([path, handle, current]);
        if (handle !== current) throw Object.assign(new Error('stale'), { code: 'ESTALE' });
      },
      pinned: () => ({
        readFile: () => Uint8Array.of(1, 2, 3),
        writeFile: () => assert.fail('unexpected held writeback'),
      }),
    };
    fs.mkdir('/work');
    fs.mount(createLiveVfsPlugin(fs), { root: '/work', bridge }, '/work');
    const reader = fs.open('/work/item', 'r');
    current = 8;
    assert.throws(
      () => (op === 'truncate' ? fs.truncate('/work/item', 0) : fs.open('/work/item', 513)),
      { errno: 72 }
    );
    assert.deepEqual(checked, [['/work/item', 7, 8]]);
    assert.equal(reader.node.live.dirty, false);
    fs.close(reader);
    assert.deepEqual([...files.get(7)], [1, 2, 3]);
    assert.deepEqual([...files.get(8)], [4, 5, 6]);
  });
}

for (const [where, options] of [
  ['glue', {}],
  ['kernel', { emscripten: 'kernel' }],
  ['JSPI', { emscripten: 'kernel', blocking: 'async' }],
]) {
  for (const users of ['off', 'enforce']) {
    test(`ordinary and path-only descriptors have distinct resize errors (${where}, users ${users})`, {
      skip: options.blocking && typeof WebAssembly.Suspending !== 'function',
    }, async (t) => {
      const kernel = await createNodeKernel({ users, ...options });
      t.after(() => kernel.terminate());
      const fixture = new URL('fixtures/pathtrunc/', import.meta.url);
      for (const file of ['package.json', 'bin/pathtrunc', 'bin/pathtrunc.wasm']) {
        await kernel.writeFile(
          `/node_modules/pathtrunc/${file}`,
          await readFile(new URL(file, fixture))
        );
      }
      if (users === 'enforce') await kernel.users.add({ name: 'cone' });
      const cwd = users === 'enforce' ? '/home/cone' : '/tmp';
      const as = users === 'enforce' ? { user: 'cone', cwd } : { cwd };
      const r = await kernel.run(['pathtrunc', 'rights', 'mine'], as);
      assert.deepEqual(
        { status: r.status, stdout: r.stdout },
        { status: 0, stdout: 'reader Invalid argument\npath Bad file descriptor\nwriter ok\n' },
        r.stderr
      );
      assert.equal(new TextDecoder().decode(await kernel.readFile(cwd + '/mine')), 'abc');
      if (users === 'enforce') {
        const path = '/tmp/readonly';
        const setup = await kernel.run(['pathtrunc', 'readonly', path], { cwd: '/' });
        assert.equal(setup.status, 0, setup.stderr);
        const check = await kernel.run(['pathtrunc', 'check', path], as);
        assert.deepEqual(
          { status: check.status, stdout: check.stdout },
          { status: 0, stdout: 'Permission denied\n' },
          check.stderr
        );
        assert.equal(new TextDecoder().decode(await kernel.readFile(path)), 'abc');
      }
    });
  }
}
