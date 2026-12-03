import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CHUNK_BYTES, sqliteRoot } from '../../src/cloudflare/sqlite-root.ts';
import { sqliteFlush } from '../../src/cloudflare/sqlite-store.ts';
import { leaseMemoryRoot, memoryRoot } from '../../src/node/memory-root.ts';
import { sqlStorage } from './cf/sqlite-root-adapter.mjs';

const SPILL = 4 * 1024 * 1024;
const injected = { message: 'injected storage fault' };
const names = async (dir) => (await Array.fromAsync(dir.keys())).sort();
const bytes = async (handle) => new Uint8Array(await (await handle.getFile()).arrayBuffer());
const text = async (dir, name) => (await (await dir.getFileHandle(name)).getFile()).text();

function same(actual, expected) {
  let first = -1;
  for (let i = 0; i < Math.min(actual.length, expected.length); i++)
    if (actual[i] !== expected[i]) {
      first = i;
      break;
    }
  assert.deepEqual([actual.length, first], [expected.length, -1]);
}

function faulty(t, options) {
  const sql = sqlStorage();
  t.after(() => sql.close());
  const exec = sql.exec;
  const faults = [];
  sql.exec = (query, ...bindings) => {
    const at = faults.findIndex((fault) => fault.test(query));
    if (at >= 0) {
      faults.splice(at, 1);
      throw new Error(injected.message);
    }
    return exec.call(sql, query, ...bindings);
  };
  return { sql, faults, root: sqliteRoot(sql, options) };
}

function rootOf(t, backend) {
  if (backend === 'SQLite') return faulty(t).root;
  if (backend === 'leased memory') {
    const lease = leaseMemoryRoot();
    t.after(() => lease.clear());
    return lease.root;
  }
  return memoryRoot();
}

async function save(dir, name, data) {
  const handle = await dir.getFileHandle(name, { create: true });
  const w = await handle.createWritable();
  await w.write(data);
  await w.close();
  return handle;
}

const removals = {
  removeEntry: async (root, dir) => {
    await dir.removeEntry('k');
    return dir;
  },
  'parent removal': async (root) => {
    await root.removeEntry('p', { recursive: true });
    return root.getDirectoryHandle('p', { create: true });
  },
  'move over': async (root, dir) => {
    const other = await save(dir, 'other', 'moved');
    await other.move(dir, 'k');
    return dir;
  },
};

for (const backend of ['memory', 'leased memory', 'SQLite']) {
  for (const [how, remove] of Object.entries(removals))
    test(`${backend} refuses to close a writable whose file was removed by ${how}`, async (t) => {
      const root = rootOf(t, backend);
      const dir = await root.getDirectoryHandle('p', { create: true });
      const stale = await save(dir, 'k', 'old');
      const w = await stale.createWritable();
      await w.write('lost');
      const now = await remove(root, dir);
      if (how !== 'move over') await save(now, 'k', 'replacement');
      await assert.rejects(w.close(), { name: 'NotFoundError' });
      await w.abort();
      await assert.rejects(w.close());
      const kept = how === 'move over' ? 'moved' : 'replacement';
      assert.deepEqual(await names(now), ['k']);
      assert.equal(await text(now, 'k'), kept);
      await assert.rejects(stale.createWritable(), { name: 'NotFoundError' });
      await assert.rejects(stale.getFile(), { name: 'NotFoundError' });
      assert.equal(await text(now, 'k'), kept);
    });

  test(`${backend} lands a writable whose file was renamed while it was open`, async (t) => {
    const root = rootOf(t, backend);
    const dir = await root.getDirectoryHandle('p', { create: true });
    const handle = await save(dir, 'k', 'old');
    const w = await handle.createWritable();
    await w.write('new');
    await handle.move(dir, 'renamed');
    await w.close();
    assert.deepEqual(await names(dir), ['renamed']);
    assert.equal(await text(dir, 'renamed'), 'new');
  });
}

const landFaults = {
  'node flush': /^INSERT OR REPLACE INTO slicc_nodes/,
  'chunk clearing': /^DELETE FROM slicc_chunks WHERE node = \? AND idx IN/,
  'chunk copying': /^INSERT OR REPLACE INTO slicc_chunks \(node, idx, data\) SELECT/,
  'staged cleanup': /^DELETE FROM slicc_staged WHERE writer = \?$/,
};

const staged = (sql) => Number(sql.db.prepare('SELECT count(*) AS n FROM slicc_staged').get().n);
const filled = (size, value) => new Uint8Array(size).fill(value);
const behind = { idleMs: 3600000, maxMs: 3600000, maxBytes: 1 << 30, maxEntries: 1 << 20 };

for (const writeBehind of [false, true])
  for (const [step, fault] of Object.entries(landFaults))
    test(`SQLite keeps the old contents when landing spilled chunks fails at ${step} (write-behind: ${writeBehind})`, async (t) => {
      const { sql, faults, root } = faulty(t, writeBehind ? { writeBehind: behind } : {});
      const dir = await root.getDirectoryHandle('p', { create: true });
      const old = filled(2 * CHUNK_BYTES + 3, 3);
      const file = await save(dir, 'k', old);
      const reader = await file.createWritable({ keepExistingData: true });
      const w = await file.createWritable({ keepExistingData: true });
      await w.write(filled(SPILL, 7));
      assert.ok(staged(sql) > 0);
      await w.write('tail');
      faults.push(fault);
      await assert.rejects(w.close(), injected);
      assert.equal(faults.length, 0);
      same(await bytes(file), old);
      await assert.rejects(w.close(), { name: 'InvalidStateError' });
      same(await bytes(file), old);
      await w.abort();
      assert.equal(staged(sql), 0);
      same(await bytes(file), old);
      await reader.write({ type: 'write', position: 0, data: 'x' });
      await reader.close();
      const edited = old.slice();
      edited[0] = 'x'.charCodeAt(0);
      same(await bytes(file), edited);
      const next = await file.createWritable();
      await next.write(filled(SPILL, 9));
      await next.write('done');
      await next.close();
      const landed = await bytes(file);
      assert.equal(landed.length, SPILL + 4);
      assert.deepEqual(
        [landed[0], landed[SPILL - 1], new TextDecoder().decode(landed.subarray(SPILL))],
        [9, 9, 'done']
      );
      assert.equal(sqliteFlush(sql).pending, false);
      const cold = sqliteRoot(Object.assign({}, sql));
      const again = await (await cold.getDirectoryHandle('p')).getFileHandle('k');
      same(await bytes(again), landed);
    });
