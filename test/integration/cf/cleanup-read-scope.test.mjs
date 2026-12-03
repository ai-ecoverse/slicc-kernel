import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sqliteMeta } from '../../../src/cloudflare/sqlite-meta.ts';
import { sqliteRoot } from '../../../src/cloudflare/sqlite-root.ts';
import { OpfsFs } from '../../../src/fs/opfs.ts';
import { sqlStorage } from './sqlite-root-adapter.mjs';

test('warm SQLite exclusive creates do not reread sidecar entries; cleanup still observes another store', async (t) => {
  const sql = sqlStorage();
  t.after(() => sql.close());
  const meta = sqliteMeta(sql),
    fs = new OpfsFs(sqliteRoot(sql), meta, undefined, { locks: null });
  await fs.mkdir('/p');
  await fs.flushing.dir;
  const names = Array.from({ length: 24 }, (_, i) => '/p/n' + i);
  await meta.get(['/p', ...names]);
  const exec = sql.exec.bind(sql);
  let reads = 0;
  t.mock.method(sql, 'exec', (query, ...args) => {
    if (query.startsWith('SELECT ') && query.includes('FROM slicc_meta WHERE path')) reads++;
    return exec(query, ...args);
  });
  for (const name of names) await fs.createExclusive(name);
  await fs.flushing.dir;
  assert.equal(reads, 0);
  const p = '/p/n0',
    peer = sqliteMeta({ ...sql });
  const [cached] = await meta.get([p]);
  await peer.update(p, () => ({ path: p, ino: 123 }));
  const before = reads;
  assert.deepEqual((await meta.fresh([p]))[0], cached);
  assert.equal(reads, before);
  assert.equal((await meta.recoveryRead([p]))[0].ino, 123);
  assert.equal(reads, before + 1);
});
