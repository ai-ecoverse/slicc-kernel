import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sqliteMeta } from '../../../src/cloudflare/sqlite-meta.ts';
import { sqliteRoot } from '../../../src/cloudflare/sqlite-root.ts';
import { sqliteFlush } from '../../../src/cloudflare/sqlite-store.ts';
import { OpfsFs } from '../../../src/fs/opfs.ts';
import { sqlStorage } from './sqlite-root-adapter.mjs';

for (const behind of [false, true])
  test(
    'SQLite ' +
      (behind ? 'write-behind' : 'write-through') +
      ' rm and replacement do not write the node high-water row',
    async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const sql = sqlStorage();
      t.after(() => sql.close());
      const root = sqliteRoot(sql, behind ? { writeBehind: { idleMs: 60000, maxMs: 60000 } } : {});
      const seed = await root.getDirectoryHandle('identified', { create: true });
      await seed.getUniqueId();
      await root.getFileHandle('empty', { create: true });
      const payload = await root.getFileHandle('payload', { create: true }),
        w = await payload.createWritable();
      await w.write('one chunk');
      await w.close();
      const src = await root.getFileHandle('source', { create: true });
      await root.getFileHandle('dest', { create: true });
      sqliteFlush(sql);
      const high = () =>
          sql.db.prepare("SELECT version FROM slicc_schema WHERE part='retired-node'").get()
            ?.version,
        before = high();
      const exec = sql.exec.bind(sql);
      let sidecarRows = 0;
      t.mock.method(sql, 'exec', (query, ...bindings) => {
        const result = exec(query, ...bindings);
        if (query.includes('slicc_meta')) sidecarRows += result.rowsWritten;
        return result;
      });
      const backingRows = () => sql.counted.rowsWritten - sidecarRows;
      const delta = async (op) => {
        const n = backingRows();
        await op();
        sqliteFlush(sql);
        return backingRows() - n;
      };
      const fs = new OpfsFs(root, sqliteMeta(sql));
      assert.equal(await delta(() => fs.rm('/empty', { file: true })), 1);
      assert.equal(await delta(() => fs.rm('/payload', { file: true })), 2);
      assert.equal(await delta(() => src.move(root, 'dest')), 2);
      assert.equal(high(), before);
    }
  );
