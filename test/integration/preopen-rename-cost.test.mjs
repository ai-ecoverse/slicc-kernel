import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { FdTable, heldFile } from '../../src/kernel/fd-table.ts';
import { Launcher } from '../../src/launcher.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { dispatchSyncFs } from '../../src/realm/sync-fs-dispatch.ts';
import { mintSyncFsToken, revokeSyncFsToken } from '../../src/realm/sync-fs-token-registry.ts';

test('ordinary file renames need no preopen lstat; a preopen moved by a different client is still busy at its new name', async (t) => {
  const disk = new OpfsFs(memoryRoot());
  const launcher = new Launcher({ fs: disk, users: 'off', createWorker: assert.fail });
  t.after(() => launcher.unmountAll());
  const { fs } = launcher;
  await fs.mkdir('/top');
  await fs.mkdir('/work/deep', { recursive: true });
  const st = await fs.stat('/top');
  const fds = new FdTable();
  fds.install(heldFile({ dir: '/top', preopen: '/top', rootId: `${st.dev ?? 0}:${st.ino}` }));
  t.after(() => fds.closeAll());
  const look = t.mock.method(fs, 'lstat');
  const token = mintSyncFsToken({ fs, cwd: '/', preopened: fds.preopened.bind(fds) });
  t.after(() => revokeSyncFsToken(token));
  const rename = (from, to) => dispatchSyncFs({ token, op: 'rename', path: from, arg2: to });
  await fs.writeFile('/work/a', 'bytes');
  look.mock.resetCalls();
  assert.ok((await rename('/work/a', '/work/b')).ok);
  assert.deepEqual(
    look.mock.calls.map((c) => c.arguments[0]),
    []
  );
  await fs.rename('/top', '/work/deep/newname');
  await fs.mkdir('/top');
  assert.ok((await rename('/top', '/work/replacement')).ok);
  assert.equal((await rename('/work/deep/newname', '/work/moved')).errno, 'EBUSY');
  assert.equal((await rename('/work/replacement', '/work/deep/newname')).errno, 'EBUSY');
  await fs.symlink('/work/deep', '/alias');
  assert.equal((await rename('/alias/newname', '/other')).errno, 'EBUSY');
  assert.equal((await rename('/work/b', '/alias/newname')).errno, 'EISDIR');
  assert.equal((await rename('/missing', '/missing')).errno, 'ENOENT');
});

for (const exists of [false, true]) {
  test(`queued WASI rename checks the current source in its destination slot (initially ${exists ? 'present' : 'absent'})`, {
    timeout: 15000,
  }, async (t) => {
    const disk = new OpfsFs(memoryRoot());
    const launcher = new Launcher({ fs: disk, users: 'off', createWorker: assert.fail });
    t.after(() => launcher.unmountAll());
    const { fs, nodes } = launcher;
    await fs.mkdir('/work');
    const from = '/work/source',
      to = '/work/destination';
    if (exists) await fs.mkdir(from);
    await fs.mkdir('/work/staged');
    const pinned = (await fs.stat('/work/staged')).ino;
    const token = mintSyncFsToken({ fs, cwd: '/', preopened: (_name, id) => id === `0:${pinned}` });
    t.after(() => revokeSyncFsToken(token));
    const blocked = Promise.withResolvers(),
      release = Promise.withResolvers(),
      enqueued = Promise.withResolvers();
    const slot = fs.exclusive(
      to,
      async () => {
        blocked.resolve();
        await release.promise;
      },
      false
    );
    await blocked.promise;
    const enqueue = nodes.onEntry.bind(nodes);
    t.mock.method(nodes, 'onEntry', (key, op) => {
      const result = enqueue(key, op);
      if (key === to) enqueued.resolve();
      return result;
    });
    const move = disk.rename.bind(disk);
    const attempted = [];
    t.mock.method(disk, 'rename', (a, b) => {
      if (b === to) {
        attempted.push(a);
        throw new Error('unexpected storage mutation');
      }
      return move(a, b);
    });
    const result = dispatchSyncFs({ token, op: 'rename', path: from, arg2: to });
    try {
      await enqueued.promise;
      await fs.rename('/work/staged', from);
    } finally {
      release.resolve();
      await slot;
    }
    assert.equal((await result).errno, 'EBUSY');
    assert.deepEqual(attempted, []);
    assert.equal((await fs.stat(from)).ino, pinned);
    assert.equal(await fs.exists(to), false);
  });
}

test('WASI rename reports a non-directory destination parent before testing directory ancestry', async (t) => {
  const launcher = new Launcher({
    fs: new OpfsFs(memoryRoot()),
    users: 'off',
    createWorker: assert.fail,
  });
  t.after(() => launcher.unmountAll());
  const { fs } = launcher;
  await fs.mkdir('/work/d/child', { recursive: true });
  await fs.writeFile('/work/d/f', 'data');
  const token = mintSyncFsToken({ fs, cwd: '/', preopened: () => false });
  t.after(() => revokeSyncFsToken(token));
  const run = (to) => dispatchSyncFs({ token, op: 'rename', path: '/work/d', arg2: to });
  assert.equal((await run('/work/d/f/new')).errno, 'ENOTDIR');
  assert.equal((await run('/work/d/child/new')).errno, 'EINVAL');
  assert.equal(await fs.readFile('/work/d/f'), 'data');
});
