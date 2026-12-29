import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import {
  ALICE,
  BOB,
  guarded,
  leaks,
  leave,
  ownLocks,
  ROOT,
  ROUTES,
  readersOf,
  refused,
  rights,
  STORES,
} from './rename-keeps-rights.mjs';

const NATIVE = ROUTES.filter(([, { moves }]) => moves === 'all');
const FILES = ['mine', 'open/theirs', 'open/mine', 'open/public'];
const SHUT = '0:0 700';
const refuse = () => Promise.reject(refused());
const hang = () => new Promise(() => {});

const FOLDERS = [
  ["alice's folder with a private file of bob's", { top: { ...ALICE, mode: 0o755 } }],
  ["root's folder, about which nothing is stored, with private files of others", {}],
  ["a folder that is alice's because its parent is", { parent: ALICE }],
];
const ROOMS = [
  ['room for one row', 2],
  ['room for all rows', Number.POSITIVE_INFINITY],
];

async function prepared(t, { channel }, { top, parent = ROOT }, room, meta = new MemoryMeta()) {
  t.mock.method(console, 'warn', () => {});
  const root = memoryRoot();
  const start = (store = meta) => {
    const fs = new OpfsFs(root, store, channel ? crypto.randomUUID() : undefined, {
      locks: ownLocks(),
    });
    fs.trackOwners();
    return fs;
  };
  const first = start();
  await first.mkdir('/srv');
  await first.mkdir('/home', { owner: { ...parent, mode: 0o755 } });
  const from = top ? '/srv/old' : '/home/old';
  await first.mkdir(from, top && { owner: top });
  await first.mkdir(`${from}/open`, { owner: { ...ALICE, mode: 0o777 } });
  for (const file of FILES) {
    const owner = file.endsWith('theirs') ? BOB : ALICE;
    const mode = file.endsWith('public') ? 0o644 : 0o600;
    await first.writeFile(`${from}/${file}`, file, { ...owner, mode });
    await first.utimes(`${from}/${file}`, new Date(1e12), new Date(1e12));
  }
  await first.symlink('mine', `${from}/link`);
  const whole = async (fs, at) => {
    const found = { link: await fs.readlink(`${at}/link`) };
    for (const below of ['', '/open', ...FILES.map((file) => `/${file}`)]) {
      const st = await fs.stat(`${at}${below}`);
      const same = st.isFile ? st.mtime.getTime() : below === '' && st.ino;
      found[below] = [await rights(fs, `${at}${below}`), same];
    }
    return found;
  };
  const kept = await whole(first, from);
  const before = await readersOf(first, from, FILES);
  if (room) await leave(meta, room);
  const names = from.split('/').slice(1);
  const folder = await (await root.getDirectoryHandle(names[0])).getDirectoryHandle(names[1]);
  const settled = async (fs, at) => {
    assert.deepEqual(await whole(fs, at), kept);
    const other = at === from ? '/srv/new' : from;
    assert.equal(await fs.exists(other), false);
    const rows = await meta.all();
    const stray = ({ path, arriving, vacated }) =>
      arriving || (path.startsWith(`${other}/`) && !vacated) || (path === other && !vacated);
    assert.deepEqual(rows.filter(stray), []);
  };
  return { root, meta, start, from, folder, before, settled };
}

const CUTS = [
  [
    'the kernel ends before the folder moves',
    '/srv/old',
    async ({ start, from, folder }) => {
      const reached = Promise.withResolvers();
      folder.move = () => {
        reached.resolve();
        return hang();
      };
      void start().rename(from, '/srv/new');
      await reached.promise;
      delete folder.move;
    },
  ],
  [
    'the kernel ends once the folder has moved',
    '/srv/new',
    async ({ start, meta, from }) => {
      const reached = Promise.withResolvers();
      const store = guarded(meta, (name) => {
        if (name !== 'move') return;
        reached.resolve();
        return hang();
      });
      void start(store).rename(from, '/srv/new');
      await reached.promise;
    },
  ],
  [
    "the store refuses the last write and the folder can't move back",
    '/srv/new',
    async (state) => {
      const { start, meta, from, folder } = state;
      const { move } = folder;
      let moves = 0;
      folder.move = async (...args) => {
        if (++moves > 1) throw new DOMException('no move', 'UnknownError');
        return move.apply(folder, args);
      };
      state.fs = start(
        guarded(meta, (name) => {
          if (name === 'move') throw refused();
        })
      );
      await assert.rejects(state.fs.rename(from, '/srv/new'), { code: 'ENOSPC' });
      assert.equal(moves, 2);
      delete folder.move;
    },
  ],
];

const isPrivate = async ({ root, before, from }, fs, when) => {
  const found = [];
  if (from.startsWith('/home')) {
    const now = (await fs.exists(from)) ? await readersOf(fs, from, FILES) : {};
    for (const [file, who] of Object.entries(now))
      found.push(...who.filter((name) => !before[file].includes(name)));
  }
  assert.deepEqual([...found, ...(await leaks(root, fs, before))], [], when);
};

for (const [where, route] of NATIVE)
  for (const [what, folder] of FOLDERS)
    for (const [rows, room] of ROOMS)
      for (const [how, end, cut] of CUTS)
        test(`${what} is whole after the next start and closed to others until then when ${how}, with ${rows}: ${where}`, async (t) => {
          for (let at = 1, hit = true; hit; at++) {
            assert.ok(at < 60);
            const state = await prepared(t, route, folder, room);
            const { meta, start, from, settled } = state;
            await cut(state);
            const place = end === '/srv/old' ? from : end;
            const seen = [start(), ...(state.fs ? [state.fs] : [])];
            for (const fs of seen) {
              await isPrivate(state, fs, 'afterwards');
              if (place === '/srv/new' && room === 2) assert.equal(await rights(fs, place), SHUT);
            }
            for (let i = 0; i < 2; i++) {
              const full = start(guarded(meta, refuse));
              await full.reconcile();
              await isPrivate(state, full, 'a refused start');
            }
            let writes = 0;
            const part = start(
              guarded(meta, () => {
                if (++writes >= at) throw refused();
              })
            );
            await part.reconcile();
            hit = writes >= at;
            await isPrivate(state, part, `a start that is refused write ${at}`);
            const later = start();
            await later.reconcile();
            await settled(later, place);
          }
        });

for (const [where, route] of NATIVE)
  for (const [store, open] of Object.entries(STORES).filter(([name]) => name !== 'memory'))
    for (const [how, , cut] of CUTS.slice(1))
      test(`a folder that was closed to its owner when ${how} is hers again after the next start: ${where}, ${store}`, async (t) => {
        const state = await prepared(t, route, FOLDERS[0][1], 0, await open(t));
        const { meta, start, settled } = state;
        const one = (name, [changes]) => {
          if (name === 'updateMany' && changes.length > 1) throw refused();
        };
        await cut({ ...state, start: (on = meta) => start(guarded(on, one)) });
        const full = start(guarded(meta, refuse));
        await full.reconcile();
        assert.equal(await rights(full, '/srv/new'), SHUT);
        await isPrivate(state, full, 'a refused start');
        const later = start();
        await later.reconcile();
        await settled(later, '/srv/new');
      });

const stuck = async (t, folder = FOLDERS[0][1], room = 2) => {
  const state = await prepared(t, NATIVE[0][1], folder, room);
  await CUTS[2][2](state);
  state.meta.limit = Number.POSITIVE_INFINITY;
  return state;
};

const forget = async (meta, tree, lost) => {
  for (const { path } of await meta.under(tree))
    if (lost(path.slice(tree.length))) await meta.update(path, () => undefined);
};

for (const [what, folder] of FOLDERS)
  for (const [lost, is] of [
    ['everything', () => true],
    ['the row of the folder', (below) => below === ''],
    ["the row of bob's file", (below) => below.endsWith('theirs')],
  ])
    test(`${what} stays closed when ${lost} that was stored about it is gone before the next start`, async (t) => {
      const state = await stuck(t, folder);
      const { meta, start, from } = state;
      const known = (await meta.all()).length;
      await forget(meta, from, is);
      if ((await meta.all()).length === known) return;
      for (let i = 0; i < 2; i++) {
        const later = start();
        await later.reconcile();
        assert.equal(await rights(later, '/srv/new'), SHUT);
        await isPrivate(state, later, `start ${i}`);
        assert.ok((await meta.all()).every(({ arriving }) => !arriving));
      }
    });

for (const [what, make] of [
  ['another folder has its old name', (fs) => fs.mkdir('/srv/old', { owner: BOB })],
  ['another file has its old name', (fs) => fs.writeFile('/srv/old', 'x', { ...BOB, mode: 0o600 })],
  [
    'another folder has had its old name',
    async (fs) => {
      await fs.mkdir('/srv/old', { owner: BOB });
      await fs.rm('/srv/old', { recursive: true });
    },
  ],
  [
    'root has made a private file in it',
    (fs) => fs.writeFile('/srv/new/carols', 'x', { uid: 1002, gid: 1002, mode: 0o600 }),
  ],
])
  test(`a folder with files of others whose rename was cut off stays closed when ${what} before the next start`, async (t) => {
    const state = await stuck(t);
    const { start, from } = state;
    const fs = start();
    await make(fs);
    const kept = await rights(fs, '/srv/new/carols');
    const had = await rights(fs, from);
    for (let i = 0; i < 2; i++) {
      const later = start();
      await later.reconcile();
      assert.equal(await rights(later, '/srv/new'), SHUT);
      assert.equal(await rights(later, '/srv/new/carols'), kept);
      assert.equal(await rights(later, from), had);
      await isPrivate(state, later, `start ${i}`);
    }
  });

for (const [what, change, expected] of [
  ['mode', (fs) => fs.chmod('/srv/new', 0o711), '0:0 711'],
  [
    'mode, by its open folder,',
    async (fs) => {
      const st = await fs.stat('/srv/new');
      const ref = st[Object.getOwnPropertySymbols(st)[0]];
      assert.equal(await fs.chmodDirectory(ref, () => 0o711), '/srv/new');
    },
    '0:0 711',
  ],
  ['owner', (fs) => fs.chown('/srv/new', { uid: 1002, gid: 1002 }), '1002:1002 700'],
])
  test(`the ${what} that root gives a folder whose rename was cut off stays after the next start`, async (t) => {
    const { fs, start } = await stuck(t);
    await change(fs);
    const later = start();
    await later.reconcile();
    assert.equal(await rights(later, '/srv/new'), expected);
  });

test('what is done in a folder that has its rights already when its rename is cut off stays after the next start', async (t) => {
  const state = await stuck(t, FOLDERS[0][1], Number.POSITIVE_INFINITY);
  const { fs, start } = state;
  assert.equal(await rights(fs, '/srv/new'), '1000:1000 755');
  await fs.chmod('/srv/new/mine', 0o400);
  await fs.writeFile('/srv/new/more', 'bob', { ...BOB, mode: 0o600 });
  await fs.symlink('more', '/srv/new/another', ALICE);
  const later = start();
  await later.reconcile();
  await isPrivate(state, later, 'the next start');
  assert.equal(await rights(later, '/srv/new'), '1000:1000 755');
  assert.equal(await rights(later, '/srv/new/mine'), '1000:1000 400');
  assert.equal(await rights(later, '/srv/new/more'), '1001:1001 600');
  assert.equal(await later.readlink('/srv/new/another'), 'more');
});

for (const how of ['the kernel that could not finish it', 'a start that is refused'])
  test(`the old name of a folder whose rename was cut off is busy in ${how}, until a start has finished it`, async (t) => {
    const state = await stuck(t);
    const { meta, start, settled } = state;
    let { fs } = state;
    let full = true;
    if (how.includes('start')) {
      fs = start(
        guarded(meta, () => {
          if (full) throw refused();
        })
      );
      await fs.reconcile();
    }
    full = false;
    await fs.mkdir('/srv/other');
    for (const make of [
      () => fs.mkdir('/srv/old'),
      () => fs.mkdir('/srv/old', { recursive: true }),
      () => fs.writeFile('/srv/old', 'x'),
      () => fs.symlink('other', '/srv/old'),
      () => fs.rename('/srv/other', '/srv/old'),
    ])
      await assert.rejects(make(), { code: 'EBUSY' });
    const later = start();
    await later.reconcile();
    await settled(later, '/srv/new');
    for (const each of [fs, later]) {
      await each.mkdir('/srv/old');
      await each.rm('/srv/old');
    }
  });

for (const [what, from] of [
  ['it', '/srv/new'],
  ['the folder above it', '/srv'],
])
  test(`a folder whose rename was cut off is busy when somebody renames ${what}, and a start that finishes it frees it`, async (t) => {
    const { fs, start, settled } = await stuck(t);
    await assert.rejects(fs.rename(from, '/home/further'), { code: 'EBUSY' });
    assert.equal(await rights(fs, '/srv/new'), SHUT);
    const later = start();
    await later.reconcile();
    await settled(later, '/srv/new');
    await later.rename(from, '/home/further');
    const at = from === '/srv' ? '/home/further/new' : '/home/further';
    assert.equal(await rights(later, at), '1000:1000 755');
    assert.equal(await rights(later, `${at}/open/theirs`), '1001:1001 600');
    assert.equal(await later.readlink(`${at}/link`), 'mine');
  });

for (const [where, route] of NATIVE)
  test(`a folder that moved back while the store refused everything leaves nothing at the new name, and it and the folder above it can be renamed: ${where}`, async (t) => {
    const state = await prepared(t, route, FOLDERS[0][1], 2);
    const { meta, start, settled } = state;
    let full = false;
    const fs = start(
      guarded(meta, (name) => {
        full ||= name === 'move';
        if (full) throw refused();
      })
    );
    await assert.rejects(fs.rename('/srv/old', '/srv/new'), { code: 'ENOSPC' });
    await isPrivate(state, fs, 'afterwards');
    assert.deepEqual(await fs.readdir('/srv'), ['old']);
    const still = start(guarded(meta, refuse));
    await still.reconcile();
    assert.deepEqual(await still.readdir('/srv'), ['old']);
    await isPrivate(state, still, 'a refused start');

    meta.limit = Number.POSITIVE_INFINITY;
    const other = start();
    await other.rename('/srv', '/home/srv');
    await other.rename('/home/srv', '/srv');
    await other.mkdir('/srv/new', { owner: { ...BOB, mode: 0o755 } });
    assert.equal(await rights(other, '/srv/new'), '1001:1001 755');
    await other.rm('/srv/new');
    await other.rename('/srv/old', '/srv/new');
    await settled(other, '/srv/new');
  });
