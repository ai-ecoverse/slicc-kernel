import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sqliteMeta } from '../../src/cloudflare/sqlite-meta.ts';
import { sqliteRoot } from '../../src/cloudflare/sqlite-root.ts';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { sqlStorage } from './cf/sqlite-root-adapter.mjs';

async function put(dir, name, bytes) {
  const h = await dir.getFileHandle(name, { create: true }),
    w = await h.createWritable();
  await w.write(bytes);
  await w.close();
  return h;
}
async function setup(t, backend, protocol) {
  const sql = backend === 'SQLite' ? sqlStorage() : undefined;
  if (sql) t.after(() => sql.close());
  const root = sql ? sqliteRoot(sql) : memoryRoot(),
    meta = sql ? sqliteMeta(sql) : new MemoryMeta();
  const source = await root.getDirectoryHandle('old', { create: true }),
    bytes = new Uint8Array(150003);
  bytes[bytes.length - 1] = 173;
  await put(source, 'a', bytes);
  const sub = await source.getDirectoryHandle('sub', { create: true });
  await put(sub, 'keep', 'stable');
  await put(source, 'b', 'finish this');
  await meta.update('/old', () => ({ path: '/old', ino: 77, vacated: true }));
  await meta.update('/old/b', () => ({ path: '/old/b', mode: 0o640 }));
  const intent = '/.slicc-renames/' + crypto.randomUUID();
  await meta.update(intent, () => ({
    path: intent,
    rename: {
      at: 1,
      from: '/old',
      to: '/new',
      root: { ino: 99 },
      ...(protocol === 'private'
        ? { privateCopy: true }
        : { lock: 'slicc-rename:' + crypto.randomUUID() }),
    },
  }));
  const reopen = () => {
    if (!sql) return { root, meta, fs: new OpfsFs(root, meta) };
    const cold = { ...sql },
      r = sqliteRoot(cold),
      m = sqliteMeta(cold);
    return { root: r, meta: m, fs: new OpfsFs(r, m) };
  };
  return { root, meta, source, intent, bytes, reopen };
}

for (const [backend, protocol] of [
  ['memory', 'private'],
  ['SQLite', 'coordinated'],
])
  test(
    'a matching unmarked ' +
      protocol +
      ' partial is completed on ' +
      backend +
      ' without replacing its files',
    async (t) => {
      const { root, meta, intent, bytes } = await setup(t, backend, protocol);
      const target = await root.getDirectoryHandle('new', { create: true }),
        a = await put(target, 'a', bytes),
        id = await a.getUniqueId(),
        stamp = (await a.getFile()).lastModified;
      await target.getDirectoryHandle('sub', { create: true });
      const fs = new OpfsFs(root, meta);
      await fs.reconcile();
      await fs.reconcile();
      assert.equal(await (await target.getFileHandle('a')).getUniqueId(), id);
      assert.equal((await a.getFile()).lastModified, stamp);
      assert.deepEqual(await fs.readFileBuffer('/new/a'), bytes);
      assert.equal(await fs.readFile('/new/b'), 'finish this');
      assert.equal(await fs.readFile('/new/sub/keep'), 'stable');
      assert.equal((await fs.stat('/new/b')).mode & 0o777, 0o640);
      assert.equal((await fs.stat('/new')).ino, 77);
      assert.equal(await fs.exists('/old'), false);
      assert.deepEqual(await meta.under(intent), []);
    }
  );

for (const difference of ['same size', 'extra', 'kind', 'metadata'])
  test(
    'legacy partial with ' + difference + ' conflict is left alone before filling any missing name',
    async (t) => {
      const { root, meta, intent, bytes, source } = await setup(t, 'memory', 'private'),
        target = await root.getDirectoryHandle('new', { create: true });
      if (difference === 'same size') bytes[bytes.length - 1] ^= 1;
      await put(target, 'a', bytes);
      if (difference === 'extra') await put(target, 'peer', 'untouched');
      if (difference === 'kind') await target.getFileHandle('sub', { create: true });
      if (difference === 'metadata')
        await meta.update('/new/a', () => ({ path: '/new/a', ino: 556, mode: 0o600 }));
      const names = await Array.fromAsync(target.keys());
      const fs = new OpfsFs(root, meta);
      await fs.reconcile();
      assert.deepEqual(await Array.fromAsync(target.keys()), names);
      assert.equal((await meta.under(intent))[0].rename.unverifiedSource, true);
      assert.deepEqual(
        new Uint8Array(await (await (await target.getFileHandle('a')).getFile()).arrayBuffer()),
        bytes
      );
      assert.equal(await (await (await source.getFileHandle('b')).getFile()).text(), 'finish this');
      await assert.rejects(fs.mkdir('/old'), { code: 'EBUSY' });
    }
  );

function retryClock(t) {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  return async (meta, intent) => {
    const [entry] = await meta.under(intent);
    assert.ok(entry.rename.retry.until > now);
    now = entry.rename.retry.until;
  };
}

for (const backend of ['memory', 'SQLite'])
  test(
    'a marked ' + backend + ' migration resumes after an interruption between files',
    async (t) => {
      const { root, meta, source, intent, reopen } = await setup(t, backend, 'private');
      const proto = Object.getPrototypeOf(await source.getFileHandle('b')),
        read = proto.getFile;
      let stopped = false;
      const cut = t.mock.method(proto, 'getFile', async function (...args) {
        if (!stopped && this.name === 'b') {
          stopped = true;
          throw Object.assign(Error('storage offline'), { code: 'EIO' });
        }
        return read.apply(this, args);
      });
      const due = retryClock(t);
      await new OpfsFs(root, meta).reconcile();
      await due(meta, intent);
      cut.mock.restore();
      const target = await root.getDirectoryHandle('new'),
        first = await target.getFileHandle('a');
      const proof = (await meta.under(intent))[0].rename.migration;
      assert.deepEqual(proof, {
        generation: 77,
        source: await source.getUniqueId(),
        parent: await root.getUniqueId(),
        target: await target.getUniqueId(),
      });
      await assert.rejects(target.getFileHandle('b'), { name: 'NotFoundError' });
      const id = await first.getUniqueId();
      const cold = reopen();
      await cold.fs.reconcile();
      assert.equal(await cold.fs.readFile('/new/b'), 'finish this');
      assert.equal(await cold.fs.exists('/old'), false);
      assert.deepEqual(await cold.meta.under(intent), []);
      assert.equal(
        await (await (await cold.root.getDirectoryHandle('new')).getFileHandle('a')).getUniqueId(),
        id
      );
    }
  );

test('the empty migration directory is bound before the first source snapshot is copied', async (t) => {
  const { source, meta, root, intent } = await setup(t, 'memory', 'private'),
    a = await source.getFileHandle('a');
  const stop = t.mock.method(a, 'getFile', async () => {
    const [entry] = await meta.get([intent]);
    assert.equal(
      entry.rename.migration.target,
      await (await root.getDirectoryHandle('new')).getUniqueId()
    );
    throw Object.assign(Error('interrupted before first file'), { code: 'EIO' });
  });
  const due = retryClock(t);
  await new OpfsFs(root, meta).reconcile();
  await due(meta, intent);
  stop.mock.restore();
  assert.deepEqual(await Array.fromAsync((await root.getDirectoryHandle('new')).keys()), []);
  const again = new OpfsFs(root, meta);
  await again.reconcile();
  assert.equal(await again.readFile('/new/b'), 'finish this');
  assert.deepEqual(await meta.under(intent), []);
});

for (const backend of ['memory', 'SQLite'])
  test('a failed snapshot read on ' + backend + ' never publishes a truncated file', async (t) => {
    const { source, meta, root, intent, reopen } = await setup(t, backend, 'private');
    const data = new Uint8Array(4 * 1024 * 1024 + 11).fill(73);
    await put(source, 'b', data);
    const proto = Object.getPrototypeOf(await source.getFileHandle('b')),
      get = proto.getFile;
    let partialObserved = false;
    const stop = t.mock.method(proto, 'getFile', async function () {
      const f = await get.call(this);
      if (this.name !== 'b') return f;
      return {
        size: f.size,
        lastModified: f.lastModified,
        slice(start, end) {
          if (start < 4 * 1024 * 1024) return f.slice(start, end);
          return {
            arrayBuffer: async () => {
              const target = await root.getDirectoryHandle('new');
              await assert.rejects(target.getFileHandle('b'), { name: 'NotFoundError' });
              partialObserved = true;
              throw new DOMException('quota while staging', 'QuotaExceededError');
            },
          };
        },
      };
    });
    const due = retryClock(t);
    await new OpfsFs(root, meta).reconcile();
    await due(meta, intent);
    stop.mock.restore();
    assert.equal(partialObserved, true);
    const target = await root.getDirectoryHandle('new');
    await assert.rejects(target.getFileHandle('b'), { name: 'NotFoundError' });
    assert.ok((await meta.under(intent))[0].rename.migration);
    const cold = reopen();
    await cold.fs.reconcile();
    assert.deepEqual(await cold.fs.readFileBuffer('/new/b'), data);
    assert.deepEqual(await cold.meta.under(intent), []);
  });

test('SQLite does not recycle a retired target ID after a cold reopen', async (t) => {
  const sql = sqlStorage();
  t.after(() => sql.close());
  const root = sqliteRoot(sql);
  const target = await root.getDirectoryHandle('last', { create: true }),
    id = await target.getUniqueId();
  await root.removeEntry('last');
  const cold = sqliteRoot({ ...sql });
  const replacement = await cold.getDirectoryHandle('last', { create: true });
  assert.notEqual(await replacement.getUniqueId(), id);
});

test('a new directory with matching bytes cannot inherit a marked migration', async (t) => {
  const { root, meta, intent, bytes, source } = await setup(t, 'memory', 'private'),
    before = await root.getDirectoryHandle('new', { create: true });
  const proof = {
    generation: 77,
    source: await source.getUniqueId(),
    parent: await root.getUniqueId(),
    target: await before.getUniqueId(),
  };
  await meta.update(intent, (e) => ({ ...e, rename: { ...e.rename, migration: proof } }));
  await root.removeEntry('new');
  const peer = await root.getDirectoryHandle('new', { create: true });
  await put(peer, 'a', bytes);
  await new OpfsFs(root, meta).reconcile();
  assert.deepEqual(await Array.fromAsync(peer.keys()), ['a']);
  assert.equal((await meta.under(intent))[0].rename.unverifiedSource, true);
  assert.equal(await root.getDirectoryHandle('old'), source);
});
