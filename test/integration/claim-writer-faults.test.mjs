import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CHUNK_BYTES, sqliteRoot } from '../../src/cloudflare/sqlite-root.ts';
import { LEASE_FS_BYTES } from '../../src/fs/memory-budget.ts';
import { leaseMemoryRoot, memoryRoot } from '../../src/node/memory-root.ts';
import { sqlStorage } from './cf/sqlite-root-adapter.mjs';

const backends = ['memory', 'leased memory', 'SQLite'];
const names = async (dir) => (await Array.fromAsync(dir.keys())).sort();
const text = async (dir, name) => (await (await dir.getFileHandle(name)).getFile()).text();
const injected = { message: 'injected storage fault' };

function rootOf(t, backend) {
  if (backend === 'SQLite') {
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
    return { root: sqliteRoot(sql), faults, sql };
  }
  if (backend === 'leased memory') {
    const lease = leaseMemoryRoot();
    t.after(() => lease.clear());
    return { root: lease.root };
  }
  return { root: memoryRoot() };
}

async function pending(t, backend, writers = 1) {
  const { root, faults, sql } = rootOf(t, backend);
  const dir = await root.getDirectoryHandle('p', { create: true });
  const claim = await dir.createExclusiveChild('k', 'file');
  const open = [];
  for (let i = 0; i < writers; i++) open.push(await claim.createWritable());
  await dir.discardEmptyClaim('k', claim);
  assert.deepEqual(await names(dir), ['k']);
  return { root, faults, sql, dir, claim, open };
}

async function retried(dir) {
  assert.deepEqual(await names(dir), []);
  assert.ok(await dir.createExclusiveChild('k', 'file'));
  assert.deepEqual(await names(dir), ['k']);
}

for (const backend of backends) {
  test(`${backend} ignores a stale discard request and still discards after the last abort`, async (t) => {
    const { root, dir, claim, open } = await pending(t, backend);
    const other = await root.getDirectoryHandle('q', { create: true });
    await dir.discardEmptyClaim('stale', claim);
    await other.discardEmptyClaim('k', claim);
    await root.discardEmptyClaim('p', claim);
    assert.deepEqual(await names(dir), ['k']);
    await open[0].abort();
    await retried(dir);
    assert.deepEqual(await names(root), ['p', 'q']);
  });

  test(`${backend} does not let an aborted writable report a close`, async (t) => {
    const { dir, open } = await pending(t, backend, 2);
    const [aborted, live] = open;
    await aborted.write('dropped');
    await aborted.abort();
    await assert.rejects(aborted.close());
    assert.deepEqual(await names(dir), ['k']);
    await live.abort();
    await retried(dir);
  });

  test(`${backend} keeps a pending discard through a repeated abort while another writable is live`, async (t) => {
    const { dir, open } = await pending(t, backend, 2);
    const [aborted, live] = open;
    await aborted.abort();
    await aborted.abort();
    assert.deepEqual(await names(dir), ['k']);
    await live.write('live');
    await live.close();
    await aborted.abort();
    assert.deepEqual(await names(dir), ['k']);
    assert.equal(await text(dir, 'k'), 'live');
  });

  test(`${backend} leaves a replacement alone when the claim's parent is removed`, async (t) => {
    const { root, open } = await pending(t, backend);
    await root.removeEntry('p', { recursive: true });
    const again = await root.getDirectoryHandle('p', { create: true });
    const replacement = await again.getFileHandle('k', { create: true });
    await open[0].abort();
    assert.deepEqual(await names(again), ['k']);
    assert.equal(
      await (await again.getFileHandle('k')).getUniqueId(),
      await replacement.getUniqueId()
    );
  });

  test(`${backend} leaves a replacement alone when the claim itself is removed`, async (t) => {
    const { dir, open } = await pending(t, backend);
    await dir.removeEntry('k');
    const replacement = await dir.getFileHandle('k', { create: true });
    await open[0].abort();
    await open[0].abort();
    assert.deepEqual(await names(dir), ['k']);
    assert.equal(
      await (await dir.getFileHandle('k')).getUniqueId(),
      await replacement.getUniqueId()
    );
  });
}

test('leased memory releases the quota of a forcibly removed claim writable exactly once', async (t) => {
  const { dir, claim, open } = await pending(t, 'leased memory');
  const half = LEASE_FS_BYTES / 2;
  await open[0].truncate(half);
  await dir.removeEntry('k');
  await assert.rejects(open[0].close(), { name: 'NotFoundError' });
  await open[0].abort();
  await assert.rejects(claim.createWritable(), { name: 'NotFoundError' });
  const full = await (await dir.getFileHandle('full', { create: true })).createWritable();
  await full.truncate(LEASE_FS_BYTES);
  const extra = await (await dir.getFileHandle('extra', { create: true })).createWritable();
  await assert.rejects(extra.truncate(1), { name: 'QuotaExceededError' });
  await full.abort();
  await extra.abort();
  assert.deepEqual(await names(dir), ['extra', 'full']);
});

for (const end of ['retried close', 'abort'])
  test(`SQLite keeps an empty claim pending when its close fails to flush, until a ${end}`, async (t) => {
    const { faults, dir, open } = await pending(t, 'SQLite');
    faults.push(/^INSERT OR REPLACE INTO slicc_nodes/);
    await assert.rejects(open[0].close(), injected);
    assert.deepEqual(await names(dir), ['k']);
    await assert.rejects(open[0].write('late'), { name: 'InvalidStateError' });
    if (end === 'abort') {
      await open[0].abort();
      await retried(dir);
      return;
    }
    await open[0].close();
    await open[0].abort();
    assert.deepEqual(await names(dir), ['k']);
    assert.equal(await text(dir, 'k'), '');
  });

test('SQLite keeps bytes whose close failed to flush when the writable then aborts', async (t) => {
  const { faults, dir, open } = await pending(t, 'SQLite');
  await open[0].write('landed');
  faults.push(/^INSERT OR REPLACE INTO slicc_nodes/);
  await assert.rejects(open[0].close(), injected);
  await open[0].abort();
  await dir.discardEmptyClaim('k', await dir.getFileHandle('k'));
  assert.deepEqual(await names(dir), ['k']);
  assert.equal(await text(dir, 'k'), 'landed');
});

test('SQLite can retry an abort whose spilled rows failed to delete and then discards the claim', async (t) => {
  const { faults, dir, open } = await pending(t, 'SQLite');
  await open[0].write(new Uint8Array(4 * 1024 * 1024));
  faults.push(/^DELETE FROM slicc_staged WHERE writer = \?$/);
  await assert.rejects(open[0].abort(), injected);
  assert.deepEqual(await names(dir), ['k']);
  await assert.rejects(open[0].close(), { name: 'InvalidStateError' });
  assert.deepEqual(await names(dir), ['k']);
  await open[0].abort();
  await retried(dir);
});

const SPILLED = 4 * 1024 * 1024;
const staged = (sql) => Number(sql.db.prepare('SELECT count(*) AS n FROM slicc_staged').get().n);
const snapshot = async (dir) => {
  const file = await (await dir.getFileHandle('k')).getFile();
  return { size: file.size, tail: await file.slice(SPILLED).text() };
};

for (const [step, fault] of [
  ['clearing', /^DELETE FROM slicc_chunks WHERE node = \? AND idx IN/],
  ['copying', /^INSERT OR REPLACE INTO slicc_chunks \(node, idx, data\) SELECT/],
])
  test(`SQLite refuses to retry a close whose spilled chunks failed while ${step}`, async (t) => {
    const { faults, sql, dir, claim, open } = await pending(t, 'SQLite');
    await open[0].write(new Uint8Array(SPILLED).fill(7));
    assert.ok(staged(sql) > 0);
    await open[0].write('tail');
    faults.push(fault);
    await assert.rejects(open[0].close(), injected);
    const failed = await snapshot(dir);
    await assert.rejects(open[0].close(), { name: 'InvalidStateError' });
    await assert.rejects(open[0].write('late'), { name: 'InvalidStateError' });
    assert.deepEqual(await snapshot(dir), failed);
    await open[0].abort();
    assert.equal(staged(sql), 0);
    assert.deepEqual(await snapshot(dir), failed);
    await dir.discardEmptyClaim('k', claim);
    assert.deepEqual(await names(dir), failed.size === 0 ? [] : ['k']);
  });

test('SQLite lands every chunk when a close is retried after only its settle failed', async (t) => {
  const { faults, sql, dir, open } = await pending(t, 'SQLite');
  await open[0].write(new Uint8Array(CHUNK_BYTES).fill(7));
  await open[0].write('tail');
  faults.push(/^INSERT OR REPLACE INTO slicc_nodes/);
  await assert.rejects(open[0].close(), injected);
  await open[0].close();
  assert.deepEqual(await snapshot(dir), { size: CHUNK_BYTES + 4, tail: '' });
  const file = await (await dir.getFileHandle('k')).getFile();
  assert.equal(await file.slice(CHUNK_BYTES).text(), 'tail');
  assert.equal(new Uint8Array(await file.slice(0, 1).arrayBuffer())[0], 7);
  const rows = sql.db.prepare('SELECT count(*) AS n FROM slicc_chunks').get();
  assert.equal(Number(rows.n), 2);
  await open[0].abort();
  assert.deepEqual(await names(dir), ['k']);
});
