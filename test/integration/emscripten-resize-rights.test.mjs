import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { compileFunction } from 'node:vm';
import { createNodeKernel } from '../../dist/node.js';
import { createLiveVfsPlugin } from '../../src/realm/live-vfs-fs.ts';

async function glueFs() {
  const glue = await readFile(new URL('fixtures/dotaccess/bin/dotaccess', import.meta.url), 'utf8');
  const load = compileFunction(`${glue}\nreturn FS;`, ['Module', 'require', '__dirname']);
  return load({ instantiateWasm: () => ({}) }, createRequire(import.meta.url), '.');
}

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
