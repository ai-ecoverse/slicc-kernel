import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sqliteMeta } from '../../src/cloudflare/sqlite-meta.ts';
import { sqliteRoot } from '../../src/cloudflare/sqlite-root.ts';
import {
  exportOldRename,
  inspectOldRenames,
  verifyOldRenameExport,
} from '../../src/fs/legacy-export.ts';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { sqlStorage } from './cf/sqlite-root-adapter.mjs';

async function put(dir, name, text) {
  const f = await dir.getFileHandle(name, { create: true }),
    w = await f.createWritable();
  await w.write(text);
  await w.close();
  return f;
}
async function observed(dir) {
  const entries = [];
  for await (const h of dir.values()) {
    entries.push([
      h.kind,
      h.name,
      h.kind === 'directory' ? await observed(h) : await (await h.getFile()).text(),
    ]);
  }
  return entries.sort((a, b) => a[1].localeCompare(b[1]));
}
async function fixture(t, backend, substitute) {
  const sql = backend === 'SQLite' ? sqlStorage() : undefined;
  if (sql) t.after(() => sql.close());
  const root = sql ? sqliteRoot(sql) : memoryRoot(),
    meta = sql ? sqliteMeta(sql) : new MemoryMeta(),
    old = await root.getDirectoryHandle('old', { create: true }),
    dest = await root.getDirectoryHandle('new', { create: true });
  const file = await put(old, 'a', 'A');
  await put(old, 'b', 'B');
  const p = '/.slicc-renames/orphan',
    r = { from: '/old', to: '/new', at: 37, root: { ino: 11 }, lock: 'slicc-rename:fixture:old' };
  for (const row of [
    { path: p, rename: r },
    { path: '/old', ino: 11 },
    { path: '/old/a', ino: 12, mode: 0o640 },
    { path: '/old/b', ino: 13 },
    { path: '/unrelated', link: '/elsewhere' },
  ])
    await meta.update(row.path, () => row);
  await file.move(dest, 'a');
  if (substitute) {
    await root.removeEntry('new', { recursive: true });
    const other = await root.getDirectoryHandle('new', { create: true });
    await put(other, 'a', 'A');
  }
  const reader = sql
    ? (() => {
        const fresh = { ...sql };
        return { root: sqliteRoot(fresh), meta: sqliteMeta(fresh) };
      })()
    : { root, meta };
  return { reader, p };
}
for (const backend of ['memory', 'SQLite'])
  test(
    backend + ' cannot infer the history of an old split tree; export keeps the trees separate',
    async (t) => {
      const moved = await fixture(t, backend, false),
        replaced = await fixture(t, backend, true);
      assert.deepEqual(await observed(moved.reader.root), await observed(replaced.reader.root));
      assert.deepEqual(await moved.reader.meta.all(), await replaced.reader.meta.all());
      const classification = await inspectOldRenames(moved.reader);
      assert.equal(classification[0].kind, 'ambiguous-legacy-rename');
      assert.deepEqual(await inspectOldRenames(replaced.reader), classification);
      for (const { reader, p } of [moved, replaced]) {
        const original = await observed(reader.root),
          metadata = structuredClone(await reader.meta.all()),
          sink = memoryRoot();
        await exportOldRename(reader, p, sink);
        await verifyOldRenameExport(reader, p, sink);
        assert.deepEqual(await observed(await sink.getDirectoryHandle('source')), [
          ['file', 'b', 'B'],
        ]);
        assert.deepEqual(await observed(await sink.getDirectoryHandle('destination')), [
          ['file', 'a', 'A'],
        ]);
        await assert.rejects(exportOldRename(reader, p, sink), { code: 'ENOTEMPTY' });
        await assert.rejects(exportOldRename(reader, p, reader.root), { code: 'EINVAL' });
        const dest = await sink.getDirectoryHandle('destination');
        await put(dest, 'a', 'Z');
        await assert.rejects(verifyOldRenameExport(reader, p, sink), { code: 'EIO' });
        await put(dest, 'a', 'A');
        await put(sink, 'metadata.json', '[]');
        await assert.rejects(verifyOldRenameExport(reader, p, sink), { code: 'EIO' });
        assert.deepEqual(await observed(reader.root), original);
        assert.deepEqual(await reader.meta.all(), metadata);
      }
    }
  );
