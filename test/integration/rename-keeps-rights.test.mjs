import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { smallDisk } from './full-disk.mjs';
import { clock } from './rename-cut-short.mjs';
import {
  ALICE,
  asOlder,
  BOB,
  due,
  guarded,
  journaled,
  leave,
  movable,
  ownLocks,
  ROOT,
  ROUTES,
  readers,
  refused,
  rights,
  STORES,
  TARGETS,
} from './rename-keeps-rights.mjs';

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

const LEFT = '0:0 700';

async function prepared(t, { channel, moves }, existing, options = {}) {
  const { root = memoryRoot(), meta = new MemoryMeta() } = options;
  const start = (store = meta) => {
    const fs = new OpfsFs(root, store, channel ? crypto.randomUUID() : undefined, {
      locks: ownLocks(),
    });
    fs.trackOwners();
    return asOlder(fs);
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
  const old = await (await root.getDirectoryHandle('srv')).getDirectoryHandle('old');
  const open = await old.getDirectoryHandle('open');
  movable(old, moves === 'all');
  movable(await open.getFileHandle('shared'), moves !== 'none');
  t.mock.method(console, 'warn', () => {});
  return { root, meta, start, fs };
}

const READERS = {
  'given/roots': ['alice'],
  'open/shared': ['alice'],
  'open/theirs': [],
  'private/key': ['alice'],
};

async function closed(fs, tops = [TREE[''], LEFT]) {
  let found = 0;
  for (const name of await fs.readdir('/srv')) {
    if ((await fs.readdir(`/srv/${name}`)).length === 0) continue;
    const now = await rights(fs, `/srv/${name}`);
    assert.ok((name === 'old' ? [TREE[''], LEFT] : tops).includes(now), `${name}: ${now}`);
    if (name !== 'old') found++;
    for (const [file, allowed] of Object.entries(READERS))
      if (await fs.exists(`/srv/${name}/${file}`))
        for (const user of await readers(fs, `/srv/${name}/${file}`))
          assert.ok(allowed.includes(user), `${user} reads ${name}/${file}`);
  }
  return found;
}

async function placed(fs) {
  await closed(fs, [TREE['']]);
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

const refuse = () => Promise.reject(refused());

const journal = async (meta) =>
  (await meta.under('/.slicc-renames')).map(({ path, rename }) => ({ path, rename }));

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
      /\/\.new\./.test(path) || vacated
        ? !vacated || uid !== undefined || mode !== undefined
        : /slicc-/.test(path)
    ),
    []
  );
  return names.includes('old') ? 'old' : 'new';
}

for (const [where, route] of ROUTES)
  for (const [target, existing] of TARGETS)
    for (const [store, open] of Object.entries(STORES))
      test(`a folder renamed to ${target} has its owner and mode when the store refuses to move its metadata, and ${journaled(route, existing) ? 'a later start finishes it' : 'is whole again at its old name'}: ${where}, ${store}`, async (t) => {
        const { meta, start } = await prepared(t, route, existing, { meta: await open(t) });
        const full = guarded(meta, (name) => {
          if (name === 'move') throw refused();
        });
        const fs = start(full);
        const { ino } = await fs.stat('/srv/old');
        await assert.rejects(fs.rename('/srv/old', '/srv/new'), { code: 'ENOSPC' });
        const ends = journaled(route, existing) ? 'new' : 'old';
        const kept = async (each) => {
          if (ends === 'old') assert.equal(await settled(each, meta, existing, ino), 'old');
          else assert.deepEqual((await placed(each)).sort(), Object.keys(TREE).sort());
        };
        await kept(fs);

        const still = start(full);
        await still.reconcile();
        await kept(still);

        const later = start(meta);
        await due(meta);
        await later.reconcile();
        assert.equal(await settled(later, meta, existing, ino), ends);
      });

async function watched(root, fs, moves) {
  const seen = [];
  const look = async () => {
    const rows = await fs.meta.under('/srv');
    const top = rows.filter(({ path, uid, mode }) => {
      const at = path.slice('/srv/'.length);
      return (
        at !== 'old' && !at.includes('/') && [ALICE.uid, ROOT.uid].includes(uid) && mode === 0o700
      );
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
  if (moves === 'all') watch(old, 'move');
  else
    for (const [dir, file] of [
      ['given', 'roots'],
      ['open', 'shared'],
      ['open', 'theirs'],
      ['private', 'key'],
    ])
      watch(
        await (await old.getDirectoryHandle(dir)).getFileHandle(file),
        moves === 'files' ? 'move' : 'getFile'
      );
  return seen;
}

const fullAfterMove = (meta) => {
  let moved = false;
  return guarded(meta, (name) => {
    if (moved) throw refused();
    moved = name === 'move';
  });
};

for (const [where, route] of ROUTES.filter(([, { moves }]) => moves !== 'all'))
  for (const [target, existing] of TARGETS)
    for (const [store, open] of Object.entries(STORES))
      test(`the old name of a folder with files of others that is renamed to ${target} is gone when the store refuses everything once the metadata has moved, and closed to everybody for a tab that has not looked yet, until a later start removes it: ${where}, ${store}`, async (t) => {
        const { meta, start } = await prepared(t, route, existing, { meta: await open(t) });
        const fs = start(fullAfterMove(meta));
        const { ino } = await fs.stat('/srv/old');
        await assert.rejects(fs.rename('/srv/old', '/srv/new'), { code: 'ENOSPC' });
        await fs.exists('/srv');
        assert.equal(await rights(fs, '/srv/old'), undefined);
        assert.ok(!(await fs.readdir('/srv')).includes('old'));
        await assert.rejects(fs.mkdir('/srv/old'), { code: 'ENOSPC' });
        const other = start(guarded(meta, refuse));
        assert.equal(await rights(other, '/srv/old'), LEFT);
        assert.equal(await other.exists('/srv/old/open/theirs'), route.moves === 'none');

        const full = start(guarded(meta, refuse));
        await full.reconcile();
        await closed(full);

        const later = start(meta);
        await due(meta);
        await later.reconcile();
        assert.equal(await settled(later, meta, existing, ino), 'new');
        await later.mkdir('/srv/old', { owner: { ...BOB, mode: 0o755 } });
        assert.equal(await rights(later, '/srv/old'), '1001:1001 755');
      });

for (const [below, hide, mode] of [
  ['a private file of its owner', true, 0o700],
  ['only files that everybody may read', false, 0o755],
])
  test(`the old name of a public folder with ${below} is gone when the store refuses everything once the metadata has moved, and ${mode.toString(8)} for a tab that has not looked yet`, async (t) => {
    const { meta, start, fs: first } = await prepared(t, ROUTES[2][1], false);
    await first.mkdir('/srv/public', { owner: { ...ALICE, mode: 0o755 } });
    await first.writeFile('/srv/public/f', 'x', { ...ALICE, mode: hide ? 0o600 : 0o644 });
    const fs = start(fullAfterMove(meta));
    await assert.rejects(fs.rename('/srv/public', '/srv/moved'), { code: 'ENOSPC' });
    assert.equal(await rights(fs, '/srv/public'), undefined);
    assert.equal(await rights(start(), '/srv/public'), `1000:1000 ${mode.toString(8)}`);
    assert.equal(await rights(fs, '/srv/moved/f'), `1000:1000 ${hide ? 600 : 644}`);
    const later = start();
    await later.reconcile();
    assert.deepEqual(await later.readdir('/srv'), ['moved', 'old']);
    assert.equal(await rights(later, '/srv/moved'), '1000:1000 755');
  });

for (const [where, route] of ROUTES)
  for (const [target, existing] of TARGETS)
    test(`a folder renamed to ${target} has its owner and mode before the first file is there: ${where}`, async (t) => {
      const { root, start } = await prepared(t, route, existing);
      const fs = start();
      const seen = await watched(root, fs, route.moves);
      await fs.rename('/srv/old', '/srv/new');
      assert.ok(seen.length >= 1);
      assert.ok(
        seen.every((count) => count > 0),
        seen.join()
      );
    });

for (const [where, route] of ROUTES)
  for (const [target, existing] of TARGETS)
    test(`a rename to ${target} succeeds with as few free metadata rows as the finished move needs, and the new folder has its owner and mode before the first file is there: ${where}`, async (t) => {
      const need = route.room[Number(existing)];
      const owned = Object.keys(TREE).length;
      for (let room = need; room <= need + owned + 4; room++) {
        const { root, meta, start } = await prepared(t, route, existing);
        const fs = start();
        const { ino } = await fs.stat('/srv/old');
        const seen = await watched(root, fs, route.moves);
        await leave(meta, room);
        await fs.rename('/srv/old', '/srv/new').catch((err) => {
          assert.fail(`${room} free rows: ${err.stack}`);
        });
        assert.ok(seen.length >= 1 && seen.every((count) => count > 0), `${room}: ${seen}`);
        for (const each of [fs, start()])
          assert.equal(await settled(each, meta, existing, ino), 'new', `${room} free rows`);
      }
    });

for (const [where, route] of ROUTES)
  for (const [target, existing] of TARGETS)
    test(`a rename to ${target} with few free metadata rows whose move is refused ${journaled(route, existing) ? 'leaves the new folder, which holds files of more than one owner, closed to everybody, also after a start that is refused too, until a later start finishes it' : 'leaves the folder, which holds files of more than one owner, whole at its old name'}: ${where}`, async (t) => {
      const { meta, start } = await prepared(t, route, existing);
      const fs = start(
        guarded(meta, (name) => {
          if (name === 'move') throw refused();
        })
      );
      const { ino } = await fs.stat('/srv/old');
      await leave(meta, route.room[Number(existing)]);
      await assert.rejects(fs.rename('/srv/old', '/srv/new'), { code: 'ENOSPC' });
      const ends = journaled(route, existing) ? 'new' : 'old';
      const kept = async (each) => {
        if (ends === 'old') assert.equal(await settled(each, meta, existing, ino), 'old');
        else assert.equal(await closed(each, [LEFT]), 1);
      };
      await kept(fs);
      for (let i = 0; i < 2; i++) {
        const full = start(guarded(meta, refuse));
        await full.reconcile();
        await kept(full);
      }
      meta.limit = Number.POSITIVE_INFINITY;
      const later = start();
      await later.reconcile();
      assert.equal(await settled(later, meta, existing, ino), ends);
    });

for (const [where, route] of ROUTES.filter(([, { channel }]) => channel))
  for (const refuse of [false, true])
    test(`a rename to bob's empty folder with no row left for its temporary folder ${refuse ? 'keeps that folder to its owner when the move is refused' : 'succeeds'}: ${where}`, async (t) => {
      const { root, meta, start, fs: first } = await prepared(t, route, true);
      await first.rm('/srv/old/link');
      const fs = start(
        guarded(meta, (name) => {
          if (refuse && name === 'move') throw refused();
        })
      );
      const { ino } = await fs.stat('/srv/old');
      const seen = await watched(root, fs, route.moves);
      await leave(meta, 2);
      const renamed = fs.rename('/srv/old', '/srv/new');
      if (refuse) await assert.rejects(renamed, { code: 'ENOSPC' });
      else await renamed;
      assert.ok(seen.length >= 1 && seen.every((count) => count > 0), seen.join());
      if (refuse) {
        assert.equal((await placed(fs)).length, Object.keys(TREE).length);
        const full = start(guarded(meta, refuse));
        await full.reconcile();
        assert.equal((await placed(full)).length, Object.keys(TREE).length);
        meta.limit = Number.POSITIVE_INFINITY;
      }
      const later = start();
      await later.reconcile();
      for (const each of refuse ? [later] : [fs, later]) {
        assert.deepEqual(await each.readdir('/srv'), ['new']);
        assert.equal((await placed(each)).length, Object.keys(TREE).length);
        assert.equal((await each.stat('/srv/new')).ino, ino);
      }
      assert.deepEqual(await journal(meta), []);
    });

for (const [below, hide, mode] of [
  ['a private file', true, 0o700],
  ['only files that everybody may read', false, 0o755],
])
  test(`a public folder with ${below} is ${mode.toString(8)} under its new name while only one row fits and the move is refused, and 755 once it is finished`, async (t) => {
    const { meta, start, fs: first } = await prepared(t, ROUTES[0][1], false);
    await first.mkdir('/srv/public', { owner: { ...ALICE, mode: 0o755 } });
    for (let i = 0; i < 20; i++) {
      await first.writeFile(`/srv/public/f${i}`, 'x');
      await first.chown(`/srv/public/f${i}`, ALICE);
    }
    if (hide) await first.chmod('/srv/public/f7', 0o600);
    const fs = start(
      guarded(meta, (name) => {
        if (name === 'move') throw refused();
      })
    );
    await leave(meta, 2);
    await assert.rejects(fs.rename('/srv/public', '/srv/moved'), { code: 'ENOSPC' });
    assert.deepEqual(await fs.readdir('/srv'), ['moved', 'old', 'public']);
    assert.equal(await rights(fs, '/srv/moved'), `1000:1000 ${mode.toString(8)}`);
    assert.match(await rights(fs, '/srv/moved/f3'), /^1000:1000 644$/);
    const later = start();
    await later.reconcile();
    assert.equal(await rights(later, '/srv/moved'), '1000:1000 755');
    assert.equal(await rights(later, '/srv/moved/f7'), `1000:1000 ${hide ? '600' : '644'}`);
  });

for (const [where, route] of ROUTES)
  for (const [target, existing] of TARGETS.filter(([, over]) => !over || !route.channel))
    test(`a rename to ${target} moves nothing when the store refuses the owner and mode of the new folder: ${where}`, async (t) => {
      const { meta, start } = await prepared(t, route, existing);
      const { ino } = await start().stat('/srv/old');
      let count = 0;
      const full = guarded(meta, (name, [at]) => {
        if (name !== 'update' || at !== '/srv/new') return;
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
    for (const [how, cut, tight] of [
      ['a kernel that ends before', () => new Promise(() => {})],
      ['a store that refuses everything from', refuse],
      ['with few free rows, a kernel that ends before', () => new Promise(() => {}), true],
      ['with few free rows, a store that refuses everything from', refuse, true],
    ])
      test(`${how} any one metadata write of a rename to ${target} leaves no folder without its owner and mode, and the next start settles it: ${where}`, async (t) => {
        const ending = how.includes('a kernel');
        const ends = new Set();
        for (let at = 1, hit = true; hit; at++) {
          assert.ok(at < 60);
          const { meta, start } = await prepared(t, route, existing);
          const { ino } = await start().stat('/srv/old');
          if (tight) await leave(meta, route.room[Number(existing)]);
          const shut = tight ? closed : placed;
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
          if (route.channel && !tight) await shut(start(guarded(meta, refuse)));
          const records = await journal(meta);
          if (halfJournaled(records)) continue;
          const cleaning = records.some(({ rename }) => rename.sourceCleanup !== undefined);
          if (ending && cleaning) continue;
          if (!ending) await shut(fs);
          const full = start(guarded(meta, refuse));
          await full.reconcile();
          await shut(full);
          meta.limit = Number.POSITIVE_INFINITY;
          const later = start();
          await later.reconcile();
          ends.add(await settled(later, meta, existing, ino));
        }
        assert.deepEqual([...ends].sort(), ['new', 'old']);
      });

for (const [where, route] of ROUTES.filter(([, { moves }]) => moves !== 'all'))
  for (const [target, existing] of TARGETS)
    test(`an unfinished rename to ${target} is not tried again into the new folder, as mv does, until a later start has finished it: ${where}`, async (t) => {
      clock(t);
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
    const at = moves === 'all' ? '/home/alice/plain' : '/srv/plain';
    for (const each of [full, start()]) {
      await each.reconcile();
      for (const path of [at, `${at}/f`])
        assert.match(await rights(each, path), /^1000:1000 /, `${path} ${moves}`);
    }
    assert.deepEqual([ROOT.uid, ROOT.gid].join(':'), (await rights(full, '/srv')).split(' ')[0]);
  }
});
