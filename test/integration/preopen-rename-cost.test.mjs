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
