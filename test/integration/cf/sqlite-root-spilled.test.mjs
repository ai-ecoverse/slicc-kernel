import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CHUNK_BYTES, sqliteRoot } from '../../../src/cloudflare/sqlite-root.ts';
import { sqlStorage } from './sqlite-root-adapter.mjs';

const SPILL = 4 * 1024 * 1024;

function setup(t) {
  const sql = sqlStorage();
  t.after(() => sql.close());
  const queries = [];
  const exec = sql.exec;
  sql.exec = (query, ...bindings) => {
    queries.push(query);
    return exec.call(sql, query, ...bindings);
  };
  return { sql, queries, root: sqliteRoot(sql) };
}

const filled = (size, value) => new Uint8Array(size).fill(value);
const staged = (sql) => Number(sql.db.prepare('SELECT count(*) AS n FROM slicc_staged').get().n);

async function contents(root) {
  const handle = await (await root.getDirectoryHandle('p')).getFileHandle('k');
  return new Uint8Array(await (await handle.getFile()).arrayBuffer());
}

function same(actual, expected) {
  let first = -1;
  for (let i = 0; i < Math.min(actual.length, expected.length); i++)
    if (actual[i] !== expected[i]) {
      first = i;
      break;
    }
  assert.deepEqual([actual.length, first], [expected.length, -1]);
}

async function check(sql, root, expected) {
  assert.equal(staged(sql), 0);
  same(await contents(root), expected);
  same(await contents(sqliteRoot(Object.assign({}, sql))), expected);
}

async function file(root, old) {
  const dir = await root.getDirectoryHandle('p', { create: true });
  const handle = await dir.getFileHandle('k', { create: true });
  if (old) {
    const w = await handle.createWritable();
    await w.write(old);
    await w.close();
  }
  return handle;
}

async function spilled(sql, handle, keep) {
  const w = await handle.createWritable({ keepExistingData: keep });
  await w.write(filled(SPILL, 1));
  assert.ok(staged(sql) > 0);
  return w;
}

async function regrow(handle, size) {
  const w = await handle.createWritable({ keepExistingData: true });
  await w.truncate(size);
  await w.close();
}

for (const [name, at, length] of [
  ['part of a chunk', 3 * CHUNK_BYTES + 5, 10],
  ['a whole chunk', 2 * CHUNK_BYTES, CHUNK_BYTES],
  ['a chunk past the spill', SPILL - 3, 10],
])
  test(`SQLite lands a rewrite of ${name} after the spill, warm and cold`, async (t) => {
    const { sql, root } = setup(t);
    const handle = await file(root);
    const w = await spilled(sql, handle, false);
    await w.write({ type: 'write', position: at, data: filled(length, 9) });
    await w.close();
    const expected = filled(Math.max(SPILL, at + length), 1);
    expected.fill(9, at, at + length);
    await check(sql, root, expected);
  });

for (const old of [false, true])
  for (const [name, size] of [
    ['a chunk boundary', CHUNK_BYTES],
    ['a partial tail chunk', CHUNK_BYTES + 100],
    ['zero', 0],
  ])
    test(`SQLite keeps truncated chunks from coming back after a spill, cut at ${name} (old contents: ${old})`, async (t) => {
      const { sql, root } = setup(t);
      const handle = await file(root, old && filled(SPILL + CHUNK_BYTES, 2));
      const w = await spilled(sql, handle, old);
      await w.truncate(size);
      await w.close();
      await check(sql, root, filled(size, 1));
      await regrow(handle, 3 * CHUNK_BYTES);
      const expected = new Uint8Array(3 * CHUNK_BYTES);
      expected.fill(1, 0, size);
      await check(sql, root, expected);
    });

test('SQLite zero-fills a regrowth inside the writer that spilled and truncated', async (t) => {
  const { sql, root } = setup(t);
  const handle = await file(root, filled(SPILL, 2));
  const w = await spilled(sql, handle, true);
  await w.truncate(CHUNK_BYTES + 100);
  await w.truncate(3 * CHUNK_BYTES);
  await w.write({ type: 'write', position: 2 * CHUNK_BYTES, data: filled(10, 9) });
  await w.close();
  const expected = new Uint8Array(3 * CHUNK_BYTES);
  expected.fill(1, 0, CHUNK_BYTES + 100);
  expected.fill(9, 2 * CHUNK_BYTES, 2 * CHUNK_BYTES + 10);
  await check(sql, root, expected);
});

test('SQLite drops the staged rows of an aborted writer whose spilled chunks were all truncated', async (t) => {
  const { sql, root } = setup(t);
  const handle = await file(root, filled(10, 2));
  const w = await spilled(sql, handle, true);
  await w.truncate(0);
  await w.abort();
  await check(sql, root, filled(10, 2));
});

test('SQLite writes that never spill make no staged-row statements', async (t) => {
  const { sql, queries, root } = setup(t);
  const handle = await file(root, filled(10, 2));
  queries.length = 0;
  const w = await handle.createWritable({ keepExistingData: true });
  await w.write(filled(2 * CHUNK_BYTES, 1));
  await w.write({ type: 'write', position: 5, data: filled(10, 9) });
  await w.truncate(CHUNK_BYTES + 100);
  await w.close();
  assert.deepEqual(
    queries.filter((query) => /slicc_staged|json_each/.test(query)),
    []
  );
  const expected = filled(CHUNK_BYTES + 100, 1);
  expected.fill(9, 5, 15);
  await check(sql, root, expected);
});
