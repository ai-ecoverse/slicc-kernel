import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sqliteMeta } from '../../../src/cloudflare/sqlite-meta.ts';
import { sqliteRoot } from '../../../src/cloudflare/sqlite-root.ts';
import { sqliteFlush } from '../../../src/cloudflare/sqlite-store.ts';
import { OpfsFs } from '../../../src/fs/opfs.ts';
import { copiedEntry } from '../../../src/fs/rename-cleanup.ts';
import { sqlStorage } from './sqlite-root-adapter.mjs';

test('ordinary exclusive file and directory claims do not force SQLite write-behind to retain each child ID', async (t) => {
  const sql = sqlStorage();
  t.after(() => {
    sqliteFlush(sql);
    sql.close();
  });
  const root = sqliteRoot(sql, { writeBehind: { idleMs: 600000, maxMs: 600000 } }),
    fs = new OpfsFs(root, sqliteMeta(sql));
  await fs.mkdir('/p');
  await fs.flushing.dir;
  sqliteFlush(sql);
  const before = sql.counted.transactions + sql.counted.writes;
  for (let i = 0; i < 10; i++) {
    await fs.createExclusive('/p/f' + i);
    await fs.mkdir('/p/d' + i);
  }
  await fs.flushing.dir;
  assert.equal((await fs.readdir('/p')).length, 20);
  assert.equal(sql.counted.transactions + sql.counted.writes, before);
  sqliteFlush(sql);
  assert.equal(sql.counted.transactions + sql.counted.writes, before + 1);
  assert.equal(
    sql.db.prepare("SELECT version FROM slicc_schema WHERE part='retired-node'").get(),
    undefined
  );
});

test('manifest capture and checked cleanup persist one ID-floor row per flush, not one commit per file', async (t) => {
  const sql = sqlStorage();
  t.after(() => {
    sqliteFlush(sql);
    sql.close();
  });
  const root = sqliteRoot(sql, { writeBehind: { idleMs: 600000, maxMs: 600000 } }),
    meta = sqliteMeta(sql),
    fs = new OpfsFs(root, meta, undefined, { locks: null });
  const commits = () => sql.counted.writes + sql.counted.transactions,
    exec = sql.exec.bind(sql);
  let floorWrites = 0;
  t.mock.method(sql, 'exec', (q, ...args) => {
    const result = exec(q, ...args);
    if (q.startsWith('INSERT') && q.includes('retired-node')) floorWrites += result.rowsWritten;
    return result;
  });
  const dir = await root.getDirectoryHandle('old', { create: true });
  sqliteFlush(sql);
  const before = commits(),
    entries = [await copiedEntry(dir, '')];
  for (let i = 0; i < 32; i++) {
    const h = await dir.getFileHandle('f' + i, { create: true });
    entries.push(await copiedEntry(h, '/' + h.name, await h.getFile()));
  }
  const intent = '/.slicc-renames/' + crypto.randomUUID();
  await meta.update(intent, () => ({
    path: intent,
    rename: { from: '/old', to: '/new', at: 1, sourceCleanup: 73 },
  }));
  await meta.update('/old', () => ({
    path: '/old',
    vacated: true,
    ino: 73,
    copyCommit: { intent, to: '/new', entries },
  }));
  assert.equal(commits(), before);
  assert.equal(floorWrites, 0);
  sqliteFlush(sql);
  assert.equal(commits(), before + 1);
  assert.equal(floorWrites, 1);
  await fs.reconcile();
  assert.deepEqual(await meta.under(intent), []);
  await assert.rejects(root.getDirectoryHandle('old'), { name: 'NotFoundError' });
  assert.equal(commits(), before + 1);
  sqliteFlush(sql);
  assert.equal(floorWrites, 1);
  assert.equal(commits(), before + 2);
  const cold = sqliteRoot({ ...sql }),
    next = await cold.getFileHandle('next', { create: true });
  assert.ok(Number(await next.getUniqueId()) > Number(entries.at(-1).id));
});
