import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { IDBFactory } from 'fake-indexeddb';
import { sqliteMeta } from '../../src/cloudflare/sqlite-meta.ts';
import { access, R_OK } from '../../src/fs/access.ts';
import { MemoryMeta, openMeta } from '../../src/fs/meta.ts';
import { sqlStorage } from './cf/sqlite-root-adapter.mjs';

export const ALICE = { uid: 1000, gid: 1000 };
export const BOB = { uid: 1001, gid: 1001 };
export const ROOT = { uid: 0, gid: 0 };

const cred = (uid, ...groups) => ({
  ...{ ruid: uid, euid: uid, suid: uid },
  ...{ rgid: uid, egid: uid, sgid: uid },
  groups,
});
export const USERS = {
  alice: cred(1000),
  bob: cred(1001),
  carol: cred(1002, 1001),
  dave: cred(1003, 1000),
};

export const ROUTES = [
  ['a root of its own, by copying', { channel: false, moves: 'none', room: [3, 2] }],
  [
    'a root shared by tabs, whose files move as in Chrome',
    { channel: true, moves: 'files', room: [3, 3] },
  ],
  ['a root shared by tabs, by copying', { channel: true, moves: 'none', room: [3, 3] }],
  ['a root of its own, whose folders move', { channel: false, moves: 'all', room: [2, 2] }],
  ['a root shared by tabs, whose folders move', { channel: true, moves: 'all', room: [2, 3] }],
];
export const TARGETS = [
  ['a new name', false],
  ["bob's empty folder", true],
];
export const journaled = ({ moves }, existing) => moves !== 'all' || existing;

const WRITES = new Set(['update', 'updateDurably', 'updateMany', 'move', 'moveIfVacant', 'remove']);

export const STORES = {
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

export class WholeMeta extends MemoryMeta {
  async updateMany(changes) {
    const before = await this.get(changes.map(({ path }) => path));
    try {
      for (const { path, change } of changes) await this.update(path, change);
    } catch (err) {
      for (const [i, { path }] of changes.entries()) await this.update(path, () => before[i]);
      throw err;
    }
  }
}

export const refused = () => Object.assign(new Error('no room for metadata'), { code: 'ENOSPC' });

export function guarded(meta, before) {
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

const native = new Map();

export function movable(handle, moves) {
  const proto = Object.getPrototypeOf(handle);
  if (!native.has(proto)) native.set(proto, proto.move);
  proto.move = moves ? native.get(proto) : undefined;
}

export function ownLocks() {
  const id = crypto.randomUUID();
  return {
    request: (name, ...rest) => navigator.locks.request(`${id}:${name}`, ...rest),
    query: async () => ({ held: [], pending: [] }),
  };
}

export function sharedLocks() {
  const id = `${crypto.randomUUID()}:`;
  const own = (locks) =>
    locks
      .filter(({ name }) => name.startsWith(id))
      .map((lock) => ({ ...lock, name: lock.name.slice(id.length) }));
  return {
    request: (name, ...rest) => navigator.locks.request(`${id}${name}`, ...rest),
    query: async () => {
      const { held, pending } = await navigator.locks.query();
      return { held: own(held), pending: own(pending) };
    },
  };
}

export function tabLocks(locks = sharedLocks()) {
  const stop = new AbortController();
  const end = Promise.withResolvers();
  return {
    request(name, ...rest) {
      const run = rest.pop();
      const options = rest[0]?.ifAvailable ? rest[0] : { ...rest[0], signal: stop.signal };
      return locks
        .request(name, options, (lock) => Promise.race([run(lock), end.promise]))
        .catch((err) => {
          if (!stop.signal.aborted) throw err;
        });
    },
    query: () => locks.query(),
    end() {
      stop.abort();
      end.resolve();
    },
  };
}

export async function rights(fs, path) {
  const st = await fs.lstat(path).catch((err) => {
    assert.equal(err.code, 'ENOENT', err.stack);
  });
  return st && `${st.uid}:${st.gid} ${(st.mode & 0o7777).toString(8)}`;
}

export async function readers(fs, path) {
  const perms = { ancestry: (at) => fs.ancestry(at), lstat: async () => ({ isDirectory: true }) };
  const found = [];
  for (const [name, user] of Object.entries(USERS)) {
    const { denied } = await access(perms, user, path, R_OK, { directory: false });
    if (denied === undefined) found.push(name);
  }
  return found;
}

export async function readersOf(fs, top, files) {
  const found = {};
  for (const file of files) found[file] = await readers(fs, `${top}/${file}`);
  return found;
}

async function has(dir, [name, ...rest]) {
  try {
    if (rest.length > 0) return await has(await dir.getDirectoryHandle(name), rest);
    return Boolean(await dir.getFileHandle(name));
  } catch (err) {
    assert.match(err.name, /^(NotFound|TypeMismatch)Error$/, err.stack);
    return false;
  }
}

export async function leaks(root, fs, before) {
  const srv = await root.getDirectoryHandle('srv');
  const found = [];
  for (const top of await Array.fromAsync(srv.keys()))
    for (const [file, allowed] of Object.entries(before)) {
      if (!(await has(srv, [top, ...file.split('/')]))) continue;
      if (await fs.temporary?.(`/srv/${top}/${file}`)) continue;
      for (const name of await readers(fs, `/srv/${top}/${file}`))
        if (!allowed.includes(name)) found.push(`${name} reads ${top}/${file}`);
    }
  return found;
}

export function asOlder(fs) {
  for (const name of ['temporary', 'sentFrom', 'awaitedBy', 'clearWay'])
    Object.defineProperty(fs, name, { value: async () => undefined });
  return fs;
}

export async function due(meta) {
  for (const { path, rename } of await meta.under('/.slicc-renames')) {
    if (!rename) continue;
    const { retry: _, ...now } = rename;
    await meta.update(path, () => ({ path, rename: now }));
  }
}

export const leave = async (meta, room) => {
  meta.limit = (await meta.all()).length + room;
};
