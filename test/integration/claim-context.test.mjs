import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sqliteMeta } from '../../src/cloudflare/sqlite-meta.ts';
import { sqliteRoot } from '../../src/cloudflare/sqlite-root.ts';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { sqlStorage } from './cf/sqlite-root-adapter.mjs';

function db(t) {
  const sql = sqlStorage();
  t.after(() => sql.close());
  const root = sqliteRoot(sql),
    meta = sqliteMeta(sql);
  return { sql, root, meta, fs: new OpfsFs(root, meta, undefined, { locks: null }) };
}

function setup(t, backend) {
  if (backend === 'SQLite') return db(t);
  const root = memoryRoot(),
    meta = new MemoryMeta();
  return { root, meta, fs: new OpfsFs(root, meta, undefined, { locks: null }) };
}

const claimOwner = { uid: 17, gid: 23, mode: 0o700 };
const createClaim = (fs, kind) =>
  kind === 'file'
    ? fs.createExclusive('/p/k', claimOwner)
    : fs.mkdir('/p/k', { owner: claimOwner });

for (const backend of ['memory', 'SQLite'])
  for (const kind of ['file', 'directory']) {
    test(`${backend} attempts rollback on ESTALE after a ${kind} claim without discarding its replacement`, async (t) => {
      const { fs, root, meta } = setup(t, backend);
      fs.trackOwners();
      await fs.mkdir('/p');
      await fs.flushing.dir;
      const parent = await root.getDirectoryHandle('p'),
        proto = Object.getPrototypeOf(parent);
      const claim = proto.createExclusiveChild,
        discard = t.mock.method(proto, 'discardEmptyClaim');
      let original, replacement;
      t.mock.method(proto, 'createExclusiveChild', async function (name, type) {
        const child = await claim.call(this, name, type);
        if (name === 'k') {
          original = child;
          await this.move(root, 'moved');
          await this.removeEntry(name);
          replacement =
            kind === 'file'
              ? await this.getFileHandle(name, { create: true })
              : await this.getDirectoryHandle(name, { create: true });
        }
        return child;
      });
      await assert.rejects(createClaim(fs, kind), { code: 'ESTALE' });
      assert.equal(discard.mock.callCount(), 1);
      assert.deepEqual(discard.mock.calls[0].arguments, ['k', original]);
      const moved = await root.getDirectoryHandle('moved');
      const kept =
        kind === 'file' ? await moved.getFileHandle('k') : await moved.getDirectoryHandle('k');
      assert.equal(await kept.getUniqueId(), await replacement.getUniqueId());
      assert.deepEqual(await meta.get(['/p/k', '/moved/k']), [undefined, undefined]);
    });
    for (const batched of kind === 'directory' ? [false, true] : [false])
      test(`${backend} keeps a committed ${kind} on a notification error (batched owner: ${batched})`, async (t) => {
        const { fs, root, meta } = setup(t, backend);
        fs.trackOwners();
        await fs.mkdir('/p');
        await fs.flushing.dir;
        if (batched) await meta.update('/p', (e) => ({ ...e, path: '/p', ino: 728 }));
        const parent = await root.getDirectoryHandle('p'),
          discard = t.mock.method(Object.getPrototypeOf(parent), 'discardEmptyClaim');
        const error = Object.assign(new Error('notification unavailable'), { code: 'EIO' });
        const notify = t.mock.method(fs, batched ? 'notifyDirectories' : 'touchCreated', () => {
          throw error;
        });
        await assert.rejects(createClaim(fs, kind), (e) => e === error);
        assert.equal(notify.mock.callCount(), 1);
        assert.equal(discard.mock.callCount(), 0);
        assert.deepEqual(await Array.fromAsync(parent.keys()), ['k']);
        const [saved] = await meta.get(['/p/k']);
        assert.deepEqual([saved.uid, saved.gid, saved.mode], [17, 23, 0o700]);
      });

    for (const step of ['identity', 'owner'])
      test(`${backend} releases the exclusive ${kind} name when its ${step} update runs out of space`, async (t) => {
        const { fs, meta, root } = setup(t, backend);
        fs.trackOwners();
        await fs.mkdir('/p');
        await fs.flushing.dir;
        const dir = await root.getDirectoryHandle('p');
        if (step === 'identity') await meta.update('/p', (e) => ({ ...e, path: '/p', ino: 728 }));
        const update = meta.update.bind(meta);
        let armed = true,
          failures = 0;
        t.mock.method(meta, 'update', async (at, change) => {
          if (at === '/p/k' && armed) {
            assert.deepEqual(await Array.fromAsync(dir.keys()), ['k']);
            const next = change((await meta.get([at]))[0]);
            if (step === 'identity') assert.equal(next.vacated, true);
            else assert.equal(next.uid, claimOwner.uid);
            failures++;
            throw new DOMException('metadata quota', 'QuotaExceededError');
          }
          return update(at, change);
        });
        await assert.rejects(createClaim(fs, kind), { code: 'ENOSPC' });
        assert.equal(failures, 1);
        assert.deepEqual(await Array.fromAsync(dir.keys()), []);
        await assert.rejects(fs.stat('/p/k'), { code: 'ENOENT' });
        armed = false;
        await createClaim(fs, kind);
        await fs.flushing.dir;
        const st = await fs.stat('/p/k');
        assert.deepEqual(
          [st.isDirectory, st.uid, st.gid, st.mode & 0o7777],
          [kind === 'directory', 17, 23, 0o700]
        );
      });
    for (const changed of ['replaced', 'filled'])
      test(`${backend} preserves a ${changed} ${kind} on claim rollback`, async (t) => {
        const { fs, meta, root } = setup(t, backend);
        fs.trackOwners();
        await fs.mkdir('/p');
        await fs.flushing.dir;
        const dir = await root.getDirectoryHandle('p'),
          get = kind === 'file' ? 'getFileHandle' : 'getDirectoryHandle';
        const update = meta.update.bind(meta);
        let survivor;
        const discarded = t.mock.method(Object.getPrototypeOf(dir), 'discardEmptyClaim');
        t.mock.method(meta, 'update', async (at, change) => {
          if (at !== '/p/k') return update(at, change);
          if (changed === 'replaced') await dir.removeEntry('k');
          const keep = await dir[get]('k', { create: changed === 'replaced' });
          survivor = await keep.getUniqueId();
          if (changed === 'filled' && kind === 'directory')
            await keep.getFileHandle('child', { create: true });
          if (changed === 'filled' && kind === 'file') {
            const w = await keep.createWritable();
            await w.write('kept');
            await w.close();
          }
          throw new DOMException('metadata quota', 'QuotaExceededError');
        });
        await assert.rejects(createClaim(fs, kind), { code: 'ENOSPC' });
        assert.equal(discarded.mock.callCount(), 1);
        const keep = await dir[get]('k');
        assert.equal(await keep.getUniqueId(), survivor);
        if (changed === 'filled')
          assert.deepEqual(
            kind === 'file'
              ? await (await keep.getFile()).text()
              : await Array.fromAsync(keep.keys()),
            kind === 'file' ? 'kept' : ['child']
          );
      });
  }

test('two SQLite roots in one realm do not wait on each other’s exclusive creates', async (t) => {
  const a = db(t),
    b = db(t);
  assert.equal(a.root.directoryIdAt('/'), b.root.directoryIdAt('/'));
  const held = Promise.withResolvers(),
    release = Promise.withResolvers(),
    check = a.fs.handleExists.bind(a.fs);
  t.mock.method(a.fs, 'handleExists', async (...args) => {
    held.resolve();
    await release.promise;
    return check(...args);
  });
  const first = a.fs.createExclusive('/same');
  await held.promise;
  let finished = false;
  const second = b.fs.createExclusive('/same').then(() => {
    finished = true;
  });
  let separate;
  try {
    await new Promise((r) => setImmediate(r));
    separate = finished;
  } finally {
    release.resolve();
    await Promise.all([first, second]);
  }
  assert.equal(separate, true, 'waiting in an unrelated request context');
  assert.ok(await a.root.getFileHandle('same'));
  assert.ok(await b.root.getFileHandle('same'));
});

for (const backend of ['memory', 'SQLite'])
  for (const kind of ['file', 'directory'])
    test(
      backend +
        ' removes only the freshly claimed ' +
        kind +
        ' if its moved parent contains a symlink',
      async (t) => {
        const { root, meta, fs } = setup(t, backend);
        await fs.mkdir('/a');
        const parent = await root.getDirectoryHandle('a');
        await meta.update('/moved/k', () => ({
          path: '/moved/k',
          dir: '/moved',
          ino: 987,
          mode: 0o777,
          link: '/elsewhere',
        }));
        const proto = Object.getPrototypeOf(parent),
          claim = proto.createExclusiveChild;
        let claimed = false;
        t.mock.method(proto, 'createExclusiveChild', async function (name, type) {
          const h = await claim.call(this, name, type);
          if (h && name === 'k' && !claimed) {
            claimed = true;
            await this.move(root, 'moved');
          }
          return h;
        });
        const create = kind === 'file' ? fs.createExclusive('/a/k') : fs.mkdir('/a/k');
        await assert.rejects(create, { code: 'EEXIST' });
        assert.equal(claimed, true);
        const moved = await root.getDirectoryHandle('moved');
        await assert.rejects(moved.getDirectoryHandle('k'), { name: 'NotFoundError' });
        await assert.rejects(moved.getFileHandle('k'), { name: 'NotFoundError' });
        assert.equal((await meta.get(['/moved/k']))[0].ino, 987);
        assert.equal(await new OpfsFs(root, meta).readlink('/moved/k'), '/elsewhere');
      }
    );

for (const backend of ['memory', 'SQLite'])
  test(
    backend + ' preserves EEXIST and invalidates the path when discarding a claim fails',
    async (t) => {
      const { root, meta, fs, sql } = setup(t, backend);
      await fs.mkdir('/a');
      const parent = await root.getDirectoryHandle('a'),
        proto = Object.getPrototypeOf(parent),
        claim = proto.createExclusiveChild,
        discard = proto.discardEmptyClaim,
        where = '/moved/k';
      await meta.update(where, () => ({
        path: where,
        dir: '/moved',
        ino: 987,
        link: '/elsewhere',
      }));
      t.mock.method(proto, 'createExclusiveChild', async function (name, kind) {
        const child = await claim.call(this, name, kind);
        if (name === 'k') await this.move(root, 'moved');
        return child;
      });
      let failed = false;
      t.mock.method(proto, 'discardEmptyClaim', async function (name, child) {
        fs.remember(where, child, true);
        if (!sql) await root.removeEntry('moved', { recursive: true });
        else {
          const exec = sql.exec.bind(sql);
          t.mock.method(sql, 'exec', (query, ...args) => {
            if (/DELETE FROM slicc_nodes/i.test(query))
              throw new DOMException('storage full', 'QuotaExceededError');
            return exec(query, ...args);
          });
        }
        try {
          await discard.call(this, name, child);
        } catch (error) {
          failed = error.name === (sql ? 'QuotaExceededError' : 'NotFoundError');
          throw error;
        }
      });
      await assert.rejects(fs.createExclusive('/a/k'), { code: 'EEXIST' });
      assert.ok(failed);
      assert.equal(fs.files.get(where), undefined);
      assert.equal((await meta.get([where]))[0].link, '/elsewhere');
    }
  );

for (const backend of ['memory', 'SQLite'])
  for (const kind of ['file', 'directory'])
    test(backend + ' checks the moved parent before claiming a ' + kind, async (t) => {
      const { root, meta, fs } = setup(t, backend);
      await fs.mkdir('/a');
      const parent = await root.getDirectoryHandle('a'),
        where = '/moved/k';
      await meta.update(where, () => ({
        path: where,
        dir: '/moved',
        ino: 987,
        link: '/elsewhere',
      }));
      const exists = fs.handleExists;
      let moved = false;
      t.mock.method(fs, 'handleExists', async function (dir, name) {
        const taken = await exists.call(this, dir, name);
        if (!taken && name === 'k') {
          await dir.move(root, 'moved');
          moved = true;
        }
        return taken;
      });
      const claim = t.mock.method(Object.getPrototypeOf(parent), 'createExclusiveChild');
      await assert.rejects(kind === 'file' ? fs.createExclusive('/a/k') : fs.mkdir('/a/k'), {
        code: 'EEXIST',
      });
      assert.ok(moved);
      assert.equal(claim.mock.callCount(), 0);
      assert.deepEqual(await Array.fromAsync(parent.keys()), []);
      assert.equal((await meta.get([where]))[0].link, '/elsewhere');
    });

test('portable OPFS-like handles use only the path lock even if they offer a path-based ID', async (t) => {
  const root = memoryRoot();
  root.createExclusiveChild = undefined;
  root.directoryIdAt = undefined;
  let ids = 0;
  root.getUniqueId = async () => {
    ids++;
    return 'path-id';
  };
  const names = [],
    locks = {
      request: async (key, fn) => {
        names.push(key);
        return fn();
      },
      query: async () => ({}),
    };
  const fs = new OpfsFs(root, new MemoryMeta(), undefined, { locks });
  await fs.createExclusive('/f');
  await fs.mkdir('/d');
  assert.equal(ids, 0);
  assert.deepEqual(names, ['slicc-excl::/f', 'slicc-excl::/d']);
});
