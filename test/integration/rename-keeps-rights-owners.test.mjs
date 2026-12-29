import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import {
  ALICE,
  asOlder,
  BOB,
  due,
  guarded,
  journaled,
  leaks,
  leave,
  movable,
  ownLocks,
  ROOT,
  ROUTES,
  readersOf,
  refused,
  rights,
  TARGETS,
  WholeMeta,
} from './rename-keeps-rights.mjs';

const FILES = ['theirs', 'open/theirs', 'open/f0', 'open/f1', 'open/f2', 'open/f3', 'open/f4'];
const SHUT = '0:0 700';
const refuse = () => Promise.reject(refused());

const owned = (owner, mode) => ({ owner: { ...owner, mode } });

async function filled(fs, { top, open = owned(ALICE, 0o755), theirs, mine = ALICE }) {
  await fs.mkdir('/srv/old', top);
  await fs.mkdir('/srv/old/open', open);
  for (const file of FILES) {
    await fs.writeFile(`/srv/old/${file}`, file);
    if (!file.endsWith('theirs')) await fs.chown(`/srv/old/${file}`, { ...mine, mode: 0o600 });
    else await theirs(`/srv/old/${file}`);
  }
}

const FOLDERS = [
  [
    "alice's folder with private files of bob's",
    {
      make: (fs) =>
        filled(fs, {
          top: owned(ALICE, 0o755),
          theirs: (at) => fs.chown(at, { ...BOB, mode: 0o600 }),
        }),
    },
  ],
  [
    'a folder that bob has given to alice, whose files are still his',
    {
      make: async (fs) => {
        await filled(fs, { top: owned(BOB, 0o755), theirs: (at) => fs.chmod(at, 0o600) });
        await fs.chown('/srv/old', ALICE);
      },
    },
  ],
  [
    "alice's folder for bob's group, with files that only bob and his group may read",
    {
      make: (fs) =>
        filled(fs, {
          top: owned({ uid: ALICE.uid, gid: BOB.gid }, 0o750),
          open: owned({ uid: ALICE.uid, gid: BOB.gid }, 0o750),
          theirs: (at) => fs.chown(at, { ...BOB, mode: 0o640 }),
        }),
    },
  ],
  [
    "a folder that is alice's because its parent is, with private files of bob's, renamed while there are no users",
    {
      parent: ALICE,
      users: false,
      make: (fs) => filled(fs, { theirs: (at) => fs.chown(at, { ...BOB, mode: 0o600 }) }),
    },
  ],
];

async function prepared(t, { channel, moves }, existing, { make, parent = ROOT }) {
  t.mock.method(console, 'warn', () => {});
  const root = memoryRoot();
  const meta = channel ? new WholeMeta() : new MemoryMeta();
  const start = (store = meta, users = true) => {
    const fs = new OpfsFs(root, store, channel ? crypto.randomUUID() : undefined, {
      locks: ownLocks(),
    });
    if (users) fs.trackOwners();
    return fs;
  };
  const first = start();
  await first.mkdir('/srv', owned(parent, 0o755));
  await make(first);
  await first.symlink('theirs', '/srv/old/link');
  if (existing) await first.mkdir('/srv/new', owned(BOB, 0o777));
  const old = await (await root.getDirectoryHandle('srv')).getDirectoryHandle('old');
  movable(old, moves === 'all');
  movable(await old.getFileHandle('theirs'), moves !== 'none');
  const whole = async (fs, top) => {
    const found = {};
    for (const at of ['', '/open', ...FILES.map((file) => `/${file}`)])
      found[at] = await rights(fs, `${top}${at}`);
    return found;
  };
  const before = await readersOf(first, '/srv/old', FILES);
  return { root, meta, start, before, whole, kept: await whole(first, '/srv/old') };
}

const isPrivate = async (root, fs, before, when) =>
  assert.deepEqual(await leaks(root, fs, before), [], when);

const watching = (meta, look, before) => {
  let looking = Promise.resolve();
  return guarded(meta, async (name, args) => {
    looking = looking.then(look);
    await looking;
    await before(name, args);
  });
};

async function filledTop(root) {
  for await (const [name, dir] of (await root.getDirectoryHandle('srv')).entries())
    if (name !== 'old' && (await Array.fromAsync(dir.keys())).length > 0) return `/srv/${name}`;
  return undefined;
}

for (const [what, folder] of FOLDERS)
  for (const [where, route] of ROUTES)
    for (const [target, existing] of TARGETS)
      test(`with few free metadata rows nobody reads more of ${what}, renamed to ${target}, under either name: ${where}`, async (t) => {
        const need = route.room[Number(existing)];
        for (const refuses of [true, false])
          for (let room = need; room < need + 6; room++) {
            const when = `${room} free rows${refuses ? ', refused' : ''}`;
            const { root, meta, start, before, whole, kept } = await prepared(
              t,
              route,
              existing,
              folder
            );
            const tab = route.channel ? start() : undefined;
            let fs;
            const store = watching(
              meta,
              async () => {
                await isPrivate(root, fs, before, `${when}, during the rename`);
                if (tab) await isPrivate(root, tab, before, `${when}, another tab`);
              },
              (name) => {
                if (refuses && name === 'move') throw refused();
              }
            );
            fs = start(store, folder.users);
            await leave(meta, room);
            const renamed = fs.rename('/srv/old', '/srv/new');
            if (refuses) await assert.rejects(renamed, { code: 'ENOSPC' });
            else await renamed;
            const older = asOlder(start());
            const seen = [older, start(), ...(folder.users === false ? [] : [fs])];
            for (const each of seen) await isPrivate(root, each, before, `${when}, afterwards`);
            if (refuses) {
              const top = await filledTop(root);
              if (!journaled(route, existing)) assert.equal(top, undefined, when);
              else if (room === need) assert.equal(await rights(older, top), SHUT);
              for (const as of [asOlder, (it) => it]) {
                const full = as(start(guarded(meta, refuse)));
                await full.reconcile();
                await isPrivate(root, full, before, `${when}, a refused start`);
              }
            }
            meta.limit = Number.POSITIVE_INFINITY;
            await due(meta);
            const later = start();
            await later.reconcile();
            await isPrivate(root, later, before, `${when}, a later start`);
            const at = !refuses || journaled(route, existing) ? 'new' : 'old';
            assert.deepEqual(await later.readdir('/srv'), [at]);
            assert.deepEqual(await whole(later, `/srv/${at}`), kept);
          }
      });

const UNFINISHED = ROUTES.flatMap(([where, route]) =>
  TARGETS.filter(([, existing]) => journaled(route, existing)).map(([target, existing]) => [
    `${target}: ${where}`,
    route,
    existing,
  ])
);

async function unfinished(t, route, existing, room = route.room[Number(existing)]) {
  const all = await prepared(t, route, existing, FOLDERS[0][1]);
  const { meta, start } = all;
  const fs = start(
    guarded(meta, (name) => {
      if (name === 'move') throw refused();
    })
  );
  await leave(meta, room);
  await assert.rejects(fs.rename('/srv/old', '/srv/new'), { code: 'ENOSPC' });
  return all;
}

async function finishes({ root, meta, start, before, whole, kept }) {
  meta.limit = Number.POSITIVE_INFINITY;
  await due(meta);
  const later = start();
  await later.reconcile();
  await isPrivate(root, later, before, 'a later start');
  assert.deepEqual(await later.readdir('/srv'), ['new']);
  assert.deepEqual(await whole(later, '/srv/new'), kept);
}

for (const [how, route, existing] of UNFINISHED)
  test(`a start that is refused any one metadata write opens no file of a folder that few free rows left unfinished, renamed to ${how}`, async (t) => {
    for (let at = 1, hit = true; hit; at++) {
      assert.ok(at < 60);
      const all = await unfinished(t, route, existing);
      const { root, meta, start, before } = all;
      let writes = 0;
      const part = start(
        guarded(meta, () => {
          if (++writes >= at) throw refused();
        })
      );
      await part.reconcile();
      hit = writes >= at;
      await isPrivate(root, part, before, `refused from write ${at}`);
      const full = asOlder(start(guarded(meta, refuse)));
      await full.reconcile();
      await isPrivate(root, full, before, `refused from write ${at}, the next start`);
    }
  });

for (const [how, route, existing] of UNFINISHED)
  test(`a refused start closes a folder with files of two owners that an older kernel left open to its owner, renamed to ${how}`, async (t) => {
    const all = await unfinished(t, route, existing);
    const { root, meta, start, before } = all;
    const top = await filledTop(root);
    await meta.update(top, (entry) => ({ ...entry, ...ALICE, mode: 0o700 }));
    assert.notDeepEqual(await leaks(root, asOlder(start()), before), []);
    const full = asOlder(start(guarded(meta, refuse)));
    await full.reconcile();
    await isPrivate(root, full, before, 'a refused start');
    await finishes(all);
  });

for (const [kernel, older] of [
  ['this kernel', false],
  ['an older kernel', true],
])
  test(`bob's empty folder has its owner and mode again when ${kernel} ended while it was replaced with few free rows`, async (t) => {
    const route = ROUTES.find(([, { channel, moves }]) => !channel && moves === 'all')[1];
    const { root, meta, start } = await prepared(t, route, true, FOLDERS[0][1]);
    const old = await (await root.getDirectoryHandle('srv')).getDirectoryHandle('old');
    const reached = Promise.withResolvers();
    Object.defineProperty(old, 'move', {
      configurable: true,
      value: () => {
        reached.resolve();
        return new Promise(() => {});
      },
    });
    await leave(meta, route.room[1]);
    void start().rename('/srv/old', '/srv/new');
    await reached.promise;
    delete old.move;
    const row = async () => (await meta.get(['/srv/new']))[0];
    assert.equal((await row()).uid, ROOT.uid);
    if (older) await meta.update('/srv/new', (entry) => ({ ...entry, ...ALICE, mode: 0o700 }));
    const later = start();
    await later.reconcile();
    assert.deepEqual(await later.readdir('/srv'), ['new', 'old']);
    assert.equal(await rights(later, '/srv/new'), '1001:1001 777');
    assert.equal(await rights(later, '/srv/old'), '1000:1000 755');
  });
