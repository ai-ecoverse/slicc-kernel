import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sqliteMeta } from '../../src/cloudflare/sqlite-meta.ts';
import { sqliteRoot } from '../../src/cloudflare/sqlite-root.ts';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { sqlStorage } from './cf/sqlite-root-adapter.mjs';

function setup(t, backend, locks) {
  const sql = backend === 'SQLite' ? sqlStorage() : undefined;
  if (sql) t.after(() => sql.close());
  const root = sql ? sqliteRoot(sql) : memoryRoot(),
    meta = sql ? sqliteMeta(sql) : new MemoryMeta(),
    open = () => new OpfsFs(root, meta, undefined, { locks });
  return { root, meta, local: open(), peer: open() };
}

for (const backend of ['memory', 'SQLite'])
  for (const kind of ['file', 'directory'])
    test(
      backend + ' exclusive ' + kind + ' creation does not adopt a winner from another root handle',
      async (t) => {
        const { root, meta, local } = setup(t, backend, null);
        await local.mkdir('/p');
        const parent = await root.getDirectoryHandle('p'),
          check = local.handleExists.bind(local);
        let winner;
        t.mock.method(local, 'handleExists', async (dir, name) => {
          const existed = await check(dir, name);
          if (name === 'f' && !existed && !winner) {
            winner =
              kind === 'file'
                ? await parent.getFileHandle(name, { create: true })
                : await parent.getDirectoryHandle(name, { create: true });
            await meta.update('/p/f', () => ({ path: '/p/f', ino: 912, mode: 0o640 }));
            if (kind === 'file') {
              const w = await winner.createWritable();
              await w.write('peer bytes');
              await w.close();
            }
          }
          return existed;
        });
        const attempt = kind === 'file' ? local.createExclusive('/p/f') : local.mkdir('/p/f');
        await assert.rejects(attempt, { code: 'EEXIST' });
        assert.ok(winner);
        assert.equal((await meta.get(['/p/f']))[0].ino, 912);
        if (kind === 'file') assert.equal(await local.readFile('/p/f'), 'peer bytes');
        else
          assert.equal(
            await (await parent.getDirectoryHandle('f')).getUniqueId(),
            await winner.getUniqueId()
          );
      }
    );

for (const locks of [null, 'web'])
  test('two creators using ' +
    (locks ? 'Web Locks' : 'no lock manager') +
    ' cannot both succeed across a directory move', { timeout: 6000 }, async (t) => {
    const keys = [],
      tails = new Map();
    const manager = locks && {
      request: async (k, op) => {
        keys.push(k);
        const prior = tails.get(k) ?? Promise.resolve(),
          tail = prior.then(op);
        tails.set(
          k,
          tail.catch(() => {})
        );
        return tail;
      },
      query: async () => ({}),
    };
    const { root, meta, local, peer } = setup(t, 'memory', manager);
    await local.mkdir('/old');
    keys.length = 0;
    const d = await root.getDirectoryHandle('old'),
      entered = Promise.withResolvers(),
      go = Promise.withResolvers(),
      check = local.handleExists.bind(local);
    t.mock.method(local, 'handleExists', async (...args) => {
      const found = await check(...args);
      entered.resolve();
      await go.promise;
      return found;
    });
    const first = local.createExclusive('/old/f', { uid: 0, gid: 0, mode: 0o600 });
    await entered.promise;
    let second;
    try {
      await d.move(root, 'new');
      second = peer.createExclusive('/new/f');
      await new Promise((r) => setImmediate(r));
    } finally {
      go.resolve();
    }
    const out = await Promise.allSettled([first, second]);
    assert.equal(out.filter((x) => x.status === 'fulfilled').length, 1);
    assert.equal(out.find((x) => x.status === 'rejected').reason.code, 'EEXIST');
    if (locks) {
      assert.equal(keys.length, 4);
      assert.equal(keys.filter((k) => k.startsWith('slicc-excl::/')).length, 2);
      const identity = keys.filter((k) => !k.startsWith('slicc-excl::/'));
      assert.equal(identity.length, 2);
      assert.equal(identity[0], identity[1]);
    }
    assert.equal(await peer.exists('/new/f'), true);
    assert.equal((await meta.get(['/old/f']))[0], undefined);
    if (out[0].status === 'fulfilled')
      assert.equal((await peer.stat('/new/f')).mode & 0o777, 0o600);
    await assert.rejects(root.getDirectoryHandle('old'), { name: 'NotFoundError' });
  });
