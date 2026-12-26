import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { IDBFactory } from 'fake-indexeddb';
import { sqliteMeta } from '../../src/cloudflare/sqlite-meta.ts';
import { MemoryMeta, openMeta } from '../../src/fs/meta.ts';
import { sqlStorage } from './cf/sqlite-root-adapter.mjs';

export const ALICE = { uid: 1000, gid: 1000 };
export const BOB = { uid: 1001, gid: 1001 };
export const ROOT = { uid: 0, gid: 0 };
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

export async function rights(fs, path) {
  const st = await fs.lstat(path).catch((err) => {
    assert.equal(err.code, 'ENOENT', err.stack);
  });
  return st && `${st.uid}:${st.gid} ${(st.mode & 0o7777).toString(8)}`;
}

export const leave = async (meta, room) => {
  meta.limit = (await meta.all()).length + room;
};
