import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { IDBFactory } from 'fake-indexeddb';
import { permits, R_OK } from '../../src/fs/access.ts';
import { openMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import {
  ALICE,
  BOB,
  guarded,
  leave,
  movable,
  refused,
  rights,
  STORES,
  sharedLocks,
  tabLocks,
  WholeMeta,
} from './rename-keeps-rights.mjs';

const CAROL = { uid: 1002, gid: 1002 };
const TEAM = 2000;
const FROM = '/srv/old';
const TO = '/srv/new';
const SENT = 'what alice renames';
const MADE = 'what is new';
const PEOPLE = [ALICE, BOB, CAROL].flatMap(({ uid, gid }) =>
  [[], [TEAM]].map((groups) => ({ euid: uid, egid: gid, groups }))
);

const SOURCES = [
  ["alice's private file", { ...ALICE, mode: 0o600 }],
  ["alice's file for her team", { uid: ALICE.uid, gid: TEAM, mode: 0o640 }],
  ['a file about which nothing is stored', undefined],
];
const TARGETS = [
  ['a new name', () => undefined],
  ["bob's file", () => ({ ...BOB, mode: 0o644 })],
  ['a file with the same owner and mode', (owner) => owner ?? {}],
];

const carols = (mode) => ({ ...CAROL, mode });
const MAKES = [
  ['writes a private file', (fs) => fs.writeFile(FROM, MADE, carols(0o600)), '1002:1002 600'],
  ['writes a public file', (fs) => fs.writeFile(FROM, MADE, carols(0o644)), '1002:1002 644'],
  [
    'makes a file that must not be there yet',
    (fs) => fs.createExclusive(FROM, carols(0o600)),
    '1002:1002 600',
  ],
  [
    'makes a file with the same owner and mode',
    (fs, owner) => fs.createExclusive(FROM, owner ?? { uid: 0, gid: 0, mode: 0o644 }),
    'same',
  ],
  [
    'writes a file with the same owner and mode',
    (fs, owner) => fs.writeFile(FROM, MADE, owner ?? { uid: 0, gid: 0, mode: 0o644 }),
    'same',
  ],
  [
    'makes a file and then closes it to others',
    async (fs) => {
      await fs.createExclusive(FROM, { uid: 0, gid: 0, mode: 0o644 });
      await fs.chmod(FROM, 0o600);
    },
    '0:0 600',
  ],
  [
    'copies a file there',
    (fs) => fs.copyFile('/srv/third', FROM, { owner: carols(0o600) }),
    '1002:1002 600',
  ],
  ['renames a file to it', (fs) => fs.rename('/srv/third', FROM), '1002:1002 600'],
  [
    'renames a file with the same owner and mode to it',
    async (fs, owner) => {
      await fs.rm('/srv/third');
      await fs.writeFile('/srv/third', MADE, owner ?? { uid: 0, gid: 0, mode: 0o644 });
      await fs.rename('/srv/third', FROM);
    },
    'same',
  ],
  ['makes a folder', (fs) => fs.mkdir(FROM, { owner: carols(0o700) }), '1002:1002 700'],
  [
    'makes a folder with its parents',
    (fs) => fs.mkdir(FROM, { recursive: true, owner: carols(0o700) }),
    '1002:1002 700',
  ],
  ['makes a link', (fs) => fs.symlink('third', FROM, CAROL), '1002:1002 777'],
  [
    'makes a file and removes it again',
    async (fs) => {
      await fs.writeFile(FROM, MADE, carols(0o600));
      await fs.rm(FROM);
      await setTimeout(20);
    },
    undefined,
  ],
];

const text = ({ uid = 0, gid = 0, mode = 0o644 } = {}) => `${uid}:${gid} ${mode.toString(8)}`;

const readers = (rule) => {
  const [, uid, gid, mode] = rule.match(/^(\d+):(\d+) (\d+)$/);
  const perm = { uid: Number(uid), gid: Number(gid), mode: Number.parseInt(mode, 8) };
  return PEOPLE.filter((cred) => permits(cred, perm, R_OK, false));
};

async function prepared(t, owner, over, { meta = new WholeMeta(), channel = true } = {}) {
  t.mock.method(console, 'warn', () => {});
  const root = memoryRoot();
  const name = crypto.randomUUID();
  const all = sharedLocks();
  const tab = async (store = meta) => {
    const locks = tabLocks(all);
    t.after(() => locks.end());
    const fs = new OpfsFs(root, store, channel ? name : undefined, { locks });
    fs.trackOwners();
    await fs.reconcile();
    return fs;
  };
  const first = await tab();
  await first.mkdir('/srv', { owner: { uid: 0, gid: 0, mode: 0o777 } });
  await first.writeFile(FROM, SENT, owner);
  await first.writeFile('/srv/third', MADE, carols(0o600));
  if (over) await first.writeFile(TO, 'what was there', over);
  const { ino } = await first.stat(FROM);
  return { root, meta, tab, first, ino, want: text(owner) };
}

async function held(state, { refuses = () => false, look = async () => {} } = {}) {
  const reached = Promise.withResolvers();
  const go = Promise.withResolvers();
  let steps = 0;
  const fs = await state.tab(
    guarded(state.meta, async (name) => {
      if (name === 'move' && steps === 0) {
        steps = 1;
        reached.resolve();
        await go.promise;
      } else if (steps > 0) steps++;
      if (steps > 0) await look(fs);
      if (steps > 0 && refuses(steps)) throw refused();
    })
  );
  const done = fs.rename(FROM, TO);
  done.catch(() => {});
  await reached.promise;
  return { fs, done, go: go.resolve, steps: () => steps };
}

async function apart(fs, { want }, made, more = []) {
  assert.equal(await rights(fs, TO), want, 'the renamed file');
  assert.equal(await fs.readFile(TO), SENT);
  assert.equal(await rights(fs, FROM), made, 'what is at the old name');
  const { ino } = await fs.stat(TO);
  const others = [FROM, ...more].filter((path) => path !== FROM || made !== undefined);
  for (const path of others) assert.notEqual((await fs.lstat(path)).ino, ino, path);
}

const stored = async ({ meta }) => {
  for (const { path, arriving } of await meta.all()) assert.equal(arriving, undefined, path);
};

const closed = async (fs, want, made, when) => {
  for (const [path, own] of [
    [TO, want],
    [FROM, made],
  ]) {
    const now = await rights(fs, path);
    if (now === undefined || own === undefined) continue;
    const more = readers(now).filter((who) => !readers(own).includes(who));
    assert.deepEqual(more, [], `${when}: ${path} is ${now} and should be ${own}`);
  }
};

const madeBy = (result, want) => (result === 'same' ? want : result);

for (const [source, owner] of SOURCES)
  for (const [target, over] of TARGETS)
    for (const [what, make, result] of MAKES)
      test(`${source} renamed to ${target} keeps its own owner and mode when another tab ${what} at the old name before the rename is stored, and so does what is new there`, async (t) => {
        const state = await prepared(t, owner, over(owner));
        const made = madeBy(result, state.want);
        const other = await state.tab();
        const renaming = await held(state, {
          look: async (fs) => {
            for (const each of [fs, other]) await closed(each, state.want, made, 'on the way');
          },
        });
        await make(other, owner);
        const seen = await rights(other, FROM);
        assert.equal(seen, made);
        renaming.go();
        await renaming.done;
        await setTimeout(20);
        for (const fs of [renaming.fs, other, await state.tab()]) await apart(fs, state, made);
        await stored(state);
        if (made === undefined) return;
        const { isDirectory } = await other.lstat(FROM);
        await other.rm(FROM, { recursive: isDirectory });
        await other.writeFile(FROM, 'bob', { ...BOB, mode: 0o640 });
        assert.equal(await rights(other, FROM), '1001:1001 640');
        await apart(other, state, '1001:1001 640');
      });

for (const [what, make, result] of [MAKES[0], MAKES[3], MAKES[7]])
  test(`two renames under way, of a file and of what another tab ${what} at its old name, are never more open than their files`, async (t) => {
    const owner = SOURCES[0][1];
    const state = await prepared(t, owner);
    const renaming = await held(state);
    const other = await state.tab();
    const made = madeBy(result, state.want);
    const reached = Promise.withResolvers();
    const go = Promise.withResolvers();
    const third = await state.tab(
      guarded(state.meta, async (name) => {
        if (name !== 'move') return;
        reached.resolve();
        await go.promise;
      })
    );
    await other.rm('/srv/third');
    await make(
      {
        ...other,
        writeFile: (_, ...rest) => other.writeFile('/srv/third', ...rest),
        createExclusive: (_, by) => other.createExclusive('/srv/third', by),
        rename: () => other.writeFile('/srv/third', MADE, carols(0o600)),
      },
      owner
    );
    void third.rename('/srv/third', FROM).catch(() => {});
    await reached.promise;
    await closed(other, state.want, made, 'both under way');
    renaming.go();
    await renaming.done;
    await setTimeout(20);
    await closed(other, state.want, made, 'the first is stored');
    go.resolve();
    await setTimeout(40);
    await apart(await state.tab(), state, made);
  });

for (const [store, open] of Object.entries(STORES).filter(([name]) => name !== 'memory'))
  for (const [target, over] of TARGETS)
    for (const [what, make, result] of MAKES.slice(0, 5))
      test(`a renamed file and what another tab ${what} at its old name keep their own owner and mode: ${target}, ${store}`, async (t) => {
        const owner = SOURCES[0][1];
        const state = await prepared(t, owner, over(owner), { meta: await open(t) });
        const other = await state.tab();
        const renaming = await held(state);
        await make(other, owner);
        renaming.go();
        await renaming.done;
        await setTimeout(20);
        for (const fs of [renaming.fs, other, await state.tab()])
          await apart(fs, state, madeBy(result, state.want));
      });

for (const [source, owner] of SOURCES)
  for (const [target, over] of TARGETS)
    for (const [what, make, result] of MAKES)
      test(`${source} renamed to ${target} is as closed as before when the store refuses a write after another tab ${what} at the old name`, async (t) => {
        for (let from = 2, hit = true; hit; from++) {
          const state = await prepared(t, owner, over(owner));
          const made = madeBy(result, state.want);
          const other = await state.tab();
          const renaming = await held(state, { refuses: (step) => step >= from });
          await make(other, owner);
          renaming.go();
          const failed = await renaming.done.then(
            () => undefined,
            (err) => err.code
          );
          hit = renaming.steps() >= from;
          assert.ok(failed === undefined || failed === 'ENOSPC', failed);
          const full = guarded(state.meta, () => Promise.reject(refused()));
          for (const fs of [renaming.fs, other, await state.tab(full), await state.tab()]) {
            const moved = (await fs.exists(TO)) && (await fs.readFile(TO)) === SENT;
            assert.equal(await fs.readFile(moved ? TO : FROM), SENT);
            const own = moved ? [state.want, made] : [text(over(owner)), state.want];
            await closed(fs, ...own, `refused from step ${from}`);
          }
        }
      });

for (const [what, change, expected] of [
  ['closes it further', (fs) => fs.chmod(FROM, 0o400), '1002:1002 400'],
  ['renames it', (fs) => fs.rename(FROM, '/srv/further'), undefined],
  ['removes it', (fs) => fs.rm(FROM), undefined],
])
  test(`what another tab makes at the old name of a renamed file stays as it is when that tab ${what} just before the rename is stored`, async (t) => {
    const state = await prepared(t, SOURCES[0][1]);
    const other = await state.tab();
    let due = true;
    const renaming = await held(state, {
      look: async () => {
        if (!due || renaming.steps() !== 2) return;
        due = false;
        await change(other);
      },
    });
    await other.writeFile(FROM, MADE, carols(0o600));
    renaming.go();
    await renaming.done;
    await setTimeout(20);
    assert.equal(due, false);
    for (const fs of [renaming.fs, other, await state.tab()]) {
      await apart(fs, state, expected);
      const further = await rights(fs, '/srv/further');
      assert.equal(further, what === 'renames it' ? '1002:1002 600' : undefined);
    }
  });

test('a renamed file and one that another tab is still renaming to its old name have two inode numbers', async (t) => {
  const state = await prepared(t, SOURCES[2][1]);
  const renaming = await held(state);
  const reached = Promise.withResolvers();
  const go = Promise.withResolvers();
  const other = await state.tab(
    guarded(state.meta, async (name) => {
      if (name !== 'move') return;
      reached.resolve();
      await go.promise;
    })
  );
  const second = other.rename('/srv/third', FROM);
  await reached.promise;
  renaming.go();
  await renaming.done;
  await setTimeout(20);
  for (const fs of [renaming.fs, other, await state.tab()]) {
    assert.notEqual((await fs.stat(FROM)).ino, (await fs.stat(TO)).ino);
    assert.equal(await rights(fs, FROM), '1002:1002 600');
  }
  go.resolve();
  await second;
  await setTimeout(20);
  await apart(await state.tab(), state, '1002:1002 600');
});

test('a new mode or owner that another tab gives a file just before it is moved goes with it', async (t) => {
  for (const [, owner] of SOURCES)
    for (const [change, expected] of [
      [(entry) => ({ ...entry, path: FROM, mode: 0o400 }), text({ ...owner, mode: 0o400 })],
      ...(owner
        ? [[(entry) => ({ ...entry, path: FROM, ...BOB }), text({ ...owner, ...BOB })]]
        : []),
    ]) {
      const state = await prepared(t, owner);
      const renaming = await held(state);
      await state.meta.update(FROM, change);
      renaming.go();
      await renaming.done;
      for (const fs of [renaming.fs, await state.tab()])
        await apart(fs, { ...state, want: expected }, undefined);
      assert.ok((await state.meta.get([FROM]))[0].vacated);
    }
});

test('a link that another tab replaces with a file while it is renamed is not renamed, and the file keeps its own owner and mode', async (t) => {
  const state = await prepared(t, SOURCES[0][1]);
  const other = await state.tab();
  await other.rm(FROM);
  await other.symlink('third', FROM, ALICE);
  await setTimeout(20);
  const renaming = await held(state);
  await other.rm(FROM);
  await other.writeFile(FROM, MADE, carols(0o600));
  renaming.go();
  await renaming.done;
  for (const fs of [renaming.fs, other, await state.tab()]) {
    assert.equal(await fs.readFile(TO), MADE);
    assert.equal(await rights(fs, TO), '1002:1002 600');
    assert.equal(await fs.exists(FROM), false);
  }
});

test('tabs with a cache of the metadata each agree about a renamed file and a new one at its old name, and about a link that became a file', async (t) => {
  const factory = new IDBFactory();
  const name = crypto.randomUUID();
  const opened = async () => {
    const meta = await openMeta(name, factory);
    t.after(() => meta.close());
    return meta;
  };
  for (const [what, make, result] of MAKES.slice(0, 5)) {
    const owner = SOURCES[0][1];
    const state = await prepared(t, owner, undefined, { meta: await opened() });
    const other = await state.tab(await opened());
    assert.equal(await rights(other, FROM), state.want);
    const renaming = await held(state);
    await make(other, owner);
    renaming.go();
    await renaming.done;
    await setTimeout(40);
    for (const fs of [renaming.fs, other, await state.tab(await opened())])
      await apart(fs, state, madeBy(result, state.want), []).catch((err) => {
        throw new Error(what, { cause: err });
      });
    for (const at of [FROM, TO, '/srv/third']) await other.rm(at);
    await setTimeout(40);
  }
  const state = await prepared(t, SOURCES[0][1], undefined, { meta: await opened() });
  const other = await state.tab(await opened());
  await other.rm(FROM);
  await other.symlink('third', FROM, ALICE);
  await setTimeout(40);
  const renaming = await held(state);
  state.meta.listen(() => {});
  await other.rm(FROM);
  await other.writeFile(FROM, MADE, carols(0o600));
  renaming.go();
  await renaming.done;
  await setTimeout(40);
  for (const fs of [renaming.fs, other]) {
    assert.equal(await fs.readFile(TO), MADE);
    assert.equal(await rights(fs, TO), '1002:1002 600');
  }
});

const settled = async (promise) => {
  let done = false;
  promise.then(
    () => (done = true),
    () => (done = true)
  );
  await setTimeout(40);
  return done;
};

for (const channel of [true, false])
  for (const [what, make, result] of MAKES)
    test(`the same tab waits for a rename before it ${what} at the old name, and both keep their own owner and mode: ${channel ? 'a root shared by tabs' : 'a root of its own'}`, async (t) => {
      const owner = SOURCES[0][1];
      const state = await prepared(t, owner, undefined, { channel });
      const renaming = await held(state);
      const making = make(renaming.fs, owner);
      assert.equal(await settled(making), false);
      renaming.go();
      await Promise.all([renaming.done, making]);
      const made = madeBy(result, state.want);
      await apart(renaming.fs, state, made);
      await stored(state);
    });

async function folder(t, channel) {
  const state = await prepared(t, SOURCES[0][1], undefined, { channel });
  const { first, root } = state;
  await first.rm(FROM);
  await first.mkdir(FROM, { owner: { ...ALICE, mode: 0o755 } });
  await first.writeFile(`${FROM}/bobs`, 'bob', { ...BOB, mode: 0o600 });
  await first.symlink('bobs', `${FROM}/link`, ALICE);
  await setTimeout(20);
  movable(await (await root.getDirectoryHandle('srv')).getDirectoryHandle('old'), true);
  return { ...state, ino: (await first.stat(FROM)).ino };
}

for (const channel of [true, false])
  for (const [what, make, result] of MAKES.filter(([what]) => !what.includes('same')))
    test(`a folder that moves in one step keeps its links and all owners and modes when the same tab ${what} at its old name: ${channel ? 'a root shared by tabs' : 'a root of its own'}`, async (t) => {
      const state = await folder(t, channel);
      const renaming = await held(state);
      const making = make(renaming.fs);
      assert.equal(await settled(making), false);
      renaming.go();
      await Promise.all([renaming.done, making]);
      for (const fs of [renaming.fs, await state.tab()]) {
        assert.equal(await rights(fs, TO), '1000:1000 755');
        assert.equal(await rights(fs, `${TO}/bobs`), '1001:1001 600');
        assert.equal(await fs.readlink(`${TO}/link`), 'bobs');
        assert.equal((await fs.stat(TO)).ino, state.ino);
        assert.equal(await rights(fs, FROM), result);
      }
    });

for (const [what, make, result] of MAKES.filter(([what]) => !what.includes('same')))
  test(`a folder that moves in one step and its files keep their owners and modes when another tab ${what} at its old name`, async (t) => {
    const state = await folder(t, true);
    const other = await state.tab();
    const renaming = await held(state);
    await make(other);
    renaming.go();
    await renaming.done;
    await setTimeout(20);
    for (const fs of [renaming.fs, other, await state.tab()]) {
      assert.equal(await rights(fs, TO), '1000:1000 755');
      assert.equal(await rights(fs, `${TO}/bobs`), '1001:1001 600');
      assert.equal(await rights(fs, FROM), result);
      if (result) assert.equal(await fs.exists(`${FROM}/link`), false);
    }
    await stored(state);
  });

for (const [what, make, result] of MAKES.filter(([what]) =>
  /^(writes a private file|makes a folder)$/.test(what)
))
  test(`a folder that moves in one step with little room for its rows stays closed when another tab ${what} at its old name`, async (t) => {
    const state = await folder(t, true);
    for (let i = 0; i < 6; i++)
      await state.first.writeFile(`${FROM}/f${i}`, 'mine', { ...ALICE, mode: 0o600 });
    const other = await state.tab();
    await leave(state.meta, 2);
    const renaming = await held(state);
    await make(other);
    renaming.go();
    await renaming.done;
    await setTimeout(20);
    for (const fs of [renaming.fs, other, await state.tab()]) {
      assert.equal(await rights(fs, TO), '0:0 700');
      assert.equal(await rights(fs, FROM), result);
    }
    await stored(state);
  });

for (const [what, make, result] of MAKES.filter(([what]) => /private file|a folder$/.test(what)))
  test(`another tab that ${what} at the old name of a folder whose files move one by one waits until the rename is stored, and both keep their own owner and mode`, async (t) => {
    const state = await folder(t, true);
    const old = await (await state.root.getDirectoryHandle('srv')).getDirectoryHandle('old');
    movable(old, false);
    t.after(() => movable(old, true));
    const other = await state.tab();
    const renaming = await held(state);
    const making = make(other);
    assert.equal(await settled(making), false);
    renaming.go();
    await Promise.all([renaming.done, making]);
    await setTimeout(20);
    for (const fs of [renaming.fs, other, await state.tab()]) {
      assert.equal(await rights(fs, TO), '1000:1000 755');
      assert.equal(await rights(fs, `${TO}/bobs`), '1001:1001 600');
      assert.equal(await fs.readlink(`${TO}/link`), 'bobs');
      assert.equal(await rights(fs, FROM), result);
    }
  });

test('a file that has just been made keeps its inode number when it gets its owner as a new file', async (t) => {
  const { first } = await prepared(t, SOURCES[0][1]);
  await first.createExclusive('/srv/made', { ...ALICE, mode: 0o600 });
  const { ino } = await first.stat('/srv/made');
  await first.chown('/srv/made', { kind: 'new', ...BOB, mode: 0o640 });
  assert.equal(await rights(first, '/srv/made'), '1001:1001 640');
  assert.equal((await first.stat('/srv/made')).ino, ino);
});

test('a new file at a name whose file was removed around the kernel has the inode number of its name and its own owner and mode', async (t) => {
  const owner = SOURCES[0][1];
  for (const by of [owner, carols(0o640)]) {
    const { root, first, ino } = await prepared(t, owner);
    await (await root.getDirectoryHandle('srv')).removeEntry('old');
    await first.createExclusive(FROM, by);
    const st = await first.stat(FROM);
    assert.equal(st.ino, ino);
    assert.equal(st.pathIno, true);
    assert.equal(await rights(first, FROM), text(by));
  }
});

test('a rename that nobody comes between writes no more than before', async (t) => {
  for (const [, owner] of SOURCES)
    for (const [, over] of TARGETS) {
      const state = await prepared(t, owner, over(owner));
      const calls = [];
      const fs = await state.tab(
        guarded(state.meta, (name, [changes]) => {
          if (name !== 'updateMany' || changes.length > 0) calls.push(name);
        })
      );
      calls.length = 0;
      await fs.rename(FROM, TO);
      const same = text(over(owner)) === state.want;
      const move = calls.indexOf('move');
      assert.deepEqual(calls.slice(0, move + 1), same ? ['move'] : ['updateMany', 'move']);
    }
});
