import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { inodeOf } from '../../src/fs/types.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

async function legacy(protocol, to = '/new') {
  const root = memoryRoot(),
    meta = new MemoryMeta(),
    fs = new OpfsFs(root, meta);
  await fs.mkdir('/old');
  await fs.rename('/old', '/prior');
  const [vacated] = await meta.get(['/old']);
  await fs.mkdir('/old');
  await fs.mkdir('/old/sub');
  await fs.writeFile('/old/sub/keep', 'original bytes');
  await fs.chmod('/old/sub/keep', 0o640);
  await fs.flushing.dir;
  await meta.update('/old', () => vacated);
  const [tomb] = await meta.get(['/old']);
  assert.ok(tomb.vacated);
  assert.notEqual(tomb.ino, inodeOf('/old'));
  const path = '/.slicc-renames/legacy',
    lock = 'slicc-rename:' + crypto.randomUUID();
  await meta.update(path, () => ({
    path,
    rename: {
      from: '/old',
      to,
      at: 1,
      root: { ino: inodeOf('/old') },
      ...(protocol === 'private' ? { privateCopy: true } : { lock }),
    },
  }));
  return { root, meta, path, tomb };
}

for (const protocol of ['private', 'coordinated'])
  test(
    'replay completes an old ' +
      protocol +
      ' intent with a pre-existing source tombstone and a vacant destination',
    async () => {
      const { root, meta, path, tomb } = await legacy(protocol);
      const again = new OpfsFs(root, meta);
      await again.reconcile();
      await again.reconcile();
      assert.equal(await again.readFile('/new/sub/keep'), 'original bytes');
      assert.equal((await again.stat('/new/sub/keep')).mode & 0o777, 0o640);
      assert.equal((await again.stat('/new')).ino, tomb.ino);
      assert.equal(await again.exists('/old'), false);
      assert.deepEqual(await meta.under(path), []);
      await again.mkdir('/old');
      await again.writeFile('/old/sub', 'new generation');
      await again.reconcile();
      assert.equal(await again.readFile('/old/sub'), 'new generation');
    }
  );

for (const occupied of [
  'raw tree',
  'empty physical directory',
  'removed destination',
  'sidecar descendant',
])
  test('legacy replay preserves a ' + occupied + ' instead of claiming it', async () => {
    const { root, meta, path } = await legacy('coordinated');
    let occupant;
    if (occupied.includes('physical') || occupied === 'raw tree') {
      occupant = await root.getDirectoryHandle('new', { create: true });
      if (occupied === 'raw tree') {
        const d = await occupant.getDirectoryHandle('sub', { create: true }),
          file = await d.getFileHandle('keep', { create: true }),
          w = await file.createWritable();
        await w.write('untracked occupant');
        await w.close();
      }
    } else if (occupied === 'removed destination')
      await meta.update('/new', () => ({ path: '/new', ino: 88, vacated: true }));
    else
      await meta.update('/new/link', () => ({ path: '/new/link', dir: '/new', link: '/outside' }));
    const again = new OpfsFs(root, meta);
    await again.reconcile();
    assert.equal((await meta.under(path))[0].rename.unverifiedSource, true);
    if (occupant) {
      assert.equal(await root.getDirectoryHandle('new'), occupant);
      if (occupied === 'raw tree')
        assert.equal(await again.readFile('/new/sub/keep'), 'untracked occupant');
      else assert.deepEqual(await again.readdir('/new'), []);
    } else assert.equal(await again.exists('/new'), false);
    const old = await root.getDirectoryHandle('old'),
      sub = await old.getDirectoryHandle('sub');
    assert.equal(
      await (await (await sub.getFileHandle('keep')).getFile()).text(),
      'original bytes'
    );
    await assert.rejects(again.mkdir('/old'), { code: 'EBUSY' });
  });

test('a late file in the claimed destination is never overwritten by migration', async (t) => {
  const { root, meta, path } = await legacy('private'),
    old = await root.getDirectoryHandle('old');
  const source = await (await old.getDirectoryHandle('sub')).getFileHandle('keep'),
    read = source.getFile.bind(source);
  t.mock.method(source, 'getFile', async () => {
    const to = await root.getDirectoryHandle('new'),
      sub = await to.getDirectoryHandle('sub'),
      f = await sub.getFileHandle('keep', { create: true }),
      w = await f.createWritable();
    await w.write('late');
    await w.close();
    return read();
  });
  const again = new OpfsFs(root, meta);
  await again.reconcile();
  assert.equal(await again.readFile('/new/sub/keep'), 'late');
  assert.equal((await meta.under(path))[0].rename.unverifiedSource, true);
});

test('migration does not commit into a destination parent replaced during the copy', async (t) => {
  const { root, meta, path } = await legacy('private', '/parent/new');
  const parent = await root.getDirectoryHandle('parent', { create: true });
  const fresh = meta.fresh.bind(meta);
  let checks = 0;
  t.mock.method(meta, 'fresh', async (keys) => {
    if (keys.includes('/old') && keys.includes('/parent') && ++checks === 2) {
      await parent.move(root, 'relocated');
      const replacement = await root.getDirectoryHandle('parent', { create: true }),
        newDir = await replacement.getDirectoryHandle('new', { create: true });
      const file = await newDir.getFileHandle('peer', { create: true }),
        w = await file.createWritable();
      await w.write('other parent');
      await w.close();
    }
    return fresh(keys);
  });
  const again = new OpfsFs(root, meta);
  await again.reconcile();
  assert.equal(checks, 2);
  assert.equal((await meta.under(path))[0].rename.unverifiedSource, true);
  const recent = new OpfsFs(root, meta);
  assert.deepEqual(await recent.readdir('/parent/new'), ['peer']);
  assert.equal(await recent.readFile('/parent/new/peer'), 'other parent');
  const old = await root.getDirectoryHandle('old'),
    sub = await old.getDirectoryHandle('sub');
  assert.equal(await (await (await sub.getFileHandle('keep')).getFile()).text(), 'original bytes');
});

test('a reused destination parent is not evidence of an uncommitted rename', async () => {
  const { root, meta, path } = await legacy('coordinated', '/recreated/new');
  await root.getDirectoryHandle('recreated', { create: true });
  await meta.update('/recreated', () => ({ path: '/recreated', ino: 92, vacated: true }));
  const fs = new OpfsFs(root, meta);
  await fs.reconcile();
  assert.equal(await fs.exists('/recreated/new'), false);
  assert.equal((await meta.under(path))[0].rename.unverifiedSource, true);
});

test('an interrupted migration commits its manifest before a later replay sees a reused destination', async (t) => {
  const { root, meta, path } = await legacy('coordinated'),
    move = meta.moveIfVacant.bind(meta);
  const crash = t.mock.method(meta, 'moveIfVacant', async (...args) => {
    await move(...args);
    if (args[0] === '/old') throw Object.assign(Error('interrupted'), { code: 'EIO' });
  });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  await new OpfsFs(root, meta).reconcile();
  now = (await meta.under(path))[0].rename.retry.until;
  crash.mock.restore();
  assert.equal((await meta.get(['/old']))[0].copyCommit.intent, path);
  const peer = new OpfsFs(root, meta);
  await peer.rename('/new', '/moved');
  await peer.mkdir('/new');
  await peer.writeFile('/new/keep', 'reused');
  await peer.reconcile();
  assert.equal(await peer.readFile('/moved/sub/keep'), 'original bytes');
  assert.deepEqual(await peer.readdir('/new'), ['keep']);
  assert.equal(await peer.readFile('/new/keep'), 'reused');
  assert.deepEqual(await meta.under(path), []);
});
