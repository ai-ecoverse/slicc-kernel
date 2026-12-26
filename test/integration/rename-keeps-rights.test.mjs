import assert from 'node:assert/strict';
import { test } from 'node:test';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { sqliteMeta } from '../../src/cloudflare/sqlite-meta.ts';
import { MemoryMeta, openMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { sqlStorage } from './cf/sqlite-root-adapter.mjs';
import { smallDisk } from './full-disk.mjs';

const ALICE = { uid: 1000, gid: 1000 };
const BOB = { uid: 1001, gid: 1001 };
const ROOT = { uid: 0, gid: 0 };
const WRITES = new Set(['update', 'updateDurably', 'updateMany', 'move', 'moveIfVacant', 'remove']);
const TREE = {
  '': '1000:1000 700',
  '/given': '1000:1000 755',
  '/given/roots': '0:0 644',
  '/open': '1000:1000 755',
  '/open/shared': '1000:1000 644',
  '/open/theirs': '1001:1001 600',
  '/private': '1000:1000 700',
  '/private/key': '1000:1000 600',
};

const STORES = {
  memory: () => new MemoryMeta(),
  IndexedDB: async (t) => {
    const db = await openMeta(crypto.randomUUID(), new IDBFactory());
    t.after(() => db.close());
    return db;
  },
  SQLite: (t) => {
    const sql = sqlStorage();
    t.after(() => sql.close());
    return sqliteMeta(sql);
  },
};

const ROUTES = [
  ['a root of its own, by copying', { channel: false, moves: 'none' }],
  ['a root shared by tabs, whose files move as in Chrome', { channel: true, moves: 'files' }],
  ['a root shared by tabs, by copying', { channel: true, moves: 'none' }],
  ['a root of its own, whose folders move', { channel: false, moves: 'all' }],
  ['a root shared by tabs, whose folders move', { channel: true, moves: 'all' }],
];
const TARGETS = [
  ['a new name', false],
  ["bob's empty folder", true],
];
const journaled = ({ moves }, existing) => moves !== 'all' || existing;

const refused = () => Object.assign(new Error('no room for metadata'), { code: 'ENOSPC' });

function guarded(meta, before) {
  return new Proxy(meta, {
    get(target, name) {
      const value = target[name];
      if (typeof value !== 'function') return value;
      if (!WRITES.has(name)) return value.bind(target);
      return async (...args) => {
        await before(name, args);
        return value.apply(target, args);
      };
    },
  });
}

function movable(t, root, file, moves) {
  const lacking = { none: [root, file], files: [root], all: [] }[moves];
  for (const handle of lacking) {
    const proto = Object.getPrototypeOf(handle);
    const { move } = proto;
    proto.move = undefined;
    t.after(() => {
      proto.move = move;
    });
  }
}

function ownLocks() {
  const id = crypto.randomUUID();
  return {
    request: (name, ...rest) => navigator.locks.request(`${id}:${name}`, ...rest),
    query: async () => ({ held: [], pending: [] }),
  };
}

async function prepared(t, { channel, moves }, existing, options = {}) {
  const { root = memoryRoot(), meta = new MemoryMeta() } = options;
  const start = (store = meta) => {
    const fs = new OpfsFs(root, store, channel ? crypto.randomUUID() : undefined, {
      locks: ownLocks(),
    });
    fs.trackOwners();
    return fs;
  };
  const fs = start();
  const mode = (value) => ({ owner: { ...ALICE, mode: value } });
  await fs.mkdir('/srv');
  await fs.mkdir('/srv/old', mode(0o700));
  await fs.mkdir('/srv/old/open', mode(0o755));
  await fs.mkdir('/srv/old/private', mode(0o700));
  await fs.mkdir('/srv/old/given', { owner: { ...ROOT, mode: 0o755 } });
  await fs.writeFile('/srv/old/given/roots', 'given/roots');
  await fs.chown('/srv/old/given', ALICE);
  for (const [file, owner, bits] of [
    ['open/shared', ALICE, 0o644],
    ['open/theirs', BOB, 0o600],
    ['private/key', ALICE, 0o600],
  ]) {
    await fs.writeFile(`/srv/old/${file}`, file);
    await fs.chown(`/srv/old/${file}`, { ...owner, mode: bits });
  }
  await fs.symlink('open/shared', '/srv/old/link');
  if (existing) await fs.mkdir('/srv/new', { owner: { ...BOB, mode: 0o777 } });
  const srv = await (await root.getDirectoryHandle('srv')).getDirectoryHandle('old');
  const open = await srv.getDirectoryHandle('open');
  movable(t, srv, await open.getFileHandle('shared'), moves);
  t.mock.method(console, 'warn', () => {});
  return { root, meta, start, fs };
}

async function rights(fs, path) {
  const st = await fs.lstat(path).catch((err) => {
    assert.equal(err.code, 'ENOENT', err.stack);
  });
  return st && `${st.uid}:${st.gid} ${(st.mode & 0o7777).toString(8)}`;
}

async function placed(fs) {
  const names = await fs.readdir('/srv');
  const found = [];
  for (const name of names) {
    if (name === 'old' || (await fs.readdir(`/srv/${name}`)).length === 0) continue;
    for (const [below, expected] of Object.entries(TREE)) {
      const now = await rights(fs, `/srv/${name}${below}`);
      if (now !== undefined) assert.equal(now, expected, `/srv/${name}${below}`);
      if (now !== undefined) found.push(below);
    }
  }
  return found;
}

async function whole(fs, at) {
  for (const [below, expected] of Object.entries(TREE))
    assert.equal(await rights(fs, `${at}${below}`), expected, `${at}${below}`);
  for (const file of ['given/roots', 'open/shared', 'open/theirs', 'private/key'])
    assert.equal(await fs.readFile(`${at}/${file}`), file);
  assert.equal(await fs.readlink(`${at}/link`), 'open/shared');
}

const journal = async (meta) =>
  (await meta.under('/.slicc-renames')).map(({ path, rename }) => ({ path, rename }));

async function due(meta) {
  for (const { path, rename } of await journal(meta)) {
    const { retry: _, ...now } = rename;
    await meta.update(path, () => ({ path, rename: now }));
  }
}

const halfJournaled = (records) =>
  records.length === 1 && records[0].rename.to.startsWith('/srv/.new.');

async function settled(fs, meta, existing, ino) {
  const names = await fs.readdir('/srv');
  if (names.includes('old')) {
    await whole(fs, '/srv/old');
    assert.deepEqual(names, existing ? ['new', 'old'] : ['old']);
    if (existing) {
      assert.equal(await rights(fs, '/srv/new'), '1001:1001 777');
      assert.deepEqual(await fs.readdir('/srv/new'), []);
    }
  } else {
    assert.deepEqual(names, ['new']);
    await whole(fs, '/srv/new');
    assert.equal((await fs.stat('/srv/new')).ino, ino);
  }
  const rows = await meta.all();
  assert.deepEqual(
    rows.filter(({ path, vacated, uid, mode }) =>
      /\/\.new\./.test(path) ? !vacated || uid !== undefined || mode : /slicc-/.test(path)
    ),
    []
  );
  return names.includes('old') ? 'old' : 'new';
}

for (const [where, route] of ROUTES)
  for (const [target, existing] of TARGETS)
    for (const [store, open] of Object.entries(STORES))
      test(`a folder renamed to ${target} has its owner and mode when the store refuses to move its metadata, and a later start finishes it: ${where}, ${store}`, async (t) => {
        const { meta, start } = await prepared(t, route, existing, { meta: await open(t) });
        const full = guarded(meta, (name) => {
          if (name === 'move') throw refused();
        });
        const fs = start(full);
        const { ino } = await fs.stat('/srv/old');
        await assert.rejects(fs.rename('/srv/old', '/srv/new'), { code: 'ENOSPC' });
        assert.deepEqual((await placed(fs)).sort(), Object.keys(TREE).sort());

        const still = start(full);
        await still.reconcile();
        assert.deepEqual((await placed(still)).sort(), Object.keys(TREE).sort());

        const later = start(meta);
        await due(meta);
        await later.reconcile();
        if (journaled(route, existing))
          assert.equal(await settled(later, meta, existing, ino), 'new');
        else assert.deepEqual((await placed(later)).sort(), Object.keys(TREE).sort());
      });

for (const [where, route] of ROUTES)
  for (const [target, existing] of TARGETS)
    test(`a folder renamed to ${target} has its owner and mode before the first file is there: ${where}`, async (t) => {
      const { root, start } = await prepared(t, route, existing);
      const fs = start();
      const seen = [];
      const look = async () => {
        const rows = await fs.meta.under('/srv');
        const top = rows.filter(({ path, uid, mode }) => {
          const at = path.slice('/srv/'.length);
          return at !== 'old' && !at.includes('/') && uid === ALICE.uid && mode === 0o700;
        });
        seen.push(top.length);
      };
      const watch = (handle, method) => {
        const own = handle[method];
        if (own)
          Object.defineProperty(handle, method, {
            configurable: true,
            value: async (...args) => {
              await look();
              return own.apply(handle, args);
            },
          });
      };
      const old = await (await root.getDirectoryHandle('srv')).getDirectoryHandle('old');
      if (route.moves === 'all') watch(old, 'move');
      else
        for (const [dir, file] of [
          ['given', 'roots'],
          ['open', 'shared'],
          ['open', 'theirs'],
          ['private', 'key'],
        ])
          watch(
            await (await old.getDirectoryHandle(dir)).getFileHandle(file),
            route.moves === 'files' ? 'move' : 'getFile'
          );
      await fs.rename('/srv/old', '/srv/new');
      assert.ok(seen.length >= 1);
      assert.ok(
        seen.every((count) => count > 0),
        seen.join()
      );
    });

for (const [where, route] of ROUTES)
  for (const [target, existing] of TARGETS)
    test(`a rename to ${target} moves nothing when the store refuses the owner and mode of the new folder: ${where}`, async (t) => {
      const { meta, start } = await prepared(t, route, existing);
      const { ino } = await start().stat('/srv/old');
      const held = (path) => /^\/srv\/(new|\.new\.[^/]*)$/.test(path);
      let count = 0;
      const full = guarded(meta, (name, [at]) => {
        if (name !== 'update' || !held(at)) return;
        count++;
        throw refused();
      });
      Object.defineProperty(meta, 'updateMany', { value: undefined, configurable: true });
      const fs = start(full);
      await assert.rejects(fs.rename('/srv/old', '/srv/new'), { code: 'ENOSPC' });
      assert.ok(count > 0);
      assert.equal(await settled(fs, meta, existing, ino), 'old');
      const later = start(meta);
      await later.reconcile();
      assert.equal(await settled(later, meta, existing, ino), 'old');
      await later.rename('/srv/old', '/srv/new');
      assert.equal(await settled(later, meta, existing, ino), 'new');
    });

for (const [target, existing] of TARGETS)
  test(`a copy to ${target} that does not fit is undone, and the folder that was there keeps its owner and mode`, async (t) => {
    const disk = smallDisk();
    const route = ROUTES[0][1];
    const { meta, start } = await prepared(t, route, existing, { root: disk.root });
    const { ino } = await start().stat('/srv/old');
    disk.leave('given/roots'.length + 3);
    const fs = start();
    await assert.rejects(fs.rename('/srv/old', '/srv/new'), { code: 'ENOSPC' });
    assert.equal(await settled(fs, meta, existing, ino), 'old');
    disk.limit = Number.POSITIVE_INFINITY;
    await fs.rename('/srv/old', '/srv/new');
    assert.equal(await settled(fs, meta, existing, ino), 'new');
  });

for (const [where, route] of ROUTES)
  for (const [target, existing] of TARGETS)
    for (const [how, cut] of [
      ['a kernel that ends before', () => new Promise(() => {})],
      ['a store that refuses everything from', () => Promise.reject(refused())],
    ])
      test(`${how} any one metadata write of a rename to ${target} leaves no folder without its owner and mode, and the next start settles it: ${where}`, async (t) => {
        const ending = how.startsWith('a kernel');
        const ends = new Set();
        for (let at = 1, hit = true; hit; at++) {
          assert.ok(at < 60);
          const { meta, start } = await prepared(t, route, existing);
          const { ino } = await start().stat('/srv/old');
          const reached = Promise.withResolvers();
          let writes = 0;
          const store = guarded(meta, () => {
            if (++writes < at) return;
            reached.resolve();
            return cut();
          });
          const fs = start(store);
          const renamed = fs.rename('/srv/old', '/srv/new').catch((err) => {
            assert.equal(err.code, 'ENOSPC', err.stack);
          });
          await (ending ? Promise.race([reached.promise, renamed]) : renamed);
          hit = writes >= at;
          const records = await journal(meta);
          if (halfJournaled(records)) continue;
          const cleaning = records.some(({ rename }) => rename.sourceCleanup !== undefined);
          if (ending && cleaning) continue;
          if (!ending) await placed(fs);
          const full = start(guarded(meta, () => Promise.reject(refused())));
          await full.reconcile();
          await placed(full);
          const later = start();
          await later.reconcile();
          if (journaled(route, existing)) ends.add(await settled(later, meta, existing, ino));
          else await placed(later);
        }
        if (journaled(route, existing)) assert.deepEqual([...ends].sort(), ['new', 'old']);
      });

for (const [where, route] of ROUTES.filter(([, { moves }]) => moves !== 'all'))
  for (const [target, existing] of TARGETS)
    test(`an unfinished rename to ${target} is not tried again into the new folder, as mv does, until a later start has finished it: ${where}`, async (t) => {
      const { meta, start } = await prepared(t, route, existing);
      let full = true;
      const fs = start(
        guarded(meta, (name) => {
          if (full && name === 'move') throw refused();
        })
      );
      const { ino } = await fs.stat('/srv/old');
      await assert.rejects(fs.rename('/srv/old', '/srv/new'), { code: 'ENOSPC' });
      full = false;
      if (existing) await assert.rejects(fs.rename('/srv/old', '/srv/new'), { code: 'ENOSPC' });
      else await assert.rejects(fs.rename('/srv/old', '/srv/new/old'), { code: 'ENOSPC' });
      const later = start();
      await later.reconcile();
      assert.equal(await settled(later, meta, existing, ino), 'new');
      assert.deepEqual(await later.readdir('/srv/new'), ['given', 'link', 'open', 'private']);

      await fs.mkdir('/srv/old');
      await fs.rename('/srv/old', '/srv/new/old');
      assert.deepEqual(await fs.readdir('/srv/new'), ['given', 'link', 'old', 'open', 'private']);
    });

test('a later start that has to stop between two copies leaves the links and the mode a user set since', async (t) => {
  const { meta, start } = await prepared(t, ROUTES[1][1], true);
  const { ino } = await start().stat('/srv/old');
  const moved = Promise.withResolvers();
  let done = false;
  const fs = start(
    guarded(meta, (name) => {
      if (done) {
        moved.resolve();
        return new Promise(() => {});
      }
      done = name === 'move';
    })
  );
  void fs.rename('/srv/old', '/srv/new');
  await moved.promise;
  await meta.update('/srv/new', (entry) => ({ ...entry, mode: 0o750 }));
  const later = start();
  await later.reconcile();
  assert.equal(await rights(later, '/srv/new'), '1000:1000 750');
  await later.chmod('/srv/new', 0o700);
  assert.equal(await settled(later, meta, true, ino), 'new');
});

test('a folder whose owner comes from its parent keeps it under another one', async (t) => {
  for (const { channel, moves } of ROUTES.map(([, route]) => route)) {
    const { root, meta, start, fs } = await prepared(t, { channel, moves }, false);
    await fs.mkdir('/home');
    await fs.mkdir('/home/alice', { owner: { ...ALICE, mode: 0o700 } });
    const home = await (await root.getDirectoryHandle('home')).getDirectoryHandle('alice');
    await (await home.getDirectoryHandle('plain', { create: true })).getFileHandle('f', {
      create: true,
    });
    assert.equal(await rights(fs, '/home/alice/plain'), '1000:1000 755');
    const full = start(
      guarded(meta, (name) => {
        if (name === 'move') throw refused();
      })
    );
    await assert.rejects(full.rename('/home/alice/plain', '/srv/plain'), { code: 'ENOSPC' });
    for (const each of [full, start()]) {
      await each.reconcile();
      for (const path of ['/srv/plain', '/srv/plain/f'])
        assert.match(await rights(each, path), /^1000:1000 /, `${path} ${moves}`);
    }
    assert.deepEqual([ROOT.uid, ROOT.gid].join(':'), (await rights(full, '/srv')).split(' ')[0]);
  }
});
