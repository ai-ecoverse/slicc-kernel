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
  return { root, meta, fs: new OpfsFs(root, meta, undefined, { locks: null }) };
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
        const { root, meta, fs } =
          backend === 'SQLite'
            ? db(t)
            : (() => {
                const root = memoryRoot(),
                  meta = new MemoryMeta();
                return { root, meta, fs: new OpfsFs(root, meta, undefined, { locks: null }) };
              })();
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
