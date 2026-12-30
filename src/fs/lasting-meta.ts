import {
  isOpen,
  type LastingOptions,
  LastingStorage,
  type Link,
  StorageCut,
  StorageGone,
} from './lasting.ts';
import { IndexedDbMeta, META_STORE, type MetaEntry, openMetaDb } from './meta.ts';
import { dirsChannel } from './notice.ts';
import type { LockManagerLike } from './remote.ts';

const REPEATED = [
  'get',
  'fresh',
  'update',
  'quietly',
  'updateMany',
  'move',
  'moveIfVacant',
  'remove',
  'removeFile',
  'links',
  'under',
  'all',
] as const;

type Store = Pick<IDBObjectStore, 'get' | 'getAll' | 'count' | 'put' | 'delete' | 'index'>;

function guarded(store: IDBObjectStore, db: IDBDatabase): Store {
  const ask = <T>(run: () => IDBRequest<T>): IDBRequest<T> => {
    try {
      return run();
    } catch (err) {
      if (isOpen(db)) throw err;
      return {} as IDBRequest<T>;
    }
  };
  return {
    get: (key) => ask(() => store.get(key)),
    getAll: (range) => ask(() => store.getAll(range)),
    count: (range) => ask(() => store.count(range)),
    put: (row) => ask(() => store.put(row)),
    delete: (key) => ask(() => store.delete(key)),
    index: (name) => store.index(name),
  };
}

type Mark = MetaEntry & { cut: readonly number[] };

function asked<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

class LastingDb {
  readonly name: string;
  onversionchange: (() => void) | null = null;
  private readonly storage: LastingStorage;
  private readonly key: string;
  private readonly unsure = new Set<number>();
  private count = 0;

  constructor(storage: LastingStorage, name: string) {
    this.storage = storage;
    this.name = name;
    this.key = `storage-cut:${storage.id}`;
  }

  private follow(link: Link | undefined): void {
    if (link?.db) link.db.onversionchange = () => this.onversionchange?.();
  }

  private async row(link: Link): Promise<Mark | undefined> {
    const db = link.db as IDBDatabase;
    return asked(db.transaction(META_STORE).objectStore(META_STORE).get(this.key));
  }

  private marked(link: Link): Promise<Mark | undefined> {
    return this.storage.hear(link, this.row(link), () => this.row(link));
  }

  async begin(): Promise<void> {
    await this.storage.step(async (link) => {
      const db = link.db as IDBDatabase;
      const store = db.transaction(META_STORE, 'readwrite').objectStore(META_STORE);
      await asked(store.put({ path: this.key, cut: [] }));
    });
    this.follow(this.storage.now());
    this.storage.check('its metadata', async (link) => {
      this.follow(link);
      if (await this.marked(link)) return;
      throw new StorageGone("the browser has emptied this kernel's storage");
    });
  }

  private committed(n: number): Promise<boolean> {
    return this.storage.step(async (link) => (await this.marked(link))?.cut.includes(n) === true);
  }

  private mark(store: Store, n: number): void {
    const put = (before: readonly number[]) =>
      store.put({ path: this.key, cut: [...before.filter((each) => this.unsure.has(each)), n] });
    if (this.unsure.size === 0) put([]);
    else {
      const before = store.get(this.key);
      before.onsuccess = () => put((before.result as Mark | undefined)?.cut ?? []);
    }
    this.unsure.add(n);
  }

  transaction(store: string, mode: IDBTransactionMode): IDBTransaction {
    const link = this.storage.now();
    if (!link) throw this.storage.cut();
    const db = link.db as IDBDatabase;
    let real: IDBTransaction;
    try {
      real = db.transaction(store, mode);
    } catch (err) {
      if (isOpen(db)) throw err;
      this.storage.lost(link);
      throw this.storage.cut();
    }
    const n = mode === 'readwrite' ? ++this.count : undefined;
    if (n !== undefined) this.mark(guarded(real.objectStore(store), db), n);
    return this.watched(link, real, n);
  }

  private watched(link: Link, real: IDBTransaction, n: number | undefined): IDBTransaction {
    const shown = {
      oncomplete: null as (() => void) | null,
      onabort: null as (() => void) | null,
      error: null as Error | null,
      objectStore: (name: string) => guarded(real.objectStore(name), link.db as IDBDatabase),
      abort: () => real.abort(),
    };
    let over = false;
    const settle = (error?: Error | null) => {
      if (n !== undefined) this.unsure.delete(n);
      if (error === undefined) return shown.oncomplete?.();
      shown.error = error;
      shown.onabort?.();
    };
    const ends = (how: () => void) => () => {
      if (over) return;
      over = true;
      heard();
      how();
    };
    const cut = () => {
      const done = n === undefined ? Promise.resolve(false) : this.committed(n);
      done.then(
        (there) => settle(there ? undefined : this.storage.cut()),
        (err: unknown) => settle(new StorageCut(Promise.reject(err)))
      );
    };
    const dropped = ends(() => {
      try {
        real.abort();
      } catch {}
      cut();
    });
    const heard = this.storage.expect(link, dropped, () => this.marked(link));
    real.oncomplete = ends(() => settle());
    real.onabort = ends(() => {
      if (isOpen(link.db as IDBDatabase)) return settle(real.error);
      this.storage.lost(link);
      cut();
    });
    return shown as unknown as IDBTransaction;
  }

  close(): void {
    this.storage.now()?.db?.close();
  }
}

type Call = (...args: unknown[]) => Promise<unknown>;

function repeated(meta: IndexedDbMeta): IndexedDbMeta {
  const calls = meta as unknown as Record<(typeof REPEATED)[number], Call>;
  for (const name of REPEATED) {
    const call = calls[name].bind(meta);
    calls[name] = async (...args) => {
      for (;;) {
        try {
          return await call(...args);
        } catch (err) {
          if (!(err instanceof StorageCut)) throw err;
          await err.back;
        }
      }
    };
  }
  return meta;
}

export interface Lasting {
  storage: LastingStorage;
  meta: IndexedDbMeta | undefined;
}

export interface LastingDeps {
  top: LastingOptions['top'];
  locks: LockManagerLike | undefined;
  factory: IDBFactory;
  shown?: LastingOptions['shown'];
}

function aloneOn(locks: LockManagerLike | undefined, channel: string): () => Promise<boolean> {
  return async () => {
    const tabs = `${channel}:watch:`;
    const { held = [] } = (await locks?.query()) ?? {};
    return held.filter(({ name = '' }) => name.startsWith(tabs)).length < 2;
  };
}

export async function lastingRoot(
  { top, locks, factory, shown }: LastingDeps,
  name: string | false,
  channel = dirsChannel(name || '')
): Promise<Lasting> {
  const alone = name === false ? async () => true : aloneOn(locks, channel);
  if (name === false)
    return { storage: await LastingStorage.start({ top, locks, alone, shown }), meta: undefined };
  const open = () => openMetaDb(name, factory);
  const storage = await LastingStorage.start({ top, locks, alone, open, shown });
  const db = new LastingDb(storage, name);
  await db.begin();
  const meta = repeated(new IndexedDbMeta(db as unknown as IDBDatabase));
  storage.onBack(() => meta.forgetTrees(['/']));
  return { storage, meta };
}
