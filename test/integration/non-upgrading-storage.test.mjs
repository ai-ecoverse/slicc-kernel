import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MessageChannel } from 'node:worker_threads';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { META_DB, openMetaDb } from '../../src/fs/meta.ts';
import { rootId } from '../../src/fs/roots.ts';
import { indexedDbCaStore } from '../../src/kernel/net/realm-ca.ts';
import { writeMetadata } from '../../src/meta.ts';
import { openMedia } from '../../src/mount/media.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { serveKernel } from '../../src/serve.ts';

const request = (req) =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
async function future(factory, name) {
  const req = factory.open(name, 2);
  req.onupgradeneeded = () => {
    req.result.createObjectStore('sentinel').put('only future data', 'sentinel');
  };
  (await request(req)).close();
}
async function check(factory, name) {
  const names = await factory.databases();
  assert.deepEqual(
    names.filter((d) => d.name === name),
    [{ name, version: 2 }]
  );
  const db = await request(factory.open(name, 2));
  try {
    assert.deepEqual([...db.objectStoreNames], ['sentinel']);
    assert.equal(
      await request(db.transaction('sentinel').objectStore('sentinel').get('sentinel')),
      'only future data'
    );
  } finally {
    db.close();
  }
}
for (const entry of ['metadata', 'media', 'ca', 'registry'])
  test('an ordinary ' + entry + ' open cannot upgrade or replace a future database', async (t) => {
    const factory = new IDBFactory(),
      root = memoryRoot(),
      name = entry === 'registry' ? 'slicc-kernel-roots' : 'future-' + entry;
    await root.getFileHandle('f', { create: true });
    await future(factory, name);
    const before = await factory.databases();
    if (entry === 'ca') {
      const old = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
      Object.defineProperty(globalThis, 'indexedDB', { value: factory, configurable: true });
      t.after(() => Object.defineProperty(globalThis, 'indexedDB', old));
    }
    const op =
      entry === 'metadata'
        ? () =>
            writeMetadata(root, [{ path: '/f', mode: 0o777 }], {
              metadata: name,
              indexedDB: factory,
            })
        : entry === 'media'
          ? () => openMedia(name, factory)
          : entry === 'ca'
            ? () => indexedDbCaStore(name).get('realm')
            : () => rootId(factory, root, undefined, async () => root);
    await assert.rejects(op(), { name: 'VersionError' });
    await assert.rejects(op(), { name: 'VersionError' });
    assert.deepEqual(await factory.databases(), before);
    await check(factory, name);
  });
test('legacy seeding does not mint a new sidecar or write a root record after VersionError', async () => {
  const factory = new IDBFactory(),
    root = memoryRoot();
  await root.getFileHandle('used', { create: true });
  await future(factory, META_DB);
  for (const _ of [1, 2])
    await assert.rejects(
      rootId(factory, root, undefined, async () => root),
      { name: 'VersionError' }
    );
  assert.deepEqual(
    (await factory.databases()).map((d) => d.name).sort(),
    [META_DB, 'slicc-kernel-roots'].sort()
  );
  const db = await request(factory.open('slicc-kernel-roots', 1));
  try {
    assert.deepEqual(await request(db.transaction('roots').objectStore('roots').getAll()), []);
  } finally {
    db.close();
  }
  await check(factory, META_DB);
});
test('a future seed target closes the source connection, without rekeying or populating the target', async (t) => {
  const factory = new IDBFactory(),
    root = memoryRoot(),
    id = crypto.randomUUID(),
    name = META_DB + ':' + id;
  await root.getFileHandle('used', { create: true });
  (await openMetaDb(META_DB, factory)).close();
  await future(factory, name);
  t.mock.method(crypto, 'randomUUID', () => id);
  await assert.rejects(
    rootId(factory, root, undefined, async () => root),
    { name: 'VersionError' }
  );
  await check(factory, name);
  let blocked = false;
  const req = factory.open(META_DB, 2);
  req.onblocked = () => {
    blocked = true;
  };
  const db = await request(req);
  db.close();
  assert.equal(blocked, false);
});
test('ordinary kernel init refuses an incompatible metadata DB before opening media or setting up the filesystem', async (t) => {
  const factory = new IDBFactory(),
    root = memoryRoot(),
    name = 'ordinary-init';
  await future(factory, name);
  const { port1, port2 } = new MessageChannel();
  t.after(() => {
    port1.close();
    port2.close();
  });
  let media = 0;
  serveKernel(port1, {
    storage: async () => root,
    metadata: async (n) => {
      await openMetaDb(n, factory);
      assert.fail('should refuse metadata');
    },
    media: async () => {
      media++;
      assert.fail();
    },
    createWorker: assert.fail,
  });
  const reply = new Promise((resolve) => port2.once('message', resolve));
  port2.postMessage({ id: 1, op: 'init', metadata: name });
  assert.match((await reply).error, /version/i);
  assert.equal(media, 0);
  assert.deepEqual(await Array.fromAsync(root.keys()), []);
  await check(factory, name);
});
