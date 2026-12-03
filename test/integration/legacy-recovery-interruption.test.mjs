import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sqliteMeta } from '../../src/cloudflare/sqlite-meta.ts';
import { sqliteRoot } from '../../src/cloudflare/sqlite-root.ts';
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
  const interruptedBoot = async () => {
    await new OpfsFs(root, meta).reconcile();
    const wait = (await meta.under(intent))[0].rename.retry;
    assert.ok(wait.until > now);
    now = wait.until;
  };
  return { root, meta, intent, src, cold, interruptedBoot };
}

function interrupt(t, meta, intent, ordinal, after) {
  const method = meta.updateDurably ? 'updateDurably' : 'update',
    update = meta[method].bind(meta);
  let count = 0;
  return t.mock.method(meta, method, async (path, change) => {
    let cut = false;
    await update(path, (old) => {
      const entry = change(old);
      if (path === intent && entry?.rename?.migration && ++count === ordinal) {
        cut = true;
        if (!after) throw Object.assign(Error('before checkpoint'), { code: 'EIO' });
      }
      return entry;
    });
    if (cut) throw Object.assign(Error('after checkpoint'), { code: 'EIO' });
  });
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
        stopped.mock.restore();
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

test('an already-open SQLite creator cannot reuse an ID reserved by an unpublished migration directory', async (t) => {
  const { meta, intent, cold, interruptedBoot } = await setup(t, 'SQLite');
  const alreadyOpen = cold();
  const cut = interrupt(t, meta, intent, 1, true);
  await interruptedBoot();
  cut.mock.restore();
  const next = cold(),
    mark = (await next.meta.under(intent))[0].rename.migration,
    peer = await alreadyOpen.root.getDirectoryHandle('new', { create: true });
  assert.notEqual(await peer.getUniqueId(), mark.target);
  await write(peer, 'a', 'A');
  await next.fs.reconcile();
  assert.deepEqual(await Array.fromAsync(peer.keys()), ['a']);
  assert.equal((await next.meta.under(intent))[0].rename.unverifiedSource, true);
  assert.equal(
    await (
      await (await (await next.root.getDirectoryHandle('old')).getFileHandle('c')).getFile()
    ).text(),
    'C'
  );
});

for (const edit of ['none', 'edited', 'replaced'])
  test(
    'two interrupted copies keep a ' + edit + ' destination child safe on the third boot',
    async (t) => {
      const { root, meta, intent, src, interruptedBoot } = await setup(t, 'memory');
      const fail = () => {
        throw Object.assign(Error('interrupted copy'), { code: 'EIO' });
      };
      const stop = t.mock.method(await src.getFileHandle('b'), 'getFile', fail);
      await interruptedBoot();
      stop.mock.restore();
      const dest = await root.getDirectoryHandle('new'),
        a = await dest.getFileHandle('a'),
        proof = (await meta.under(intent))[0].rename.migration;
      const stopAgain = t.mock.method(await src.getFileHandle('c'), 'getFile', fail);
      await interruptedBoot();
      stopAgain.mock.restore();
      assert.deepEqual((await meta.under(intent))[0].rename.migration, proof);
      assert.deepEqual((await Array.fromAsync(dest.keys())).sort(), ['a', 'b']);
      if (edit === 'edited') await write(dest, 'a', 'X');
      if (edit === 'replaced') {
        await dest.removeEntry('a');
        await write(dest, 'a', 'A');
        await meta.update('/new/a', () => ({ path: '/new/a', mode: 0o600, ino: 199 }));
      }
      const after = new OpfsFs(root, meta);
      await after.reconcile();
      if (edit === 'none') {
        assert.equal(await after.readFile('/new/c'), 'C');
        assert.equal(await dest.getFileHandle('a'), a);
        assert.deepEqual(await meta.under(intent), []);
        return;
      }
      assert.equal((await meta.under(intent))[0].rename.unverifiedSource, true);
      assert.deepEqual((await Array.fromAsync(dest.keys())).sort(), ['a', 'b']);
      assert.equal(await after.readFile('/new/a'), edit === 'edited' ? 'X' : 'A');
      if (edit === 'replaced') {
        assert.notEqual(await dest.getFileHandle('a'), a);
        assert.equal((await after.stat('/new/a')).ino, 199);
        assert.equal((await after.stat('/new/a')).mode & 0o777, 0o600);
      }
      assert.equal(await (await (await src.getFileHandle('c')).getFile()).text(), 'C');
    }
  );
