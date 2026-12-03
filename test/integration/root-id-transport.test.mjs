import assert from 'node:assert/strict';
import { test } from 'node:test';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { META_STORE, openMetaDb } from '../../src/fs/meta.ts';
import { metadataName, nameOf, rootId } from '../../src/fs/roots.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

const locks = { request: (_name, fn) => fn() };

function cloning(t) {
  const post = MessagePort.prototype.postMessage;
  const state = { refused: true };
  t.after(() => {
    MessagePort.prototype.postMessage = post;
  });
  MessagePort.prototype.postMessage = function (value, ...rest) {
    if (state.refused && value?.kind === 'directory')
      throw new DOMException('The object can not be cloned.', 'DataCloneError');
    return post.call(this, value, ...rest);
  };
  return state;
}

async function tree() {
  const top = memoryRoot();
  const a = await top.getDirectoryHandle('a', { create: true });
  const b = await a.getDirectoryHandle('b', { create: true });
  const c = await a.getDirectoryHandle('c', { create: true });
  return { top, b, c, at: async () => top };
}

test('a root saved by path keeps its id and metadata name once handles can be cloned', async (t) => {
  const state = cloning(t);
  const factory = new IDBFactory();
  const { top, b, c, at } = await tree();
  const id = (root) => rootId(factory, root, locks, at);
  const saved = await id(b);
  const name = await metadataName(top, b, id);
  state.refused = false;
  assert.equal(await id(b), saved);
  assert.equal(await metadataName(top, b, id), name);
  assert.equal(await id(await (await top.getDirectoryHandle('a')).getDirectoryHandle('b')), saved);
  assert.notEqual(await id(c), saved);
});

test('a cloneable root that the top cannot resolve does not take a saved path id', async (t) => {
  const state = cloning(t);
  const factory = new IDBFactory();
  const { b, at } = await tree();
  const saved = await rootId(factory, b, locks, at);
  state.refused = false;
  const outside = await memoryRoot().getDirectoryHandle('b', { create: true });
  const elsewhere = await rootId(factory, outside, locks, at);
  assert.notEqual(elsewhere, saved);
  const failing = async () => {
    throw new DOMException('no storage', 'SecurityError');
  };
  const unresolved = await rootId(factory, b, locks, failing);
  assert.notEqual(unresolved, saved);
  assert.notEqual(unresolved, elsewhere);
  assert.equal(await rootId(factory, b, locks, at), saved);
});

const LOW = '00000000-0000-4000-8000-000000000000';
const HIGH = 'ffffffff-ffff-4fff-bfff-ffffffffffff';

function liveHandles(t, handles) {
  const getAll = IDBObjectStore.prototype.getAll;
  const { get, set } = Object.getOwnPropertyDescriptor(IDBRequest.prototype, 'result');
  t.mock.method(IDBObjectStore.prototype, 'getAll', function (...args) {
    const req = getAll.apply(this, args);
    Object.defineProperty(req, 'result', {
      set,
      get: () =>
        get
          .call(req)
          .map((row) => (row?.handle?.live ? { ...row, handle: handles[row.handle.live] } : row)),
    });
    return req;
  });
}

const settled = (req) =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

async function inStore(db, store, mode, use) {
  const tx = db.transaction(store, mode);
  const out = await settled(use(tx.objectStore(store)));
  await new Promise((resolve) => {
    tx.oncomplete = resolve;
  });
  db.close();
  return out;
}

const roots = (factory) => settled(factory.open('slicc-kernel-roots', 1));
const saved = async (factory) =>
  (await inStore(await roots(factory), 'roots', 'readonly', (s) => s.getAll()))
    .map((row) => ({ id: row.id, by: row.handle ? 'handle' : 'path' }))
    .sort((x, y) => (x.id < y.id ? -1 : 1));
const modeIn = async (factory, id) =>
  (await inStore(await openMetaDb(nameOf(id), factory), META_STORE, 'readonly', (s) => s.get('/p')))
    ?.mode;
const setMode = async (factory, id, mode) =>
  inStore(await openMetaDb(nameOf(id), factory), META_STORE, 'readwrite', (s) =>
    s.put({ path: '/p', mode })
  );
const databases = async (factory) => (await factory.databases()).map((db) => db.name).sort();

for (const clones of [true, false])
  for (const [order, handleId] of [
    ['before', LOW],
    ['after', HIGH],
  ])
    test(`a root with a path record and a later handle record keeps the handle record's database when its ID sorts ${order} (cloning ${clones ? 'allowed' : 'refused'})`, async (t) => {
      const state = cloning(t);
      const factory = new IDBFactory();
      const { top, b, at } = await tree();
      const id = (root) => rootId(factory, root, locks, at);
      const pathId = await id(b);
      await setMode(factory, pathId, 0o640);
      liveHandles(t, { b: { kind: 'directory', isSameEntry: async (other) => other === b } });
      await inStore(await roots(factory), 'roots', 'readwrite', (s) =>
        s.put({ id: handleId, handle: { live: 'b' } })
      );
      await setMode(factory, handleId, 0o600);
      const records = await saved(factory);
      const before = await databases(factory);
      state.refused = !clones;
      const warn = t.mock.method(console, 'warn', () => {});
      assert.equal(await id(b), handleId);
      assert.equal(await metadataName(top, b, id), nameOf(handleId));
      const cold = await import(`../../src/fs/roots.ts?cold=${clones}-${order}`);
      const reopened = await (await top.getDirectoryHandle('a')).getDirectoryHandle('b');
      assert.equal(await cold.rootId(factory, reopened, locks, at), handleId);
      assert.equal(warn.mock.callCount(), 3);
      for (const call of warn.mock.calls) {
        assert.match(
          call.arguments[0],
          new RegExp(`using the metadata database ${nameOf(handleId)}`)
        );
        assert.match(call.arguments[0], new RegExp(`leaving ${nameOf(pathId)} untouched`));
      }
      assert.deepEqual(await saved(factory), records);
      assert.deepEqual(await databases(factory), before);
      assert.deepEqual(
        [await modeIn(factory, pathId), await modeIn(factory, handleId)],
        [0o640, 0o600]
      );
    });

test('a root with two path records warns and keeps both', async (t) => {
  cloning(t);
  const factory = new IDBFactory();
  const { b, at } = await tree();
  for (const id of [HIGH, LOW])
    await inStore(
      await settled(
        Object.assign(factory.open('slicc-kernel-roots', 1), {
          onupgradeneeded: ({ target }) =>
            target.result.objectStoreNames.contains('roots') ||
            target.result.createObjectStore('roots', { keyPath: 'id' }),
        })
      ),
      'roots',
      'readwrite',
      (s) => s.put({ id, path: ['a', 'b'] })
    );
  const warn = t.mock.method(console, 'warn', () => {});
  assert.equal(await rootId(factory, b, locks, at), LOW);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], new RegExp(`leaving ${nameOf(HIGH)} untouched`));
  assert.deepEqual(
    (await saved(factory)).map((row) => row.id),
    [LOW, HIGH]
  );
});
