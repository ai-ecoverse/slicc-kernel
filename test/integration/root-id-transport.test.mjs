import assert from 'node:assert/strict';
import { test } from 'node:test';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { metadataName, rootId } from '../../src/fs/roots.ts';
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
