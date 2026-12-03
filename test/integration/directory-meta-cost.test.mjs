import assert from 'node:assert/strict';
import { test } from 'node:test';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { IndexedDbMeta, openMeta, openMetaDb } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

for (const owners of [false, true]) {
  test(`mkdir -p stamps the inode and owner in at most one entry update (owners ${owners ? 'on' : 'off'})`, async (t) => {
    const meta = await openMeta(crypto.randomUUID(), new IDBFactory());
    const fs = new OpfsFs(memoryRoot(), meta, undefined, { locks: null });
    t.after(async () => {
      await fs.flushing.dir;
      meta.close();
    });
    if (owners) fs.trackOwners();
    const entries = t.mock.method(meta, 'update');
    const owner = { uid: 17, gid: 23, mode: 0o750 };
    const writes = [],
      allWrites = [];
    const inos = [];
    for (const reused of [false, true]) {
      if (reused) await fs.rm('/tree', { recursive: true });
      await fs.mkdir('/tree');
      await fs.flushing.dir;
      const before = entries.mock.callCount(),
        total = meta.transactions().writes;
      await fs.mkdir('/tree/child', { recursive: true, owner });
      await fs.flushing.dir;
      allWrites.push(meta.transactions().writes - total);
      writes.push(entries.mock.callCount() - before);
      const st = await fs.stat('/tree/child');
      inos.push(st.ino);
      assert.equal(st.mode & 0o7777, owners ? 0o750 : 0o755);
      if (owners) assert.deepEqual([st.uid, st.gid], [17, 23]);
    }
    assert.notEqual(inos[0], inos[1]);
    assert.deepEqual(writes, [owners ? 1 : 0, 1]);
    assert.deepEqual(allWrites, [owners ? 2 : 1, 2]);
  });
}

test('ordering and an ordinary directory metadata write share one IndexedDB transaction', async (t) => {
  const db = await openMetaDb(crypto.randomUUID(), new IDBFactory());
  const meta = new IndexedDbMeta(db),
    fs = new OpfsFs(memoryRoot(), meta);
  t.after(() => meta.close());
  await fs.mkdir('/p');
  await fs.flushing.dir;
  const tx = t.mock.method(db, 'transaction');
  for (const mutate of [
    () => fs.mkdir('/p/sub'),
    () => fs.createExclusive('/p/new'),
    () => fs.chmod('/p', 0o711),
    () => fs.utimes('/p', new Date(4), new Date(5)),
  ]) {
    tx.mock.resetCalls();
    await mutate();
    await fs.flushing.dir;
    assert.equal(tx.mock.calls.filter((c) => c.arguments[1] === 'readwrite').length, 1);
  }
});

for (const workload of ['create', 'unlink']) {
  test(`300 ${workload === 'create' ? 'parallel file creates' : 'sequential file removals'} take at most two IndexedDB write transactions`, async (t) => {
    const db = await openMetaDb(crypto.randomUUID(), new IDBFactory());
    const meta = new IndexedDbMeta(db),
      fs = new OpfsFs(memoryRoot(), meta);
    t.after(() => meta.close());
    await fs.mkdir('/tree');
    await fs.flushing.dir;
    const paths = Array.from({ length: 300 }, (_, i) => `/tree/f${i}`);
    const create = () => Promise.all(paths.map((path) => fs.writeFile(path, '')));
    if (workload === 'unlink') {
      await create();
      await fs.flushing.dir;
    }
    const tx = t.mock.method(db, 'transaction');
    if (workload === 'create') await create();
    else for (const path of paths) await fs.rm(path, { file: true });
    await fs.flushing.dir;
    assert.equal((await fs.readdir('/tree')).length, workload === 'create' ? 300 : 0);
    const writes = tx.mock.calls.filter((c) => c.arguments[1] === 'readwrite').length;
    assert.ok(writes > 0 && writes <= 2, `${workload}: ${writes} readwrite transactions`);
  });
}

async function removalSnapshot(t, owners) {
  const root = memoryRoot(),
    factory = new IDBFactory(),
    name = crypto.randomUUID();
  const a = await openMeta(name, factory),
    b = await openMeta(name, factory);
  const fs = new OpfsFs(root, a, name, { locks: null }),
    peer = new OpfsFs(root, b, name, { locks: null });
  t.after(async () => {
    await fs.flushing.dir;
    a.close();
    b.close();
  });
  const bus = new BroadcastChannel(name);
  t.after(() => bus.close());
  const ready = Promise.withResolvers();
  fs.peers().watch((crowded) => {
    if (crowded)
      void fs
        .peers()
        .joined()
        .then((joined) => {
          if (joined) ready.resolve();
        });
  });
  await ready.promise;
  if (owners) {
    fs.trackOwners();
    peer.trackOwners();
  }
  const held = ['/tree/d/a', '/tree/d/b', '/tree/other/c'];
  const owner = { uid: 99, gid: 4, mode: 0o711 };
  await fs.mkdir('/tree', { owner });
  for (const p of held) await fs.mkdir(p, { recursive: true });
  for (let i = 0; i < 24; i++) await fs.mkdir('/tree/unheld/n' + i, { recursive: true });
  await fs.mkdir('/barrier');
  peer.directoryHolds((p) => (p === '/tree' ? [...held, held[0], '/tree/missing'] : []));
  const before = await Promise.all(held.map((p) => fs.stat(p)));
  const expected = new Map(held.map((p, i) => [p, before[i]]));
  const notices = [],
    done = Promise.withResolvers();
  t.after(
    peer.remoteChanges((c) => {
      if (c.removed?.directoryPath === '/tree') notices.push(c);
      if (c.removed?.directoryPath === '/barrier') done.resolve();
    })
  );
  const fresh = t.mock.method(a, 'fresh');
  const get = t.mock.method(a, 'get');
  a.forgetTrees(['/tree']);
  await fs.rm('/tree', { recursive: true });
  const batches = fresh.mock.calls.map((c) => c.arguments[0]);
  const reads = get.mock.calls.map((c) => c.arguments[0]);
  assert.equal(batches.length, 1, JSON.stringify({ fresh: batches, get: reads }));
  assert.deepEqual(
    [...batches[0]].sort(),
    [...(owners ? ['/', '/tree/d', '/tree/other'] : []), '/tree', ...held].sort()
  );
  assert.ok(!reads.some((paths) => held.some((p) => paths.includes(p))), JSON.stringify(reads));
  await fs.rm('/barrier');
  await done.promise;
  assert.equal(notices.length, 1);
  const [{ removed, descendants }] = notices;
  assert.equal(removed.uid, owners ? 99 : undefined);
  assert.deepEqual(descendants.map((s) => s.directoryPath).sort(), held);
  for (const s of descendants) {
    const st = expected.get(s.directoryPath);
    assert.deepEqual(
      [s.ino, s.uid, s.gid, s.mode, +s.mtime],
      [st.ino, st.uid, st.gid, st.mode, +st.mtime]
    );
  }
}

for (const owners of [false, true]) {
  test(
    `recursive removal takes one fresh metadata snapshot and publishes one removal notice for multiple held descendants (owners ${owners ? 'on' : 'off'})`,
    {
      timeout: 10000,
    },
    (t) => removalSnapshot(t, owners)
  );
}
