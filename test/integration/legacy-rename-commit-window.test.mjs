import assert from 'node:assert/strict';
import { test } from 'node:test';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { sqliteMeta } from '../../src/cloudflare/sqlite-meta.ts';
import { sqliteRoot } from '../../src/cloudflare/sqlite-root.ts';
import { MemoryMeta, openMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { sqlStorage } from './cf/sqlite-root-adapter.mjs';

async function setup(t, backend) {
  const sql = backend === 'SQLite' ? sqlStorage() : undefined;
  if (sql) t.after(() => sql.close());
  const root = sql ? sqliteRoot(sql) : memoryRoot(),
    meta = sql
      ? sqliteMeta(sql)
      : backend === 'IndexedDB'
        ? await openMeta('migration-' + crypto.randomUUID(), new IDBFactory())
        : new MemoryMeta();
  if (backend === 'IndexedDB') t.after(() => meta.close());
  const fs = new OpfsFs(root, meta);
  await fs.mkdir('/old');
  await fs.writeFile('/old/keep', 'original');
  await fs.chmod('/old/keep', 0o640);
  await fs.mkdir('/parent');
  const path = '/.slicc-renames/' + crypto.randomUUID();
  await meta.update('/old', () => ({ path: '/old', ino: 44, vacated: true }));
  await meta.update(path, () => ({
    path,
    rename: { from: '/old', to: '/parent/new', at: 1, root: { ino: 1 }, privateCopy: true },
  }));
  return { root, meta, path };
}

for (const backend of ['memory', 'SQLite', 'IndexedDB'])
  for (const change of ['parent location', 'destination metadata'])
    test(backend + ' guards ' + change + ' at the legacy metadata move', async (t) => {
      const { root, meta, path } = await setup(t, backend),
        parent = await root.getDirectoryHandle('parent');
      const method = meta.moveIfVacant ? 'moveIfVacant' : 'move',
        move = meta[method].bind(meta);
      let attempted = false;
      t.mock.method(meta, method, async (...args) => {
        assert.equal(args[0], '/old');
        attempted = true;
        if (change === 'parent location') {
          await parent.move(root, 'relocated');
          const replacement = await root.getDirectoryHandle('parent', { create: true });
          await replacement.getDirectoryHandle('new', { create: true });
        } else
          await meta.update('/parent/new/peer', () => ({
            path: '/parent/new/peer',
            dir: '/parent/new',
            link: '/keep-me',
          }));
        return move(...args);
      });
      const again = new OpfsFs(root, meta);
      await again.reconcile();
      assert.equal(attempted, true);
      assert.equal((await meta.under(path))[0].rename.unverifiedSource, true);
      const old = await root.getDirectoryHandle('old');
      assert.equal(await (await (await old.getFileHandle('keep')).getFile()).text(), 'original');
      assert.equal((await meta.get(['/old/keep']))[0].mode, 0o640);
      if (change === 'parent location') {
        assert.deepEqual(await again.readdir('/parent/new'), []);
        assert.equal((await meta.get(['/parent/new']))[0], undefined);
        assert.equal(await again.readFile('/relocated/new/keep'), 'original');
      } else assert.equal(await again.readlink('/parent/new/peer'), '/keep-me');
      await assert.rejects(again.mkdir('/old'), { code: 'EBUSY' });
    });
