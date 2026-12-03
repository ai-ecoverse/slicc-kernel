import assert from 'node:assert/strict';
import { test } from 'node:test';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { IndexedDbMeta, openMeta, openMetaDb } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

function holdCompletion(t, db, mode) {
  const held = Promise.withResolvers(),
    released = Promise.withResolvers();
  const transaction = db.transaction.bind(db);
  let active = true;
  t.mock.method(db, 'transaction', (...args) => {
    const tx = transaction(...args);
    if (!active || tx.mode !== mode) return tx;
    active = false;
    let listener;
    Object.defineProperty(tx, 'oncomplete', {
      get: () => listener,
      set(callback) {
        listener = (event) => {
          held.resolve();
          void released.promise.then(() => callback.call(tx, event));
        };
      },
    });
    return tx;
  });
  return { held: held.promise, release: released.resolve };
}

test('a fresh metadata read can hold its completion while a peer commits a new value', {
  timeout: 5000,
}, async (t) => {
  const factory = new IDBFactory(),
    name = crypto.randomUUID();
  const db = await openMetaDb(name, factory),
    reader = new IndexedDbMeta(db),
    peer = await openMeta(name, factory);
  t.after(() => {
    reader.close();
    peer.close();
  });
  await peer.update('/item', () => ({ path: '/item', ino: 1 }));
  const gate = holdCompletion(t, db, 'readonly');
  const reading = reader.fresh(['/item']);
  try {
    assert.equal(
      await Promise.race([gate.held.then(() => 'held'), reading.then(() => 'returned')]),
      'held'
    );
    await peer.update('/item', () => ({ path: '/item', ino: 2 }));
  } finally {
    gate.release();
  }
  assert.equal((await reading)[0].ino, 1);
  assert.equal((await reader.fresh(['/item']))[0].ino, 2);
});

test('a failed directory clock reservation does not fail a file write or unlink after the physical change', async (t) => {
  const db = await openMetaDb(crypto.randomUUID(), new IDBFactory()),
    meta = new IndexedDbMeta(db),
    fs = new OpfsFs(memoryRoot(), meta);
  t.after(() => meta.close());
  await fs.mkdir('/p');
  await fs.flushing.dir;
  await fs.writeFile('/p/old', 'old');
  await fs.flushing.dir;
  const transaction = db.transaction.bind(db);
  let armed = true,
    failures = 0;
  t.mock.method(db, 'transaction', (...args) => {
    if (armed && args[1] === 'readwrite') {
      armed = false;
      failures++;
      throw new DOMException('clock is full', 'QuotaExceededError');
    }
    return transaction(...args);
  });
  await fs.writeFile('/p/new', 'complete');
  await fs.flushing.dir;
  assert.equal(await fs.readFile('/p/new'), 'complete');
  armed = true;
  await fs.rm('/p/old', { file: true });
  await fs.flushing.dir;
  assert.equal(await fs.exists('/p/old'), false);
  assert.equal(failures, 2);
  armed = true;
  await assert.rejects(
    fs.chmod('/p', 0o700),
    (error) => error.code === 'ENOSPC' && error.message.includes('/p')
  );
  assert.equal(failures, 3);
});

test('an ordered move reports the cause of its joined transaction abort', async (t) => {
  const meta = await openMeta(crypto.randomUUID(), new IDBFactory());
  t.after(() => meta.close());
  await meta.update('/source', () => ({ path: '/source', ino: 7 }));
  const cause = new Error('invalid source metadata');
  await assert.rejects(
    meta.withDirectoryOrder(42, ['/source'], () =>
      meta.move('/source', '/dest', () => {
        throw cause;
      })
    ),
    (err) => err === cause
  );
  assert.deepEqual(
    (await meta.fresh(['/source', '/dest'])).map((e) => e?.ino),
    [7, undefined]
  );
});

test('joined directory writes and their ordering operation observe the same commit', {
  timeout: 5000,
}, async (t) => {
  const db = await openMetaDb(crypto.randomUUID(), new IDBFactory()),
    meta = new IndexedDbMeta(db);
  t.after(() => meta.close());
  const gate = holdCompletion(t, db, 'readwrite');
  const done = [];
  const ordered = meta
    .withDirectoryOrder(70, ['/a', '/b'], (order) =>
      Promise.all(
        ['/a', '/b'].map((path) =>
          meta.update(path, () => ({ path, mtimeAt: order })).then(() => done.push(path))
        )
      )
    )
    .then(() => done.push('order'));
  try {
    assert.equal(
      await Promise.race([gate.held.then(() => 'held'), ordered.then(() => 'returned')]),
      'held'
    );
    assert.deepEqual(done, []);
  } finally {
    gate.release();
  }
  await ordered;
  assert.equal(done.pop(), 'order');
  assert.deepEqual(done.sort(), ['/a', '/b']);
  assert.deepEqual(
    (await meta.fresh(['/a', '/b'])).map((x) => x.mtimeAt),
    [70000, 70000]
  );
});
