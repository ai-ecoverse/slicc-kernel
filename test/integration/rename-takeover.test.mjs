import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { permits, R_OK } from '../../src/fs/access.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import {
  ALICE,
  BOB,
  guarded,
  refused,
  rights,
  STORES,
  sharedLocks,
  tabLocks,
  WholeMeta,
} from './rename-keeps-rights.mjs';

const CAROL = { uid: 1002, gid: 1002 };
const TEAM = 2000;
const TO = '/srv/new';
const FROM = '/srv/old';
const SENT = 'what alice renames';
const REPLACED = 'what was there';
const PEOPLE = [ALICE, BOB, CAROL].flatMap(({ uid, gid }) =>
  [[], [TEAM]].map((groups) => ({ euid: uid, egid: gid, groups }))
);

const SOURCES = [
  ["alice's private file", { ...ALICE, mode: 0o600 }],
  ["alice's file for her team", { uid: ALICE.uid, gid: TEAM, mode: 0o640 }],
];
const TARGETS = [
  ["bob's private file", { ...BOB, mode: 0o600 }],
  ["bob's public file", { ...BOB, mode: 0o644 }],
  ["bob's file for his team", { uid: BOB.uid, gid: TEAM, mode: 0o640 }],
  ["a file of bob's that has the same size and time", { ...BOB, mode: 0o600 }, SENT],
];
const OTHERS = [
  ['a new name', undefined],
  ["bob's link", 'link'],
];
const cases = (targets) =>
  SOURCES.flatMap(([source, owner]) =>
    targets.map(([target, over, text = REPLACED]) => ({
      name: `${source} over ${target}`,
      ...{ owner, over, text },
    }))
  );
const REPLACES = cases(TARGETS);
const CASES = [...REPLACES, ...cases(OTHERS)];

const show = ({ uid, gid, mode }) => `${uid}:${gid} ${mode.toString(8)}`;
const never = () => new Promise(() => {});
const heard = () => setTimeout(50);

async function prepared(t, { owner, over, text }, meta = new WholeMeta()) {
  t.mock.method(console, 'warn', () => {});
  const root = memoryRoot();
  const channel = crypto.randomUUID();
  const all = sharedLocks();
  const tab = async (store = meta, users = true) => {
    const locks = tabLocks(all);
    t.after(() => locks.end());
    const fs = new OpfsFs(root, store, channel, { locks });
    if (users) fs.trackOwners();
    await fs.reconcile();
    const end = () => {
      locks.end();
      return heard();
    };
    return { fs, end };
  };
  const { fs, end } = await tab();
  await fs.mkdir('/srv', { owner: { uid: 0, gid: 0, mode: 0o777 } });
  await fs.writeFile(FROM, SENT, owner);
  if (over === 'link') await fs.symlink('elsewhere', TO, BOB);
  else if (over) await fs.writeFile(TO, text, over);
  const srv = await root.getDirectoryHandle('srv');
  const file = await srv.getFileHandle('old');
  if (text === SENT) {
    const { lastModified } = await file.getFile();
    const { getFile } = Object.getPrototypeOf(file);
    const replaced = await srv.getFileHandle('new');
    for (const each of [file, replaced])
      each.getFile = async () => {
        const read = await getFile.call(each);
        if (read.size === SENT.length)
          Object.defineProperty(read, 'lastModified', { value: lastModified, configurable: true });
        return read;
      };
  }
  const { ino } = await fs.stat(FROM);
  await end();
  const had = over && over !== 'link' && show(over);
  return { root, meta, tab, srv, file, ino, over, text, want: show(owner), had };
}

const readers = (rule) => {
  const [, uid, gid, mode] = rule.match(/^(\d+):(\d+) (\d+)$/);
  const perm = { uid: Number(uid), gid: Number(gid), mode: Number.parseInt(mode, 8) };
  return PEOPLE.filter((cred) => permits(cred, perm, R_OK, false));
};

async function safe(fs, { srv, want, had, moved }, when) {
  for (const [path, name] of [
    [FROM, 'old'],
    [TO, 'new'],
  ]) {
    const handle = await srv.getFileHandle(name).catch(() => undefined);
    if (!handle) continue;
    const own = name === 'old' || moved() ? want : had;
    const now = await rights(fs, path);
    const more = readers(now).filter((who) => !readers(own).includes(who));
    assert.deepEqual(more, [], `${when}: ${path} is ${now} and its content is for ${own}`);
  }
}

const CUTS = [
  ['before the file has moved', false],
  ['once the file has moved', true],
];

async function cut(state, after) {
  const { meta, tab, file } = state;
  const reached = Promise.withResolvers();
  const go = Promise.withResolvers();
  const stop = () => {
    reached.resolve();
    return go.promise;
  };
  let moved = false;
  const { move } = file;
  file.move = async (...args) => {
    if (!after) await stop();
    await move.apply(file, args);
    moved = true;
  };
  const renaming = await tab(
    guarded(meta, (name) => {
      if (after && moved && (name === 'move' || name === 'updateMany')) return stop();
    })
  );
  const done = renaming.fs.rename(FROM, TO);
  done.catch(() => {});
  await reached.promise;
  state.moved = () => moved;
  return { ...renaming, done, go: go.resolve, fail: go.reject };
}

async function settled(fs, state, after) {
  const { srv, meta, ino, over, text, want, had } = state;
  if (after) {
    assert.equal(await rights(fs, TO), want);
    assert.equal(await fs.readFile(TO), SENT);
    assert.equal((await fs.stat(TO)).ino, ino);
    assert.equal(await fs.exists(FROM), false);
  } else {
    assert.equal(await rights(fs, FROM), want);
    assert.equal((await fs.stat(FROM)).ino, ino);
    assert.equal(await fs.readFile(FROM), SENT);
    if (had) assert.equal(await rights(fs, TO), had);
    if (had) assert.equal(await fs.readFile(TO), text);
    else if (over) assert.equal(await fs.readlink(TO), 'elsewhere');
    else assert.equal(await fs.exists(TO), false);
  }
  await safe(fs, { ...state, srv, moved: () => after }, 'settled');
  const rows = await meta.all();
  assert.deepEqual(
    rows.filter(({ arriving }) => arriving),
    []
  );
}

for (const [when, after] of CUTS)
  for (const each of CASES)
    for (const [who, open] of [
      ['a tab that was open', true],
      ['a tab that starts while another one is open', false],
    ])
      test(`${each.name}: ${who} finishes or undoes the rename when it looks, after the tab that renamed ended ${when}`, async (t) => {
        const state = await prepared(t, each);
        const witness = await state.tab();
        const early = open ? await state.tab() : undefined;
        const renaming = await cut(state, after);
        await safe(witness.fs, state, 'during the rename');
        await renaming.end();
        const { fs } = early ?? (await state.tab());
        await fs.lstat(TO).catch(() => {});
        await fs.ancestry(TO);
        await settled(fs, state, after);
        await settled(witness.fs, state, after);
      });

for (const [store, open] of Object.entries(STORES).filter(([name]) => name === 'IndexedDB'))
  for (const [when, after] of CUTS)
    test(`two tabs that look at the same time settle the rename of a tab that ended ${when} once: ${store}`, async (t) => {
      const state = await prepared(t, REPLACES[0], await open(t));
      const others = [await state.tab(), await state.tab(), await state.tab()];
      await (await cut(state, after)).end();
      const seen = await Promise.all(others.map(({ fs }) => fs.ancestry(TO)));
      const own = after ? ALICE.uid : BOB.uid;
      for (const perms of seen) assert.ok([own, ALICE.uid].includes(perms.at(-1).uid));
      for (const { fs } of others) await settled(fs, state, after);
    });

const CHANGES = [
  ['mode', (fs) => fs.chmod(TO, 0o666)],
  ['mode, by its number,', async (fs) => fs.chmodIdentified(TO, 0o666, await fs.stat(TO))],
  ['owner', (fs) => fs.chown(TO, { gid: CAROL.gid })],
  ['owner, which is only kept in memory,', (fs) => fs.keepRights(TO, { gid: CAROL.gid })],
  ['name', (fs) => fs.rename(TO, '/srv/further')],
];

for (const [what, change] of CHANGES)
  for (const each of [REPLACES[0], REPLACES[3], REPLACES[6]])
    for (const own of what === 'name' ? [false] : [true, false])
      test(`${each.name}: nobody changes the ${what} of the old file while ${own ? 'its own tab' : 'another tab'} is about to replace it`, async (t) => {
        const state = await prepared(t, each);
        const other = await state.tab();
        const renaming = await cut(state, false);
        const { fs } = own ? renaming : other;
        await assert.rejects(change(fs), { code: 'EBUSY' });
        await safe(fs, state, 'afterwards');
        renaming.go();
        await renaming.done;
        await settled(renaming.fs, state, true);
        await heard();
        await settled(other.fs, state, true);
        await change(other.fs);
      });

for (const [what, change] of CHANGES)
  for (const each of REPLACES)
    test(`${each.name}: once the tab that was about to replace it has ended, the ${what} of the old file is changed as its owner's`, async (t) => {
      const state = await prepared(t, each);
      const { fs } = await state.tab();
      await (await cut(state, false)).end();
      const perm = (await fs.ancestry(TO)).at(-1);
      assert.equal(show({ ...perm, mode: perm.mode ?? 0o644 }), state.had);
      await change(fs);
      const at = what === 'name' ? '/srv/further' : TO;
      const now = (await fs.ancestry(at)).at(-1);
      assert.equal(now.uid, BOB.uid);
      assert.equal(await fs.readFile(at), state.text);
    });

const waits = async (change, step) => {
  let done = false;
  const changing = change().finally(() => {
    done = true;
  });
  changing.catch(() => {});
  await setTimeout(100);
  assert.equal(done, false);
  await step();
  return changing;
};

for (const own of [true, false])
  for (const each of [REPLACES[0], REPLACES[3]])
    test(`${each.name}: a new mode waits until ${own ? 'its own tab' : 'another tab'} has replaced the file, and is that of the new file`, async (t) => {
      const state = await prepared(t, each);
      const other = await state.tab();
      const renaming = await cut(state, false);
      const { fs } = own ? renaming : other;
      await waits(
        () => fs.chmod(TO, 0o604),
        async () => {
          renaming.go();
          await renaming.done;
        }
      );
      await heard();
      assert.equal(await rights(fs, TO), state.want.replace(/\d+$/, '604'));
      assert.equal(await fs.readFile(TO), SENT);
      await fs.chmod(TO, each.owner.mode);
      await settled(fs, state, true);
    });

test("a new mode that waits for a rename that is undone or cut off doesn't change the old file", async (t) => {
  for (const ends of [false, true]) {
    const state = await prepared(t, REPLACES[0]);
    const { fs } = await state.tab();
    const renaming = await cut(state, false);
    await assert.rejects(
      waits(
        () => fs.chmod(TO, 0o604),
        async () => {
          if (ends) {
            await renaming.end();
            await fs.ancestry(TO);
          } else renaming.fail(new DOMException('locked', 'NoModificationAllowedError'));
        }
      ),
      { code: 'EBUSY' }
    );
    await renaming.done.catch(() => {});
    await heard();
    await settled(fs, state, false);
  }
});

test("a change that has begun before another tab hands over its file's rights doesn't change them", async (t) => {
  for (const [what, change] of CHANGES.slice(0, 3)) {
    const state = await prepared(t, REPLACES[0]);
    let renaming;
    const { fs } = await state.tab(
      guarded(state.meta, async (name) => {
        if (name === 'update' && !renaming) {
          renaming = true;
          renaming = await cut(state, false);
        }
      })
    );
    await assert.rejects(change(fs), { code: 'EBUSY' }, what);
    await renaming.end();
    await fs.ancestry(TO);
    await settled(fs, state, false);
  }
});

for (const [when, after] of CUTS)
  test(`a tab that can't store what it settles holds the right owner and mode, and stores them later, after the tab that renamed ended ${when}`, async (t) => {
    const state = await prepared(t, REPLACES[0]);
    let full = true;
    const { fs } = await state.tab(
      guarded(state.meta, () => {
        if (full) throw refused();
      })
    );
    await (await cut(state, after)).end();
    const own = after ? state.want : state.had;
    for (let i = 0; i < 2; i++) assert.equal(await rights(fs, TO), own);
    await safe(fs, state, 'refused');
    full = false;
    assert.equal(await rights(fs, TO), own);
    await setTimeout(3100);
    await fs.ancestry(TO);
    await settled(fs, state, after);
    await settled((await state.tab()).fs, state, after);
  });

for (const [when, after] of CUTS)
  for (const [what, change, check] of [
    ['removes the file', (fs) => fs.rm(TO), async (fs) => assert.equal(await fs.exists(TO), false)],
    [
      'puts another file in its place',
      async (fs) => {
        await fs.writeFile('/srv/carols', 'carol', { ...CAROL, mode: 0o600 });
        await fs.rename('/srv/carols', TO);
      },
      async (fs) => {
        assert.equal(await fs.readFile(TO), 'carol');
        assert.equal(await rights(fs, TO), '1002:1002 600');
      },
    ],
    [
      'makes a private file at the old name',
      async (fs) => {
        if (await fs.exists(FROM)) await fs.rm(FROM);
        await fs.writeFile(FROM, 'carol', { ...CAROL, mode: 0o600 });
      },
      async (fs) => {
        assert.equal(await fs.readFile(FROM), 'carol');
        assert.equal(await rights(fs, FROM), '1002:1002 600');
      },
    ],
  ])
    test(`another tab that ${what} just before a tab settles the rename of one that ended ${when} keeps what it did`, async (t) => {
      const state = await prepared(t, REPLACES[0]);
      const busy = await state.tab();
      let due = false;
      const { fs } = await state.tab(
        guarded(state.meta, async (name) => {
          if (name !== 'updateMany' || !due) return;
          due = false;
          await change(busy.fs);
        })
      );
      await (await cut(state, after)).end();
      due = true;
      await fs.ancestry(TO);
      assert.equal(due, false);
      await heard();
      for (let i = 0; i < 2; i++)
        for (const each of [fs, busy.fs, (await state.tab()).fs]) {
          await each.lstat(TO).catch(() => {});
          await check(each);
          if (what.includes('private'))
            assert.deepEqual(
              readers(await rights(each, TO)).filter(
                (who) => !readers(after ? state.want : state.had).includes(who)
              ),
              []
            );
        }
    });

test('a tab that settles the rename of one that ended leaves alone what another tab has begun since', async (t) => {
  const state = await prepared(t, REPLACES[0]);
  const { srv, meta } = state;
  const busy = await state.tab();
  let due = false;
  const { fs } = await state.tab(
    guarded(meta, async (name, [path]) => {
      if (name !== 'update' || path !== TO || !due) return;
      due = false;
      const file = await srv.getFileHandle('carols');
      const reached = Promise.withResolvers();
      file.move = () => {
        reached.resolve();
        return never();
      };
      void busy.fs.rename('/srv/carols', TO);
      await reached.promise;
    })
  );
  await busy.fs.writeFile('/srv/carols', 'carol', { ...CAROL, mode: 0o600 });
  await (await cut(state, true)).end();
  await busy.fs.writeFile(FROM, 'carol', { ...CAROL, mode: 0o600 });
  await heard();
  due = true;
  await fs.ancestry(TO);
  assert.equal(due, false);
  assert.equal((await meta.get([TO]))[0].arriving.from, '/srv/carols');
});

test("a file that was written while a tab was about to replace it is its owner's again when that tab has ended", async (t) => {
  for (const each of REPLACES) {
    const state = await prepared(t, each);
    const { fs } = await state.tab();
    const renaming = await cut(state, false);
    await fs.writeFile(TO, 'written since');
    await renaming.end();
    await fs.ancestry(TO);
    await settled(fs, { ...state, text: 'written since' }, false);
  }
});

for (const [what, look] of [
  ['a listing', (fs) => fs.readdirStat('/srv')],
  ['a look without users', (fs) => fs.stat(TO)],
])
  for (const [when, after] of CUTS)
    test(`${what} settles the rename of a tab that ended ${when}, too`, async (t) => {
      const state = await prepared(t, REPLACES[0]);
      const users = what === 'a listing';
      const { fs } = await state.tab(state.meta, users);
      await (await cut(state, after)).end();
      await look(fs);
      const [row] = await state.meta.get([TO]);
      assert.equal(show(row), after ? state.want : state.had);
      const { fs: other } = await state.tab();
      await settled(other, state, after);
    });

test('a new mode for a file that another tab has moved already, but not yet its metadata, is let through', async (t) => {
  const state = await prepared(t, REPLACES[0]);
  const { fs } = await state.tab();
  const renaming = await cut(state, true);
  await fs.chmod(TO, 0o640);
  assert.equal(await rights(fs, TO), '1000:1000 640');
  renaming.go();
  await renaming.done;
  await heard();
  await settled(fs, state, true);
});

test('a tab leaves the rename of one that is still open alone, also when it starts meanwhile', async (t) => {
  for (const each of REPLACES)
    for (const [, after] of CUTS) {
      const state = await prepared(t, each);
      const early = await state.tab();
      const renaming = await cut(state, after);
      const [row] = await state.meta.get([TO]);
      const late = await state.tab();
      for (const { fs } of [early, late]) {
        await fs.lstat(TO);
        await safe(fs, state, 'open');
      }
      assert.deepEqual((await state.meta.get([TO]))[0], row);
      renaming.go();
      await renaming.done;
      await heard();
      for (const { fs } of [renaming, early, late]) await settled(fs, state, true);
    }
});

test('a tab that has no locks says nothing about itself, and the next start with no other tab settles its rename', async (t) => {
  const state = await prepared(t, REPLACES[0]);
  const { root, meta, file } = state;
  const fs = new OpfsFs(root, meta, crypto.randomUUID(), { locks: null });
  fs.trackOwners();
  const reached = Promise.withResolvers();
  file.move = () => {
    reached.resolve();
    return never();
  };
  void fs.rename(FROM, TO);
  await reached.promise;
  delete file.move;
  assert.equal((await meta.get([TO]))[0].arriving.tab, undefined);
  await settled((await state.tab()).fs, { ...state, moved: () => false }, false);
});
