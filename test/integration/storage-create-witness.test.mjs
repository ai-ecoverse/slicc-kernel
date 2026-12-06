import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { directoryRef } from '../../src/fs/types.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

const owner = { uid: 12, gid: 13, mode: 0o600 };

for (const portable of [false, true]) {
  test(`the ${portable ? 'portable' : 'native-claim'} root returns the file handle acquired inside create, not the next occupant of its name`, {
    timeout: 10_000,
  }, async (t) => {
    const root = memoryRoot(),
      meta = new MemoryMeta(),
      channel = crypto.randomUUID();
    const dir = await root.getDirectoryHandle('work', { create: true });
    if (portable) dir.createExclusiveChild = undefined;
    const disk = new OpfsFs(root, meta, channel),
      peer = new OpfsFs(root, meta, channel);
    assert.ok(await peer.peers().joined());
    assert.ok(await disk.peers().joined());
    disk.trackOwners();
    const path = '/work/note',
      parent = (await disk.stat('/work'))[directoryRef];
    const land = Promise.withResolvers(),
      finish = Promise.withResolvers(),
      update = meta.update.bind(meta);
    t.mock.method(meta, 'update', async (at, change) => {
      await update(at, change);
      if (at === path) {
        land.resolve();
        await finish.promise;
      }
    });
    let done = false;
    const request = disk.createExclusive(path, owner, { parent }, 'witness').finally(() => {
      done = true;
    });
    let original, committed;
    try {
      await Promise.race([
        land.promise,
        request.then(() => assert.fail('returned before stamping')),
      ]);
      assert.equal(done, false);
      original = await dir.getFileHandle('note');
      [committed] = await meta.fresh([path]);
      await original.move(dir, 'first');
      await dir.getFileHandle('note', { create: true });
    } finally {
      finish.resolve();
    }
    const file = await request;
    assert.ok(file);
    assert.equal(typeof file.fid, 'string');
    assert.equal(file.path, path);
    assert.equal(file.heldFile, original);
    assert.notEqual(file.heldFile, await dir.getFileHandle('note'));
    assert.deepEqual(
      [committed.uid, committed.gid, committed.mode, committed.fid],
      [owner.uid, owner.gid, owner.mode, file.fid]
    );
    assert.equal(disk.fileIdWrites(), 1);
  });
}

test('only an explicit witness request assigns a sidecar id, without reopening or resolving the child', async (t) => {
  const root = memoryRoot(),
    meta = new MemoryMeta(),
    disk = new OpfsFs(root, meta);
  const resolve = t.mock.method(root, 'resolve'),
    open = t.mock.method(root, 'getFileHandle');
  assert.equal(await disk.createExclusive('/ordinary'), undefined);
  assert.equal(disk.fileIdWrites(), 0);
  assert.equal((await meta.fresh(['/ordinary']))[0]?.fid, undefined);
  const calls = resolve.mock.callCount(),
    lookups = open.mock.callCount();
  resolve.mock.resetCalls();
  open.mock.resetCalls();
  const file = await disk.createExclusive('/new', undefined, undefined, 'witness');
  assert.ok(file);
  assert.equal(resolve.mock.callCount(), calls);
  assert.equal(open.mock.callCount(), lookups);
  assert.ok(resolve.mock.calls.every(({ arguments: [handle] }) => handle.kind === 'directory'));
  assert.equal((await meta.fresh(['/new']))[0].fid, file.fid);
  assert.equal(file.heldFile, await root.getFileHandle('new'));
  assert.deepEqual(Object.keys(file).sort(), ['fid', 'heldFile', 'path']);
  assert.equal(disk.fileIdWrites(), 1);
  assert.equal(await disk.createExclusive('/ordinary-again'), undefined);
  assert.equal(disk.fileIdWrites(), 1);
});

test('two exclusive claims yield one witness; a collision, stale parent or failed metadata commit yields none', async (t) => {
  const root = memoryRoot(),
    meta = new MemoryMeta(),
    disk = new OpfsFs(root, meta);
  const dir = await root.getDirectoryHandle('docs', { create: true }),
    parent = (await disk.stat('/docs'))[directoryRef];
  const make = (name) => disk.createExclusive('/docs/' + name, owner, { parent }, 'witness');
  const raced = await Promise.allSettled([make('one'), make('one')]);
  const made = raced.filter((r) => r.status === 'fulfilled'),
    lost = raced.filter((r) => r.status === 'rejected');
  assert.equal(made.length, 1);
  assert.equal(lost.length, 1);
  assert.equal(lost[0].reason.code, 'EEXIST');
  assert.ok(made[0].value);
  assert.equal(made[0].value.heldFile, await dir.getFileHandle('one'));
  const update = meta.update.bind(meta);
  t.mock.method(meta, 'update', (path, fn) =>
    path === '/docs/full'
      ? Promise.reject(Object.assign(new Error('full'), { code: 'ENOSPC' }))
      : update(path, fn)
  );
  await assert.rejects(make('full'), { code: 'ENOSPC' });
  assert.equal((await meta.fresh(['/docs/full']))[0]?.fid, undefined);
  await dir.move(root, 'moved');
  const next = await root.getDirectoryHandle('docs', { create: true });
  await assert.rejects(make('wrong-parent'), { code: 'ESTALE' });
  assert.deepEqual(await Array.fromAsync(next.keys()), []);
  assert.equal(disk.fileIdWrites(), 1);
});

test('the metadata stamp returns the live id chosen by the transaction and never reuses a vacated id', async (t) => {
  const root = memoryRoot(),
    meta = new MemoryMeta(),
    disk = new OpfsFs(root, meta);
  await meta.update('/retired', () => ({
    path: '/retired',
    vacated: true,
    ino: 57,
    fid: 'retired-id',
  }));
  const renewed = await disk.createExclusive('/retired', undefined, undefined, 'witness');
  assert.ok(renewed);
  assert.notEqual(renewed.fid, 'retired-id');
  assert.equal(renewed.fid, (await meta.fresh(['/retired']))[0].fid);
  const update = meta.update.bind(meta);
  let observed,
    assigning = false;
  t.mock.method(meta, 'update', async (path, fn) => {
    if (path === '/binding' && !assigning) {
      assigning = true;
      observed = await disk.bindId(path);
    }
    return update(path, fn);
  });
  const bound = await disk.createExclusive('/binding', owner, undefined, 'witness');
  assert.equal(typeof observed, 'string');
  assert.equal(bound.fid, observed);
  assert.equal((await meta.fresh(['/binding']))[0].fid, observed);
  assert.equal(disk.fileIdWrites(), 2);
});

test('a special node cannot yield a regular-file witness; ordinary FIFO creation is unchanged', async () => {
  const disk = new OpfsFs(memoryRoot());
  for (const kind of ['fifo', 'socket']) {
    const node = { ...owner, [kind]: true };
    await assert.rejects(disk.createExclusive('/special', node, undefined, 'witness'), {
      code: 'EINVAL',
    });
    assert.equal(await disk.exists('/special'), false);
  }
  assert.equal(await disk.createExclusive('/pipe', { ...owner, fifo: true }), undefined);
  assert.ok((await disk.stat('/pipe')).isFifo);
  assert.equal(disk.fileIdWrites(), 0);
});
