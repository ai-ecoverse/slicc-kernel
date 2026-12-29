import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';
import { setTestRootChannel } from '../../dist/testing.js';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot as sourceRoot } from '../../src/node/memory-root.ts';
import { everyOrder, stepping, steppingStore } from './every-order.mjs';
import { ALICE, BOB, rights, sharedLocks, tabLocks, WholeMeta } from './rename-keeps-rights.mjs';

const AT = '/srv/new';
const OWNERS = [ALICE, BOB];
const OPEN = { uid: 0, gid: 0, mode: 0o777 };

const MAKERS = {
  'mkdir -p': {
    act: (fs, owner) => fs.mkdir(AT, { recursive: true, owner: { ...owner, mode: 0o755 } }),
    mode: '755',
    answers: { folder: ['ok'], file: ['ok', 'ENOTDIR'] },
  },
  mkdir: {
    act: (fs, owner) => fs.mkdir(AT, { owner: { ...owner, mode: 0o700 } }),
    mode: '700',
    alone: true,
  },
  'an exclusive create': {
    act: (fs, owner) => fs.createExclusive(AT, { ...owner, mode: 0o600 }),
    mode: '600',
    alone: true,
    file: true,
  },
};
const PAIRS = [
  ['mkdir -p', 'mkdir -p'],
  ['mkdir -p', 'mkdir'],
  ['mkdir', 'mkdir'],
  ['an exclusive create', 'an exclusive create'],
  ['mkdir -p', 'an exclusive create'],
];
const NAMES = [
  ['a new name', async () => {}],
  [
    'a name whose folder went away around the kernel',
    async (fs, root) => {
      await fs.mkdir(AT, { owner: { uid: 5, gid: 5, mode: 0o711 } });
      await (await root.getDirectoryHandle('srv')).removeEntry('new');
    },
  ],
];
const ROOTS = [
  ['a root that, like Chrome’s, has no exclusive create', false],
  ['a root that makes files and folders exclusively', true],
];

async function twoTabs(names, prepare) {
  const root = sourceRoot();
  const meta = new WholeMeta();
  const channel = crypto.randomUUID();
  const all = sharedLocks();
  const ends = [];
  const tab = async () => {
    const locks = tabLocks(all);
    ends.push(() => locks.end());
    const fs = new OpfsFs(root, steppingStore(meta), channel, { locks });
    fs.trackOwners();
    await fs.reconcile();
    return fs;
  };
  const tabs = [await tab(), await tab()];
  await tabs[0].mkdir('/srv', { owner: OPEN });
  await prepare(tabs[0], root);
  const acts = tabs.map((fs, i) => () => MAKERS[names[i]].act(fs, OWNERS[i]));
  return { tabs, tab, acts, end: () => ends.map((end) => end()) };
}

async function wrongAfter({ tabs, tab, end }, says, names) {
  const makers = names.map((name) => MAKERS[name]);
  const seen = [];
  for (const fs of [...tabs, await tab()]) {
    const { ino } = await fs.lstat(AT).catch(() => ({}));
    seen.push(`${await rights(fs, AT)} ${ino}`);
  }
  end();
  const found = [];
  const other = makers.some(({ file }) => file) ? 'file' : 'folder';
  makers.forEach(({ alone, answers, mode }, i) => {
    const may = alone ? ['ok', 'EEXIST'] : answers[other];
    if (!may.includes(says[i])) found.push(`${names[i]} says ${says[i]}`);
    const own = `${OWNERS[i].uid}:${OWNERS[i].gid} ${mode} `;
    if (alone && says[i] === 'ok' && !seen[0].startsWith(own))
      found.push(`it isn't what ${own}made`);
  });
  if (!says.includes('ok')) found.push('nobody made it');
  if (makers.every(({ alone }) => alone) && says[0] === says[1])
    found.push('not exactly one made it');
  if (new Set(seen).size > 1 || seen[0].startsWith('undefined'))
    found.push(`seen: ${seen.join(', ')}`);
  return found;
}

for (const [root, exclusive] of ROOTS)
  for (const [name, prepare] of NAMES)
    for (const names of PAIRS)
      test(`two tabs that make ${name} at once, by ${names.join(' and ')}, agree on who made it, in every order of their steps, on ${root} (#3095)`, async (t) => {
        stepping(t, exclusive);
        const { wrong, orders } = await everyOrder(
          2,
          () => twoTabs(names, prepare),
          (state, says) => wrongAfter(state, says, names)
        );
        assert.deepEqual(wrong.slice(0, 5), []);
        assert.ok(orders > 30, `${orders} orders`);
      });

const NATIVE = ['directoryIdAt', 'createExclusiveChild', 'discardEmptyClaim', 'getUniqueId'];

const hooked = (dir, before) =>
  new Proxy(dir, {
    get(target, key) {
      if (NATIVE.includes(key)) return undefined;
      const value = Reflect.get(target, key);
      if (key !== 'getDirectoryHandle')
        return typeof value === 'function' ? value.bind(target) : value;
      return async (name, options) => {
        await before(name, options?.create === true);
        return hooked(await target.getDirectoryHandle(name, options), before);
      };
    },
  });

const hookedStore = (meta, before) =>
  new Proxy(meta, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (typeof value !== 'function') return value;
      if (key !== 'update') return value.bind(target);
      return async (path, change) => {
        if (path === '/tmp') await before();
        return value.call(target, path, change);
      };
    },
  });

const once = (act) => {
  let done = false;
  return async () => {
    if (done) return;
    done = true;
    await act();
  };
};
const within = (promise) => Promise.race([promise, sleep(500, undefined, { ref: false })]);

function meeting(count) {
  const all = Promise.withResolvers();
  let there = 0;
  return () =>
    once(async () => {
      if (++there === count) setTimeout(all.resolve, 100);
      await within(all.promise);
    });
}

const boot = (root, meta, looks, creates) =>
  createNodeKernel({
    meta,
    root: hooked(root, async (name, create) => {
      if (name === 'tmp') await (create ? creates : looks)();
    }),
  });

async function bothBoot(t, root, kernels) {
  setTestRootChannel(`slicc-kernel-dirs:makers-${crypto.randomUUID()}`);
  const booting = kernels.map((start) => start());
  setTestRootChannel(undefined);
  const booted = await Promise.allSettled(booting);
  t.after(() => Promise.all(booted.map(({ value }) => value?.terminate())));
  assert.deepEqual(
    booted.map(({ reason }) => reason?.message),
    [undefined, undefined]
  );
  for (const name of ['tmp', 'home', 'etc'])
    assert.equal((await root.getDirectoryHandle(name)).kind, 'directory');
}

test('two kernels both boot when they start on a new root and make its folders at the same moment (#3095)', async (t) => {
  const root = memoryRoot();
  const meta = new MemoryMeta();
  const looks = meeting(2);
  const creates = meeting(2);
  await bothBoot(
    t,
    root,
    [1, 2].map(() => () => boot(root, meta, looks(), creates()))
  );
});

test('two kernels both boot on a root whose records name folders that are not there, when one makes /tmp between two steps of the other (#3095)', async (t) => {
  const root = memoryRoot();
  const store = new MemoryMeta();
  for (const path of ['/tmp', '/home', '/etc'])
    await store.update(path, () => ({ path, uid: 0, gid: 0, mode: 0o755 }));
  const looks = meeting(2);
  const makes = Promise.withResolvers();
  const cleared = Promise.withResolvers();
  let forced = false;
  const clears = once(async () => {
    forced = true;
    await within(makes.promise);
    setTimeout(cleared.resolve, 50);
  });
  const creates = once(async () => {
    makes.resolve();
    await within(cleared.promise);
  });
  await bothBoot(t, root, [
    () => boot(root, hookedStore(store, clears), looks(), async () => {}),
    () => boot(root, store, looks(), creates),
  ]);
  assert.ok(forced);
});
