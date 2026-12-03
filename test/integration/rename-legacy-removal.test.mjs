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
