import { keptOpen, unlessClosed } from '../fs/kept-open.ts';
import type { UsersMode } from '../fs/types.ts';
import { fsError } from './driver.ts';

export type HostfsOrigin =
  | {
      kind: 'process';
      pid: number;
      ppid: number;
      uid: number;
      gid: number;
      user?: string;
      groups: readonly number[];
      users: UsersMode;
      tags: readonly string[];
    }
  | { kind: 'client'; uid: number; gid: number; user: string; tags: readonly string[] }
  | { kind: 'unbound-client'; tags: readonly string[] }
  | { kind: 'page' }
  | { kind: 'fstab' }
  | { kind: 'unknown' };

export interface HostfsFolder {
  source: string;
  target: string;
}

export interface HostfsRecord extends HostfsFolder {
  token: string;
  type: string;
  options: Record<string, string>;
  origin: HostfsOrigin;
}

export interface HostfsRecords {
  get(token: string): Promise<HostfsRecord | undefined>;
  keep(record: HostfsRecord): Promise<void>;
  drop(token: string): Promise<void>;
  refused(folder: HostfsFolder): Promise<boolean>;
  refuse(folder: HostfsFolder): Promise<void>;
}

const RECORDS = 'records';
const REFUSALS = 'refusals';

const keyOf = ({ source, target }: HostfsFolder) => JSON.stringify([source, target]);

export function memoryRecords(): HostfsRecords {
  const records = new Map<string, HostfsRecord>();
  const refusals = new Set<string>();
  return {
    get: async (token) => structuredClone(records.get(token)),
    async keep(record) {
      if (record.origin.kind === 'page') {
        refusals.delete(keyOf(record));
        for (const old of [...records.values()])
          if (keyOf(old) === keyOf(record)) records.delete(old.token);
      }
      records.set(record.token, structuredClone(record));
    },
    drop: async (token) => void records.delete(token),
    refused: async (folder) => refusals.has(keyOf(folder)),
    refuse: async (folder) => void refusals.add(keyOf(folder)),
  };
}

export function noRecords(): HostfsRecords {
  const missing = async (): Promise<never> => {
    throw new Error('this kernel has no database to keep them in');
  };
  return { get: missing, keep: missing, drop: missing, refused: missing, refuse: missing };
}

function settled<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function endOthers(db: IDBDatabase, records: IDBObjectStore, record: HostfsRecord): void {
  const each = records.openCursor();
  each.onsuccess = () => {
    const at = each.result;
    if (!at) return;
    const old = at.value as HostfsRecord;
    unlessClosed(db, () => {
      if (old.token !== record.token && keyOf(old) === keyOf(record)) at.delete();
      at.continue();
    });
  };
}

export async function openRecords(name: string, factory: IDBFactory): Promise<HostfsRecords> {
  const database = keptOpen(() => {
    const request = factory.open(name, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(RECORDS);
      request.result.createObjectStore(REFUSALS);
    };
    return settled(request);
  });
  await database();
  const read = async (store: string, key: string) =>
    settled((await database()).transaction(store).objectStore(store).get(key));
  const write = async (
    change: (records: IDBObjectStore, refusals: IDBObjectStore, db: IDBDatabase) => void
  ) => {
    const db = await database();
    return new Promise<void>((resolve, reject) => {
      const tx = db.transaction([RECORDS, REFUSALS], 'readwrite', { durability: 'strict' });
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      change(tx.objectStore(RECORDS), tx.objectStore(REFUSALS), db);
    });
  };
  return {
    get: (token) => read(RECORDS, token) as Promise<HostfsRecord | undefined>,
    keep: (record) =>
      write((records, refusals, db) => {
        records.put(record, record.token);
        if (record.origin.kind !== 'page') return;
        refusals.delete(keyOf(record));
        endOthers(db, records, record);
      }),
    drop: (token) => write((records) => void records.delete(token)),
    refused: async (folder) => (await read(REFUSALS, keyOf(folder))) === true,
    refuse: (folder) => write((_, refusals) => void refusals.put(true, keyOf(folder))),
  };
}

export async function stored<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw fsError('EIO', `the kernel's hostfs records: ${why}`);
  }
}
