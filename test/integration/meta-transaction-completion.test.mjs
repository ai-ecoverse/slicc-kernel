import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { IndexedDbMeta, openMeta, openMetaDb } from '../../src/fs/meta.ts';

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
