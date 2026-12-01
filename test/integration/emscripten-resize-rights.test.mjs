import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { compileFunction } from 'node:vm';
import { createNodeKernel } from '../../dist/node.js';
import { createLiveVfsPlugin } from '../../src/realm/live-vfs-fs.ts';

test('the Emscripten filesystem requests write access for a pathname resize even when the file is already open', async () => {
  const glue = await readFile(new URL('fixtures/dotaccess/bin/dotaccess', import.meta.url), 'utf8');
  const load = compileFunction(`${glue}\nreturn FS;`, ['Module', 'require', '__dirname']);
  const fs = load({ instantiateWasm: () => ({}) }, createRequire(import.meta.url), '.');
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

test('a non-root process can resize via its writer, not via a read-only or O_PATH descriptor', async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  const fixture = new URL('fixtures/pathtrunc/', import.meta.url);
  for (const file of ['package.json', 'bin/pathtrunc', 'bin/pathtrunc.wasm']) {
    await kernel.writeFile(
      `/node_modules/pathtrunc/${file}`,
      await readFile(new URL(file, fixture))
    );
  }
  await kernel.users.add({ name: 'cone' });
  const r = await kernel.run(['pathtrunc', 'rights', 'mine'], { user: 'cone', cwd: '/home/cone' });
  assert.deepEqual(
    { status: r.status, stdout: r.stdout },
    { status: 0, stdout: 'reader Invalid argument\npath Bad file descriptor\nwriter ok\n' },
    r.stderr
  );
  assert.equal(new TextDecoder().decode(await kernel.readFile('/home/cone/mine')), 'abc');
});
