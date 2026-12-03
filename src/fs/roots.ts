import { META_DB, META_STORE, openMetaDb } from './meta.ts';
import { openOrdinaryDb } from './ordinary-db.ts';
import { type Portable, portable, samePath } from './portable.ts';

const ROOTS_DB = 'slicc-kernel-roots';
const ROOTS_STORE = 'roots';

type RootRecord = { id: string } & Partial<{
  handle: FileSystemDirectoryHandle;
  path: string[];
}>;

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function open(factory: IDBFactory): Promise<IDBDatabase> {
  return openOrdinaryDb(factory, ROOTS_DB, (db) => {
    db.createObjectStore(ROOTS_STORE, { keyPath: 'id' });
  });
}

async function same(a: FileSystemHandle, b: FileSystemHandle): Promise<boolean> {
  try {
    return await a.isSameEntry(b);
  } catch {
    return false;
  }
}

async function matches(
  record: RootRecord,
  root: FileSystemDirectoryHandle,
  at: Portable<FileSystemDirectoryHandle>
): Promise<boolean> {
  if (record.handle) return same(record.handle, root);
  return 'path' in at && record.path !== undefined && samePath(record.path, at.path);
}

export const nameOf = (id: string): string => `${META_DB}:${id}`;

function done(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

async function used(root: FileSystemDirectoryHandle): Promise<boolean> {
  for await (const _ of root.keys()) return true;
  return false;
}

async function seed(factory: IDBFactory, name: string): Promise<void> {
  const known = await factory.databases?.().catch(() => undefined);
  if (known && !known.some((db) => db.name === META_DB)) return;
  const from = await openMetaDb(META_DB, factory);
  let to: IDBDatabase | undefined;
  try {
    to = await openMetaDb(name, factory);
    const rows = await request(
      from.transaction(META_STORE, 'readonly').objectStore(META_STORE).getAll()
    );
    const tx = to.transaction(META_STORE, 'readwrite');
    const store = tx.objectStore(META_STORE);
    for (const row of rows) store.put(row);
    await done(tx);
    console.warn(
      `slicc-kernel: a root not seen before got its own metadata database ${name}, a copy of ${rows.length} records of ${META_DB} (#1120)`
    );
  } finally {
    from.close();
    to?.close();
  }
}

export async function rootId(
  factory: IDBFactory,
  root: FileSystemDirectoryHandle,
  locks: LockManager | undefined = globalThis.navigator?.locks,
  top?: () => Promise<FileSystemDirectoryHandle>
): Promise<string> {
  const find = async () => {
    const at = await portable(root, top);
    const db = await open(factory);
    try {
      const all = (await request(
        db.transaction(ROOTS_STORE, 'readonly').objectStore(ROOTS_STORE).getAll()
      )) as RootRecord[];
      for (const record of all) if (await matches(record, root, at)) return record.id;
      const id = crypto.randomUUID();
      if (await used(root)) await seed(factory, nameOf(id));
      const tx = db.transaction(ROOTS_STORE, 'readwrite');
      tx.objectStore(ROOTS_STORE).put({ id, ...at });
      await done(tx);
      return id;
    } finally {
      db.close();
    }
  };
  return locks ? locks.request(ROOTS_DB, find) : find();
}

export async function metadataName(
  top: FileSystemDirectoryHandle | undefined,
  root: FileSystemDirectoryHandle,
  id: (root: FileSystemDirectoryHandle) => Promise<string>
): Promise<string> {
  if (!top || (await same(top, root))) return META_DB;
  return nameOf(await id(root));
}
