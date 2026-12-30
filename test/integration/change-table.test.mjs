import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ChangeTable } from '../../src/fs/change-table.ts';
import { namedRoot, namedStore, nodeAt } from './named-root.mjs';

const ENTRY = 16;

function lockManager() {
  const held = new Set();
  return {
    held,
    async request(name, _options, run) {
      if (held.has(name)) return await run(null);
      held.add(name);
      try {
        return await run({ name });
      } finally {
        held.delete(name);
      }
    },
    query: async () => ({ held: [...held].map((name) => ({ name })) }),
  };
}

async function world() {
  const store = namedStore();
  const locks = lockManager();
  const file = () => namedRoot(store).getFileHandle('table', { create: true });
  const tab = async (more = {}) =>
    ChangeTable.open({ file: await file(), name: 'root', locks, ...more });
  const dies = (slot) => locks.held.delete(`root:changes:${slot}`);
  const bytes = () => nodeAt(store, '/table').bytes;
  return { locks, file, tab, dies, bytes };
}

test('a look sees that another tab is changing something, and that it has changed something since', async () => {
  const { tab } = await world();
  const [reader, writer] = [await tab(), await tab()];
  const first = reader.look();
  assert.equal(reader.same(first), true);
  writer.begin();
  assert.equal(reader.look(), undefined);
  assert.equal(reader.same(first), false);
  writer.end();
  assert.equal(reader.same(first), false);
  assert.equal(reader.same(reader.look()), true);
});

test('a tab that makes two changes at once is changing until both are over', async () => {
  const { tab } = await world();
  const [reader, writer] = [await tab(), await tab()];
  writer.begin();
  writer.begin();
  writer.end();
  assert.equal(reader.look(), undefined);
  writer.end();
  assert.ok(reader.look());
});

test('the mark of a tab that ended stays until it is cleared, and no new tab takes its place', async () => {
  const { tab, dies } = await world();
  const [reader, writer] = [await tab(), await tab()];
  const first = reader.look();
  writer.begin();
  assert.deepEqual(await reader.left(), []);
  dies(1);
  const later = await tab();
  later.begin();
  later.end();
  assert.equal(reader.look(), undefined);
  assert.deepEqual(await reader.left(), [{ slot: 1, number: 0 }]);
  await reader.clear([]);
  assert.equal(reader.look(), undefined);
  await reader.clear(await reader.left());
  assert.deepEqual(await reader.left(), []);
  assert.ok(reader.look());
  assert.equal(reader.same(first), false);
});

test('clearing leaves the mark of a tab that is still there', async () => {
  const { tab, dies } = await world();
  const [reader, writer] = [await tab(), await tab()];
  writer.begin();
  dies(1);
  const left = await reader.left();
  await reader.clear(left);
  const next = await tab();
  next.begin();
  await reader.clear(left);
  assert.equal(reader.look(), undefined);
});

test('clearing leaves the mark of a later tab that ended in the same place', async () => {
  const { tab, dies } = await world();
  const [reader, writer] = [await tab(), await tab()];
  writer.begin();
  dies(1);
  const left = await reader.left();
  await reader.clear(left);
  const next = await tab();
  next.begin();
  dies(1);
  await reader.clear(left);
  assert.equal(reader.look(), undefined);
  await reader.clear(await reader.left());
  assert.ok(reader.look());
});

test('an entry that is only half written counts as a change', async () => {
  const { tab, bytes } = await world();
  const [reader, writer] = [await tab(), await tab()];
  writer.begin();
  const before = bytes().slice(ENTRY, 2 * ENTRY);
  writer.end();
  const after = bytes().slice(ENTRY, 2 * ENTRY);
  const first = reader.look();
  for (const words of [[0], [1], [2], [0, 1], [0, 2], [1, 2]]) {
    const half = after.slice();
    for (const word of words) half.set(before.subarray(word * 4, word * 4 + 4), word * 4);
    bytes().set(half, ENTRY);
    assert.equal(reader.look(), undefined, `old words ${words}`);
    assert.equal(reader.same(first), false, `old words ${words}`);
  }
  bytes().set(after, ENTRY);
  assert.equal(reader.same(first), true);
});

test('a table that was cut answers no look', async () => {
  const { tab, file } = await world();
  const reader = await tab();
  const first = reader.look();
  const access = await (await file()).createSyncAccessHandle({ mode: 'readwrite-unsafe' });
  access.truncate(100);
  assert.equal(reader.look(), undefined);
  assert.equal(reader.same(first), false);
});

test('a tab has no table where a look is slow, the file is held alone or every place is taken', async () => {
  const { tab, file, locks } = await world();
  let ms = 0;
  assert.equal(await tab({ now: () => (ms += 10) }), undefined);
  const alone = await (await file()).createSyncAccessHandle();
  assert.equal(await tab(), undefined);
  alone.close();
  assert.equal(locks.held.size, 0);
  const all = [];
  for (let i = 0; i < 64; i++) all.push(await tab());
  assert.equal(await tab(), undefined);
  all[7].close();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(await tab());
});

test('a change whose mark the disk does not take fails before it begins, and a closed table answers no look', async () => {
  const { tab, file } = await world();
  const [reader, writer] = [await tab(), await tab()];
  const full = await file();
  const open = full.createSyncAccessHandle.bind(full);
  let takes = true;
  full.createSyncAccessHandle = async (options) => {
    const access = await open(options);
    const { write } = access;
    access.write = (...args) => (takes ? write.apply(access, args) : 0);
    return access;
  };
  const third = await tab({ file: full });
  takes = false;
  assert.throws(() => third.begin(), { code: 'EIO' });
  takes = true;
  third.begin();
  third.end();
  assert.ok(reader.look());
  const first = writer.look();
  writer.close();
  assert.equal(writer.look(), undefined);
  assert.equal(writer.same(first), false);
});
