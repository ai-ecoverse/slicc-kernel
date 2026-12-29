import { removableMedium } from '../../src/mount/fsa.ts';
import { diskFolder } from './disk-folder.mjs';

const text = (value) => new TextEncoder().encode(value);

export function memoryStore() {
  const records = new Map();
  return {
    list: async () => [...records.values()],
    get: async (id) => records.get(id),
    put: async (record) => void records.set(record.id, { ...record }),
    drop: async (id) => void records.delete(id),
  };
}

export function lockTabs() {
  const held = new Map();
  const waiting = [];
  const next = () => {
    for (const ask of [...waiting]) {
      if (held.has(ask.name)) continue;
      waiting.splice(waiting.indexOf(ask), 1);
      held.set(ask.name, ask);
      ask.run();
    }
  };
  const freed = (ask) => {
    if (held.get(ask.name) === ask) held.delete(ask.name);
    next();
  };
  return () => {
    const mine = new Set();
    return {
      request: (name, callback) =>
        new Promise((resolve, reject) => {
          const ask = { name };
          ask.run = () =>
            Promise.resolve(callback())
              .then(resolve, reject)
              .finally(() => freed(ask));
          mine.add(ask);
          waiting.push(ask);
          next();
        }),
      gone() {
        for (const ask of mine) {
          if (waiting.includes(ask)) waiting.splice(waiting.indexOf(ask), 1);
          freed(ask);
        }
      },
    };
  };
}

const CHANGES = {
  getDirectoryHandle: ([, options]) => options?.create === true,
  getFileHandle: ([, options]) => options?.create === true,
  removeEntry: () => true,
  values: () => false,
  getFile: () => false,
};

export async function watchedDisk({ order = (names) => names, ...options } = {}) {
  const disk = diskFolder(options);
  const file = Object.getPrototypeOf(await disk.handle.getFileHandle('probe', { create: true }));
  await disk.handle.removeEntry('probe');
  const folder = Object.getPrototypeOf(disk.handle);
  const watched = { ...disk, step: undefined };
  const step = (op, path, changes) => watched.step?.({ op, path: `/${path.join('/')}`, changes });
  for (const [op, changes] of Object.entries(CHANGES)) {
    const proto = op === 'getFile' ? file : folder;
    const own = proto[op];
    if (op === 'values')
      proto[op] = async function* () {
        await step(op, this.path, false);
        const children = new Map((await Array.fromAsync(own.call(this))).map((c) => [c.name, c]));
        for (const name of order([...children.keys()])) yield children.get(name);
      };
    else
      proto[op] = async function (...args) {
        const path = op === 'getFile' ? this.path : [...this.path, args[0]];
        await step(op, path, changes(args));
        return own.apply(this, args);
      };
  }
  const { createWritable } = file;
  file.createWritable = async function (...args) {
    const writable = await createWritable.apply(this, args);
    const close = async () => {
      await step('close', this.path, true);
      return writable.close();
    };
    return { ...writable, close };
  };
  let clock = 0;
  const quietly = async (change) => {
    const { step: before } = watched;
    watched.step = undefined;
    try {
      return await change();
    } finally {
      watched.step = before;
    }
  };
  const walk = async (path, create) => {
    let dir = disk.handle;
    for (const name of path.split('/').slice(1, -1))
      dir = await dir.getDirectoryHandle(name, { create });
    return [dir, path.split('/').at(-1)];
  };
  watched.write = (path, value) =>
    quietly(async () => {
      const [dir, name] = await walk(path, true);
      const handle = await dir.getFileHandle(name, { create: true });
      const { now } = Date;
      Date.now = () => now() + 10_000 + ++clock;
      try {
        const writable = await handle.createWritable();
        await writable.write(text(value));
        await writable.close();
      } finally {
        Date.now = now;
      }
    });
  watched.remove = (path) =>
    quietly(async () => {
      const [dir, name] = await walk(path, false);
      await dir.removeEntry(name, { recursive: true });
    });
  return watched;
}

export async function save(handlers, path, value) {
  const fh = await handlers.open(path, { write: true, create: true });
  await handlers.write(fh, 0, text(value));
  await handlers.release(fh);
}

export function cutAt(disk, store, cut) {
  let steps = 0;
  const { promise, resolve } = Promise.withResolvers();
  const step = async () => {
    if (++steps <= cut) return;
    resolve();
    await new Promise(() => {});
  };
  disk.step = ({ changes }) => (changes ? step() : undefined);
  const stopping = { ...store };
  for (const op of ['put', 'drop'])
    stopping[op] = async (record) => {
      await step();
      return store[op](record);
    };
  return { store: stopping, over: promise.then(() => 'cut') };
}

export function tab(disk, tabs, store) {
  const locks = tabs();
  const medium = removableMedium(() => {}, { renames: store, locks });
  medium.insert(disk.handle);
  return { fs: medium.handlers, left: () => medium.leftRenames(), close: () => locks.gone() };
}

const TREE = { '/1': 'one', '/sub/2': 'two' };
const WIDE = { ...TREE, '/3': 'three', '/4': 'four' };

export const ORDERS = {
  'as they were made': () => (names) => names,
  'in reverse': () => (names) => names.toReversed(),
  'in mixed order': () => (names) => [
    ...names.slice(1, 2),
    ...names.slice(2).reverse(),
    ...names.slice(0, 1),
  ],
  'in another order every time': () => {
    let listings = 0;
    return (names) => {
      const from = ++listings % names.length;
      const turned = [...names.slice(from), ...names.slice(0, from)];
      return listings % 2 ? turned : turned.reverse();
    };
  },
};

export const SHAPES = {
  'a folder': { from: '/a', to: '/b', files: TREE, wide: WIDE },
  'a folder onto an empty one': { from: '/a', to: '/b', files: TREE, wide: WIDE, onto: {} },
  'a file without a native move': { from: '/a', to: '/b', files: { '': 'one' } },
  'a file over another one, without a native move': {
    from: '/a',
    to: '/b',
    files: { '': 'one' },
    onto: 'other',
  },
  'the case of a folder': {
    from: '/Topic',
    to: '/topic',
    files: TREE,
    wide: WIDE,
    few: { '/1': 'one' },
  },
};

export async function prepared({ from, to, files, onto }, order = 'as they were made') {
  const disk = await watchedDisk({ moves: false, order: ORDERS[order]() });
  const store = memoryStore();
  const tabs = lockTabs();
  const { fs, close } = tab(disk, tabs, store);
  if (files[''] === undefined) {
    await fs.mkdir(from);
    await fs.mkdir(`${from}/sub`);
    if (onto) await fs.mkdir(to);
  }
  for (const [name, value] of Object.entries(files)) await save(fs, from + name, value);
  if (typeof onto === 'string') await save(fs, to, onto);
  close();
  return { from, to, files, disk, store, tabs };
}

export async function renameCut({ disk, store, tabs, from, to }, cut) {
  const stop = cutAt(disk, store, cut);
  const { fs, close } = tab(disk, tabs, stop.store);
  const done = fs.rename(from, to).then(() => 'done');
  const how = await Promise.race([done, stop.over]);
  disk.step = undefined;
  close();
  return how;
}

export async function mountedAgain({ disk, store, tabs, to }) {
  const opened = tab(disk, tabs, store);
  await opened.fs.getattr(to).catch(() => {});
  return opened;
}

const filesIn = (node, at = '') =>
  typeof node === 'string'
    ? [[at, node]]
    : Object.entries(node).flatMap(([name, child]) => filesIn(child, `${at}/${name}`));
const foldersIn = (node, at = '') =>
  typeof node === 'string'
    ? []
    : [at, ...Object.entries(node).flatMap(([name, child]) => foldersIn(child, `${at}/${name}`))];
const inside = (path) => path.replace(/^\/[^/]+/, '');
const sameName = (a, b) => a.toLowerCase() === b.toLowerCase();

export const MINE = 'what somebody else wrote';

export function changesOf({ disk, from, to, files }) {
  const tree = disk.tree();
  const there = filesIn(tree).map(([path]) => path);
  const names = Object.keys(files).filter((name) => name !== '');
  const fresh = [from, to].flatMap((top) => names.map((name) => top + name));
  const added = foldersIn(tree).map((folder) => `${folder}/mine`);
  return [...there.map((path) => ['remove', path]), ...new Set([...there, ...added, ...fresh])].map(
    (each) => (typeof each === 'string' ? ['write', each] : each)
  );
}

export async function changedMeanwhile(cut, [how, planned], at) {
  const { disk, files } = cut;
  const aside = Object.keys(disk.tree()).find((name) => name.startsWith('.'));
  const path = aside ? planned.replace(/^\/\.[^/]+/, `/${aside}`) : planned;
  const seen = { path, tooLate: false, needed: undefined };
  const change = async () => {
    const before = filesIn(disk.tree());
    const old = before.find(([name]) => sameName(name, path))?.[1];
    if (how === 'write') await disk.write(path, MINE).catch(() => {});
    else await disk.remove(path).catch(() => {});
    const now = filesIn(disk.tree()).map(([, value]) => value);
    seen.needed = Object.values(files).filter(
      (value) => now.includes(value) && !(how === 'write' && old === value)
    );
    if (how === 'write' && now.includes(MINE)) seen.needed.push(MINE);
  };
  let steps = 0;
  let unseen = false;
  disk.step = async ({ op, path: name, changes }) => {
    if (++steps === at) {
      await change();
      unseen = true;
    }
    if (!unseen || op === 'getDirectoryHandle') return;
    if (changes && inside(name) === inside(path)) {
      seen.tooLate = true;
      unseen = false;
    } else if (sameName(name, path)) unseen = false;
  };
  if (at === 0) await change();
  const again = await mountedAgain(cut);
  disk.step = undefined;
  const found = filesIn(disk.tree()).map(([, value]) => value);
  return { ...seen, steps, found, left: again.left(), records: (await cut.store.list()).length };
}
