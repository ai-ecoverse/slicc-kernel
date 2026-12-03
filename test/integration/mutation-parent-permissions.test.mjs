import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Dac } from '../../src/fs/dac.ts';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { userCred } from '../../src/kernel/cred.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { dispatchSyncFs } from '../../src/realm/sync-fs-dispatch.ts';
import { mintSyncFsToken, revokeSyncFsToken } from '../../src/realm/sync-fs-token-registry.ts';

const parent = '/work/parent';
const leaf = parent + '/leaf';
const source = '/work/source';
const requests = [
  { op: 'copy', path: source, arg2: leaf, exclusive: true },
  { op: 'copy', path: source, arg2: leaf },
  { op: 'mkdir', path: leaf, exclusive: true },
  { op: 'mkdir', path: leaf },
  { op: 'create', path: leaf },
  { op: 'mkfifo', path: leaf },
  { op: 'write', path: leaf, body: Uint8Array.of(1) },
  { op: 'symlink', path: leaf, arg2: 'target' },
  { op: 'rename', path: source, arg2: leaf },
  { op: 'copy', path: source, arg2: leaf, existing: true },
  { op: 'write', path: leaf, body: Uint8Array.of(1), existing: true },
];

for (const { existing, ...req } of requests) {
  test(`the ${req.op}${req.exclusive ? ' exclusive' : ''} guard checks a peer-created ${existing ? 'read-only destination' : 'private parent'} before dispatching`, async (t) => {
    const root = memoryRoot();
    const meta = new MemoryMeta();
    const local = Object.create(meta);
    let missed = false;
    local.get = async (paths) => {
      const entries = await meta.get(paths);
      return entries.map((entry, i) => (missed && paths[i] === parent ? undefined : entry));
    };
    local.forgetTrees = (paths) => {
      if (paths.includes(parent)) missed = false;
    };
    const fs = new OpfsFs(root, local),
      peer = new OpfsFs(root, meta);
    fs.trackOwners();
    peer.trackOwners();
    const owner = { uid: 1001, gid: 1001, mode: 0o700 };
    await peer.mkdir('/work', { owner });
    await peer.writeFile(source, 'original', { ...owner, mode: 0o600 });
    t.mock.method(performance, 'now', () => 1234);
    await assert.rejects(fs.lstat(parent), { code: 'ENOENT' });
    await assert.rejects(fs.lstat(leaf), { code: 'ENOENT' });
    missed = true;
    await peer.mkdir(parent, { owner: { uid: 0, gid: 0, mode: existing ? 0o777 : 0o700 } });
    if (existing) await peer.writeFile(leaf, 'preserve', { uid: 0, gid: 0, mode: 0o400 });
    await assert.rejects(fs.lstat(parent), { code: 'ENOENT' });
    const calls = [],
      denied = [];
    for (const name of ['copyFile', 'mkdir', 'createExclusive', 'writeFile', 'symlink', 'rename']) {
      t.mock.method(fs, name, () => {
        calls.push(name);
        throw Error('mutation reached the backend');
      });
    }
    const token = mintSyncFsToken({
      fs,
      cwd: '/work',
      pid: 2,
      cred: () => userCred(1001, 1001),
      dac: new Dac('enforce', (d) => denied.push(d.uid)),
    });
    t.after(() => revokeSyncFsToken(token));
    const result = await dispatchSyncFs({ ...req, token });
    assert.equal(result.errno, 'EACCES', JSON.stringify(result));
    assert.deepEqual(calls, []);
    assert.deepEqual(denied, [1001]);
    if (existing) assert.equal(await peer.readFile(leaf), 'preserve');
    else assert.equal(await peer.exists(leaf), false);
    assert.equal(await peer.readFile(source), 'original');
  });
}
