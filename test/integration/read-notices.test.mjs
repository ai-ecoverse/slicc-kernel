import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { IDBFactory } from 'fake-indexeddb';
import { CLOSED_GONE, openMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { reach } from '../../src/fs/types.ts';
import { namedRoot, namedStore } from './named-root.mjs';
import { ALICE, guarded, ROOT, sharedLocks, tabLocks, WholeMeta } from './rename-keeps-rights.mjs';

const NAME = '/srv/name';
const ASIDE = '/srv/aside';
const OTHER = '/srv/other';
const forAll = (perms) => ((perms.at(-1).mode ?? 0o644) & 0o004) !== 0;

const STORES = {
  memory: async () => {
    const one = new WholeMeta();
    return () => one;
  },
  IndexedDB: async (t) => {
    const factory = new IDBFactory();
    return async () => {
      const store = await openMeta('shared', factory);
      t.after(() => store.close());
      return store;
    };
  },
};

const around = (store, steps) =>
  new Proxy(store, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (typeof value !== 'function') return value;
      const step = { get: 'looked', fresh: 'read' }[key];
      if (!step) return value.bind(target);
      return async (paths) => {
        const act = paths.includes(CLOSED_GONE) ? steps[step] : undefined;
        if (act) delete steps[step];
        if (step === 'read') await act?.();
        const rows = await value.call(target, paths);
        if (step === 'looked') await act?.();
        return rows;
      };
    },
  });

async function threeTabs(t, open) {
  t.mock.method(console, 'warn', () => {});
  const root = namedRoot(namedStore());
  const channel = crypto.randomUUID();
  const all = sharedLocks();
  const tab = async (wrap) => {
    const locks = tabLocks(all);
    t.after(() => locks.end());
    const fs = new OpfsFs(root, wrap(await open()), channel, { locks });
    fs.trackOwners();
    await fs.reconcile();
    return { fs, end: () => locks.end() };
  };
  const steps = {};
  const ends = Promise.withResolvers();
  const reader = await tab((store) => around(store, steps));
  const mover = await tab((store) => store);
  const ending = await tab((store) =>
    guarded(store, async (call) => {
      if (call !== 'move') return;
      ends.resolve();
      await new Promise(() => {});
    })
  );
  const gone = async () => (await root.getDirectoryHandle('srv')).removeEntry('name');
  return { steps, gone, reader: reader.fs, mover: mover.fs, ending, moved: ends.promise };
}

const LATER = [
  [
    'is made readable for all before it leaves',
    async ({ mover }) => {
      await mover.chmod(NAME, 0o644);
      await mover.rename(NAME, OTHER);
      await mover.rename(ASIDE, NAME);
    },
  ],
  [
    'is replaced in a rename that ends with its tab and is finished by another one',
    async ({ mover, ending, moved }) => {
      void ending.fs.rename(ASIDE, NAME).catch(() => {});
      await moved;
      ending.end();
      await sleep(50);
      for (let tries = 0; tries < 100; tries++) {
        await mover.ancestry(NAME);
        if ((await mover.stat(NAME)).uid === ALICE.uid && !(await mover.exists(ASIDE))) break;
        await sleep(10);
      }
      await mover.chmod(NAME, 0o644);
    },
  ],
  [
    'goes away around the kernel',
    async ({ mover, gone }) => {
      await gone();
      await mover.rename(ASIDE, NAME);
    },
  ],
  [
    'leaves again',
    async ({ mover }) => {
      await mover.rename(NAME, OTHER);
      await mover.rename(ASIDE, NAME);
    },
  ],
];

const COMES = {
  'is renamed to the name': (mover) => mover.rename(OTHER, NAME),
  'is made at the name': async (mover) => {
    await mover.createExclusive(NAME, { ...ROOT, mode: 0o600 });
    await mover.writeFile(NAME, 'other', { existing: true });
  },
};

const cases = Object.keys(STORES).flatMap((store) =>
  Object.keys(COMES).flatMap((how) => LATER.map(([what, later]) => ({ store, how, what, later })))
);
for (const { store, how, what, later } of cases)
  test(`a read starts again when meanwhile another file ${how} and ${what}, with metadata in ${store}`, async (t) => {
    const make = STORES[store];
    const tabs = await threeTabs(t, await make(t));
    const { steps, reader, mover } = tabs;
    await mover.mkdir('/srv', { owner: { ...ROOT, mode: 0o777 } });
    await mover.writeFile(NAME, 'own', { ...ALICE, mode: 0o644 });
    if (how === 'is renamed to the name')
      await mover.writeFile(OTHER, 'other', { ...ROOT, mode: 0o600 });
    await sleep(50);
    const read = () => reader.readFileBuffer(NAME, { [reach]: forAll });
    assert.equal(new TextDecoder().decode(await read()), 'own');
    steps.looked = async () => {
      await mover.rename(NAME, ASIDE);
      await COMES[how](mover);
    };
    steps.read = () => later(tabs);
    const said = await read().then(
      (bytes) => new TextDecoder().decode(bytes),
      (err) => (err.outdated ? 'it starts again' : err.stack)
    );
    assert.equal(said, 'it starts again');
    assert.deepEqual(steps, {});
    assert.equal(new TextDecoder().decode(await read()), 'own');
  });
