import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sqliteMeta } from '../../src/cloudflare/sqlite-meta.ts';
import { sqliteRoot } from '../../src/cloudflare/sqlite-root.ts';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { leaseMemoryRoot, memoryRoot } from '../../src/node/memory-root.ts';
import { sqlStorage } from './cf/sqlite-root-adapter.mjs';

const backends = ['memory', 'leased memory', 'SQLite'];

function setup(t, backend) {
  let root, meta;
  if (backend === 'SQLite') {
    const sql = sqlStorage();
    t.after(() => sql.close());
    root = sqliteRoot(sql);
    meta = sqliteMeta(sql);
  } else if (backend === 'leased memory') {
    const lease = leaseMemoryRoot();
    t.after(() => lease.clear());
    root = lease.root;
    meta = new MemoryMeta();
  } else {
    root = memoryRoot();
    meta = new MemoryMeta();
  }
  return { root, meta, fs: new OpfsFs(root, meta, undefined, { locks: null }) };
}

const owner = { uid: 17, gid: 23, mode: 0o700 };
const names = async (dir) => (await Array.fromAsync(dir.keys())).sort();
const text = async (dir, name) => (await (await dir.getFileHandle(name)).getFile()).text();

async function claimed(t, backend) {
  const { root } = setup(t, backend);
  const dir = await root.getDirectoryHandle('p', { create: true });
  return { dir, claim: await dir.createExclusiveChild('k', 'file') };
}

for (const backend of backends) {
  for (const end of ['close', 'empty close', 'abort'])
    test(`${backend} keeps a rolled-back claim with an open direct writable until its ${end}`, async (t) => {
      const { fs, meta, root } = setup(t, backend);
      fs.trackOwners();
      await fs.mkdir('/p');
      await fs.flushing.dir;
      const dir = await root.getDirectoryHandle('p'),
        update = meta.update.bind(meta),
        discarded = t.mock.method(Object.getPrototypeOf(dir), 'discardEmptyClaim');
      let writable;
      t.mock.method(meta, 'update', async (at, change) => {
        if (at !== '/p/k' || writable) return update(at, change);
        writable = await (await dir.getFileHandle('k')).createWritable();
        if (end !== 'empty close') await writable.write('direct');
        throw new DOMException('metadata quota', 'QuotaExceededError');
      });
      await assert.rejects(fs.createExclusive('/p/k', owner), { code: 'ENOSPC' });
      assert.equal(discarded.mock.callCount(), 1);
      assert.deepEqual(await names(dir), ['k']);
      if (end === 'abort') {
        await writable.abort();
        assert.deepEqual(await names(dir), []);
        await assert.rejects(fs.stat('/p/k'), { code: 'ENOENT' });
        await fs.createExclusive('/p/k', owner);
        const st = await fs.stat('/p/k');
        assert.deepEqual([st.uid, st.gid, st.mode & 0o7777], [17, 23, 0o700]);
        return;
      }
      await writable.close();
      const expected = end === 'close' ? 'direct' : '';
      assert.equal(await text(dir, 'k'), expected);
      assert.equal(await fs.readFile('/p/k'), expected);
    });

  test(`${backend} discards an unused empty claim and refuses a writable on its handle`, async (t) => {
    const { dir, claim } = await claimed(t, backend);
    await dir.discardEmptyClaim('k', claim);
    assert.deepEqual(await names(dir), []);
    await assert.rejects(claim.createWritable(), { name: 'NotFoundError' });
  });

  test(`${backend} discards a claim only after its last direct writable aborts`, async (t) => {
    const { dir, claim } = await claimed(t, backend);
    const first = await claim.createWritable(),
      second = await claim.createWritable();
    await first.write('first');
    await dir.discardEmptyClaim('k', claim);
    await first.abort();
    assert.deepEqual(await names(dir), ['k']);
    await second.abort();
    await second.abort();
    assert.deepEqual(await names(dir), []);
    await assert.rejects(claim.createWritable(), { name: 'NotFoundError' });
  });

  for (const order of ['before', 'after'])
    test(`${backend} keeps a claim when a direct writable closes ${order} another aborts`, async (t) => {
      const { dir, claim } = await claimed(t, backend);
      const closing = await claim.createWritable(),
        aborting = await claim.createWritable();
      await dir.discardEmptyClaim('k', claim);
      if (order === 'after') await aborting.abort();
      await closing.close();
      if (order === 'before') await aborting.abort();
      assert.deepEqual(await names(dir), ['k']);
      assert.equal(await text(dir, 'k'), '');
      const reopened = await claim.createWritable();
      await reopened.write('second');
      await reopened.close();
      await dir.discardEmptyClaim('k', claim);
      assert.equal(await text(dir, 'k'), 'second');
    });

  test(`${backend} leaves a moved claim and its replacement when a deferred discard runs`, async (t) => {
    const { dir, claim } = await claimed(t, backend);
    const writable = await claim.createWritable();
    await dir.discardEmptyClaim('k', claim);
    await claim.move(dir, 'moved');
    const replacement = await dir.getFileHandle('k', { create: true });
    await writable.abort();
    assert.deepEqual(await names(dir), ['k', 'moved']);
    assert.equal(
      await (await dir.getFileHandle('k')).getUniqueId(),
      await replacement.getUniqueId()
    );
    assert.equal(await (await dir.getFileHandle('moved')).getUniqueId(), await claim.getUniqueId());
  });
}
