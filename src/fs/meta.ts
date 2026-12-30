import { BatchedReads, Invalidations, type ReadBatch, type ReadResult } from './meta-reads.ts';
import type { NprocRecord } from './nproc.ts';
import { PathMap } from './path-map.ts';
import type { QuotaRecord } from './quota.ts';
import type { CleanupEntry } from './rename-cleanup.ts';
import { inodeOf } from './types.ts';

export interface MetaEntry {
  path: string;
  mode?: number;
  atimeMs?: number;
  mtimeMs?: number;
  mtimeFor?: number;
  timesAt?: number;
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
  taken?: true;
  made?: number;
  quota?: QuotaRecord;
  nproc?: NprocRecord;
  copyStamp?: Omit<CleanupEntry, 'path'>;
  copyCommit?: { intent: string; to: string; entries: CleanupEntry[]; indexed?: true };
  arriving?: {
    from: string;
    ino: number;
    mode?: number;
    tab?: string;
    over?: {
      rights: { uid?: number; gid?: number; mode?: number; heir?: [number, number] };
      size?: number;
      mtime?: number;
      sent?: { size: number; mtime: number };
    };
    folder?: {
      rows: number;
      owner: { uid?: number; gid?: number; mode?: number };
    };
  };
  late?: LateMove;
  rename?: {
    from: string;
    to: string;
    at: number;
    replace?: true;
    home?: string;
    unmoved?: true;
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
    replaced?: { uid?: number; gid?: number; mode?: number; heir?: [number, number] };
    lock?: string;
    root?: { ino: number; uid?: number; gid?: number; mode?: number };
  };
}

export type MetaChange = (entry: MetaEntry | undefined) => MetaEntry | undefined;

export interface LateMove {
  at: number;
  given: MetaEntry;
  sent: { size: number; mtime: number };
}

export interface MetaUpdate {
  path: string;
  change: MetaChange;
  onVacatedAncestor?: () => void;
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
  get(paths: readonly string[]): Promise<Array<MetaEntry | undefined>>;
  fresh?(paths: readonly string[]): Promise<Array<MetaEntry | undefined>>;
  recoveryRead?(paths: readonly string[]): Promise<Array<MetaEntry | undefined>>;
  update(path: string, change: MetaChange): Promise<void>;
  updateDurably?(path: string, change: MetaChange): Promise<void>;
  quietly?(path: string, change: MetaChange): Promise<void>;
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
  spellings?(path: string): string[];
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

export function freshInode(path: string): number {
  return inodeOf(`${path}\0${crypto.randomUUID()}`);
}

export function vacatedAt(
  path: string,
  copyCommit?: MetaEntry['copyCommit'],
  taken?: boolean
): MetaEntry & { ino: number } {
  return {
    path,
    ino: freshInode(path),
    vacated: true,
    ...(taken && { taken }),
    ...(copyCommit && { copyCommit }),
  };
}

export const CLOSED_GONE = 'closed-files-gone';

const ALL_READ = 0o444;

const closed = ({ vacated, link, mode }: MetaEntry): boolean =>
  !vacated && link === undefined && mode !== undefined && (mode & ALL_READ) !== ALL_READ;

function closedGone(gone: readonly MetaEntry[]): MetaEntry[] {
  return gone.some(closed) ? [{ path: CLOSED_GONE, made: freshInode(CLOSED_GONE) }] : [];
}

function closedLeft(was: MetaEntry | undefined, now: MetaEntry | undefined): MetaEntry[] {
  const stays = now !== undefined && closed(now) && now.ino === was?.ino;
  return was && !stays ? closedGone([was]) : [];
}

const pathsIn = (marks: readonly MetaEntry[]) => marks.map(({ path }) => path);

export function rowsAfterRemove(gone: readonly MetaEntry[], left?: MetaEntry): MetaEntry[] {
  const dying = new Set(gone.map(({ ino }) => ino));
  const taken = gone.filter((entry) => entry.taken && !dying.has(inodeOf(entry.path)));
  const rows = taken.map(({ path }) => ({
    ...(path === left?.path ? left : vacatedAt(path)),
    taken: true as const,
  }));
  return left && !rows.some(({ path }) => path === left.path) ? [...rows, left] : rows;
}

export function rowsAfterMove(
  from: string,
  to: string,
  root: MetaMoveRoot,
  carried: readonly MetaEntry[],
  replaced: readonly MetaEntry[],
  left?: MetaEntry
): [MetaEntry, ...MetaEntry[]] {
  const taken = new Set(replaced.filter((entry) => entry.taken).map(({ path }) => path));
  const landed = (entry: MetaEntry, path: string): MetaEntry => {
    const { taken: _, ...rest } = moved(entry, path);
    if (!taken.delete(path) || rest.ino === inodeOf(path)) return rest;
    return { ...rest, ino: rest.ino ?? freshInode(path), taken: true };
  };
  const source = carried.find((entry) => entry.path === from);
  const placed = landed(root(source), to);
  const rows: [MetaEntry, ...MetaEntry[]] = [placed];
  for (const entry of carried) {
    if (entry.path === from) continue;
    rows.push(landed(entry, to + entry.path.slice(from.length)));
    if (entry.taken || entry.ino === inodeOf(entry.path))
      rows.push(vacatedAt(entry.path, undefined, true));
  }
  if (source?.taken || placed.ino === inodeOf(from))
    rows.push({ ...(left ?? vacatedAt(from)), taken: true });
  else if (left) rows.push(left);
  for (const path of taken) rows.push({ path, ino: freshInode(path), taken: true });
  return rows;
}

export class MemoryMeta implements MetaStore {
  private readonly entries: PathMap<MetaEntry>;
  private readonly limit: number;
  constructor(limit = Infinity, entries = new PathMap<MetaEntry>()) {
    this.limit = limit;
    this.entries = entries;
  }

  async get(paths: readonly string[]): Promise<Array<MetaEntry | undefined>> {
    return paths.map((path) => (path === CLOSED_GONE ? this.closedGone : this.entries.get(path)));
  }

  async fresh(paths: readonly string[]): Promise<Array<MetaEntry | undefined>> {
    return this.get(paths);
  }

  async update(path: string, change: MetaChange): Promise<void> {
    const was = this.entries.get(path);
    const now = change(was);
    this.set(path, now);
    this.mark(closedLeft(was, now));
  }

  private set(path: string, entry: MetaEntry | undefined): void {
    if (entry && this.entries.size >= this.limit && !this.entries.has(path))
      throw Object.assign(new Error('metadata quota'), { code: 'ENOSPC' });
    if (entry) this.entries.set(path, entry);
    else this.entries.delete(path);
  }

  private closedGone: MetaEntry | undefined;

  private mark(marks: readonly MetaEntry[]): void {
    this.closedGone = marks[0] ?? this.closedGone;
  }

  private tree(path: string): MetaEntry[] {
    return this.entries.subtree(path).map((at) => this.entries.get(at) as MetaEntry);
  }

  async move(
    from: string,
    to: string,
    root: (entry: MetaEntry | undefined) => MetaEntry,
    left?: MetaEntry
  ) {
    this.carry(from, to, root, left);
  }

  moveIfVacant: GuardedMove = async (from, to, root, left, guard) => {
    if (
      this.entries.subtree(to).length ||
      !guard.accepts(guard.paths.map((p) => this.entries.get(p)))
    )
      return false;
    this.carry(from, to, root, left);
    return true;
  };

  private carry(from: string, to: string, root: MetaMoveRoot, left?: MetaEntry) {
    const carried = this.tree(from);
    const replaced = this.tree(to);
    const rows = rowsAfterMove(from, to, root, carried, replaced, left);
    if (this.entries.size - carried.length - replaced.length + rows.length > this.limit)
      throw Object.assign(new Error('metadata quota'), { code: 'ENOSPC' });
    for (const { path } of [...carried, ...replaced]) this.entries.delete(path);
    for (const entry of rows) this.set(entry.path, entry);
    this.mark(closedGone([...carried, ...replaced]));
  }

  async remove(paths: readonly string[], left?: MetaEntry): Promise<void> {
    const gone = paths.flatMap((path) => this.tree(path));
    const rows = rowsAfterRemove(gone, left);
    for (const path of paths) this.entries.deleteTree(path);
    for (const entry of rows) this.set(entry.path, entry);
    this.mark(closedGone(gone));
  }

  absent(path: string): boolean {
    return !this.entries.has(path);
  }

  spellings(path: string): string[] {
    return this.entries.spellings(path);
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

function readTree(store: IDBObjectStore, path: string) {
  const self = store.get(path);
  const below = store.getAll(descendants(path));
  const rows = () =>
    [self.result as MetaEntry | undefined, ...(below.result as MetaEntry[])].filter(
      (entry): entry is MetaEntry => entry !== undefined
    );
  return { rows, last: below };
}

function deleteTree(store: IDBObjectStore, path: string): void {
  store.delete(path);
  store.delete(descendants(path));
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

function settle<T>(transaction: IDBTransaction, value: () => T): Promise<T> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve(value());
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
    this.channel.onmessage = ({ data }) => {
      this.drop(data as Invalidation);
      for (const listener of this.listeners) listener(data as Invalidation);
    };
    (this.channel as BroadcastChannel & { unref?: () => void }).unref?.();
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
    const [transaction, store] = this.transaction('readonly');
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
    return settle(transaction, () => result);
  }

  private changed(invalidation: Invalidation): void {
    this.drop(invalidation);
    this.channel.postMessage(invalidation);
  }

  private readonly counted: MetaTransactions = { reads: 0, writes: 0 };

  transactions(): MetaTransactions {
    return { ...this.counted };
  }

  private transaction(mode: IDBTransactionMode): [IDBTransaction, IDBObjectStore] {
    if (mode === 'readonly') this.counted.reads++;
    else this.counted.writes++;
    const transaction = this.db.transaction(META_STORE, mode);
    return [transaction, transaction.objectStore(META_STORE)];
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
    const [transaction, store] = this.transaction('readonly');
    const requests = paths.map((path) => store.get(path));
    return settle(transaction, () =>
      requests.map((request) => (request.result as MetaEntry | undefined) ?? undefined)
    );
  }

  async update(path: string, change: MetaChange): Promise<void> {
    this.settleRemoves();
    const [transaction, store] = this.transaction('readwrite');
    const request = store.get(path);
    let next: MetaEntry | undefined;
    let marks: MetaEntry[] = [];
    request.onsuccess = () => {
      const was = request.result as MetaEntry | undefined;
      next = change(was);
      if (next) store.put(next);
      else store.delete(path);
      marks = closedLeft(was, next);
      for (const mark of marks) store.put(mark);
    };
    await settle(transaction, () => undefined);
    this.changed({ paths: [path, ...pathsIn(marks)] });
    this.cache.set(path, next ?? null);
  }

  async quietly(path: string, change: MetaChange): Promise<void> {
    const [transaction, store] = this.transaction('readwrite');
    const request = store.get(path);
    request.onsuccess = () => {
      const next = change(request.result);
      if (next === request.result) return;
      if (next) store.put(next);
      else store.delete(path);
    };
    await settle(transaction, () => undefined);
  }

  async updateMany(changes: ReadonlyArray<MetaUpdate>): Promise<void> {
    if (changes.length === 0) return;
    this.settleRemoves();
    const [transaction, store] = this.transaction('readwrite');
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
          for (const mark of closedLeft(request.result, entry)) {
            next.set(mark.path, mark);
            store.put(mark);
          }
        };
        if (request.result || !onVacatedAncestor) return write();
        checkAncestor(store, parentOf(path), write, onVacatedAncestor);
      };
    }
    await settle(transaction, () => undefined);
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
    const [transaction, store] = this.transaction('readwrite');
    const accept = guard ? guardedRead(store, to, guard) : undefined;
    const replaced = accept ? undefined : readTree(store, to);
    const carried = readTree(store, from);
    let applied = false,
      order: number | undefined,
      marks: MetaEntry[] = [],
      failure: unknown;
    carried.last.onsuccess = () => {
      let rows: ReturnType<typeof rowsAfterMove>;
      try {
        if (accept && !accept()) return;
        const [mine, over] = [carried.rows(), replaced?.rows() ?? []];
        rows = rowsAfterMove(from, to, root, mine, over, left);
        marks = closedGone([...mine, ...over]);
      } catch (err) {
        failure = err;
        transaction.abort();
        return;
      }
      applied = true;
      order = rows[0].ctimeAt;
      if (replaced) deleteTree(store, to);
      deleteTree(store, from);
      for (const entry of [...rows, ...marks]) store.put(entry);
    };
    await settle(transaction, () => undefined).catch((err) => {
      throw failure ?? err;
    });
    if (applied)
      this.changed({
        trees: [from, to],
        paths: pathsIn(marks),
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
    if (!known || known.taken) return this.remove([path]);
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
    const [transaction, store] = this.transaction('readwrite');
    const gone = paths.map((path) => readTree(store, path));
    let rows: MetaEntry[] = [];
    let marks: MetaEntry[] = [];
    const last = gone.at(-1)?.last;
    if (last)
      last.onsuccess = () => {
        const all = gone.flatMap((tree) => tree.rows());
        marks = closedGone(all);
        rows = [...rowsAfterRemove(all, left), ...marks];
        for (const path of paths) deleteTree(store, path);
        for (const entry of rows) store.put(entry);
      };
    await settle(transaction, () => undefined);
    this.changed({ trees: paths, paths: pathsIn(marks) });
    for (const entry of rows) this.cache.set(entry.path, entry);
  }

  private settleRemoves(): void {
    if (this.removing.size > 0) void this.flushRemoves().catch(() => undefined);
  }

  private async flushRemoves(): Promise<void> {
    clearTimeout(this.removeTimer);
    this.removeTimer = undefined;
    const batch = this.removing;
    if (batch.size === 0) return;
    try {
      const [transaction, store] = this.transaction('readwrite');
      this.removing = new Map();
      const marks: string[] = [];
      for (const [path, seen] of batch) {
        const request = store.get(path);
        request.onsuccess = () => {
          if (!request.result || JSON.stringify(request.result) !== seen) return;
          store.delete(path);
          for (const mark of closedGone([request.result])) {
            store.put(mark);
            marks.push(mark.path);
          }
        };
      }
      const paths = [...batch.keys()];
      await settle(transaction, () => {
        if (marks.length > 0) this.drop({ paths: marks });
        this.channel.postMessage({ paths: [...paths, ...marks.slice(0, 1)] });
      });
    } catch (err) {
      const { back } = err as { back?: Promise<unknown> };
      if (!back) throw err;
      this.removing = new Map([...batch, ...this.removing]);
      back.then(
        () => this.settleRemoves(),
        () => undefined
      );
    }
  }

  async links(dir: string): Promise<MetaEntry[]> {
    const known = this.listings.get(dir);
    return [...(known ?? (await this.reads.links(dir)))];
  }

  async under(path: string): Promise<MetaEntry[]> {
    this.settleRemoves();
    const [transaction, store] = this.transaction('readonly');
    return settle(transaction, readTree(store, path).rows);
  }

  async all(): Promise<MetaEntry[]> {
    this.settleRemoves();
    const [transaction, store] = this.transaction('readonly');
    const request = store.getAll();
    return settle(transaction, () => request.result as MetaEntry[]);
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
  return new IndexedDbMeta(await openMetaDb(name, factory));
}
