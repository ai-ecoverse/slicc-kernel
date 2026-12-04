import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sqliteMeta } from '../../src/cloudflare/sqlite-meta.ts';
import { sqliteRoot } from '../../src/cloudflare/sqlite-root.ts';
import { sqliteFlush } from '../../src/cloudflare/sqlite-store.ts';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { sqlStorage } from './cf/sqlite-root-adapter.mjs';

async function write(dir, name, bytes) {
  const f = await dir.getFileHandle(name, { create: true }),
    w = await f.createWritable();
  await w.write(bytes);
  await w.close();
  return f;
}
async function setup(t, backend) {
  const sql = backend === 'SQLite' ? sqlStorage() : undefined;
  if (sql) t.after(() => sql.close());
  const root = sql ? sqliteRoot(sql) : memoryRoot(),
    meta = sql ? sqliteMeta(sql) : new MemoryMeta();
  const src = await root.getDirectoryHandle('old', { create: true });
  await write(src, 'a', 'A');
  await write(src, 'b', 'B');
  await write(src, 'c', 'C');
  const intent = '/.slicc-renames/' + crypto.randomUUID();
  await meta.update('/old', () => ({ path: '/old', ino: 73, vacated: true }));
  await meta.update(intent, () => ({
    path: intent,
    rename: { at: 1, from: '/old', to: '/new', privateCopy: true, root: { ino: 1 } },
  }));
  const cold = () => {
    const next = sql && { ...sql },
      r = next ? sqliteRoot(next) : root,
      m = next ? sqliteMeta(next) : meta;
    return { root: r, meta: m, fs: new OpfsFs(r, m) };
  };
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const interruptedBoot = async (store = { root, meta }, againAt = async () => {}) => {
    await new OpfsFs(store.root, store.meta).reconcile();
    const wait = (await store.meta.under(intent))[0].rename.retry;
    assert.ok(wait.until > now);
    await againAt();
    now = wait.until;
  };
  return { root, meta, intent, src, cold, interruptedBoot };
}

function interrupt(t, meta, intent, ordinal, after) {
  const update = meta.update.bind(meta);
  let interrupted = false;
  let count = 0;
  const mock = t.mock.method(meta, 'update', async (path, change) => {
    let cut = false;
    await update(path, (old) => {
      const entry = change(old);
      if (path === intent && entry?.rename?.migration && ++count === ordinal) {
        cut = true;
        interrupted = true;
        if (!after) throw Object.assign(Error('before checkpoint'), { code: 'EIO' });
      }
      return entry;
    });
    if (cut) throw Object.assign(Error('after checkpoint'), { code: 'EIO' });
  });
  return () => {
    mock.mock.restore();
    assert.equal(interrupted, true, 'fault injected at the migration checkpoint');
  };
}

for (const backend of ['memory', 'SQLite'])
  for (const point of ['before prepare', 'after prepare', 'before activation'])
    test(
      backend + ' recovery restarts ' + point + ' without adopting an unknown empty directory',
      async (t) => {
        const { meta, intent, cold, interruptedBoot } = await setup(t, backend);
        const stopped = interrupt(
          t,
          meta,
          intent,
          point === 'before activation' ? 2 : 1,
          point === 'after prepare'
        );
        await interruptedBoot();
        stopped();
        const next = cold();
        const earlier = (await next.meta.under(intent))[0].rename.migration;
        if (point === 'before prepare') assert.equal(earlier, undefined);
        else assert.equal(earlier.preparing, true);
        if (point === 'before activation') {
          const d = await next.root.getDirectoryHandle('new');
          assert.equal(await d.getUniqueId(), earlier.target);
          assert.deepEqual(await Array.fromAsync(d.keys()), []);
        } else await assert.rejects(next.root.getDirectoryHandle('new'), { name: 'NotFoundError' });
        await next.fs.reconcile();
        assert.equal(await next.fs.readFile('/new/c'), 'C');
        assert.equal(await next.fs.exists('/old'), false);
        assert.deepEqual(await next.meta.under(intent), []);
      }
    );

for (const backend of ['memory', 'SQLite'])
  test(
    (backend === 'SQLite'
      ? 'an already-open SQLite creator'
      : 'a creator on the same memory root') +
      ' cannot reuse an ID reserved by an unpublished migration directory',
    async (t) => {
      const { meta, intent, cold, interruptedBoot } = await setup(t, backend);
      const alreadyOpen = cold();
      const cut = interrupt(t, meta, intent, 1, true);
      let peer;
      await interruptedBoot(undefined, async () => {
        const mark = (await meta.under(intent))[0].rename.migration;
        peer = await alreadyOpen.root.getDirectoryHandle('new', { create: true });
        assert.notEqual(await peer.getUniqueId(), mark.target);
        await write(peer, 'a', 'A');
        await cold().fs.reconcile();
        assert.deepEqual(await Array.fromAsync(peer.keys()), ['a']);
      });
      cut();
      const next = cold();
      await next.fs.reconcile();
      assert.deepEqual(await Array.fromAsync(peer.keys()), ['a']);
      assert.equal((await next.meta.under(intent))[0].rename.unverifiedSource, true);
      assert.equal(
        await (
          await (await (await next.root.getDirectoryHandle('old')).getFileHandle('c')).getFile()
        ).text(),
        'C'
      );
    }
  );

for (const backend of ['memory', 'SQLite'])
  test(backend + ' republishes a deleted prepared target under a new identity', async (t) => {
    const { meta, intent, cold, interruptedBoot } = await setup(t, backend),
      stop = interrupt(t, meta, intent, 2, false);
    await interruptedBoot();
    stop();
    const next = cold(),
      id = (await next.meta.under(intent))[0].rename.migration.target;
    const published = await next.root.getDirectoryHandle('new');
    assert.equal(await published.getUniqueId(), id);
    await next.root.removeEntry('new');
    await next.fs.reconcile();
    const recovered = await next.root.getDirectoryHandle('new');
    assert.notEqual(await recovered.getUniqueId(), id);
    assert.equal(await next.fs.readFile('/new/a'), 'A');
    assert.equal(await next.fs.readFile('/new/b'), 'B');
    assert.equal(await next.fs.readFile('/new/c'), 'C');
    assert.deepEqual(await next.meta.under(intent), []);
    assert.equal(await next.fs.exists('/old'), false);
    await assert.rejects(next.root.getDirectoryHandle('old'), { name: 'NotFoundError' });
  });

test('SQLite lists recovered negative-ID directories after ordinary siblings in allocation order', async (t) => {
  const sql = sqlStorage();
  t.after(() => sql.close());
  const root = sqliteRoot(sql, { writeBehind: { idleMs: 60000, maxMs: 60000 } });
  await root.getFileHandle('regular', { create: true });
  await root.prepareExclusiveDirectory(
    'first',
    async () => true,
    () => true
  );
  await root.prepareExclusiveDirectory(
    'second',
    async () => true,
    () => true
  );
  await root.getFileHandle('later', { create: true });
  const wanted = ['regular', 'later', 'first', 'second'];
  assert.deepEqual(await Array.fromAsync(root.keys()), wanted);
  sqliteFlush(sql);
  const cold = sqliteRoot({ ...sql });
  assert.deepEqual(await Array.fromAsync(cold.keys()), wanted);
});

async function stopSourceRead(t, handle) {
  const proto = Object.getPrototypeOf(handle),
    read = proto.getFile,
    id = await handle.getUniqueId();
  return t.mock.method(proto, 'getFile', async function () {
    if (this.name === handle.name && (await this.getUniqueId()) === id)
      throw Object.assign(Error('interrupted copy'), { code: 'EIO' });
    return read.call(this);
  });
}

for (const backend of ['memory', 'SQLite'])
  for (const edit of ['none', 'edited', 'replaced'])
    test(
      backend +
        ' two interrupted copies keep a ' +
        edit +
        ' destination child safe on the third boot',
      async (t) => {
        const { meta, intent, src, cold, interruptedBoot } = await setup(t, backend);
        const stop = await stopSourceRead(t, await src.getFileHandle('b'));
        await interruptedBoot();
        stop.mock.restore();
        const second = cold(),
          dest = await second.root.getDirectoryHandle('new'),
          a = await dest.getFileHandle('a'),
          id = await a.getUniqueId(),
          proof = (await meta.under(intent))[0].rename.migration;
        const stopAgain = await stopSourceRead(t, await src.getFileHandle('c'));
        await interruptedBoot(second);
        stopAgain.mock.restore();
        assert.deepEqual((await meta.under(intent))[0].rename.migration, proof);
        assert.deepEqual((await Array.fromAsync(dest.keys())).sort(), ['a', 'b']);
        if (edit === 'edited') await write(dest, 'a', 'X');
        if (edit === 'replaced') {
          await dest.removeEntry('a');
          await write(dest, 'a', 'A');
          await meta.update('/new/a', () => ({ path: '/new/a', mode: 0o600, ino: 199 }));
        }
        const third = cold(),
          after = third.fs;
        await after.reconcile();
        if (edit === 'none') {
          assert.equal(await after.readFile('/new/c'), 'C');
          assert.equal(await (await dest.getFileHandle('a')).getUniqueId(), id);
          assert.deepEqual(await meta.under(intent), []);
          return;
        }
        assert.equal((await meta.under(intent))[0].rename.unverifiedSource, true);
        assert.deepEqual((await Array.fromAsync(dest.keys())).sort(), ['a', 'b']);
        assert.equal(await after.readFile('/new/a'), edit === 'edited' ? 'X' : 'A');
        if (edit === 'replaced') {
          assert.notEqual(await (await dest.getFileHandle('a')).getUniqueId(), id);
          assert.equal((await after.stat('/new/a')).ino, 199);
          assert.equal((await after.stat('/new/a')).mode & 0o777, 0o600);
        }
        assert.equal(await (await (await src.getFileHandle('c')).getFile()).text(), 'C');
      }
    );
