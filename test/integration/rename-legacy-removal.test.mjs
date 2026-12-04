import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sqliteMeta } from '../../src/cloudflare/sqlite-meta.ts';
import { sqliteRoot } from '../../src/cloudflare/sqlite-root.ts';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { sqlStorage } from './cf/sqlite-root-adapter.mjs';

async function seed(t, backend, verified = false) {
  const sql = backend === 'SQLite' ? sqlStorage() : undefined;
  if (sql) t.after(() => sql.close());
  const root = sql ? sqliteRoot(sql) : memoryRoot(),
    meta = sql ? sqliteMeta(sql) : new MemoryMeta(),
    intent = '/.slicc-renames/' + crypto.randomUUID();
  const old = await root.getDirectoryHandle('old', { create: true });
  await meta.update('/old', () => ({ path: '/old', ino: 12, vacated: true }));
  const proof = verified ? { physicalSource: await old.getUniqueId() } : { unverifiedSource: true };
  await meta.update(intent, () => ({
    path: intent,
    rename: { at: 1, from: '/old', to: '/new', sourceCleanup: 12, ...proof },
  }));
  return { root, meta, intent, open: () => new OpfsFs(root, meta, undefined, { locks: null }) };
}

for (const backend of ['memory', 'SQLite'])
  for (const kind of ['file', 'directory'])
    test(
      backend + ' legacy cleanup cannot unlink a different ' + kind + ' at the checked name',
      async (t) => {
        const { root, meta, intent, open } = await seed(t, backend, kind === 'directory');
        const remove = root.removeEntry.bind(root);
        let replacement;
        t.mock.method(root, 'removeEntry', async (name, options) => {
          if (name === 'old' && !replacement) {
            await remove(name);
            if (kind === 'directory')
              replacement = await root.getDirectoryHandle(name, { create: true });
            else {
              replacement = await root.getFileHandle(name, { create: true });
              const writer = await replacement.createWritable();
              await writer.write('keep me');
              await writer.close();
            }
          }
          return remove(name, options);
        });
        await open().reconcile();
        assert.ok(replacement);
        const after =
          kind === 'directory'
            ? await root.getDirectoryHandle('old')
            : await root.getFileHandle('old');
        assert.equal(await after.getUniqueId(), await replacement.getUniqueId());
        if (kind === 'file') assert.equal(await (await after.getFile()).text(), 'keep me');
        assert.equal((await meta.under(intent)).length, 1);
      }
    );

test('a portable root that only supports removal by name rereads the entry before cleanup', async (t) => {
  const { root, meta, intent, open } = await seed(t, 'memory');
  const get = root.getDirectoryHandle.bind(root),
    remove = root.removeEntry.bind(root);
  let replacement;
  t.mock.method(root, 'getDirectoryHandle', async (name, options) => {
    const checked = await get(name, options);
    if (name === 'old' && !replacement) {
      await remove(name);
      replacement = await get(name, { create: true });
    }
    return checked;
  });
  t.mock.method(root, 'removeEntry', (name, options) =>
    remove(name, { recursive: options?.recursive })
  );
  await open().reconcile();
  assert.equal(await get('old'), replacement);
  assert.equal((await meta.under(intent)).length, 1);
});

test('legacy removal must still own the reservation after opening the physical source', async (t) => {
  const { root, meta, intent, open } = await seed(t, 'memory');
  const get = root.getDirectoryHandle.bind(root),
    old = await get('old');
  let released = false;
  t.mock.method(root, 'getDirectoryHandle', async (name, options) => {
    const checked = await get(name, options);
    if (name === 'old' && !released) {
      released = true;
      await meta.remove([intent]);
      await meta.update('/old', () => ({ path: '/old', ino: 91 }));
    }
    return checked;
  });
  const fs = open();
  await fs.reconcile();
  assert.equal(await get('old'), old);
  assert.equal((await fs.stat('/old')).ino, 91);
});

test('without Web Locks, two frontends cannot remove a source directory recreated after the first cleanup', {
  timeout: 5000,
}, async (t) => {
  const { root, meta, intent, open } = await seed(t, 'memory');
  const first = open(),
    second = open(),
    writer = open();
  const started = Promise.withResolvers(),
    release = Promise.withResolvers(),
    admitted = Promise.withResolvers(),
    reused = Promise.withResolvers();
  const cleanA = first.removeReserved.bind(first),
    cleanB = second.removeReserved.bind(second),
    enterB = second.cleanSource.bind(second),
    retire = first.retireIntent.bind(first);
  let secondRemovals = 0,
    replacement;
  t.mock.method(first, 'removeReserved', async (...args) => {
    started.resolve();
    await release.promise;
    return cleanA(...args);
  });
  t.mock.method(second, 'cleanSource', (...args) => {
    admitted.resolve();
    return enterB(...args);
  });
  t.mock.method(second, 'removeReserved', async (...args) => {
    secondRemovals++;
    await reused.promise;
    return cleanB(...args);
  });
  t.mock.method(first, 'retireIntent', async (key) => {
    await retire(key);
    await writer.mkdir('/old');
    replacement = await root.getDirectoryHandle('old');
    reused.resolve();
  });
  const a = first.reconcile();
  await started.promise;
  const b = second.reconcile();
  try {
    await admitted.promise;
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    release.resolve();
    await Promise.all([a, b]);
  }
  assert.equal(secondRemovals, 0);
  assert.equal(await root.getDirectoryHandle('old'), replacement);
  assert.deepEqual(await meta.under(intent), []);
});

async function put(handle, text) {
  const writer = await handle.createWritable();
  await writer.write(text);
  await writer.close();
}

async function fileSource(t, backend, witnessed = false) {
  const sql = backend === 'SQLite' ? sqlStorage() : undefined;
  if (sql) t.after(() => sql.close());
  const root = sql ? sqliteRoot(sql) : memoryRoot(),
    meta = sql ? sqliteMeta(sql) : new MemoryMeta(),
    intent = '/.slicc-renames/legacy-file';
  const old = await root.getFileHandle('old', { create: true });
  await put(old, 'copied bytes');
  await put(await root.getFileHandle('new', { create: true }), 'copied bytes');
  await meta.update('/new', () => ({ path: '/new', ino: 51, mode: 0o640 }));
  await meta.update('/old', () => ({ path: '/old', ino: 12, vacated: true }));
  const id = await old.getUniqueId(),
    snap = await old.getFile();
  const copied = { path: '', kind: 'file', id, size: snap.size, mtime: snap.lastModified };
  const rename = {
    at: 1,
    from: '/old',
    to: '/new',
    sourceCleanup: 12,
    physicalSource: id,
    ...(witnessed && { copiedEntries: [copied] }),
  };
  await meta.update(intent, () => ({ path: intent, rename }));
  const open = () => {
    const next = sql && { ...sql },
      r = next ? sqliteRoot(next) : root,
      m = next ? sqliteMeta(next) : meta;
    return { root: r, meta: m, fs: new OpfsFs(r, m, undefined, { locks: null }) };
  };
  return { old, intent, rename, open };
}

async function destinationIntact(fs) {
  assert.equal(await fs.readFile('/new'), 'copied bytes');
  const stat = await fs.stat('/new');
  assert.equal(stat.ino, 51);
  assert.equal(stat.mode & 0o777, 0o640);
}

for (const backend of ['memory', 'SQLite'])
  for (const change of ['unchanged', 'rewritten in place'])
    test(
      backend + ' keeps an ' + change + ' file reserved under an ID-only legacy cleanup record',
      async (t) => {
        const { old, intent, rename, open } = await fileSource(t, backend);
        const bytes =
          change === 'unchanged' ? 'copied bytes' : 'newer bytes written after the copy';
        if (change !== 'unchanged') await put(old, bytes);
        const store = open();
        assert.deepEqual(
          (await store.meta.under(intent)).map((entry) => entry.rename),
          [
            {
              at: 1,
              from: '/old',
              to: '/new',
              sourceCleanup: 12,
              physicalSource: await old.getUniqueId(),
            },
          ]
        );
        const reserved = async ({ root, meta, fs }) => {
          const file = await root.getFileHandle('old');
          assert.equal(await file.getUniqueId(), rename.physicalSource);
          assert.equal(await (await file.getFile()).text(), bytes);
          assert.deepEqual(
            (await meta.under(intent)).map((entry) => entry.rename),
            [rename]
          );
          const [mark] = await meta.get(['/old']);
          assert.equal(mark.vacated, true);
          assert.equal(mark.ino, 12);
          await destinationIntact(fs);
          assert.equal(await fs.exists('/old'), false);
          await assert.rejects(fs.writeFile('/old', 'guest bytes'), { code: 'EBUSY' });
          await assert.rejects(fs.rm('/old', { recursive: true }), { code: 'EBUSY' });
        };
        await store.fs.reconcile();
        await reserved(store);
        await store.fs.reconcile();
        await reserved(store);
        const reopened = open();
        await reopened.fs.reconcile();
        await reserved(reopened);
      }
    );

for (const backend of ['memory', 'SQLite'])
  test(
    backend + ' still removes a file source whose legacy record has copy-time stamps',
    async (t) => {
      const { intent, open } = await fileSource(t, backend, true);
      const { root, meta, fs } = open();
      await fs.reconcile();
      await assert.rejects(root.getFileHandle('old'), { name: 'NotFoundError' });
      assert.deepEqual(await meta.under(intent), []);
      await destinationIntact(fs);
      await fs.writeFile('/old', 'next generation');
      assert.equal(await fs.readFile('/old'), 'next generation');
    }
  );

for (const backend of ['memory', 'SQLite'])
  test(
    backend +
      ' releases a different file at the name of an ID-only legacy record without removing it',
    async (t) => {
      const { intent, rename, open } = await fileSource(t, backend);
      const { root, meta, fs } = open();
      await root.removeEntry('old');
      const replacement = await root.getFileHandle('old', { create: true });
      await put(replacement, 'a different file');
      assert.notEqual(await replacement.getUniqueId(), rename.physicalSource);
      await fs.reconcile();
      assert.equal(
        await (await (await root.getFileHandle('old')).getFile()).text(),
        'a different file'
      );
      assert.deepEqual(await meta.under(intent), []);
      await destinationIntact(fs);
      assert.equal(await fs.readFile('/old'), 'a different file');
    }
  );
