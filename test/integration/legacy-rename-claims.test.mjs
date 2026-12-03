import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sqliteMeta } from '../../src/cloudflare/sqlite-meta.ts';
import { sqliteRoot } from '../../src/cloudflare/sqlite-root.ts';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { sqlStorage } from './cf/sqlite-root-adapter.mjs';

async function fixture(t, kind, to = '/new', options) {
  const sql = kind === 'SQLite' ? sqlStorage() : undefined;
  if (sql) t.after(() => sql.close());
  const root = sql ? sqliteRoot(sql) : memoryRoot(),
    meta = sql ? sqliteMeta(sql) : new MemoryMeta();
  const src = await root.getDirectoryHandle('src', { create: true }),
    sub = await src.getDirectoryHandle('sub', { create: true }),
    file = await sub.getFileHandle('keep', { create: true }),
    w = await file.createWritable();
  await w.write('source');
  await w.close();
  const intent = '/.slicc-renames/' + crypto.randomUUID();
  await meta.update('/src', () => ({ path: '/src', ino: 77, vacated: true }));
  await meta.update(intent, () => ({
    path: intent,
    rename: { from: '/src', to, at: 1, root: { ino: 123 }, privateCopy: true },
  }));
  return { root, src, meta, intent, fs: new OpfsFs(root, meta, undefined, options) };
}

for (const backend of ['memory', 'SQLite'])
  test(
    'a legacy file claim on ' + backend + ' never opens a name a competing creator won',
    async (t) => {
      const { root, src, meta, intent, fs } = await fixture(t, backend);
      const proto = Object.getPrototypeOf(src),
        open = proto.getFileHandle;
      let won;
      const compete = async (dir, name) => {
        if (won || name !== 'keep') return;
        won = await open.call(dir, name, { create: true });
        const writer = await won.createWritable();
        await writer.write('peer bytes');
        await writer.close();
      };
      t.mock.method(proto, 'getFileHandle', async function (name, opts) {
        if (opts?.create) await compete(this, name);
        return open.call(this, name, opts);
      });
      if (proto.createExclusiveChild) {
        const claim = proto.createExclusiveChild;
        t.mock.method(proto, 'createExclusiveChild', async function (name, kind) {
          if (kind === 'file') await compete(this, name);
          return claim.call(this, name, kind);
        });
      }
      await fs.reconcile();
      assert.ok(won);
      assert.equal(await (await won.getFile()).text(), 'peer bytes');
      assert.equal(await fs.readFile('/new/sub/keep'), 'peer bytes');
      assert.equal((await meta.under(intent))[0].rename.unverifiedSource, true);
      const keep = await (await src.getDirectoryHandle('sub')).getFileHandle('keep');
      assert.equal(await (await keep.getFile()).text(), 'source');
    }
  );

test('a replay takes the exclusive creator lock for each new child', async (t) => {
  const keys = [];
  const locks = {
    request: async (key, fn) => {
      keys.push(key);
      return fn();
    },
    query: async () => ({}),
  };
  const { fs, meta, root } = await fixture(t, 'memory', '/new', { locks });
  await fs.reconcile();
  const used = new Set(keys);
  keys.length = 0;
  const peer = new OpfsFs(root, meta, undefined, { locks });
  await assert.rejects(peer.createExclusive('/new/sub/keep'), { code: 'EEXIST' });
  await assert.rejects(peer.mkdir('/new/sub'), { code: 'EEXIST' });
  assert.equal(keys.length, 2);
  assert.ok(keys.every((key) => used.has(key)));
  assert.equal(await fs.readFile('/new/sub/keep'), 'source');
});

for (const missing of ['stable ID', 'exclusive create'])
  test('a root without ' + missing + ' cannot start a legacy migration', async (t) => {
    const { root, src, fs, meta, intent } = await fixture(t, 'memory');
    if (missing === 'stable ID') src.getUniqueId = undefined;
    else root.createExclusiveChild = undefined;
    await fs.reconcile();
    assert.equal((await meta.under(intent))[0].rename.unverifiedSource, true);
    await assert.rejects(root.getDirectoryHandle('new'), { name: 'NotFoundError' });
  });

test('path-based resolve cannot authorize commit after a destination parent is replaced', async (t) => {
  const { root, src, meta, intent, fs } = await fixture(t, 'memory', '/parent/new'),
    parent = await root.getDirectoryHandle('parent', { create: true });
  const resolve = root.resolve.bind(root);
  t.mock.method(root, 'resolve', async (h) => {
    const path = await resolve(h);
    return path?.[0] === 'moved' ? ['parent', ...path.slice(1)] : path;
  });
  const fresh = meta.fresh.bind(meta);
  let checks = 0;
  t.mock.method(meta, 'fresh', async (paths) => {
    if (paths.includes('/src') && paths.includes('/parent') && ++checks === 2) {
      await parent.move(root, 'moved');
      const other = await root.getDirectoryHandle('parent', { create: true });
      await other.getDirectoryHandle('new', { create: true });
    }
    return fresh(paths);
  });
  await fs.reconcile();
  assert.equal(checks, 2);
  assert.equal((await meta.under(intent))[0].rename.unverifiedSource, true);
  assert.equal((await meta.get(['/parent/new']))[0], undefined);
  assert.equal(
    await (
      await (await (await src.getDirectoryHandle('sub')).getFileHandle('keep')).getFile()
    ).text(),
    'source'
  );
});
