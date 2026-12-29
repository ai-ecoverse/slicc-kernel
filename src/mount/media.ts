import { directoryAt, portable } from '../fs/portable.ts';
import type { MediumHandle } from './fsa.ts';
import { type CutRename, expired, memoryRenames, type RenameStore } from './picked-rename.ts';

export interface MediaStore {
  get(id: string): Promise<MediumHandle | undefined>;
  put(id: string, handle: MediumHandle): Promise<void>;
  readonly renames: RenameStore;
}

export const MEDIA_STORE = 'handles';
const RENAME_STORE = 'renames';

export function memoryMedia(): MediaStore {
  const handles = new Map<string, MediumHandle>();
  return {
    get: async (id) => handles.get(id),
    put: async (id, handle) => void handles.set(id, handle),
    renames: memoryRenames(),
  };
}

function settle<T>(request: IDBRequest, value: () => T): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(value());
    request.onerror = () => reject(request.error);
  });
}

type Top = () => Promise<FileSystemDirectoryHandle>;

const privateTop: Top = () => navigator.storage.getDirectory();

async function stored(kept: unknown, top: Top): Promise<MediumHandle | undefined> {
  const path = (kept as { path?: unknown } | undefined)?.path;
  if (!Array.isArray(path)) return kept as MediumHandle | undefined;
  return directoryAt(await top(), path).catch(() => undefined);
}

function openStore(factory: IDBFactory, name: string, store: string): Promise<IDBDatabase> {
  const request = factory.open(name, 1);
  request.onupgradeneeded = () => request.result.createObjectStore(store);
  return settle(request, () => request.result);
}

function openRenames(name: string, factory: IDBFactory, top: Top): RenameStore {
  let opened: Promise<IDBDatabase> | undefined;
  const database = () => {
    opened ??= openStore(factory, name, RENAME_STORE).catch((err: unknown) => {
      opened = undefined;
      throw err;
    });
    return opened;
  };
  const read = async <T>(ask: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const request = ask((await database()).transaction(RENAME_STORE).objectStore(RENAME_STORE));
    return settle(request, () => request.result);
  };
  const write = async (change: (store: IDBObjectStore) => IDBRequest): Promise<void> => {
    const db = await database();
    const tx = db.transaction(RENAME_STORE, 'readwrite', { durability: 'strict' });
    change(tx.objectStore(RENAME_STORE));
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
  };
  const back = async (kept: CutRename | undefined): Promise<CutRename | undefined> => {
    const root = kept && (await stored(kept.root, top));
    return root && { ...kept, root };
  };
  return {
    async list() {
      const found: CutRename[] = [];
      for (const kept of (await read((store) => store.getAll())) as CutRename[]) {
        const record = await back(kept);
        if (record) found.push(record);
        else if (expired(kept)) await write((store) => store.delete(kept.id));
      }
      return found;
    },
    get: async (id) => back(await read((store) => store.get(id))),
    async put(record) {
      const at = await portable(record.root, top);
      const root = 'path' in at ? at : record.root;
      await write((store) => store.put({ ...record, root }, record.id));
    },
    drop: (id) => write((store) => store.delete(id)),
  };
}

export async function openMedia(
  name: string,
  factory: IDBFactory,
  top: Top = privateTop
): Promise<MediaStore> {
  const db = await openStore(factory, name, MEDIA_STORE);
  const store = (mode: IDBTransactionMode) =>
    db.transaction(MEDIA_STORE, mode).objectStore(MEDIA_STORE);
  return {
    get: async (id) => {
      const got = store('readonly').get(id);
      return stored(await settle(got, () => got.result), top);
    },
    put: async (id, handle) => {
      const at = await portable(handle, top);
      const kept = 'path' in at ? at : handle;
      await settle(store('readwrite').put(kept, id), () => undefined);
    },
    renames: openRenames(`${name}:renames`, factory, top),
  };
}
