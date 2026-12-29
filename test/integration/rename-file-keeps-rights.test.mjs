import assert from 'node:assert/strict';
import { test } from 'node:test';
import { permits, R_OK } from '../../src/fs/access.ts';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import {
  ALICE,
  BOB,
  guarded,
  leave,
  movable,
  ownLocks,
  ROOT,
  refused,
  rights,
  STORES,
  sharedLocks,
} from './rename-keeps-rights.mjs';

const CAROL = { uid: 1002, gid: 1002 };
const TEAM = 2000;

const ROUTES = [
  ['a root of its own, by copying', { channel: false, moves: false, extra: 1 }],
  ['a root of its own, whose files move', { channel: false, moves: true, extra: 0 }],
  [
    'a root shared by tabs, whose files move as in Chrome',
    { channel: true, moves: true, extra: 0 },
  ],
];

const SOURCES = [
  ["alice's private file", '/srv/old', { ...ALICE, mode: 0o600 }],
  ["alice's program", '/srv/old', { ...ALICE, mode: 0o755 }],
  ['a file whose owner is that of its folder', '/home/alice/old', undefined],
];

const TARGETS = [
  ['a new name', undefined],
  ["bob's public file", { ...BOB, mode: 0o644 }],
  ["bob's private file", { ...BOB, mode: 0o600 }],
  ["bob's file for his team", { uid: BOB.uid, gid: TEAM, mode: 0o640 }],
  ["alice's public file", { ...ALICE, mode: 0o644 }],
  ["root's file", ROOT],
  ["bob's link", 'link'],
];

const CASES = SOURCES.flatMap(([source, from, owner]) =>
  TARGETS.map(([target, over]) => ({ name: `${source} renamed to ${target}`, from, owner, over }))
);
CASES.push({
  name: "alice's file for her team renamed to bob's file for the same team that he can't read himself",
  from: '/srv/old',
  owner: { uid: ALICE.uid, gid: TEAM, mode: 0o640 },
  over: { uid: BOB.uid, gid: TEAM, mode: 0o040 },
});
const SECRETS = CASES.filter(({ from, owner }) => owner?.mode === 0o600 || from !== '/srv/old');

const TO = '/srv/new';
const SENT = 'what alice renames';
const REPLACED = 'what was there';

const text = ({ uid, gid, mode = 0o644 }) => `${uid}:${gid} ${mode.toString(8)}`;

async function prepared(t, { channel, moves }, each, meta = new MemoryMeta(), tabs = undefined) {
  const { from, owner, over } = each;
  const root = memoryRoot();
  const start = (store = meta) => {
    const { name, locks } = tabs ?? { name: crypto.randomUUID(), locks: ownLocks() };
    const fs = new OpfsFs(root, store, channel ? name : undefined, { locks });
    fs.trackOwners();
    return fs;
  };
  const fs = start();
  await fs.mkdir('/srv');
  await fs.mkdir('/home');
  await fs.mkdir('/home/alice', { owner: { ...ALICE, mode: 0o755 } });
  await fs.writeFile(from, SENT, owner ?? { ...ALICE, mode: 0o644 });
  await fs.utimes(from, new Date(1e12), new Date(1e12));
  if (over === 'link') await fs.symlink('elsewhere', TO, BOB);
  else if (over) await fs.writeFile(TO, REPLACED, { mode: 0o644, ...over });
  const folder = await root.getDirectoryHandle('srv');
  const any = await folder.getFileHandle('any', { create: true });
  await folder.removeEntry('any');
  movable(any, moves);
  t.after(() => movable(any, true));
  t.mock.method(console, 'warn', () => {});
  const sent = await fs.stat(from);
  const state = { root, meta, start, moves, from, over, sent, want: text(owner ?? ALICE) };
  state.had = over && over !== 'link' && text(over);
  return state;
}

const full = (meta) => guarded(meta, () => Promise.reject(refused()));

const GROUPS = [[], [TEAM], [TEAM + 1], [TEAM, TEAM + 1]];
const PEOPLE = [ALICE, BOB, CAROL].flatMap(({ uid, gid }) =>
  GROUPS.map((groups) => ({ euid: uid, egid: gid, groups }))
);

const readers = (rule) => {
  const [, uid, gid, mode] = rule.match(/^(\d+):(\d+) (\d+)$/);
  const perm = { uid: Number(uid), gid: Number(gid), mode: Number.parseInt(mode, 8) };
  return PEOPLE.filter((cred) => permits(cred, perm, R_OK, false));
};

async function safe(fs, { from, want, had }) {
  for (const path of [from, TO]) {
    const now = await rights(fs, path);
    if (now === undefined || (await fs.lstat(path)).isSymbolicLink) continue;
    const own = (await fs.readFile(path)) === SENT ? want : had;
    const more = readers(now).filter((name) => !readers(own).includes(name));
    assert.deepEqual(more, [], `${path} is ${now}, and its content is for ${own}`);
  }
}

async function settled(fs, { meta, moves, from, over, want, had, sent }) {
  const left = await rights(fs, from);
  if (left === undefined) {
    assert.equal(await fs.readFile(TO), SENT);
    assert.equal(await rights(fs, TO), want);
    const st = await fs.stat(TO);
    if (want !== had) assert.equal(st.ino, sent.ino);
    if (want !== had && moves) assert.equal(st.mtime.getTime(), 1e12);
  } else {
    assert.equal(await fs.readFile(from), SENT);
    assert.equal(left, want);
    assert.equal((await fs.stat(from)).ino, sent.ino);
    if (over === 'link') assert.equal(await fs.readlink(TO), 'elsewhere');
    else if (over) assert.equal(await fs.readFile(TO), REPLACED);
    else assert.equal(await fs.exists(TO), false);
    if (over) assert.equal(await rights(fs, TO), had || '1001:1001 777');
  }
  const rows = await meta.all();
  assert.deepEqual(
    rows.filter(({ path, arriving, vacated, uid, mode }) =>
      vacated ? uid !== undefined || mode !== undefined : arriving || /slicc-/.test(path)
    ),
    []
  );
  return left === undefined ? 'new' : 'old';
}

const stays = ({ moves }, { over }) => moves && (over === undefined || over === 'link');

for (const [where, route] of ROUTES)
  for (const each of CASES)
    for (const [store, open] of Object.entries(STORES))
      test(`${each.name} keeps its owner and mode when the store refuses to move its metadata, and ${stays(route, each) ? 'stays where it was' : 'a later start finishes the move'}: ${where}, ${store}`, async (t) => {
        const state = await prepared(t, route, each, await open(t));
        const { meta, start, want } = state;
        const fs = start(
          guarded(meta, (name) => {
            if (name === 'move') throw refused();
          })
        );
        await assert.rejects(fs.rename(each.from, TO), { code: 'ENOSPC' });
        const back = stays(route, each);
        if (back) assert.equal(await settled(fs, state), 'old');
        else {
          await fs.readdir('/srv');
          assert.equal(await rights(fs, TO), want);
          assert.equal(await fs.readFile(TO), SENT);
          assert.equal(await fs.exists(each.from), !route.moves);
        }
        await safe(start(full(meta)), state);

        const still = start(full(meta));
        await still.reconcile();
        await safe(still, state);
        if (route.moves) assert.equal(await rights(still, back ? each.from : TO), want);

        const later = start();
        await later.reconcile();
        assert.equal(await settled(later, state), back ? 'old' : 'new');
      });

for (const [where, route] of ROUTES)
  for (const each of CASES)
    for (const how of ['ends', 'refuses'])
      test(`${each.name} is never open to more people than before when ${how === 'ends' ? 'the kernel ends before' : 'the store refuses everything from'} any one step, and the next start settles it: ${where}`, async (t) => {
        const ends = new Set();
        for (let at = 1, hit = true; hit; at++) {
          assert.ok(at < 40);
          const state = await prepared(t, route, each);
          const { root, meta, start, from } = state;
          const reached = Promise.withResolvers();
          let steps = 0;
          const step = () => {
            if (++steps < at) return;
            reached.resolve();
            return how === 'ends' ? new Promise(() => {}) : Promise.reject(refused());
          };
          const parts = from.split('/').slice(1);
          let folder = root;
          for (const part of parts.slice(0, -1)) folder = await folder.getDirectoryHandle(part);
          const file = await folder.getFileHandle(parts.at(-1));
          if (route.moves && how === 'ends') {
            const { move } = file;
            file.move = async (...args) => {
              await step();
              await move.apply(file, args);
              delete file.move;
            };
          }
          const fs = start(guarded(meta, step));
          const renamed = fs.rename(from, TO).catch((err) => {
            assert.equal(err.code, 'ENOSPC', err.stack);
          });
          await (how === 'ends' ? Promise.race([reached.promise, renamed]) : renamed);
          hit = steps >= at;
          delete file.move;
          if (how === 'refuses') await safe(fs, state);
          const still = start(full(meta));
          await safe(still, state);
          const cleaning = (await meta.all()).some(
            (row) => row.rename?.sourceCleanup !== undefined
          );
          if (cleaning && how === 'ends') continue;
          await still.reconcile();
          await safe(still, state);
          const later = start();
          await later.reconcile();
          ends.add(await settled(later, state));
        }
        const { want, had } = await prepared(t, route, each);
        const direct = route.moves && how === 'refuses' && want === had;
        assert.deepEqual([...ends].sort(), direct ? ['new'] : ['new', 'old']);
      });

for (const [where, route] of ROUTES)
  for (const each of CASES)
    test(`${each.name} needs no more free metadata rows than the finished move: ${where}`, async (t) => {
      const { from, owner, over } = each;
      const rows = 1 + route.extra + Number(owner === undefined && !over);
      for (const room of [rows, rows + 1, rows + 2]) {
        const state = await prepared(t, route, each);
        const fs = state.start();
        await leave(state.meta, room);
        await fs.rename(from, TO);
        assert.equal(await settled(fs, state), 'new');
      }
    });

for (const [where, route] of ROUTES.filter(([, { moves }]) => moves))
  for (const each of SECRETS)
    test(`${each.name} stays where it is when the store refuses its owner and mode for the new name: ${where}`, async (t) => {
      const state = await prepared(t, route, each);
      const { meta, start } = state;
      const same = state.want === state.had;
      const fs = start(full(meta));
      const renamed = fs.rename(each.from, TO);
      await assert.rejects(renamed, { code: 'ENOSPC' });
      if (!same) assert.equal(await settled(fs, state), 'old');
    });

for (const [where, route] of ROUTES.filter(([, { moves }]) => moves))
  for (const each of CASES)
    for (const refuses of [false, true])
      test(`${each.name} that the browser has locked leaves both names as they were${refuses ? ', also when the store refuses to undo it' : ''}: ${where}`, async (t) => {
        const state = await prepared(t, route, each);
        const { root, meta, start } = state;
        let locked = false;
        const fs = start(
          guarded(meta, () => {
            if (locked && refuses) throw refused();
          })
        );
        const any = await (await root.getDirectoryHandle('srv')).getFileHandle('any', {
          create: true,
        });
        const { move } = Object.getPrototypeOf(any);
        Object.getPrototypeOf(any).move = async () => {
          locked = true;
          throw new DOMException('locked', 'InvalidStateError');
        };
        await assert.rejects(fs.rename(each.from, TO), { code: 'EBUSY' });
        Object.getPrototypeOf(any).move = move;
        const whole = async (kernel) => {
          assert.equal(await rights(kernel, each.from), state.want);
          if (state.had) assert.equal(await rights(kernel, TO), state.had);
          await safe(kernel, state);
        };
        await whole(fs);
        const later = start();
        await later.reconcile();
        await whole(later);
        assert.equal(await settled(later, state), 'old');
      });

for (const [where, route] of ROUTES)
  for (const each of CASES.filter((one) => stays(route, one)))
    test(`${each.name} keeps its owner and mode at the new name when neither its metadata nor the file itself can move back, and a later start finishes the move: ${where}`, async (t) => {
      const state = await prepared(t, route, each);
      const { root, meta, start, want } = state;
      let folder = root;
      const parts = each.from.split('/').slice(1);
      for (const part of parts.slice(0, -1)) folder = await folder.getDirectoryHandle(part);
      const file = await folder.getFileHandle(parts.at(-1));
      const { move } = file;
      let moves = 0;
      file.move = async (...args) => {
        if (++moves > 1)
          throw new DOMException('no move', route.channel ? 'InvalidStateError' : 'UnknownError');
        return move.apply(file, args);
      };
      const fs = start(
        guarded(meta, (name) => {
          if (name === 'move') throw refused();
        })
      );
      await assert.rejects(fs.rename(each.from, TO), { code: 'ENOSPC' });
      delete file.move;
      assert.equal(moves, 2);
      assert.equal(await fs.exists(each.from), false);
      for (const kernel of [fs, start(full(meta))]) {
        assert.equal(await rights(kernel, TO), want);
        assert.equal(await kernel.readFile(TO), SENT);
      }
      const later = start();
      await later.reconcile();
      assert.equal(await settled(later, state), 'new');
    });

const unfinished = async (t, each, route = ROUTES[1][1]) => {
  const state = await prepared(t, route, each);
  const ends = stays(route, each);
  const reached = Promise.withResolvers();
  let first = true;
  const fs = state.start(
    guarded(state.meta, (name) => {
      if (!first || name !== 'move') return;
      first = false;
      if (!ends) throw refused();
      reached.resolve();
      return new Promise(() => {});
    })
  );
  const renamed = fs.rename(each.from, TO);
  if (ends) await reached.promise;
  else await assert.rejects(renamed, { code: 'ENOSPC' });
  return { ...state, fs: ends ? state.start() : fs };
};

for (const each of CASES)
  test(`what is done to ${each.name} before its metadata has moved stays, also after a later start`, async (t) => {
    for (const [change, check] of [
      [(fs) => fs.chmod(TO, 0o640), async (fs) => (await rights(fs, TO)).endsWith(' 640')],
      [
        (fs) => fs.chown(TO, { ...BOB, mode: 0o600 }),
        async (fs) => (await rights(fs, TO)) === '1001:1001 600',
      ],
      [
        async (fs) => fs.chmodIdentified(TO, 0o400, await fs.stat(TO)),
        async (fs) => (await rights(fs, TO)).endsWith(' 400'),
      ],
      [
        (fs) => fs.writeFile(TO, 'more'),
        async (fs) =>
          (await fs.readFile(TO)) === 'more' &&
          (await rights(fs, TO)) === text(each.owner ?? ALICE),
      ],
      [(fs) => fs.rm(TO), async (fs) => !(await fs.exists(TO))],
      [
        (fs) => fs.rename(TO, '/srv/further'),
        async (fs) =>
          !(await fs.exists(TO)) &&
          (await rights(fs, '/srv/further')) === text(each.owner ?? ALICE) &&
          (await fs.readFile('/srv/further')) === SENT,
      ],
      [
        async (fs) => {
          await fs.rm(TO);
          await fs.writeFile(TO, 'carol', { ...CAROL, mode: 0o644 });
        },
        async (fs) =>
          (await rights(fs, TO)) === '1002:1002 644' && (await fs.readFile(TO)) === 'carol',
      ],
    ]) {
      const { fs, start } = await unfinished(t, each);
      await change(fs);
      assert.ok(await check(fs), `${change} here`);
      const later = start();
      await later.reconcile();
      assert.ok(await check(later), `${change} later`);
      assert.equal(await later.exists(each.from), false);
    }
  });

for (const each of CASES)
  for (const gone of [false, true])
    test(`${each.name} keeps out who may not read it when another file has taken its old name before the next start${gone ? ' and was removed around the kernel' : ''}`, async (t) => {
      const { fs, start, ...state } = await unfinished(t, each);
      await fs.writeFile(each.from, 'carol', { ...CAROL, mode: 0o644 });
      if (gone) {
        let folder = state.root;
        const parts = each.from.split('/').slice(1);
        for (const part of parts.slice(0, -1)) folder = await folder.getDirectoryHandle(part);
        await folder.removeEntry(parts.at(-1));
      }
      const later = start();
      await later.reconcile();
      if (!gone) assert.equal(await later.readFile(each.from), 'carol');
      assert.equal(await later.readFile(TO), SENT);
      const now = readers(await rights(later, TO));
      assert.deepEqual(
        now.filter((name) => !readers(state.want).includes(name)),
        []
      );
      const rows = await state.meta.all();
      assert.ok(rows.every(({ arriving, link }) => !arriving && link === undefined));
    });

test("a file that an older kernel copied without its owner and mode is closed while a start can't finish the rename", async (t) => {
  const state = await prepared(t, ROUTES[0][1], CASES[0]);
  const { root, meta, start, want } = state;
  const folder = await root.getDirectoryHandle('srv');
  const writable = await (await folder.getFileHandle('new', { create: true })).createWritable();
  await writable.write(SENT);
  await writable.close();
  const path = '/.slicc-renames/older';
  const { ino } = state.sent;
  const rename = { from: '/srv/old', to: TO, root: { ino }, privateCopy: true, at: 1 };
  await meta.update(path, () => ({ path, rename }));
  const still = start(full(meta));
  await still.reconcile();
  assert.equal(await rights(still, TO), want);
  const later = start();
  await later.reconcile();
  assert.equal(await settled(later, state), 'new');
});

for (const [where, route] of ROUTES)
  test(`a file that replaces another one lets nobody read either of them who could not before, whatever their owners, groups and modes: ${where}`, async (t) => {
    const READ = Array.from({ length: 8 }, (_, bits) =>
      [0o400, 0o040, 0o004].reduce((mode, bit, i) => ((bits >> i) & 1 ? mode | bit : mode), 0)
    );
    const wrong = [];
    for (const uid of [ALICE.uid, BOB.uid])
      for (const gid of [TEAM, TEAM + 1])
        for (const mode of READ)
          for (const had of READ) {
            const owner = { uid: ALICE.uid, gid: TEAM, mode };
            const over = { uid, gid, mode: had };
            const each = { from: '/srv/old', owner, over };
            const tabs = { name: crypto.randomUUID(), locks: sharedLocks() };
            const { meta, start } = await prepared(t, route, each, new MemoryMeta(), tabs);
            const reached = Promise.withResolvers();
            const fs = start(
              guarded(meta, (name) => {
                if (name !== 'move') return;
                reached.resolve();
                return new Promise(() => {});
              })
            );
            void fs.rename('/srv/old', TO);
            await reached.promise;
            const now = await rights(start(), TO);
            const both = readers(text(owner)).filter((who) => readers(text(over)).includes(who));
            if (readers(now).some((who) => !both.includes(who)))
              wrong.push(`${text(owner)} over ${text(over)}: ${now}`);
          }
    assert.deepEqual(wrong, []);
  });

test('a file that is made where a rename was cut short gets its own owner and mode', async (t) => {
  const { meta, root, start } = await prepared(t, ROUTES[2][1], CASES[0]);
  const file = await (await root.getDirectoryHandle('srv')).getFileHandle('old');
  const reached = Promise.withResolvers();
  file.move = () => {
    reached.resolve();
    return new Promise(() => {});
  };
  void start().rename('/srv/old', TO);
  await reached.promise;
  assert.equal((await meta.get([TO]))[0].mode, 0o600);
  const other = start();
  await other.writeFile(TO, 'bob', { ...BOB, mode: 0o644 });
  assert.equal(await rights(other, TO), '1001:1001 644');
  const later = start();
  await later.reconcile();
  assert.equal(await rights(later, TO), '1001:1001 644');
  assert.equal(await later.readFile(TO), 'bob');
  assert.equal(await rights(later, '/srv/old'), '1000:1000 600');
});

test('a file that has the owner and mode of the file it replaces moves with one metadata write', async (t) => {
  for (const [, route] of ROUTES.filter(([, { moves }]) => moves))
    for (const over of [undefined, { ...ALICE, mode: 0o644 }]) {
      const each = { from: '/home/alice/old', owner: undefined, over };
      const { meta, start } = await prepared(t, route, each);
      const calls = [];
      const fs = start(guarded(meta, (name) => calls.push(name)));
      await fs.rename('/home/alice/old', over ? TO : '/home/alice/new');
      assert.deepEqual(calls.slice(0, calls.indexOf('move') + 1), ['move']);
    }
});
