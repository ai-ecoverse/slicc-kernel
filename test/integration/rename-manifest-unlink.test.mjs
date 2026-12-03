import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sqliteMeta } from '../../src/cloudflare/sqlite-meta.ts';
import { sqliteRoot } from '../../src/cloudflare/sqlite-root.ts';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { sqlStorage } from './cf/sqlite-root-adapter.mjs';

async function write(h, text) {
  const w = await h.createWritable();
  await w.write(text);
  await w.close();
}
async function setup(t, kind) {
  const sql = kind === 'sqlite' ? sqlStorage() : undefined;
  if (sql) t.after(() => sql.close());
  const root = sql ? sqliteRoot(sql) : memoryRoot(),
    meta = sql ? sqliteMeta(sql) : new MemoryMeta(),
    open = () => new OpfsFs(root, meta, undefined, { locks: null }),
    fs = open();
  await fs.mkdir('/old');
  await fs.writeFile('/old/f', 'seed');
  const old = await root.getDirectoryHandle('old');
  const dirProto = Object.getPrototypeOf(old);
  const native = t.mock.method(dirProto, 'move', async () => {
    throw new DOMException('no directory move', 'NotSupportedError');
  });
  const rm = dirProto.removeEntry;
  const denied = t.mock.method(dirProto, 'removeEntry', async function (n, ...args) {
    if (this.name === 'old' && n === 'f') throw new DOMException('held', 'NotAllowedError');
    return rm.call(this, n, ...args);
  });
  await fs.rename('/old', '/new');
  native.mock.restore();
  denied.mock.restore();
  const [record] = await meta.under('/.slicc-renames'),
    [mark] = await meta.get(['/old']);
  assert.equal(mark.copyCommit.intent, record.path);
  assert.deepEqual(
    mark.copyCommit.entries.map((e) => e.path),
    ['', '/f']
  );
  return {
    sql,
    root,
    old,
    meta,
    intent: record.path,
    open,
    rm,
    dirProto,
    file: await old.getFileHandle('f'),
  };
}

for (const backend of ['memory', 'sqlite'])
  for (const change of ['replacement', 'in-place write'])
    test(
      backend + ' manifest unlink preserves a late ' + change + ' at the actual removal',
      async (t) => {
        const { root, old, file, meta, intent, open, rm, dirProto } = await setup(t, backend);
        let calls = 0;
        let winner;
        t.mock.method(dirProto, 'removeEntry', async function (n, opts) {
          if (this.name === 'old' && n === 'f' && ++calls === 1) {
            if (change === 'replacement') {
              await rm.call(this, n);
              winner = await this.getFileHandle(n, { create: true });
            } else winner = file;
            await write(winner, 'peer bytes');
          }
          return rm.call(this, n, opts);
        });
        const fs = open();
        await fs.reconcile();
        assert.equal(calls, 1);
        assert.equal(await (await (await old.getFileHandle('f')).getFile()).text(), 'peer bytes');
        assert.equal(
          await winner.getUniqueId(),
          await (await old.getFileHandle('f')).getUniqueId()
        );
        assert.equal(await root.getDirectoryHandle('old').then((h) => h.kind), 'directory');
        assert.equal((await meta.under(intent)).length, 1);
        assert.equal(await fs.readFile('/new/f'), 'seed');
      }
    );

for (const backend of ['memory', 'sqlite'])
  test(
    backend + ' cleanup rechecks durable ownership before unlinking a manifest child',
    async (t) => {
      const { sql, old, file, meta, intent, open } = await setup(t, backend);
      const owner = sql ? sqliteMeta({ ...sql }) : meta;
      const proto = Object.getPrototypeOf(file),
        read = proto.getFile;
      let revoked = false;
      t.mock.method(proto, 'getFile', async function () {
        const snap = await read.call(this);
        if (!revoked && (await this.getUniqueId()) === (await file.getUniqueId())) {
          revoked = true;
          await owner.remove([intent]);
          await owner.update('/old', () => ({ path: '/old', ino: 391, mode: 0o700 }));
        }
        return snap;
      });
      const fs = open();
      await fs.reconcile();
      assert.equal(revoked, true);
      assert.equal(await (await (await old.getFileHandle('f')).getFile()).text(), 'seed');
      assert.deepEqual(await owner.under(intent), []);
      assert.equal((await owner.get(['/old']))[0].ino, 391);
      assert.equal(await fs.readFile('/new/f'), 'seed');
    }
  );

test('an empty source on a root with fresh unidentifiable handles is released only after host removal', async (t) => {
  const root = memoryRoot(),
    meta = new MemoryMeta(),
    fs = new OpfsFs(root, meta, undefined, { locks: null });
  await root.getDirectoryHandle('old', { create: true });
  const intent = '/.slicc-renames/no-id';
  await meta.update('/old', () => ({ path: '/old', vacated: true, ino: 33 }));
  await meta.update(intent, () => ({
    path: intent,
    rename: { at: 1, from: '/old', to: '/new', sourceCleanup: 33, unverifiedSource: true },
  }));
  const get = root.getDirectoryHandle.bind(root);
  t.mock.method(root, 'getDirectoryHandle', async (name, opts) => {
    const dir = await get(name, opts);
    return name === 'old' ? { kind: 'directory', name } : dir;
  });
  await fs.reconcile();
  await assert.rejects(fs.mkdir('/old'), { code: 'EBUSY' });
  assert.equal((await meta.under(intent)).length, 1);
  await root.removeEntry('old');
  const again = new OpfsFs(root, meta, undefined, { locks: null });
  await again.reconcile();
  assert.deepEqual(await meta.under(intent), []);
});

for (const kind of ['memory', 'sqlite'])
  for (const point of ['before snapshot', 'after snapshot', 'at unlink'])
    test(
      kind +
        ' retains a same-length same-tick rewrite ' +
        (point === 'after snapshot' ? 'after the snapshot on a root that removes by name' : point),
      async (t) => {
        t.mock.method(Date, 'now', () => 1777777777000);
        const { old, file, meta, intent, open, rm, dirProto } = await setup(t, kind);
        const snap = await file.getFile();
        let changed = false;
        const rewrite = async () => {
          changed = true;
          await write(file, 'peer');
        };
        if (point === 'before snapshot') await rewrite();
        else if (point === 'after snapshot') {
          const proto = Object.getPrototypeOf(file),
            read = proto.getFile,
            id = await file.getUniqueId();
          t.mock.method(proto, 'getFile', async function () {
            const seen = await read.call(this);
            if (!changed && (await this.getUniqueId()) === id) await rewrite();
            return seen;
          });
          t.mock.method(dirProto, 'removeEntry', function (name, options) {
            return rm.call(this, name, { recursive: options?.recursive });
          });
        } else {
          t.mock.method(dirProto, 'removeEntry', async function (name, options) {
            if (!changed && name === 'f' && this.name === 'old') await rewrite();
            return rm.call(this, name, options);
          });
        }
        const fs = open();
        await fs.reconcile();
        assert.equal(changed, true);
        const after = await (await old.getFileHandle('f')).getFile();
        assert.equal(after.size, snap.size);
        assert.equal(after.lastModified, snap.lastModified);
        assert.equal(await after.text(), 'peer');
        assert.equal((await meta.under(intent)).length, 1);
        assert.equal(await fs.readFile('/new/f'), 'seed');
      }
    );

test('a path-equivalent legacy handle does not trump a changed stable directory ID', async (t) => {
  const root = memoryRoot(),
    meta = new MemoryMeta(),
    fs = new OpfsFs(root, meta, undefined, { locks: null });
  const original = await root.getDirectoryHandle('old', { create: true });
  const intent = '/.slicc-renames/id';
  await meta.update('/old', () => ({ path: '/old', vacated: true, ino: 33 }));
  await meta.update(intent, () => ({
    path: intent,
    rename: { at: 1, from: '/old', to: '/new', sourceCleanup: 33, unverifiedSource: true },
  }));
  const nativeGet = root.getDirectoryHandle.bind(root),
    rm = root.removeEntry.bind(root);
  let comparisons = 0,
    swapped = false,
    replacement;
  t.mock.method(root, 'getDirectoryHandle', async (n, opts) => {
    if (n !== 'old') return nativeGet(n, opts);
    return {
      kind: 'directory',
      name: n,
      getUniqueId: async () => {
        const h = await nativeGet(n),
          id = await h.getUniqueId();
        return id;
      },
      isSameEntry: async () => {
        comparisons++;
        return true;
      },
    };
  });
  const check = meta.fresh.bind(meta);
  t.mock.method(meta, 'fresh', async (paths) => {
    if (!swapped && paths.includes(intent) && paths.includes('/old')) {
      swapped = true;
      await rm('old');
      replacement = await nativeGet('old', { create: true });
    }
    return check(paths);
  });
  t.mock.method(root, 'removeEntry', (n, opts) => rm(n, { recursive: opts?.recursive }));
  await fs.reconcile();
  assert.ok(swapped);
  assert.notEqual(replacement, original);
  assert.equal(await nativeGet('old'), replacement);
  assert.equal(comparisons, 0);
  assert.equal((await meta.under(intent)).length, 1);
});
