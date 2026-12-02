import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Dac } from '../../src/fs/dac.ts';
import { userCred } from '../../src/kernel/cred.ts';
import { dispatchSyncFs } from '../../src/realm/sync-fs-dispatch.ts';
import { mintSyncFsToken, revokeSyncFsToken } from '../../src/realm/sync-fs-token-registry.ts';

test('only well-formed detached inode checks can reach the audit hook', async (t) => {
  const audits = [];
  const token = mintSyncFsToken({
    cwd: '/',
    fs: { resolvePath: (_, p) => p, stat: assert.fail, lstat: assert.fail },
    cred: () => userCred(17, 21),
    dac: new Dac(
      'report',
      (d) => audits.push(d),
      () => {}
    ),
    pid: 4,
  });
  t.after(() => revokeSyncFsToken(token));
  const inode = { uid: 0, gid: 0, mode: 0o100600, readonly: false };
  const send = (detached, mode = 0, op = 'access') =>
    dispatchSyncFs({ token, path: '/gone', op, detached, mode });
  for (const bad of [
    null,
    false,
    0,
    'open',
    {},
    { op: 'read', inode },
    { op: 'fchmod' },
    { op: 'open', inode: null },
  ])
    assert.equal((await send(bad)).errno, 'EINVAL');
  for (const [field, value] of [
    ['uid', undefined],
    ['gid', -1],
    ['uid', 0xffffffff],
    ['mode', 0o200000],
    ['mode', 1.5],
    ['mode', NaN],
    ['gid', '2'],
    ['readonly', 1],
    ['readonly', undefined],
  ]) {
    assert.equal(
      (await send({ op: 'open', inode: { ...inode, [field]: value } })).errno,
      'EINVAL',
      field
    );
  }
  assert.equal((await send({ op: 'fchmod', inode }, 1)).errno, 'EINVAL');
  assert.equal((await send({ op: 'open', inode }, '0')).errno, 'EINVAL');
  assert.equal((await send({ op: 'open', inode }, 0, 'stat')).errno, 'EINVAL');
  assert.deepEqual(audits, []);
  assert.equal((await send({ op: 'open', inode })).ok, true);
  assert.equal((await send({ op: 'fchmod', inode })).ok, true);
  assert.deepEqual(
    audits.map((d) => [d.pid, d.uid, d.op, d.errno]),
    [
      [4, 17, 'open', 'EACCES'],
      [4, 17, 'fchmod', 'EPERM'],
    ]
  );
});
