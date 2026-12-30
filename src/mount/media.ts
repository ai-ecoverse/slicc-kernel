import { keptOpen } from '../fs/kept-open.ts';
import type { LastingStorage } from '../fs/lasting.ts';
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

interface Private {
  top: Top;
  lasting?: Pick<LastingStorage, 'adopt'> | undefined;
}

async function stored(kept: unknown, { top, lasting }: Private): Promise<MediumHandle | undefined> {
  const path = (kept as { path?: unknown } | undefined)?.path;
  if (Array.isArray(path)) return directoryAt(await top(), path).catch(() => undefined);
  const handle = kept as MediumHandle | undefined;
  return handle && lasting ? lasting.adopt(handle) : handle;
}

function openStore(factory: IDBFactory, name: string, store: string): Promise<IDBDatabase> {
  const request = factory.open(name, 1);
  request.onupgradeneeded = () => request.result.createObjectStore(store);
  return settle(request, () => request.result);
}

function openRenames(name: string, factory: IDBFactory, at: Private): RenameStore {
  const database = keptOpen(() => openStore(factory, name, RENAME_STORE));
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
    const root = kept && (await stored(kept.root, at));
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
      const found = await portable(record.root, at.top);
      const root = 'path' in found ? found : record.root;
      await write((store) => store.put({ ...record, root }, record.id));
    },
    drop: (id) => write((store) => store.delete(id)),
  };
}

export async function openMedia(
  name: string,
  factory: IDBFactory,
  top: Top = privateTop,
  lasting?: LastingStorage
): Promise<MediaStore> {
  const at = lasting ? { top: async () => lasting.root(), lasting } : { top };
  const database = keptOpen(() => openStore(factory, name, MEDIA_STORE));
  await database();
  const store = async (mode: IDBTransactionMode) =>
    (await database()).transaction(MEDIA_STORE, mode).objectStore(MEDIA_STORE);
  return {
    get: async (id) => {
      const got = (await store('readonly')).get(id);
      return stored(await settle(got, () => got.result), at);
    },
    put: async (id, handle) => {
      const found = await portable(handle, at.top);
      const kept = 'path' in found ? found : handle;
      await settle((await store('readwrite')).put(kept, id), () => undefined);
    },
    renames: openRenames(`${name}:renames`, factory, at),
  };
}
