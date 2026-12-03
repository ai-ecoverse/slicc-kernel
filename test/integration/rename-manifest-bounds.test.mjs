import assert from 'node:assert/strict';
import { test } from 'node:test';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { sqliteMeta } from '../../src/cloudflare/sqlite-meta.ts';
import { MemoryMeta, openMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { sqlStorage } from './cf/sqlite-root-adapter.mjs';

async function largeTree(root, fs) {
  await fs.mkdir('/old');
  await fs.mkdir('/new');
  await fs.writeFile('/old/file', 'kept');
  const src = await root.getDirectoryHandle('old');
  src.move = undefined;
  const file = await src.getFileHandle('file');
  file.move = undefined;
  const nested = '馬'.repeat(48),
    deep = Array(6).fill(nested).join('/');
  let dir = src;
  for (let i = 0; i < 6; i++) dir = await dir.getDirectoryHandle(nested, { create: true });
  for (let i = 0; i < 550; i++) await dir.getDirectoryHandle('child' + i, { create: true });
  return { dir, deep, src };
}

for (const [kind, channel] of [
  ['private', undefined],
  ['coordinated', crypto.randomUUID()],
  ['SQLite', undefined],
  ['IndexedDB', undefined],
]) {
  test(
    'a large ' + kind + ' copy stores each entry once and replays indexed cleanup',
    async (t) => {
      const sql = kind === 'SQLite' ? sqlStorage() : undefined;
      if (sql) t.after(() => sql.close());
      const factory = kind === 'IndexedDB' ? new IDBFactory() : undefined;
      const open = async () => {
        const db = await openMeta('manifest-read-batch', factory);
        t.after(() => db.close());
        return db;
      };
      const root = memoryRoot(),
        meta = sql ? sqliteMeta(sql) : factory ? await open() : new MemoryMeta(),
        fs = new OpfsFs(root, meta, channel);
      const { dir, deep, src } = await largeTree(root, fs);
      t.mock.method(fs, 'cleanSource', async () => {});
      await fs.rename('/old', '/new');
      const [intent] = await meta.under('/.slicc-renames'),
        [mark] = await meta.get(['/old']);
      assert.equal(intent.path, mark.copyCommit.intent);
      assert.equal(mark.copyCommit.indexed, true);
      assert.equal(intent.rename.copiedEntries, undefined);
      assert.ok(Buffer.byteLength(JSON.stringify(mark.copyCommit.entries)) <= 256 * 1024);
      const rows = (await meta.all()).filter((e) => e.copyStamp),
        prefix = 'rename-manifest:' + intent.path;
      const paths = mark.copyCommit.entries
        .map((e) => e.path)
        .concat(rows.map((e) => e.path.slice(prefix.length)));
      assert.ok(rows.length > 64);
      assert.equal(paths.length, 558);
      assert.equal(new Set(paths).size, 558);
      const indexed = rows.at(-1).path.slice(prefix.length).split('/').at(-1);
      await dir.removeEntry(indexed);
      const replacement = await dir.getDirectoryHandle(indexed, { create: true });
      const late = Array.from({ length: 130 }, (_, i) => 'late' + i);
      for (const [i, name] of late.entries())
        await (i % 2
          ? dir.getFileHandle(name, { create: true })
          : dir.getDirectoryHandle(name, { create: true }));
      const reader = sql ? sqliteMeta({ ...sql }) : factory ? await open() : meta;
      const reads = [],
        trips = [],
        get = reader.get.bind(reader);
      const count = () => sql?.counted.statements ?? reader.transactions?.().reads ?? 0;
      const observed = t.mock.method(reader, 'get', async (keys) => {
        if (!keys[0]?.startsWith(prefix + '/')) return get(keys);
        reads.push([...keys]);
        const before = count(),
          result = await get(keys);
        trips.push(count() - before);
        return result;
      });
      const durableKey = reader.recoveryRead ? 'recoveryRead' : 'fresh',
        readOwnership = reader[durableKey].bind(reader);
      let owned = 0,
        ownershipTrips = 0;
      const ownerReads = t.mock.method(reader, durableKey, async (paths) => {
        if (paths.length !== 2 || paths[0] !== '/old' || paths[1] !== intent.path)
          return readOwnership(paths);
        owned++;
        const before = count(),
          result = await readOwnership(paths);
        ownershipTrips += count() - before;
        return result;
      });
      const watch = (handle, method) => t.mock.method(Object.getPrototypeOf(handle), method),
        handles = [
          watch(root, 'getDirectoryHandle'),
          watch(root, 'getFileHandle'),
          watch(root, 'getUniqueId'),
        ];
      const file = await src.getFileHandle('file');
      const fileId = watch(file, 'getUniqueId'),
        snap = watch(file, 'getFile');
      const again = new OpfsFs(root, reader),
        remove = again.removeReserved.bind(again);
      let measured;
      t.mock.method(again, 'removeReserved', async (...args) => {
        const metrics = [...handles, fileId, snap],
          before = metrics.map((m) => m.mock.callCount());
        try {
          return await remove(...args);
        } finally {
          measured = metrics.map((m, i) => m.mock.callCount() - before[i]);
        }
      });
      await again.reconcile();
      for (const m of [...handles, fileId, snap, ownerReads, observed]) m.mock.restore();
      const ancestors = deep.split('/').length,
        expectedUnlinks = paths.length - ancestors - 1;
      assert.equal(owned, expectedUnlinks);
      if (sql || factory) assert.equal(ownershipTrips, owned);
      const [directories, files, dirIds, fileIds, filesRead] = measured;
      const directoryOpens = paths.length + expectedUnlinks - 1;
      assert.equal(directories, directoryOpens);
      assert.equal(files, 2);
      assert.equal(dirIds, directoryOpens);
      assert.equal(fileIds, 2);
      assert.equal(filesRead, 2);
      assert.equal(reads.flat().length, rows.length + late.length);
      assert.equal(new Set(reads.flat()).size, rows.length + late.length);
      assert.ok(reads.every((batch) => batch.length <= 64));
      if (sql || factory) assert.deepEqual(trips, Array(reads.length).fill(1));
      assert.ok(reads.length <= Math.ceil((rows.length + late.length) / 64) + 1);
      assert.equal(await dir.getDirectoryHandle(indexed), replacement);
      assert.deepEqual((await Array.fromAsync(dir.keys())).sort(), [indexed, ...late].sort());
      assert.equal(await again.readFile('/new/file'), 'kept');
      assert.equal((await again.readdir('/new/' + deep)).length, 550);
      assert.equal(await root.getDirectoryHandle('old'), src);
      await assert.rejects(again.mkdir('/old'), { code: 'EBUSY' });
      await dir.removeEntry(indexed);
      for (const name of late) await dir.removeEntry(name);
      await again.reconcile();
      assert.equal(await again.exists('/old'), false);
      assert.deepEqual(await meta.under(prefix), []);
      assert.deepEqual(await meta.under('/.slicc-renames'), []);
    }
  );
}

test('an interrupted overflow batch rolls back the private target and its manifest rows', async () => {
  const root = memoryRoot(),
    meta = new MemoryMeta(),
    fs = new OpfsFs(root, meta);
  await largeTree(root, fs);
  const batches = [],
    write = fs.meta.updateMany.bind(fs.meta);
  fs.meta.updateMany = async (changes) => {
    if (changes[0].path.startsWith('rename-manifest:')) {
      batches.push(changes.length);
      if (batches.length === 2)
        throw Object.assign(new Error('metadata capacity'), { code: 'ENOSPC' });
    }
    return write(changes);
  };
  await assert.rejects(fs.rename('/old', '/new'), { code: 'ENOSPC' });
  assert.deepEqual(batches, [64, 64]);
  assert.equal(await fs.readFile('/old/file'), 'kept');
  assert.deepEqual(await fs.readdir('/new'), []);
  assert.deepEqual(await meta.under('/.slicc-renames'), []);
  assert.equal(
    (await meta.all()).some((e) => e.copyStamp),
    false
  );
});

for (const protocol of ['private', 'coordinated']) {
  test('a legacy ' + protocol + ' intent cannot recopy into a reused destination', async () => {
    const root = memoryRoot(),
      meta = new MemoryMeta(),
      fs = new OpfsFs(root, meta);
    await fs.mkdir('/old');
    await fs.writeFile('/old/keep', 'old data');
    await fs.mkdir('/new');
    await fs.writeFile('/new/keep', 'new data');
    await fs.chmod('/new/keep', 0o640);
    const path = '/.slicc-renames/legacy',
      ino = (await fs.stat('/old')).ino;
    await meta.update(path, () => ({
      path,
      rename: {
        from: '/old',
        to: '/new',
        at: 1,
        root: { ino },
        ...(protocol === 'private' ? { privateCopy: true } : {}),
      },
    }));
    await meta.update('/old', () => ({ path: '/old', vacated: true, ino: 33 }));
    await meta.update('/new', () => ({ path: '/new', ino: 77, mode: 0o751 }));
    const again = new OpfsFs(root, meta);
    await again.reconcile();
    await again.reconcile();
    assert.equal(await again.readFile('/new/keep'), 'new data');
    assert.equal((await again.stat('/new/keep')).mode & 0o777, 0o640);
    assert.equal((await again.stat('/new')).ino, 77);
    assert.equal((await again.stat('/new')).mode & 0o777, 0o751);
    const old = await root.getDirectoryHandle('old');
    await assert.rejects(again.mkdir('/old'), { code: 'EBUSY' });
    await assert.rejects(again.rm('/old', { recursive: true }), { code: 'EBUSY' });
    const saved = await (await (await old.getFileHandle('keep')).getFile()).text();
    assert.equal(saved, 'old data');
    await old.removeEntry('keep');
    const restarted = new OpfsFs(root, meta);
    await restarted.reconcile();
    await assert.rejects(root.getDirectoryHandle('old'), { name: 'NotFoundError' });
    assert.deepEqual(await meta.under(path), []);
    await restarted.mkdir('/old');
    await restarted.writeFile('/old/keep', 'new source');
    await restarted.reconcile();
    assert.equal(await restarted.readFile('/old/keep'), 'new source');
    assert.equal(await restarted.readFile('/new/keep'), 'new data');
  });
}

for (const channel of [undefined, crypto.randomUUID()])
  test(
    'replay recognizes a source generation vacated before the ' +
      (channel ? 'coordinated' : 'private') +
      ' intent',
    async (t) => {
      const root = memoryRoot(),
        meta = new MemoryMeta(),
        fs = new OpfsFs(root, meta, channel);
      await fs.mkdir('/old');
      await fs.writeFile('/old/file', 'bytes');
      (await root.getDirectoryHandle('old')).move = undefined;
      await meta.update('/old', () => ({ path: '/old', vacated: true, ino: 9123 }));
      const guarded = t.mock.method(meta, 'move', async () => {
        throw Object.assign(new Error('interrupted'), { code: 'EIO' });
      });
      await assert.rejects(fs.rename('/old', '/new'), { code: 'EIO' });
      guarded.mock.restore();
      const [intent] = await meta.under('/.slicc-renames');
      assert.equal(intent.rename.root.ino, 9123);
      const again = new OpfsFs(root, meta);
      await again.reconcile();
      assert.deepEqual(await meta.under('/.slicc-renames'), []);
      assert.equal(await again.readFile('/new/file'), 'bytes');
      assert.equal(await again.exists('/old'), false);
    }
  );

test('unverified cleanup preserves a replacement file and releases a source the host explicitly removed', async () => {
  const root = memoryRoot(),
    meta = new MemoryMeta(),
    fs = new OpfsFs(root, meta);
  await fs.writeFile('/old', 'keep this file');
  await fs.writeFile('/new', 'committed');
  const path = '/.slicc-renames/unverified';
  await meta.update('/old', () => ({ path: '/old', vacated: true, ino: 42 }));
  await meta.update(path, () => ({
    path,
    rename: { from: '/old', to: '/new', at: 1, sourceCleanup: 42, unverifiedSource: true },
  }));
  await fs.reconcile();
  await assert.rejects(fs.rm('/old', { recursive: true }), { code: 'EBUSY' });
  assert.equal(await (await (await root.getFileHandle('old')).getFile()).text(), 'keep this file');
  assert.equal((await meta.under(path)).length, 1);
  await root.removeEntry('old');
  const after = new OpfsFs(root, meta);
  await after.reconcile();
  assert.deepEqual(await meta.under(path), []);
  assert.equal(await after.readFile('/new'), 'committed');
  await after.writeFile('/old', 'new generation');
  assert.equal(await after.readFile('/old'), 'new generation');
});

test('an older cleanup-only intent retains its original embedded manifest', async () => {
  const root = memoryRoot(),
    meta = new MemoryMeta(),
    fs = new OpfsFs(root, meta);
  await fs.mkdir('/a');
  await fs.writeFile('/a/f', 'old');
  await fs.mkdir('/b');
  await fs.writeFile('/b/f', 'edited');
  const dir = await root.getDirectoryHandle('a'),
    f = await dir.getFileHandle('f'),
    snap = await f.getFile();
  const entries = [
    { path: '', kind: 'directory', id: await dir.getUniqueId() },
    {
      path: '/f',
      kind: 'file',
      id: await f.getUniqueId(),
      size: snap.size,
      mtime: snap.lastModified,
    },
  ];
  const path = '/.slicc-renames/previous';
  await meta.update('/a', () => ({ path: '/a', vacated: true, ino: 12 }));
  await meta.update(path, () => ({
    path,
    rename: { at: 1, from: '/a', to: '/b', sourceCleanup: 12, copiedEntries: entries },
  }));
  await fs.reconcile();
  assert.equal(await fs.exists('/a'), false);
  assert.equal(await fs.readFile('/b/f'), 'edited');
  assert.deepEqual(await meta.under(path), []);
});
