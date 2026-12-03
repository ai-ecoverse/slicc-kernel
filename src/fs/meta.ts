import {
  committedUpdates,
  DirectoryBatch,
  type DirectoryCapture,
  DirectoryClock,
  type MetaTransaction,
} from './directory-batch.ts';

export { directoryOrder } from './directory-batch.ts';

import { BatchedReads, Invalidations, type ReadBatch, type ReadResult } from './meta-reads.ts';
import { PathMap } from './path-map.ts';
import type { CleanupEntry } from './rename-cleanup.ts';

export interface MetaEntry {
  path: string;
  mode?: number;
  atimeMs?: number;
  mtimeMs?: number;
  mtimeFor?: number;
  timesAt?: number;
  directoryClock?: number;
  clockBasis?: [number, number];
  ctimeAt?: number;
  mtimeAt?: number;
  timesBy?: string;
  ctimeMs?: number;
  ino?: number;
  fid?: string;
  link?: string;
  socket?: true;
  fifo?: true;
  dir?: string;
  uid?: number;
  gid?: number;
  heir?: [number, number];
  writes?: number;
  epoch?: number;
  vacated?: true;
  copyStamp?: Omit<CleanupEntry, 'path'>;
  copyCommit?: { intent: string; to: string; entries: CleanupEntry[]; indexed?: true };
  rename?: {
    from: string;
    to: string;
    at: number;
    replace?: true;
    privateCopy?: true;
    migration?: {
      generation: number;
      source: string;
      parent: string;
      target: string;
      preparing?: true;
    };
    unverifiedSource?: true;
    sourceCleanup?: number;
    retry?: { until: number; delay: number };
    physicalSource?: string;
    copiedEntries?: CleanupEntry[];
    emptyBackup?: string;
    cleanupOnly?: true;
    lock?: string;
    root?: { ino: number; uid?: number; gid?: number; mode?: number };
  };
}

export type MetaChange = (entry: MetaEntry | undefined) => MetaEntry | undefined;

export interface MetaUpdate {
  path: string;
  change: MetaChange;
  onVacatedAncestor?: () => void;
  orderedBy?: Promise<void> | undefined;
}

export type MetaMoveRoot = (entry: MetaEntry | undefined) => MetaEntry;
export interface MetaMoveGuard {
  paths: readonly string[];
  accepts: (rows: readonly (MetaEntry | undefined)[]) => boolean;
}
export type GuardedMove = (
  from: string,
  to: string,
  root: MetaMoveRoot,
  left: MetaEntry,
  guard: MetaMoveGuard
) => Promise<boolean>;

export interface MetaStore {
  captureDirectoryOrder?(
    ms: number,
    paths: readonly string[],
    apply: DirectoryCapture
  ): Promise<void>;
  withDirectoryOrder?<T>(
    ms: number,
    paths: readonly string[],
    apply: (order: number) => T | Promise<T>
  ): Promise<T>;
  get(paths: readonly string[]): Promise<Array<MetaEntry | undefined>>;
  fresh?(paths: readonly string[]): Promise<Array<MetaEntry | undefined>>;
  recoveryRead?(paths: readonly string[]): Promise<Array<MetaEntry | undefined>>;
  update(path: string, change: MetaChange): Promise<void>;
  updateDurably?(path: string, change: MetaChange): Promise<void>;
  updateMany?(changes: ReadonlyArray<MetaUpdate>): Promise<void>;
  move(
    from: string,
    to: string,
    root: (entry: MetaEntry | undefined) => MetaEntry,
    left?: MetaEntry
  ): Promise<void>;
  remove(paths: readonly string[], left?: MetaEntry): Promise<void>;
  links(dir: string): Promise<MetaEntry[]>;
  under(path: string): Promise<MetaEntry[]>;
  all(): Promise<MetaEntry[]>;
  moveIfVacant?: GuardedMove;
  absent?(path: string): boolean;
  removeFile?(path: string): Promise<void>;
  forgetTrees?(trees: readonly string[]): void;
  transactions?(): MetaTransactions;
}

export interface MetaTransactions {
  reads: number;
  writes: number;
}

export const META_DB = 'slicc-kernel';
export const META_VERSION = 1;
export const META_STORE = 'entries';

function parentOf(path: string): string {
  return path.slice(0, path.lastIndexOf('/')) || '/';
}

function moved(entry: MetaEntry, path: string): MetaEntry {
  return entry.link === undefined ? { ...entry, path } : { ...entry, path, dir: parentOf(path) };
}

function under(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

export class MemoryMeta implements MetaStore {
  private readonly entries = new PathMap<MetaEntry>();
  private readonly limit: number;
  constructor(limit = Infinity) {
    this.limit = limit;
  }

  async get(paths: readonly string[]): Promise<Array<MetaEntry | undefined>> {
    return paths.map((path) => this.entries.get(path));
  }

  async fresh(paths: readonly string[]): Promise<Array<MetaEntry | undefined>> {
    return this.get(paths);
  }

  async update(path: string, change: MetaChange): Promise<void> {
    this.set(path, change(this.entries.get(path)));
  }

  private set(path: string, entry: MetaEntry | undefined): void {
    if (entry && this.entries.size >= this.limit && !this.entries.has(path))
      throw Object.assign(new Error('metadata quota'), { code: 'ENOSPC' });
    if (entry) this.entries.set(path, entry);
    else this.entries.delete(path);
  }

  async move(
    from: string,
    to: string,
    root: (entry: MetaEntry | undefined) => MetaEntry,
    left?: MetaEntry
  ) {
    await this.remove([to]);
    this.carry(from, to, root, left);
  }

  moveIfVacant: GuardedMove = async (from, to, root, left, guard) => {
    if (
      this.entries.subtree(to).length ||
      !guard.accepts(guard.paths.map((p) => this.entries.get(p)))
    )
      return false;
    const growth = 1 + Number(!this.entries.has(from));
    if (this.entries.size + growth > this.limit)
      throw Object.assign(new Error('metadata quota'), { code: 'ENOSPC' });
    this.carry(from, to, root, left);
    return true;
  };

  private carry(from: string, to: string, root: MetaMoveRoot, left?: MetaEntry) {
    const carried = this.entries.subtree(from).map((path) => this.entries.get(path) as MetaEntry);
    const placed = moved(root(carried.find((entry) => entry.path === from)), to);
    for (const entry of carried) this.entries.delete(entry.path);
    for (const entry of carried) {
      const path = to + entry.path.slice(from.length);
      if (path !== to) this.set(path, moved(entry, path));
    }
    this.set(to, placed);
    if (left) this.set(from, left);
  }

  async remove(paths: readonly string[], left?: MetaEntry): Promise<void> {
    for (const path of paths) this.entries.deleteTree(path);
    if (left) this.set(left.path, left);
  }

  absent(path: string): boolean {
    return !this.entries.has(path);
  }

  async links(dir: string): Promise<MetaEntry[]> {
    return [...this.entries.entries()].map(([, e]) => e).filter((entry) => entry.dir === dir);
  }

  async under(path: string): Promise<MetaEntry[]> {
    return [...this.entries.entries()].map(([, e]) => e).filter((entry) => under(entry.path, path));
  }

  async all(): Promise<MetaEntry[]> {
    return [...this.entries.entries()].map(([, e]) => e);
  }
}

function descendants(path: string): IDBKeyRange {
  return IDBKeyRange.bound(`${path}/`, `${path}0`, false, true);
}

function guardedRead(store: IDBObjectStore, to: string, guard: MetaMoveGuard): () => boolean {
  const at = store.count(to),
    below = store.count(descendants(to)),
    rows = guard.paths.map((path) => store.get(path));
  return () =>
    !at.result &&
    !below.result &&
    guard.accepts(rows.map((r) => r.result as MetaEntry | undefined));
}

function checkAncestor(
  store: IDBObjectStore,
  at: string,
  ready: () => void,
  retired: () => void
): void {
  if (at === '/') {
    ready();
    return;
  }
  const above = store.get(at);
  above.onsuccess = () => {
    if (above.result?.vacated) retired();
    else if (above.result) ready();
    else checkAncestor(store, parentOf(at), ready, retired);
  };
}

function completion(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () =>
      reject(transaction.error ?? new Error('metadata transaction aborted'));
  });
}

interface Invalidation {
  paths?: readonly string[];
  trees?: readonly string[];
  moved?: { from: string; to: string; order?: number };
}

const REMOVE_BATCH = 256;
const REMOVE_WAIT_MS = 5;
const LISTINGS_KEPT = 4096;

export class IndexedDbMeta implements MetaStore {
  private readonly db: IDBDatabase;
  private readonly cache = new PathMap<MetaEntry | null>();
  private readonly listings = new PathMap<readonly MetaEntry[]>();
  private readonly channel: BroadcastChannel;
  private readonly clock = new DirectoryClock();
  private batch?: DirectoryBatch;
  readonly loaded: Promise<void>;
  private readonly invalidations = new Invalidations();
  private readonly reads = new BatchedReads(
    this.invalidations,
    (batch) => this.read(batch),
    (kind, key, value) => {
      if (kind === 'entry') this.cache.set(key, value as MetaEntry | null);
      else this.keepListing(key, value as MetaEntry[]);
    }
  );
  private readonly listeners = new Set<(change: Invalidation) => void>();

  listen(listener: (change: Invalidation) => void): void {
    this.listeners.add(listener);
  }

  constructor(db: IDBDatabase) {
    this.db = db;
    db.onversionchange = () => db.close();
    this.channel = new BroadcastChannel(`slicc-kernel-meta:${db.name}`);
    this.loaded = this.fresh(['/']).then(([root]) => this.clock.see(root));
    this.channel.onmessage = ({ data }) => {
      if (data?.directoryHello === true) {
        void this.loaded
          .then(() => this.channel.postMessage({ directoryFloor: this.clock.floor }))
          .catch(() => undefined);
        return;
      }
      if (Number.isSafeInteger(data?.directoryFloor))
        this.clock.floor = Math.max(this.clock.floor, data.directoryFloor);
      if (!data.paths && !data.trees) return;
      this.drop(data as Invalidation);
      for (const listener of this.listeners) listener(data as Invalidation);
    };
    (this.channel as BroadcastChannel & { unref?: () => void }).unref?.();
    this.channel.postMessage({ directoryHello: true });
  }

  forgetTrees(trees: readonly string[]): void {
    this.drop({ trees: [...trees] });
  }

  private drop({ paths = [], trees = [] }: Invalidation): void {
    this.invalidations.note({ paths, trees });
    for (const path of paths) {
      this.cache.delete(path);
      if (path !== '/') this.listings.delete(parentOf(path));
    }
    for (const tree of trees) {
      this.cache.deleteTree(tree);
      this.listings.deleteTree(tree);
      if (tree !== '/') this.listings.delete(parentOf(tree));
    }
  }

  private keepListing(dir: string, links: MetaEntry[]): void {
    if (this.listings.size >= LISTINGS_KEPT) this.listings.clear();
    this.listings.set(dir, links);
  }

  private async read({ entries, links }: ReadBatch): Promise<ReadResult> {
    this.settleRemoves();
    const { done, store } = this.transaction('readonly');
    const result: ReadResult = { entries: new Map(), links: new Map() };
    for (const path of entries) {
      const request = store.get(path);
      request.onsuccess = () => void result.entries.set(path, request.result ?? null);
    }
    if (links.length > 0) {
      const index = store.index('dir');
      for (const dir of links) {
        const request = index.getAll(dir);
        request.onsuccess = () => void result.links.set(dir, request.result as MetaEntry[]);
      }
    }
    await done;
    return result;
  }

  private changed(invalidation: Invalidation): void {
    this.drop(invalidation);
    this.channel.postMessage({ ...invalidation, directoryFloor: this.clock.floor });
  }

  private readonly counted: MetaTransactions = { reads: 0, writes: 0 };

  transactions(): MetaTransactions {
    return { ...this.counted };
  }

  private directoryWrite?: MetaTransaction;

  captureDirectoryOrder(
    ms: number,
    paths: readonly string[],
    apply: DirectoryCapture
  ): Promise<void> {
    if (!this.batch?.accepts(paths)) {
      const write = this.transaction('readwrite');
      this.batch = new DirectoryBatch(write, this.clock, (save) => {
        this.directoryWrite = write;
        try {
          save();
        } finally {
          this.directoryWrite = undefined;
        }
      });
    }
    return this.batch.capture(ms, paths, apply);
  }

  async withDirectoryOrder<T>(
    ms: number,
    paths: readonly string[],
    apply: (order: number) => T | Promise<T>
  ): Promise<T> {
    this.settleRemoves();
    const write = this.transaction('readwrite');
    const { done, store } = write;
    const root = store.get('/');
    const prior = [...new Set(paths)].filter((p) => p !== '/').map((p) => store.get(p));
    const applied = Promise.withResolvers<T>();
    (prior.at(-1) ?? root).onsuccess = () => {
      for (const request of [root, ...prior]) this.clock.see(request.result);
      const order = this.clock.next(ms);
      store.put({ ...root.result, path: '/', directoryClock: order }).onsuccess = () => {
        this.directoryWrite = write;
        try {
          applied.resolve(apply(order));
        } catch (error) {
          applied.reject(error);
          store.transaction.abort();
        } finally {
          this.directoryWrite = undefined;
        }
      };
    };
    void done.catch(applied.reject);
    const value = await applied.promise;
    await done;
    return value;
  }

  private transaction(mode: IDBTransactionMode): MetaTransaction {
    if (mode === 'readwrite' && this.directoryWrite) return this.directoryWrite;
    if (mode === 'readonly') this.counted.reads++;
    else this.counted.writes++;
    const transaction = this.db.transaction(META_STORE, mode);
    return { store: transaction.objectStore(META_STORE), done: completion(transaction) };
  }

  async get(paths: readonly string[]): Promise<Array<MetaEntry | undefined>> {
    const missing = paths.filter((path) => !this.cache.has(path));
    if (missing.length > 0) {
      const found = await this.reads.entries(missing);
      return paths.map(
        (path) => (found.has(path) ? found.get(path) : this.cache.get(path)) ?? undefined
      );
    }
    return paths.map((path) => this.cache.get(path) ?? undefined);
  }

  async fresh(paths: readonly string[]): Promise<Array<MetaEntry | undefined>> {
    const { done, store } = this.transaction('readonly');
    const requests = paths.map((path) => store.get(path));
    await done;
    return requests.map((request) => (request.result as MetaEntry | undefined) ?? undefined);
  }

  async update(path: string, change: MetaChange): Promise<void> {
    this.settleRemoves();
    const { done, store } = this.transaction('readwrite');
    const request = store.get(path);
    let next: MetaEntry | undefined;
    request.onsuccess = () => {
      next = change(request.result);
      if (next) store.put(next);
      else store.delete(path);
    };
    await done;
    this.changed({ paths: [path] });
    this.cache.set(path, next ?? null);
  }

  async updateMany(changes: ReadonlyArray<MetaUpdate>): Promise<void> {
    if (changes.length === 0) return;
    const waiting = committedUpdates(changes, this.directoryWrite?.done);
    if (waiting !== undefined) {
      changes = await waiting;
      if (!changes.length) return;
    }
    this.settleRemoves();
    const { done, store } = this.transaction('readwrite');
    const next = new Map<string, MetaEntry | null>();
    for (const { path, change, onVacatedAncestor } of changes) {
      const request = store.get(path);
      request.onsuccess = () => {
        const write = () => {
          const entry = change(request.result);
          next.set(path, entry ?? null);
          if (entry === request.result) return;
          if (entry) store.put(entry);
          else store.delete(path);
        };
        if (request.result || !onVacatedAncestor) return write();
        checkAncestor(store, parentOf(path), write, onVacatedAncestor);
      };
    }
    await done;
    if (next.size) this.changed({ paths: [...next.keys()] });
    for (const [path, entry] of next) this.cache.set(path, entry);
  }

  close(): void {
    this.channel.close();
    this.db.close();
  }

  async move(
    from: string,
    to: string,
    root: (entry: MetaEntry | undefined) => MetaEntry,
    left?: MetaEntry
  ) {
    await this.moveTree(from, to, root, left);
  }

  moveIfVacant: GuardedMove = (from, to, root, left, guard) =>
    this.moveTree(from, to, root, left, guard);

  private async moveTree(
    from: string,
    to: string,
    root: MetaMoveRoot,
    left?: MetaEntry,
    guard?: MetaMoveGuard
  ): Promise<boolean> {
    this.settleRemoves();
    const { done, store } = this.transaction('readwrite');
    const accept = guard ? guardedRead(store, to, guard) : undefined;
    if (!accept) {
      store.delete(to);
      store.delete(descendants(to));
    }
    const source = store.get(from);
    const below = store.getAll(descendants(from));
    let applied = false,
      order: number | undefined,
      failure: unknown;
    below.onsuccess = () => {
      let placed: MetaEntry;
      try {
        if (accept && !accept()) return;
        placed = moved(root(source.result), to);
      } catch (err) {
        failure = err;
        store.transaction.abort();
        return;
      }
      applied = true;
      order = placed.ctimeAt;
      store.delete(from);
      store.delete(descendants(from));
      for (const entry of below.result as MetaEntry[]) {
        store.put(moved(entry, to + entry.path.slice(from.length)));
      }
      store.put(placed);
      if (left) store.put(left);
    };
    await done.catch((err) => {
      throw failure ?? err;
    });
    if (applied)
      this.changed({
        trees: [from, to],
        moved: { from, to, ...(order !== undefined && { order }) },
      });
    return applied;
  }

  absent(path: string): boolean {
    return this.cache.has(path) && this.cache.get(path) === null;
  }

  private removing = new Map<string, string>();
  private removeTimer: ReturnType<typeof setTimeout> | undefined;

  async remove(paths: readonly string[], left?: MetaEntry): Promise<void> {
    this.settleRemoves();
    return this.removeNow(paths, left);
  }

  async removeFile(path: string): Promise<void> {
    const known = this.cache.get(path);
    if (!known) return this.remove([path]);
    this.invalidations.note({ paths: [path] });
    if (path !== '/') this.listings.delete(parentOf(path));
    this.cache.set(path, null);
    this.removing.set(path, JSON.stringify(known));
    if (this.removing.size >= REMOVE_BATCH) return this.flushRemoves();
    this.removeTimer ??= setTimeout(
      () => void this.flushRemoves().catch(() => undefined),
      REMOVE_WAIT_MS
    );
  }

  private async removeNow(paths: readonly string[], left?: MetaEntry): Promise<void> {
    const { done, store } = this.transaction('readwrite');
    for (const path of paths) {
      store.delete(path);
      store.delete(descendants(path));
    }
    if (left) store.put(left);
    await done;
    this.changed({ trees: paths });
    if (left) this.cache.set(left.path, left);
  }

  private settleRemoves(): void {
    if (this.removing.size > 0) void this.flushRemoves().catch(() => undefined);
  }

  private flushRemoves(): Promise<void> {
    clearTimeout(this.removeTimer);
    this.removeTimer = undefined;
    const batch = this.removing;
    if (batch.size === 0) return Promise.resolve();
    this.removing = new Map();
    const { done, store } = this.transaction('readwrite');
    for (const [path, seen] of batch) {
      const request = store.get(path);
      request.onsuccess = () => {
        if (request.result && JSON.stringify(request.result) === seen) store.delete(path);
      };
    }
    const paths = [...batch.keys()];
    return done.then(() => this.channel.postMessage({ paths }));
  }

  async links(dir: string): Promise<MetaEntry[]> {
    const known = this.listings.get(dir);
    return [...(known ?? (await this.reads.links(dir)))];
  }

  async under(path: string): Promise<MetaEntry[]> {
    this.settleRemoves();
    const { done, store } = this.transaction('readonly');
    const self = store.get(path);
    const below = store.getAll(descendants(path));
    await done;
    return [self.result as MetaEntry | undefined, ...(below.result as MetaEntry[])].filter(
      (entry): entry is MetaEntry => entry !== undefined
    );
  }

  async all(): Promise<MetaEntry[]> {
    this.settleRemoves();
    const { done, store } = this.transaction('readonly');
    const request = store.getAll();
    await done;
    return request.result as MetaEntry[];
  }
}

export function openMetaDb(name: string, factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open(name, META_VERSION);
    request.onupgradeneeded = (event) => {
      if (event.oldVersion < 1) {
        request.result.createObjectStore(META_STORE, { keyPath: 'path' }).createIndex('dir', 'dir');
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function openMeta(name: string, factory: IDBFactory): Promise<IndexedDbMeta> {
  const meta = new IndexedDbMeta(await openMetaDb(name, factory));
  await meta.loaded;
  return meta;
}
