import { SHARED_TTL_MS } from './changes.ts';
import {
  bindDirectory,
  canClaimChild,
  canPrepareDirectory,
  claimChild,
  directoryAt,
  stillAt,
} from './legacy-copy.ts';
import {
  bytesMatch,
  fillMissing,
  type Migration,
  matchingChildren,
  publishFile,
  sameMigration,
  samePhase,
} from './legacy-partial.ts';
import { longParent, overName, overPath } from './limits.ts';
import {
  MemoryMeta,
  type MetaChange,
  type MetaEntry,
  type MetaMoveGuard,
  type MetaMoveRoot,
  type MetaStore,
  type MetaTransactions,
  type MetaUpdate,
} from './meta.ts';
import { noticeOf } from './notice.ts';
import { chain, inherit, ownOf, ROOT_OWNER, sameOwner } from './owners.ts';
import { PathMap } from './path-map.ts';
import {
  DirectoryPreparationError,
  discardPreparedDirectories,
  pendingPreparation,
  preparedDirectory,
} from './prepared-directory.ts';
import { PrivatePaths, PrivateRename } from './private-rename.ts';
import { holdsProtected, isProtected } from './protect.ts';
import {
  type KeepHandlers,
  type LockManagerLike,
  lockManager,
  type PeerRename,
  RENAME_ACK_MAX_MS,
  type RemoteChange,
  type RemoteListener,
  RemoteWatch,
} from './remote.ts';
import {
  cleanupId,
  copiedEntry,
  localCleanup,
  removeCopied,
  removeLegacyEntry,
} from './rename-cleanup.ts';
import {
  manifestRoot,
  RenameManifest,
  storedStamps,
  targetDirectoryRoot,
} from './rename-manifest.ts';
import {
  type CopyOptions,
  type DirectoryMatch,
  directoryRef,
  type FsStat,
  fsError,
  inodeOf,
  type KernelFs,
  type MkdirOptions,
  type NewOwner,
  normalizePath,
  type Owner,
  type OwnerChange,
  type PeerKeeps,
  type Peers,
  type Perm,
  type PwriteOptions,
  redirected,
  resolvePath,
} from './types.ts';
import {
  keptLock,
  PathGate,
  SHARED_PREFIX,
  type SharedLocks,
  UNLINKED_DIR,
  whenLast,
} from './unlinked.ts';
import { view } from './view.ts';

const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;
const S_IFLNK = 0o120000;
const S_IFSOCK = 0o140000;
const S_IFIFO = 0o010000;
const PERM_MASK = 0o7777;
const S_ISGID = 0o2000;
const READ_ATTEMPTS = 3;

async function swapped<T>(op: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await op();
    } catch (err) {
      if ((err as { name?: unknown })?.name !== 'NotFoundError' || attempt >= READ_ATTEMPTS) {
        throw err;
      }
    }
  }
}
const MAX_LINKS = 40;
const CHECK_MS = 1000;
const ABSENT_LOOKUPS = 256;
const GLANCE_LOOKUPS = 64;
const GLANCE_CAP_MS = 100;
const ABSENT_NAMES = 4096;
const FILE_HANDLES = 4096;
const STALE: ReadonlySet<string> = new Set(['NotFoundError', 'TypeMismatchError']);
const REPLACED_ATTEMPTS = 4;
const RECONCILE_LISTINGS = 8;
const EXECUTABLE = /\/node_modules\/(?:@[^/]+\/)?[^/]+\/bin\//;

type Handle = FileSystemFileHandle | FileSystemDirectoryHandle;

interface MovableHandle {
  move?(parent: FileSystemDirectoryHandle, name: string): Promise<void>;
}

const RENAMES = '/.slicc-renames';
const legacyGate = new PathGate();
const RENAME_LOCK = 'slicc-rename:';
const RENAME_ADMIT = 'slicc-rename-admit:';
const escapeRoot = (name: string): string =>
  name.replace(/[%:]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const LEGACY_RENAME_LOCK =
  /^slicc-rename:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PAIRED = new Set(['rename', 'link', 'copyFile']);
const LISTINGS = new Set(['readdir', 'readdirStat']);
const REMOVALS = new Set(['rm', 'rename']);
const RETRY = Symbol('retry');
const PRIVATE_COPY = Symbol('private-copy');
const PRIVATE_NATIVE = Symbol('private-native');
const ACK_SAMPLES = 4096;
const INTENT_POLL_MS = 5;
const SOURCE_RETRY_MS = 250;
const SOURCE_BACKOFF_MS = 1000;
const MAX_REPLAY_BACKOFF_MS = 60000;
type RenameRecord = NonNullable<MetaEntry['rename']>;
type ReplayWait = NonNullable<RenameRecord['retry']>;
function waitingToReplay(wait: ReplayWait) {
  const left = wait.until - Date.now();
  return left > 0 && left <= MAX_REPLAY_BACKOFF_MS;
}

interface Inflight {
  paths: readonly string[];
  removing?: boolean;
  waiting?: { promise: Promise<void>; resolve: () => void };
  release: () => void;
}

interface PeerMove {
  lock: string;
  trees: Array<[string, string]>;
  done?: true;
}

class Copies extends Map<string, { before: number; made: FileSystemFileHandle }> {
  manifest?: RenameManifest;
  rollForward = false;
  preparedTarget?: string;
  fileStarted = false;

  constructor(meta: MetaStore, intent?: string, sharedTarget?: string, preparedTarget?: string) {
    super();
    this.preparedTarget = preparedTarget;
    if (intent) this.manifest = new RenameManifest(meta, intent, sharedTarget);
  }
}
type RenameRoot = NonNullable<NonNullable<MetaEntry['rename']>['root']>;

function needsCopy(handle: Handle, swap: boolean): boolean {
  return swap || (handle.kind === 'directory' && !movable(handle));
}

function movable(handle: Handle): boolean {
  return typeof (handle as Handle & MovableHandle).move === 'function';
}

interface Located {
  path: string;
  handle?: Handle;
  link?: MetaEntry;
}

const ERRNO_BY_DOM_ERROR: Readonly<Record<string, string>> = {
  NotFoundError: 'ENOENT',
  TypeMismatchError: 'ENOTDIR',
  InvalidModificationError: 'ENOTEMPTY',
  NoModificationAllowedError: 'EBUSY',
  TypeError: 'EINVAL',
  NotAllowedError: 'EACCES',
};

export type OpfsOp = 'lookup' | 'read' | 'write' | 'commit' | 'sidecar';

const reported = new Set<string>();

export function translate(err: unknown, path: string, op: OpfsOp = 'lookup', mapped = true): Error {
  if (typeof (err as { code?: unknown })?.code === 'string') return err as Error;
  const raw = (err as { name?: unknown })?.name;
  const name = typeof raw === 'string' ? raw : 'Error';
  const code =
    name === 'QuotaExceededError' ? 'ENOSPC' : (mapped && ERRNO_BY_DOM_ERROR[name]) || 'EIO';
  const error = Object.assign(fsError(code, path), { domName: name, op, cause: err });
  if (code !== 'EIO' && code !== 'ENOSPC') return error;
  const detail = (err as { message?: unknown })?.message;
  error.message += ` (OPFS ${op}: ${name}${typeof detail === 'string' && detail ? `: ${detail}` : ''})`;
  if (!reported.has(`${name}/${op}`)) {
    reported.add(`${name}/${op}`);
    console.warn(
      `slicc-kernel: ${error.message}, reported as ${code}; logged once per error and operation`
    );
  }
  return error;
}

const META_OPS = ['get', 'update', 'move', 'remove', 'links', 'under', 'all'] as const;

type MetaOp =
  | (typeof META_OPS)[number]
  | 'fresh'
  | 'recoveryRead'
  | 'abortPreparation'
  | 'moveIfVacant'
  | 'updateDurably';

const FILE_ID_TRIES = 3;

function sidecar(meta: MetaStore): MetaStore {
  const pathOf = ([first]: unknown[]) =>
    [first, '/'].flat().find((p): p is string => typeof p === 'string') as string;
  const guarded =
    (op: MetaOp) =>
    (...args: unknown[]) =>
      (meta[op] as (...args: unknown[]) => Promise<unknown>)
        .apply(meta, args)
        .catch((err: unknown) => {
          throw translate(err, pathOf(args), 'sidecar', false);
        });
  const names: MetaOp[] = [...META_OPS];
  if (meta.fresh) names.push('fresh');
  if (meta.recoveryRead) names.push('recoveryRead');
  if (meta.abortPreparation) names.push('abortPreparation');
  if (meta.moveIfVacant) names.push('moveIfVacant');
  if (meta.updateDurably) names.push('updateDurably');
  const ops = Object.fromEntries(names.map((op) => [op, guarded(op)])) as unknown as MetaStore;
  const { updateMany } = meta;
  ops.updateMany = updateMany
    ? (changes) =>
        updateMany.call(meta, changes).catch((err: unknown) => {
          throw translate(err, changes[0]?.path ?? '/', 'sidecar', false);
        })
    : async (changes) => {
        for (const { path, change } of changes) await ops.update(path, change);
      };
  if (meta.absent) ops.absent = meta.absent.bind(meta);
  if (meta.forgetTrees) ops.forgetTrees = meta.forgetTrees.bind(meta);
  if (meta.transactions) ops.transactions = meta.transactions.bind(meta);
  const { removeFile } = meta;
  if (removeFile)
    ops.removeFile = (path: string) =>
      removeFile.call(meta, path).catch((err: unknown) => {
        throw translate(err, path, 'sidecar', false);
      });
  return ops;
}

function occupied(entry: MetaEntry | undefined): Partial<MetaEntry> {
  if (!entry?.vacated) return entry ?? {};
  const { vacated: _, copyCommit: _copy, ...kept } = entry;
  return kept;
}

interface DirectoryStamp {
  ms: number;
  order: number;
  ino?: number | undefined;
}

let lastOrder = 0;

function directoryStamp(ms = Date.now()): DirectoryStamp {
  lastOrder = Math.max(lastOrder + 1, ms * 1000);
  return { ms, order: lastOrder };
}

function directoryOrder(entry: MetaEntry | undefined, field: 'mtimeAt' | 'ctimeAt'): number {
  const recorded = entry?.[field];
  const legacy = (entry?.timesAt ?? -1) * 1000;
  if (entry?.ctimeAt !== undefined && legacy <= entry.ctimeAt) return recorded ?? -1;
  return Math.max(recorded ?? -1, legacy);
}

function dirCtime(entry: MetaEntry | undefined, stamp: DirectoryStamp) {
  return directoryOrder(entry, 'ctimeAt') >= stamp.order
    ? {}
    : {
        ctimeMs: stamp.ms,
        timesAt: stamp.ms,
        ctimeAt: stamp.order,
        mtimeAt: directoryOrder(entry, 'mtimeAt'),
      };
}

function directoryTime(
  path: string,
  entry: MetaEntry | undefined,
  stamp: DirectoryStamp
): MetaEntry | undefined {
  if (directoryOrder(entry, 'mtimeAt') >= stamp.order) return entry;
  return {
    ...entry,
    path,
    mtimeMs: stamp.ms,
    mtimeFor: 0,
    ...dirCtime(entry, stamp),
    mtimeAt: stamp.order,
  };
}

function statTimes(
  meta: MetaEntry | undefined,
  touched: DirectoryStamp | number | undefined,
  modified?: number
) {
  const base = modified ?? 0;
  const saved = meta?.mtimeFor === base ? (meta.mtimeMs ?? base) : base;
  const pending = typeof touched === 'number' ? touched : touched?.ms;
  const order = typeof touched === 'object' ? touched.order : undefined;
  const mtime =
    order !== undefined && directoryOrder(meta, 'mtimeAt') >= order ? saved : (pending ?? saved);
  const changed =
    order !== undefined && directoryOrder(meta, 'ctimeAt') >= order ? undefined : pending;
  const ctime = changed ?? meta?.ctimeMs ?? mtime;
  return {
    mtime: new Date(mtime),
    atime: new Date(meta?.atimeMs ?? mtime),
    ctime: new Date(modified === undefined ? ctime : Math.max(ctime, modified)),
  };
}

function vacatedAt(
  path: string,
  copyCommit?: MetaEntry['copyCommit']
): MetaEntry & { ino: number } {
  return {
    path,
    ino: inodeOf(`${path}\0${crypto.randomUUID()}`),
    vacated: true,
    ...(copyCommit && { copyCommit }),
  };
}

function missing(err: unknown): boolean {
  const code = (err as { code?: unknown })?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function split(path: string): string[] {
  return path.split('/').filter(Boolean);
}

function parentOf(path: string): string {
  return path.slice(0, path.lastIndexOf('/')) || '/';
}

function baseOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function prefixes(path: string): string[] {
  const parts = split(path);
  return parts.map((_, i) => `/${parts.slice(0, i + 1).join('/')}`);
}

function within(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

interface Positioned {
  write(at: number, bytes: Uint8Array): unknown;
  truncate(size: number): unknown;
}

interface SyncAccess {
  write(bytes: Uint8Array, options: { at: number }): number;
  truncate(size: number): void;
  flush(): void;
  close(): void;
  getSize?(): number;
}

const unstored = () =>
  Object.assign(new Error('the file system kept fewer bytes than were written'), {
    code: 'ENOSPC',
  });

const CHECKED_BYTES = 16 * 1024 * 1024;

class Extent {
  floor = 0;
  exact: number | undefined;

  wrote(end: number): void {
    this.floor = Math.max(this.floor, end);
    if (this.exact !== undefined) this.exact = Math.max(this.exact, end);
  }

  cut(size: number): void {
    this.exact = size;
    this.floor = Math.min(this.floor, size);
  }

  big(): boolean {
    return Math.max(this.floor, this.exact ?? 0) >= CHECKED_BYTES;
  }

  check(size: number): void {
    if (size < this.floor || (this.exact !== undefined && size < this.exact)) throw unstored();
  }
}

type SyncCapable = FileSystemFileHandle & {
  createSyncAccessHandle?(options?: { mode?: string }): Promise<SyncAccess>;
};

const LOCKED = new Set(['NotReadableError', 'NoModificationAllowedError', 'InvalidStateError']);

const SYNC_BACKOFF_MS = [5, 10, 20, 40, 80];

async function unlocked<T>(name: string, op: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await op();
    } catch (err) {
      if (!LOCKED.has((err as { name?: unknown })?.name as string)) throw err;
      const delay = SYNC_BACKOFF_MS[attempt];
      if (delay === undefined) throw fsError('EBUSY', name);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

async function openSync(handle: FileSystemFileHandle): Promise<SyncAccess | undefined> {
  const sync = (handle as SyncCapable).createSyncAccessHandle;
  if (!sync) return undefined;
  for (let attempt = 0; ; attempt++) {
    try {
      return await sync.call(handle, { mode: 'readwrite-unsafe' });
    } catch (err) {
      const delay = SYNC_BACKOFF_MS[attempt];
      if (!LOCKED.has((err as { name?: unknown })?.name as string)) throw err;
      if (delay === undefined) return undefined;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

function writeAll(access: SyncAccess, at: number, bytes: Uint8Array): void {
  for (let done = 0; done < bytes.length; ) {
    const n = access.write(bytes.subarray(done), { at: at + done });
    if (!(n > 0))
      throw Object.assign(new Error('the file system took no more bytes'), { code: 'ENOSPC' });
    done += n;
  }
}

async function positioned(handle: FileSystemFileHandle, op: (io: Positioned) => unknown) {
  const extent = new Extent();
  const access = await openSync(handle);
  if (access) {
    try {
      op({
        write: (at, bytes) => {
          writeAll(access, at, bytes);
          extent.wrote(at + bytes.length);
        },
        truncate: (n) => {
          access.truncate(n);
          extent.cut(n);
        },
      });
      access.flush();
      if (access.getSize) extent.check(access.getSize());
    } finally {
      access.close();
    }
    return;
  }
  const writable = await handle.createWritable({ keepExistingData: true });
  try {
    await op({
      write: async (at, bytes) => {
        await writable.write({
          type: 'write',
          position: at,
          data: bytes as Uint8Array<ArrayBuffer>,
        });
        extent.wrote(at + bytes.length);
      },
      truncate: async (n) => {
        await writable.truncate(n);
        extent.cut(n);
      },
    });
  } catch (err) {
    await writable.abort();
    throw err;
  }
  await writable.close();
  if (extent.big()) extent.check((await handle.getFile()).size);
}

export interface WriteSession {
  write(at: number, bytes: Uint8Array): Promise<void>;
  truncate(size: number): Promise<void>;
  close(): Promise<void>;
}

export function syncAccessHandles(scope: object = globalThis): boolean {
  const handle = (scope as { FileSystemFileHandle?: { prototype: object } }).FileSystemFileHandle;
  return handle !== undefined && 'createSyncAccessHandle' in handle.prototype;
}

function isHandle(child: Handle | MetaEntry): child is Handle {
  return 'kind' in child;
}

export const FILE_TIMES_MS = 100;

export class OpfsFs implements KernelFs {
  private readonly root: FileSystemDirectoryHandle;
  readonly privateRename: PrivateRename | undefined;
  private readonly createGate = new PathGate();
  private insidePrivateOp = false;
  private privateRedirect?: (from: string, to: string) => Promise<void>;
  private privateSession?: PrivatePaths;
  private readonly meta: MetaStore;
  private readonly dirs = new PathMap<FileSystemDirectoryHandle>();
  private readonly files = new PathMap<FileSystemFileHandle>();
  private readonly absent = new PathMap<{ at: number; op: number }>();
  private lookups = 0;
  private changes = 0;
  private replacing: Promise<void> = Promise.resolve();
  private replacements = 0;
  private readonly glances = new WeakMap<
    FileSystemFileHandle,
    { at: number; op: number; file: File; changes: number }
  >();
  private readonly found = new WeakMap<FileSystemFileHandle, number>();
  private readonly checked = new WeakMap<FileSystemDirectoryHandle, number>();

  private readonly channel: BroadcastChannel | undefined;
  private readonly remote: RemoteWatch | undefined;
  private readonly ranged: boolean;
  private owners = false;
  private rejectLinks = false;
  private readonly mounts: { mounted?: (path: string) => boolean } = {};
  private readonly locks: LockManagerLike | undefined;
  private readonly lockPrefix: string;
  private readonly appendPrefix: string;
  readonly rootName: string | undefined;
  private readonly renamePrefix: string;

  constructor(
    root: FileSystemDirectoryHandle,
    meta: MetaStore = new MemoryMeta(),
    channel?: string,
    options: { ranged?: boolean; locks?: LockManagerLike | null } = {}
  ) {
    this.root = root;
    this.privateRename = channel === undefined ? new PrivateRename() : undefined;
    this.meta = sidecar(meta);
    this.ranged = options.ranged === true;
    this.locks = options.locks === undefined ? lockManager() : (options.locks ?? undefined);
    this.lockPrefix = `slicc-excl:${channel ?? ''}:`;
    this.appendPrefix = `slicc-append:${escapeRoot(channel ?? '')}:`;
    this.rootName = channel;
    this.renamePrefix = `${RENAME_LOCK}${escapeRoot(channel ?? '')}:`;
    this.channel = channel === undefined ? undefined : new BroadcastChannel(channel);
    this.remote =
      channel === undefined
        ? undefined
        : new RemoteWatch(`${channel}:watch`, { locks: this.locks ?? null });
    if (this.remote) {
      this.remote.quiet = () => {
        const pending = [...this.inFlight];
        return this.quiet()
          .then(() => Promise.all(pending))
          .then(() => this.settle?.());
      };
      this.remote.gone = () => {
        void this.discoverRolls()
          .then(() => this.orphans())
          .catch(nothing);
        for (const move of [...this.peerMoves.values()]) void this.peerMoved(move);
      };
      this.remote.renaming = (rename) => this.heardRename(rename);
      this.remote.renamed = (lock) => {
        const move = this.peerMoves.get(lock);
        if (!move) return;
        move.done = true;
        void this.peerMoved(move);
      };
    }
    if (this.channel) {
      const remote = this.remote;
      (meta as { listen?: (l: (c: Partial<RemoteChange>) => void) => void }).listen?.((c) => {
        for (const path of [...(c.paths ?? []), ...(c.trees ?? [])]) this.forget(path);
        const moved = movedOf(c.moved);
        if (moved) {
          this.moveDirectoryTimes(moved.from, moved.to, moved.order);
          this.saveDirectoryTimes();
        }
        remote?.emit({
          paths: c.paths ?? [],
          trees: c.trees ?? [],
          content: true,
          ...(moved ? { moved } : {}),
        });
      });
      remote?.listen((c) => {
        for (const path of [...c.paths, ...c.trees]) this.forget(path);
      });
      this.channel.onmessage = ({ data }) => {
        const removed = removedDirectory(data?.removed);
        if (removed) {
          const path = removed.directoryPath!;
          this.forget(path);
          if (Number.isSafeInteger(data.order))
            this.moveDirectoryTimes(path, undefined, data.order);
          const descendants = Array.isArray(data.descendants)
            ? data.descendants
                .map(removedDirectory)
                .filter((st: FsStat | undefined) => st?.directoryPath?.startsWith(path + '/'))
            : [];
          remote?.emit({
            paths: [],
            trees: [path],
            removed,
            descendants,
            ...(typeof data.parentId === 'string' && { parentId: data.parentId }),
          });
          return;
        }
        const { paths, trees, outside } = noticeOf(data);
        for (const path of [...paths, ...trees]) this.forget(normalizePath(path));
        if (!outside) remote?.emit({ paths, trees });
        else
          void this.noticed(paths.map(normalizePath), Date.now()).finally(() =>
            remote?.emit({ paths, trees, outside: true })
          );
      };
      (this.channel as BroadcastChannel & { unref?: () => void }).unref?.();
    }
  }

  private changed(...paths: string[]): void {
    for (const path of paths) this.forget(path);
    this.channel?.postMessage(paths);
  }

  async fileId(path: string): Promise<string> {
    for (let tries = 0; tries < FILE_ID_TRIES; tries++) {
      const fid = await this.assignId(path);
      if (fid !== undefined) return fid;
    }
    throw fsError('EAGAIN', `${path}: moved while its file id was assigned`);
  }

  bindId(path: string): Promise<string | undefined> {
    return this.assignId(path);
  }

  private async assignId(path: string): Promise<string | undefined> {
    const found = await this.locate(path, true);
    const [entry] = await (this.meta.fresh ?? this.meta.get).call(this.meta, [found.path]);
    if (entry?.fid !== undefined) return entry.fid;
    const fid = crypto.randomUUID();
    let moved = false;
    await this.meta.update(found.path, (now) => {
      const vacatedSince = now?.vacated && (!entry?.vacated || now.ino !== entry.ino);
      if (vacatedSince || (entry !== undefined && now === undefined)) {
        moved = true;
        return now;
      }
      return { ...occupied(now), path: found.path, fid: now?.fid ?? fid };
    });
    if (moved) return undefined;
    this.idWrites++;
    const there = await this.locate(path, true).then(
      (at) => at.path === found.path,
      () => false
    );
    if (there) return (await this.meta.get([found.path]))[0]?.fid ?? fid;
    const gone = await this.locate(found.path, true).then(
      () => false,
      (err: unknown) => missing(err)
    );
    if (gone) {
      await this.meta.update(found.path, (now) => {
        if (now?.fid !== fid || now.vacated) return now;
        const { fid: _, ...rest } = now;
        return rest;
      });
    }
    return undefined;
  }

  private heldUnder: (dir: string) => readonly string[] = () => [];

  heldBy(held: (dir: string) => readonly string[]): void {
    this.heldUnder = held;
  }

  directoryHolds(held: (dir: string) => string[]): void {
    if (this.remote) this.remote.directoriesUnder = held;
  }

  private async pinHeld(held: readonly string[]): Promise<void> {
    if (held.length === 0) return;
    const known = await this.meta.get(held);
    const bare = held.filter((_, i) => known[i]?.ino === undefined);
    for (const p of bare) {
      await this.meta.update(p, (entry) => ({
        ...occupied(entry),
        path: p,
        ino: entry?.ino ?? inodeOf(p),
      }));
    }
  }

  remoteChanges(listener: RemoteListener): () => void {
    return this.remote?.listen(listener) ?? (() => {});
  }

  announceHolds(
    add: ReadonlyArray<[string, string | undefined]>,
    drop: readonly string[],
    wait: boolean
  ): Promise<void> {
    return this.remote?.hold(add, drop, wait) ?? Promise.resolve();
  }

  peerHolds(listener: (paths: string[]) => void): void {
    const remote = this.remote;
    if (remote) remote.holdsChanged = () => listener(remote.peerHeldPaths());
  }

  holdCounts(): { mine: number; peers: number; sent: number; held: string[] } | undefined {
    const remote = this.remote;
    return remote && { ...remote.holdCounts(), held: remote.peerHeldPaths() };
  }

  peerKeeps(): PeerKeeps | undefined {
    const remote = this.remote;
    if (!remote) return undefined;
    return {
      shared: () => this.shared(),
      heldWithin: (path) => remote.heldWithin(path),
      ask: (to, body, cap) => remote.ask(to, body, cap),
    };
  }

  servePeerKeeps(instance: string, handlers: KeepHandlers): void {
    if (!this.remote) return;
    this.remote.instance = instance;
    this.remote.keeps = handlers;
  }

  rehold(from: string, to: string): void {
    this.remote?.rehold(from, to);
  }

  announceWatch(paths: readonly string[]): Promise<void> {
    return this.remote?.announce(paths) ?? Promise.resolve();
  }

  private committed(target: string): void {
    this.fileTimes.delete(target);
    if (this.remote?.watched() || this.remote?.crowded()) this.remote.wrote(target);
  }

  private counted: readonly string[] = [];

  private async stamp(path: string, cached = false): Promise<string> {
    const paths = [path, '/'];
    const [entry, root] =
      this.meta.fresh && !cached ? await this.meta.fresh(paths) : await this.meta.get(paths);
    return `${entry?.writes ?? 0}:${root?.epoch ?? 0}`;
  }

  private async epoch(): Promise<void> {
    await this.meta.update('/', (entry) => ({
      ...entry,
      path: '/',
      epoch: (entry?.epoch ?? 0) + 1,
    }));
  }

  private async entering(path: string, change: () => Promise<void>): Promise<void> {
    if (!isProtected(this.counted, path) && !holdsProtected(this.counted, path)) return change();
    await this.epoch();
    try {
      await change();
    } finally {
      await this.epoch();
    }
  }

  private async counting(target: string): Promise<void> {
    if (!isProtected(this.counted, target)) return;
    await this.meta.update(target, (entry) => ({
      ...entry,
      path: target,
      writes: (entry?.writes ?? 0) + 1,
    }));
  }

  private async recounting(handle: FileSystemFileHandle, target: string): Promise<void> {
    if (this.counted.length === 0) return;
    const where = await this.io(this.root.resolve(handle)).catch(() => null);
    await this.counting(where ? `/${where.join('/')}` : target);
  }

  resolvePath(base: string, path: string): string {
    return resolvePath(base, path);
  }

  trackOwners(): void {
    this.owners = true;
  }

  crossings(mounted: (path: string) => boolean): void {
    this.mounts.mounted = mounted;
  }

  private crossing(of: string, to: string): void {
    if (this.mounts.mounted?.(to)) throw redirected(of, to);
  }

  async hasOwner(path: string): Promise<boolean> {
    return ownOf((await this.meta.get([path]))[0]) !== undefined;
  }

  async ancestry(path: string): Promise<Perm[]> {
    const entries = await this.meta.get(chain(path));
    const out: Perm[] = [];
    for (const [i, entry] of entries.entries()) {
      const link = entry?.link !== undefined && !(await this.real(entry.path));
      out.push({
        ...(ownOf(entry) ?? (i === 0 ? ROOT_OWNER : inherit(entries.slice(0, i)))),
        ...(entry?.mode !== undefined ? { mode: entry.mode } : {}),
        ...(link ? { link: entry.link } : {}),
      });
    }
    return out;
  }

  private async handedTo(dir: string): Promise<Owner> {
    return inherit(await this.meta.get(chain(dir)));
  }

  private async ownerAt(path: string, entry: MetaEntry | undefined): Promise<Owner> {
    const own = ownOf(entry);
    if (own) return own;
    return path === '/' ? { ...ROOT_OWNER } : this.handedTo(parentOf(path));
  }

  private async owned(stat: FsStat, path: string, entry: MetaEntry | undefined): Promise<FsStat> {
    return this.owners ? { ...stat, ...(await this.ownerAt(path, entry)) } : stat;
  }

  private async newFields(
    path: string,
    owner: NewOwner | undefined,
    directory: boolean
  ): Promise<Partial<MetaEntry> | undefined> {
    if (!owner) return undefined;
    if (!this.owners) {
      if (directory) return undefined;
      const mode = owner.mode === undefined ? undefined : owner.mode & PERM_MASK;
      return mode !== undefined && mode !== (this.mode(path, directory, undefined) & PERM_MASK)
        ? { mode }
        : undefined;
    }
    const entries = await this.meta.get(chain(path));
    const self = entries.pop();
    const parent = entries.at(-1);
    const setgid = ((parent?.mode ?? 0) & S_ISGID) !== 0;
    const parentGid = (ownOf(parent) ?? inherit(entries.slice(0, -1))).gid;
    const want = { uid: owner.uid, gid: setgid ? parentGid : owner.gid };
    let mode = owner.mode === undefined ? undefined : owner.mode & PERM_MASK;
    if (directory && setgid) mode = (mode ?? 0o755) | S_ISGID;
    const fields: Partial<MetaEntry> = {};
    if (mode !== undefined && mode !== (this.mode(path, directory, undefined) & PERM_MASK)) {
      fields.mode = mode;
    }
    if (self) fields.heir = undefined;
    if (ownOf(self) || !sameOwner(want, inherit(entries))) Object.assign(fields, want);
    return Object.keys(fields).length > 0 ? fields : undefined;
  }

  private async stampNew(path: string, owner: NewOwner | undefined, directory: boolean) {
    const owned = await this.newFields(path, owner, directory);
    if (owner?.socket && owner.fifo) throw new Error('a new node is a socket or a FIFO, not both');
    const kind = directory
      ? undefined
      : owner?.socket
        ? 'socket'
        : owner?.fifo
          ? 'fifo'
          : undefined;
    const unique = kind === 'fifo' ? { ino: inodeOf(`${path}\0${crypto.randomUUID()}`) } : {};
    const fields = kind ? { ...owned, ...unique, [kind]: true as const } : owned;
    if (fields) await this.meta.update(path, (entry) => ({ ...occupied(entry), path, ...fields }));
  }

  private guarded: readonly string[] = [];

  protect(prefixes: readonly string[], versions = false): void {
    this.guarded = prefixes;
    this.counted = versions ? prefixes : [];
  }

  unguarded(): KernelFs {
    return view(this, { guarded: [] }) as unknown as KernelFs;
  }

  noLinks(): KernelFs {
    return view(this, { rejectLinks: true }) as unknown as KernelFs;
  }

  private refuse(path: string, holding = false): void {
    this.reserveWrite(path, holding);
    if (isProtected(this.guarded, path) || (holding && holdsProtected(this.guarded, path))) {
      throw fsError('EROFS', path);
    }
  }

  private unlocked = 0;
  private idle: Array<() => void> = [];

  private async alone<T>(op: () => Promise<T>): Promise<T> {
    this.unlocked++;
    try {
      return await op();
    } finally {
      this.unlocked--;
      if (this.unlocked === 0) for (const done of this.idle.splice(0)) done();
    }
  }

  private settle: (() => Promise<void>) | undefined;

  onPeer(settle: () => Promise<void>): void {
    this.settle = settle;
  }

  peers(): Peers | undefined {
    const remote = this.remote;
    if (!remote) return undefined;
    return {
      joined: () => remote.peered(),
      crowded: () => remote.crowded(),
      watch: (listener) => {
        remote.crowd = (crowded) => {
          this.fresh();
          listener(crowded);
        };
        listener(remote.crowded());
      },
      fresh: () => this.fresh(),
    };
  }

  private quiet(): Promise<void> {
    if (this.unlocked === 0) return Promise.resolve();
    return new Promise<void>((resolve) => this.idle.push(resolve));
  }

  private async locked<T>(
    physicalPath: string,
    op: () => Promise<T>,
    parent: FileSystemDirectoryHandle
  ): Promise<T> {
    const native = (
      parent as FileSystemDirectoryHandle & { directoryIdAt?(path: string): string | undefined }
    ).directoryIdAt;
    const id = canClaimChild(parent)
      ? native
        ? native.call(parent, '/')
        : await cleanupId(parent)
      : undefined;
    const key = this.lockPrefix + physicalPath;
    const childKey =
      id !== undefined ? this.lockPrefix + JSON.stringify([id, baseOf(physicalPath)]) : undefined;
    return this.createGate.run(childKey ?? key, async () => {
      const locks = this.locks;
      if (!locks) return op();
      if (
        this.remote &&
        !this.insideLocalReplay &&
        !(this.creationJoined ? this.shared() : await this.remote.peered())
      )
        return this.alone(op);
      let result!: T;
      const run = async () => {
        result = await op();
      };
      await locks.request(key, async () => {
        if (childKey) await locks.request(childKey, run);
        else await run();
      });
      return result;
    });
  }

  private async claimNew<K extends 'file' | 'directory'>(
    dir: FileSystemDirectoryHandle,
    name: string,
    kind: K,
    path: string
  ) {
    if (!canClaimChild(dir)) return undefined;
    const parts = await this.root.resolve(dir);
    if (!parts) throw fsError('ESTALE', path);
    const at = resolvePath('/' + parts.join('/'), name);
    const read = this.meta.fresh ?? this.meta.get;
    if ((await read.call(this.meta, [at]))[0]?.link !== undefined) throw this.taken(at, path);
    const child = await this.io(claimChild(dir, name, kind));
    if (!child) throw this.taken(path, path);
    return child;
  }

  private async claimedLocation(
    dir: FileSystemDirectoryHandle,
    name: string,
    child: Handle,
    path: string
  ) {
    const parts = await this.root.resolve(dir);
    if (!parts) throw fsError('ESTALE', path);
    const at = resolvePath('/' + parts.join('/'), name);
    if (at !== path) {
      const found =
        child.kind === 'file' ? await dir.getFileHandle(name) : await dir.getDirectoryHandle(name);
      if (found !== child) {
        const id = await cleanupId(child);
        if (id === undefined || (await cleanupId(found)) !== id) throw fsError('ESTALE', path);
      }
      this.forget(path);
    }
    return at;
  }

  async chown(path: string, change: OwnerChange): Promise<void> {
    if (!this.owners) return;
    if (change.kind === 'new') {
      const at = resolvePath((await this.locate(parentOf(path), true)).path, baseOf(path));
      this.refuse(at);
      const { uid = 0, gid = 0, mode } = change;
      return this.stampNew(at, { uid, gid, ...(mode !== undefined ? { mode } : {}) }, false);
    }
    const found = await this.locate(path, change.follow !== false);
    this.refuse(found.path);
    const [stored] = found.link ? [found.link] : await this.meta.get([found.path]);
    const current = await this.ownerAt(found.path, stored);
    const next = { uid: change.uid ?? current.uid, gid: change.gid ?? current.gid };
    const handing = found.handle?.kind === 'directory' && !sameOwner(next, current);
    const heir =
      change.kind === 'adopt'
        ? undefined
        : (stored?.heir ??
          (handing ? ([current.uid, current.gid] as [number, number]) : undefined));
    const ctimeMs = Date.now();
    const stamp = found.handle?.kind === 'directory' ? directoryStamp(ctimeMs) : undefined;
    await this.meta.update(found.path, (entry) => {
      const { heir: _, ...rest } = entry ?? found.link ?? { path: found.path };
      return {
        ...rest,
        path: found.path,
        ...next,
        ...(heir ? { heir } : {}),
        ...(change.mode !== undefined ? { mode: change.mode & PERM_MASK } : {}),
        ...(stamp ? dirCtime(entry, stamp) : { ctimeMs }),
      };
    });
  }

  private async movedOwner(source: Located): Promise<Owner | undefined> {
    if (!this.owners) return undefined;
    const [stored] = source.link ? [source.link] : await this.meta.get([source.path]);
    return ownOf(stored) ? undefined : this.ownerAt(source.path, stored);
  }

  private async walk(parts: string[], from: number, start: FileSystemDirectoryHandle) {
    let dir = start;
    for (let at = from; at < parts.length; at++) {
      this.calls++;
      dir = await dir.getDirectoryHandle(parts[at] as string);
      const path = `/${parts.slice(0, at + 1).join('/')}`;
      this.dirs.set(path, dir);
      this.checked.set(dir, performance.now());
      this.foundParent(path);
    }
    return dir;
  }

  private async dir(path: string): Promise<FileSystemDirectoryHandle> {
    const parts = split(path);
    let from = parts.length;
    let cached: FileSystemDirectoryHandle | undefined;
    for (; from > 0 && !cached; from--)
      cached = this.dirs.get(`/${parts.slice(0, from).join('/')}`);
    if (cached) from++;
    const at = `/${parts.slice(0, from).join('/')}`;
    if (cached && !(await this.current(at, cached))) {
      this.forget(at);
      cached = undefined;
      from = 0;
    }
    try {
      return await this.walk(parts, from, cached ?? this.root);
    } catch (err) {
      throw translate(err, path);
    }
  }

  private async current(path: string, dir: FileSystemDirectoryHandle): Promise<boolean> {
    if (dir === this.root) return path === '/';
    if (performance.now() - (this.checked.get(dir) ?? -CHECK_MS) < CHECK_MS) return true;
    this.calls++;
    const where = await this.root.resolve(dir).catch(() => null);
    if (where === null || `/${where.join('/')}` !== path) return false;
    this.checked.set(dir, performance.now());
    return true;
  }

  private exact = 0;
  private calls = 0;
  private others = 0;

  opfsCalls(): number {
    return this.calls;
  }

  private idWrites = 0;

  fileIdWrites(): number {
    return this.idWrites;
  }

  opfsOps(): number {
    return this.calls + this.others;
  }

  metaTransactions(): MetaTransactions | undefined {
    return this.meta.transactions?.();
  }

  private io<T>(request: Promise<T>): Promise<T> {
    this.others++;
    return request;
  }

  private fresh(): void {
    this.changes++;
    this.absent.clear();
  }

  private async exactly<T>(op: () => Promise<T>): Promise<T> {
    this.exact++;
    try {
      return await op();
    } finally {
      this.exact--;
    }
  }

  refresh(trees: readonly string[]): void {
    for (const tree of trees) this.forget(normalizePath(tree));
  }

  private forget(path: string): void {
    this.changes++;
    this.dirs.deleteTree(path);
    this.files.deleteTree(path);
    this.absent.deleteTree(path);
  }

  private missed(path: string): void {
    if (this.absent.size >= ABSENT_NAMES) this.absent.clear();
    this.absent.set(path, { at: performance.now(), op: this.lookups });
  }

  refreshParentMiss(parent: string): boolean {
    if (!this.absent.size) return false;
    const miss = chain(parent).find((path) => this.absent.has(path));
    if (miss === undefined) return false;
    this.foundParent(miss);
    return true;
  }

  private foundParent(path: string): void {
    if (!this.absent.has(path)) return;
    this.absent.deleteTree(path);
    this.meta.forgetTrees?.([path]);
  }

  private remember(path: string, handle: Handle, looked = false): Handle {
    if (handle.kind !== 'file') {
      if (looked) {
        this.dirs.set(path, handle as FileSystemDirectoryHandle);
        this.checked.set(handle as FileSystemDirectoryHandle, performance.now());
        this.foundParent(path);
      }
      return handle;
    }
    if (looked) {
      this.found.set(handle as FileSystemFileHandle, performance.now());
      this.glances.delete(handle as FileSystemFileHandle);
    }
    this.files.delete(path);
    if (this.files.size >= FILE_HANDLES)
      this.files.delete(this.files.keys().next().value as string);
    this.files.set(path, handle as FileSystemFileHandle);
    return handle;
  }

  private async inDir<T>(path: string, op: (dir: FileSystemDirectoryHandle) => Promise<T>) {
    const dir = await this.dir(path);
    try {
      return await op(dir);
    } catch (err) {
      if ((err as { name?: unknown })?.name !== 'NotFoundError' || (await this.current(path, dir)))
        throw err;
      this.forget(path);
      return op(await this.dir(path));
    }
  }

  private async child(
    parent: FileSystemDirectoryHandle,
    name: string,
    kind: 'file' | 'directory'
  ): Promise<Handle> {
    this.calls++;
    return kind === 'file' ? parent.getFileHandle(name) : parent.getDirectoryHandle(name);
  }

  private async parent(path: string): Promise<[string, string]> {
    const parts = split(path);
    const name = parts.pop();
    if (name === undefined) throw fsError('EBUSY', path);
    return [`/${parts.join('/')}`, name];
  }

  private recent(seen: { at: number; op: number }, lookups: number): boolean {
    return this.lookups - seen.op < lookups && performance.now() - seen.at < GLANCE_CAP_MS;
  }

  private async handle(path: string): Promise<Handle> {
    if (this.sourceReservation(path, false, true)) throw fsError('ENOENT', path);
    this.lookups++;
    if (split(path).length === 0) return this.root;
    const cached = this.files.get(path);
    const fresh = cached && performance.now() - (this.found.get(cached) ?? -CHECK_MS) < CHECK_MS;
    if (cached && !fresh) this.files.delete(path);
    if (cached && fresh) {
      if (this.glanced(cached)) return this.remember(path, cached);
      try {
        await this.glance(cached);
        return this.remember(path, cached);
      } catch (err) {
        if (!STALE.has((err as { name?: string })?.name as string))
          throw translate(err, path, 'read');
        this.files.delete(path);
        this.glances.delete(cached);
      }
    }
    const kept = this.dirs.get(path);
    if (kept && (await this.current(path, kept))) return kept;
    const gone = this.absent.get(path);
    if (gone !== undefined && this.exact === 0 && this.recent(gone, ABSENT_LOOKUPS)) {
      throw translate({ name: 'NotFoundError' }, path);
    }
    const seen = this.changes;
    const [dir, name] = await this.parent(path);
    const known = kept !== undefined;
    return this.inDir(dir, async (parent): Promise<Handle> => {
      const [first, second] = known
        ? (['directory', 'file'] as const)
        : (['file', 'directory'] as const);
      try {
        return this.remember(path, await this.child(parent, name, first), true);
      } catch (err) {
        if ((err as { name?: unknown })?.name !== 'TypeMismatchError') throw err;
      }
      return this.remember(path, await this.child(parent, name, second), true);
    }).catch((err) => {
      const error = translate(err, path) as Error & { code?: string };
      if (error.code === 'ENOENT' && seen === this.changes) this.missed(path);
      throw error;
    });
  }

  private real(path: string): Promise<boolean> {
    return this.handle(path).then(
      () => true,
      () => false
    );
  }

  private async linkAlong(path: string): Promise<MetaEntry | undefined> {
    for (const entry of await this.meta.get(prefixes(path))) {
      if (entry?.link === undefined) continue;
      if (entry.path !== path && (await this.real(entry.path))) continue;
      if (await this.real(parentOf(entry.path))) return entry;
    }
    return undefined;
  }

  private locate(path: string, follow: boolean): Promise<Located> {
    return this.unreplaced(() => this.located(path, follow));
  }

  private async unreplaced<T>(op: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      const seen = this.replacements;
      try {
        return await op();
      } catch (err) {
        if (attempt >= REPLACED_ATTEMPTS || !missing(err)) throw err;
        await this.replacing;
        if (this.replacements === seen) throw err;
      }
    }
  }

  private async located(path: string, follow: boolean): Promise<Located> {
    let current = path;
    for (let hops = 0; hops <= MAX_LINKS; hops++) {
      try {
        return { path: current, handle: await this.handle(current) };
      } catch (err) {
        if (!missing(err)) throw err;
        const link = await this.linkAlong(current);
        if (!link) throw err;
        if (link.path === current && !follow) return { path: current, link };
        if (this.rejectLinks) throw fsError('ELOOP', path);
        const stored = link.link as string;
        if (overPath(stored)) throw fsError('ENAMETOOLONG', link.path);
        const previous = current;
        const target = stored + current.slice(link.path.length);
        if (target.split('/').includes('..') || longParent(stored) !== undefined) {
          const resolved = await this.physical(parentOf(link.path), target, hops + 1, path);
          current = resolved.path;
          hops = resolved.hops - 1;
        } else {
          current = resolvePath(parentOf(link.path), target);
        }
        this.crossing(path, current);
        await this.privateRedirect?.(previous, current);
      }
    }
    throw fsError('ELOOP', path);
  }

  private async walkLink(at: string): Promise<string | undefined> {
    const st = await this.lstat(at);
    if (!st.isSymbolicLink && !st.isDirectory) throw fsError('ENOTDIR', at);
    return st.isSymbolicLink ? this.readlink(at) : undefined;
  }

  private async physical(
    base: string,
    path: string,
    used: number,
    of: string
  ): Promise<{ path: string; hops: number }> {
    let done: string[] = [];
    let todo = (path.startsWith('/') ? path : `${base}/${path}`)
      .split('/')
      .filter((p) => p !== '' && p !== '.');
    let hops = used;
    while (todo.length > 0) {
      const part = todo.shift() as string;
      if (overName(part)) throw fsError('ENAMETOOLONG', path);
      if (part === '..') done.pop();
      else if (!todo.includes('..') && !todo.some(overName)) done.push(part);
      else {
        const at = `/${[...done, part].join('/')}`;
        this.crossing(of, [at, ...todo].join('/'));
        const link = await this.walkLink(at);
        if (link === undefined) done.push(part);
        else if (this.rejectLinks || ++hops > MAX_LINKS) throw fsError('ELOOP', of);
        else {
          if (link.startsWith('/')) done = [];
          todo = [...link.split('/').filter((p) => p !== '' && p !== '.'), ...todo];
        }
      }
    }
    return { path: `/${done.join('/')}`, hops };
  }

  private mode(path: string, directory: boolean, meta: MetaEntry | undefined): number {
    const fallback = directory || EXECUTABLE.test(path) ? 0o755 : 0o644;
    const type = directory ? S_IFDIR : meta?.socket ? S_IFSOCK : meta?.fifo ? S_IFIFO : S_IFREG;
    return type | (meta?.mode ?? fallback);
  }

  private readonly id = crypto.randomUUID();
  private readonly dirTimes = new Map<string, DirectoryStamp>();
  private readonly dirDirty = new Set<string>();
  private readonly fileTimes = new Map<string, number>();

  private written(target: string): void {
    this.committed(target);
    if (!this.ranged) return;
    this.fileTimes.set(target, Date.now());
    this.scheduleFileTimes();
  }

  private async noticed(paths: readonly string[], at: number): Promise<void> {
    for (const path of new Set(paths)) {
      const st = await this.lstat(path).catch(() => undefined);
      if (!st?.isFile || st.mtime.getTime() >= at) continue;
      this.fileTimes.set(path, Math.max(at, this.fileTimes.get(path) ?? 0));
    }
    this.scheduleFileTimes();
  }

  private scheduleFileTimes(): void {
    if (this.flushing.file || this.fileTimes.size === 0) return;
    this.flushing.file = setTimeout(() => {
      void this.flushFileTimes()
        .catch(() => undefined)
        .finally(() => {
          this.flushing.file = undefined;
          this.scheduleFileTimes();
        });
    }, FILE_TIMES_MS);
    (this.flushing.file as { unref?: () => void }).unref?.();
  }

  private async flushFileTimes(): Promise<void> {
    const pending = [...this.fileTimes];
    const stamps: number[] = [];
    for (const [path] of pending) stamps.push(await this.modified(path).catch(() => 0));
    await this.batched(
      pending.map(([path, ms], i) => ({
        path,
        change: (entry: MetaEntry | undefined) =>
          this.fileTimes.get(path) !== ms || this.explicitWins(entry, ms)
            ? entry
            : { ...entry, path, mtimeMs: ms, mtimeFor: stamps[i] as number, ctimeMs: ms },
      }))
    );
    for (const [path, ms] of pending)
      if (this.fileTimes.get(path) === ms) this.fileTimes.delete(path);
  }

  private batched(changes: MetaUpdate[]): Promise<void> {
    return (this.meta.updateMany as NonNullable<MetaStore['updateMany']>)(changes);
  }

  private timesOf(path: string): DirectoryStamp | number | undefined {
    return this.dirTimes.get(path) ?? this.fileTimes.get(path);
  }

  private explicitWins(entry: MetaEntry | undefined, ms: number): boolean {
    if (entry?.timesAt === undefined || entry.ctimeAt !== undefined || entry.timesBy === this.id)
      return false;
    return entry.timesAt >= ms;
  }

  private moveDirectoryTimes(from: string, to?: string, order = Infinity): void {
    if (!this.dirTimes.size) return;
    if (to !== undefined) {
      for (const [path, stamp] of this.dirTimes) {
        if (within(path, to) && stamp.order < order) this.dropDirTime(path);
      }
    }
    for (const [path, stamp] of this.dirTimes) {
      if (!within(path, from) || stamp.order > order) continue;
      this.dropDirTime(path);
      if (to !== undefined) this.queueDirTime(to + path.slice(from.length), stamp);
    }
  }

  private movePending(from: string, to?: string): void {
    this.moveDirectoryTimes(from, to);
    if (to !== undefined) {
      for (const path of [...this.fileTimes.keys()]) {
        if (within(path, to)) this.fileTimes.delete(path);
      }
    }
    for (const [path, ms] of [...this.fileTimes]) {
      if (!within(path, from)) continue;
      this.fileTimes.delete(path);
      if (to !== undefined) this.fileTimes.set(to + path.slice(from.length), ms);
    }
  }

  private readonly flushing: {
    dir?: Promise<void> | undefined;
    file?: ReturnType<typeof setTimeout> | undefined;
  } = {};

  private dropDirTime(path: string): void {
    this.dirTimes.delete(path);
    this.dirDirty.delete(path);
  }

  private queueDirTime(path: string, stamp: DirectoryStamp): void {
    if ((this.dirTimes.get(path)?.order ?? -1) >= stamp.order) return;
    this.dirTimes.set(path, stamp);
    this.dirDirty.add(path);
  }

  private notifyDirectories(dirs: readonly string[]): void {
    this.changes++;
    if (this.shared()) this.channel?.postMessage(dirs);
    for (const dir of dirs) this.absent.deleteTree(dir);
  }

  private touch(stamp: DirectoryStamp, ...dirs: string[]): void {
    this.notifyDirectories(dirs);
    for (const dir of dirs) this.queueDirTime(dir, stamp);
    this.saveDirectoryTimes();
  }

  private touchCreated(stamp: DirectoryStamp, parent: string, path: string, ino?: number): void {
    this.notifyDirectories([parent, path]);
    this.queueDirTime(parent, stamp);
    this.queueDirTime(path, ino === undefined ? stamp : { ...stamp, ino });
    this.saveDirectoryTimes();
  }

  private saveDirectoryTimes(): void {
    if (!this.dirDirty.size) return;
    this.flushing.dir ??= Promise.resolve()
      .then(() => this.flushDirTimes())
      .catch(() => undefined)
      .finally(() => {
        this.flushing.dir = undefined;
        this.saveDirectoryTimes();
      });
  }

  private async flushDirTimes(): Promise<void> {
    while (this.dirDirty.size > 0) {
      const pending: Array<[string, DirectoryStamp]> = [];
      const retired = new Set<string>();
      for (const path of this.dirDirty) {
        const stamp = this.dirTimes.get(path);
        if (stamp) pending.push([path, stamp]);
      }
      this.dirDirty.clear();
      await this.batched(
        pending.map(([path, stamp]) => ({
          path,
          ...(this.channel && {
            onVacatedAncestor: () => {
              retired.add(path);
            },
          }),
          change: (entry) => {
            if (this.dirTimes.get(path) !== stamp) return entry;
            if (!entry?.vacated) return directoryTime(path, entry, stamp);
            if (stamp.ino !== undefined && stamp.ino === entry.ino)
              return directoryTime(path, { ...occupied(entry), path }, stamp);
            retired.add(path);
            return entry;
          },
        }))
      );
      for (const [path, stamp] of pending)
        if (this.dirTimes.get(path) === stamp && !retired.has(path)) this.dirTimes.delete(path);
    }
  }

  private shared(): boolean {
    return this.remote?.crowded() === true;
  }

  private glanced(handle: FileSystemFileHandle): File | undefined {
    if (this.exact > 0) return undefined;
    const seen = this.glances.get(handle);
    const fresh = seen && seen.changes === this.changes && this.recent(seen, GLANCE_LOOKUPS);
    return fresh ? seen.file : undefined;
  }

  private async glance(handle: FileSystemFileHandle): Promise<File> {
    const at = performance.now();
    const op = this.lookups;
    const before = this.changes;
    this.calls++;
    const file = await handle.getFile();
    if (before === this.changes) this.glances.set(handle, { at, op, file, changes: before });
    else this.glances.delete(handle);
    return file;
  }

  private wrote(handle: FileSystemFileHandle): void {
    this.changes++;
    this.glances.delete(handle);
  }

  private async snapshot(handle: FileSystemFileHandle): Promise<File> {
    return this.glanced(handle) ?? this.glance(handle);
  }

  private async statOf(
    path: string,
    handle: Handle,
    meta: MetaEntry | undefined,
    touched: DirectoryStamp | number | undefined
  ): Promise<FsStat> {
    const directory = handle.kind === 'directory';
    const file = directory ? undefined : await this.snapshot(handle as FileSystemFileHandle);
    const socket = !directory && meta?.socket === true;
    const fifo = !directory && meta?.fifo === true;
    return {
      isFile: !directory && !socket && !fifo,
      isDirectory: directory,
      isSymbolicLink: false,
      ...(socket ? { isSocket: true } : {}),
      ...(fifo ? { isFifo: true } : {}),
      size: file?.size ?? 0,
      mode: this.mode(path, directory, meta),
      ...statTimes(meta, touched, file?.lastModified),
      ino: meta?.ino ?? inodeOf(path),
      ...(meta?.fid !== undefined ? { fid: meta.fid } : {}),
      ...(this.ranged && !directory ? { ranged: true } : {}),
    };
  }

  private linkStat(entry: MetaEntry): FsStat {
    const time = new Date(entry.mtimeMs ?? 0);
    return {
      isFile: false,
      isDirectory: false,
      isSymbolicLink: true,
      size: new TextEncoder().encode(entry.link).length,
      mode: S_IFLNK | 0o777,
      mtime: time,
      atime: entry.atimeMs === undefined ? time : new Date(entry.atimeMs),
      ctime: new Date(entry.ctimeMs ?? 0),
      ino: entry.ino ?? inodeOf(entry.path),
    };
  }

  private readonly directoryRefs = new WeakMap<
    object,
    { path: string; handle: FileSystemDirectoryHandle }
  >();
  private readonly refForDirectory = new WeakMap<FileSystemDirectoryHandle, object>();

  private async describe(found: Located): Promise<FsStat> {
    const st = this.markStat(found.path, await this.described(found));
    if (found.handle?.kind === 'directory') {
      const ref = this.refForDirectory.get(found.handle);
      if (ref && this.directoryRefs.get(ref)?.path === found.path) st[directoryRef] = ref;
      else {
        const token = {};
        this.directoryRefs.set(token, { path: found.path, handle: found.handle });
        this.refForDirectory.set(found.handle, token);
        st[directoryRef] = token;
      }
    }
    return st;
  }

  private markStat(path: string, stat: FsStat): FsStat {
    if (stat.isDirectory) stat.directoryPath = path;
    return isProtected(this.guarded, path) ? { ...stat, readonly: true } : stat;
  }

  private async described(found: Located): Promise<FsStat> {
    if (found.link) return this.owned(this.linkStat(found.link), found.path, found.link);
    const touched = this.timesOf(found.path);
    if (!this.owners) {
      const [meta] = await this.meta.get([found.path]);
      return this.statOf(found.path, found.handle as Handle, meta, touched);
    }
    const entries = await this.meta.get(chain(found.path));
    const meta = entries.pop();
    const stat = await this.statOf(found.path, found.handle as Handle, meta, touched);
    return { ...stat, ...(ownOf(meta) ?? inherit(entries)) };
  }

  stat(path: string): Promise<FsStat> {
    return this.unreplaced(() =>
      swapped(async () => this.describe(await this.located(path, true)))
    );
  }

  lstat(path: string): Promise<FsStat> {
    return this.unreplaced(() =>
      swapped(async () => this.describe(await this.located(path, false)))
    );
  }

  async exists(path: string): Promise<boolean> {
    return this.locate(path, true).then(
      () => true,
      (err: unknown) => {
        if (missing(err)) return false;
        throw err;
      }
    );
  }

  private async retrying<T>(path: string, op: () => Promise<T>, locks: boolean): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await op();
      } catch (err) {
        const name = (err as { name?: unknown })?.name;
        const again = name === 'NotReadableError' || (locks && LOCKED.has(name as string));
        if (!again || attempt >= READ_ATTEMPTS)
          throw translate(err, path, locks ? 'write' : 'read');
        await new Promise((resolve) => setTimeout(resolve, attempt * 10));
      }
    }
  }

  private reading<T>(path: string, op: (handle: FileSystemFileHandle) => Promise<T>): Promise<T> {
    return this.unreplaced(async () => {
      for (let attempt = 1; ; attempt++) {
        const found = await this.locate(path, true);
        const handle = found.handle as Handle;
        if (handle.kind === 'directory') throw fsError('EISDIR', path);
        try {
          return await this.retrying(path, () => op(handle), false);
        } catch (err) {
          if ((err as { code?: unknown }).code !== 'ENOENT' || attempt >= READ_ATTEMPTS) throw err;
          this.files.delete(found.path);
        }
      }
    });
  }

  private async existing(path: string, writing = false): Promise<FileSystemFileHandle> {
    const found = await this.locate(path, true);
    if (writing) this.refuse(found.path);
    const handle = found.handle as Handle;
    if (handle.kind === 'directory') throw fsError('EISDIR', path);
    return handle;
  }

  private async refuseNode(path: string, empty: boolean): Promise<void> {
    if (!empty) return;
    const [entry] = await this.meta.get([(await this.locate(path, true)).path]);
    if (entry?.fifo || entry?.socket) throw fsError('ENXIO', path);
  }

  async readFileBuffer(path: string): Promise<Uint8Array> {
    const bytes = await this.reading(
      path,
      async (handle) => new Uint8Array(await (await this.io(handle.getFile())).arrayBuffer())
    );
    await this.refuseNode(path, bytes.length === 0);
    return bytes;
  }

  async readVersioned(
    path: string,
    cached = false
  ): Promise<{ bytes: Uint8Array; version: string }> {
    return this.reading(path, async (handle) => {
      const stamp = await this.stamp(path, cached);
      const file = await this.io(handle.getFile());
      const bytes = new Uint8Array(await file.arrayBuffer());
      await this.refuseNode(path, bytes.length === 0);
      return { bytes, version: `${file.lastModified}:${file.size}:${stamp}` };
    });
  }

  async version(path: string, cached = false): Promise<string> {
    return this.reading(path, async (handle) => {
      const stamp = await this.stamp(path, cached);
      const file = await this.io(handle.getFile());
      return `${file.lastModified}:${file.size}:${stamp}`;
    });
  }

  async pread(path: string, offset: number, length: number): Promise<Uint8Array> {
    return this.reading(path, async (handle) => {
      const seen = this.glanced(handle);
      if (seen && length > 0 && offset + length <= seen.size) {
        const bytes = await this.io(seen.slice(offset, offset + length).arrayBuffer()).then(
          (buffer) => new Uint8Array(buffer),
          () => undefined
        );
        if (bytes?.length === length) return bytes;
        this.glances.delete(handle);
      }
      const file = await this.io(handle.getFile());
      await this.refuseNode(path, file.size === 0);
      return new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
    });
  }

  async pwrite(
    path: string,
    offset: number,
    bytes: Uint8Array,
    _transfer?: boolean,
    options?: PwriteOptions
  ): Promise<void> {
    const at = normalizePath(path);
    const movedAway = this.renamesInFlight() ? await this.writeWaits(at) : false;
    const ended = this.writeStarted(at);
    const write = async () => {
      const [kept, target, existed] = await this.keptFor(path);
      if (kept) {
        try {
          await this.writeAt(kept, target, path, offset, bytes);
          return;
        } catch (err) {
          if ((err as { code?: string }).code !== 'ENOENT') throw err;
          this.files.delete(target);
        }
      }
      const [handle] = await this.fileFor(
        path,
        !existed && !movedAway && options?.create !== false
      );
      await this.writeAt(handle, target, path, offset, bytes);
    };
    try {
      await (this.remote?.peerHeld(at).length ? this.ending(path, write) : write());
    } finally {
      ended();
    }
  }

  private async keptFor(
    path: string
  ): Promise<[FileSystemFileHandle | undefined, string, boolean]> {
    const at = normalizePath(path);
    const cached = this.files.get(at);
    const fresh = cached && performance.now() - (this.found.get(cached) ?? -CHECK_MS) < CHECK_MS;
    const [target, existed] = fresh ? [at, true] : await this.writeTarget(path);
    if (!existed) return [undefined, target, false];
    this.refuse(target);
    const [entry] = await this.meta.get([target]);
    if (entry?.fifo || entry?.socket) throw fsError('ENXIO', path);
    const kept = fresh ? cached : this.files.get(target);
    const usable = kept && performance.now() - (this.found.get(kept) ?? -CHECK_MS) < CHECK_MS;
    return [usable ? kept : undefined, target, true];
  }

  private async writeAt(
    handle: FileSystemFileHandle,
    target: string,
    path: string,
    offset: number,
    bytes: Uint8Array
  ): Promise<void> {
    await this.counting(target);
    this.wrote(handle);
    try {
      await this.retrying(
        path,
        () => this.io(positioned(handle, (io) => io.write(offset, bytes))),
        true
      );
    } finally {
      this.wrote(handle);
      await this.recounting(handle, target);
    }
    this.written(target);
  }

  private readonly fileWrites = new Map<string, number>();
  private readonly movingFiles = new Map<string, Promise<void>>();
  private writesIdle: PromiseWithResolvers<void> | undefined;

  private writeBlocked(at: string): { done: Promise<void>; away: boolean } | undefined {
    const file = this.movingFiles.get(at);
    if (file !== undefined) return { done: file, away: true };
    for (const m of this.renamingDirs) {
      if (within(at, m.from)) return { done: m.done, away: true };
      if (within(at, m.to)) return { done: m.done, away: false };
    }
    return undefined;
  }

  private renamesInFlight(): boolean {
    return this.movingFiles.size > 0 || this.renamingDirs.size > 0;
  }

  private async writeWaits(at: string): Promise<boolean> {
    let away = false;
    for (let busy = this.writeBlocked(at); busy !== undefined; busy = this.writeBlocked(at)) {
      away ||= busy.away;
      await busy.done;
    }
    return away;
  }

  private readonly inFlight = new Set<Promise<void>>();

  private writeStarted(at: string): () => void {
    this.fileWrites.set(at, (this.fileWrites.get(at) ?? 0) + 1);
    const { promise, resolve } = Promise.withResolvers<void>();
    this.inFlight.add(promise);
    return () => {
      this.inFlight.delete(promise);
      resolve();
      this.writeEnded(at);
    };
  }

  private writeEnded(at: string): void {
    const left = (this.fileWrites.get(at) ?? 1) - 1;
    if (left > 0) this.fileWrites.set(at, left);
    else this.fileWrites.delete(at);
    const idle = this.writesIdle;
    if (idle === undefined) return;
    this.writesIdle = undefined;
    idle.resolve();
  }

  private async writesDrained(tree: string): Promise<void> {
    while ([...this.fileWrites.keys()].some((at) => within(at, tree))) {
      this.writesIdle ??= Promise.withResolvers<void>();
      await this.writesIdle.promise;
    }
  }

  private async movingFile<T>(path: string, op: () => Promise<T>): Promise<T> {
    const { promise, resolve } = Promise.withResolvers<void>();
    while (this.movingFiles.has(path)) await this.movingFiles.get(path);
    this.movingFiles.set(path, promise);
    try {
      await this.writesDrained(path);
      return await op();
    } finally {
      this.movingFiles.delete(path);
      resolve();
    }
  }

  async truncate(path: string, size: number): Promise<void> {
    const at = normalizePath(path);
    if (this.renamesInFlight()) await this.writeWaits(at);
    const ended = this.writeStarted(at);
    try {
      await this.ending(path, () => this.truncated(path, size));
    } finally {
      ended();
    }
  }

  async append(path: string, bytes: Uint8Array, options?: PwriteOptions): Promise<number> {
    const crowded = this.locks !== undefined && this.remote !== undefined && this.shared();
    if (!crowded && options?.alone !== true) {
      throw fsError('ENOTSUP', `${path}: appended by position while no other tab shares the root`);
    }
    const at = normalizePath(path);
    if (this.renamesInFlight()) await this.writeWaits(at);
    const ended = this.writeStarted(at);
    try {
      const found = await this.locate(path, true);
      if (found.handle?.kind !== 'file') throw fsError(found.handle ? 'EISDIR' : 'ENOENT', path);
      this.refuse(found.path);
      const [entry] = await this.meta.get([found.path]);
      if (entry?.fifo || entry?.socket) throw fsError('ENXIO', path);
      const handle = found.handle as FileSystemFileHandle;
      return await this.ending(found.path, async () => {
        const end = (await this.io(handle.getFile())).size;
        await this.writeAt(handle, found.path, path, end, bytes);
        return end + bytes.length;
      });
    } finally {
      ended();
    }
  }

  private async ending<T>(path: string, op: () => Promise<T>): Promise<T> {
    if (!this.locks || !this.remote || !this.shared()) return op();
    const physical = (await this.locate(path, true)).path;
    let result!: T;
    await this.locks.request(`${this.appendPrefix}${physical}`, async () => {
      result = await op();
    });
    return result;
  }

  private async truncated(path: string, size: number): Promise<void> {
    const handle = await this.existing(path, true);
    await this.refuseNode(path, (await this.io(handle.getFile())).size === 0);
    const resolve = this.ranged || this.remote?.watched();
    const target = resolve || this.counted.length > 0 ? (await this.locate(path, true)).path : path;
    await this.counting(target);
    this.wrote(handle);
    try {
      await this.retrying(path, () => this.io(positioned(handle, (io) => io.truncate(size))), true);
    } finally {
      this.wrote(handle);
      await this.recounting(handle, target);
    }
    this.written(target);
  }

  async writeSession(path: string, truncate: boolean): Promise<WriteSession> {
    const [handle, , target] = await this.fileFor(path);
    this.privateSession?.bind(target);
    const writable = await this.retrying(
      path,
      () => this.io(handle.createWritable({ keepExistingData: !truncate })),
      true
    );
    return {
      write: (at, bytes) =>
        writable
          .write({ type: 'write', position: at, data: bytes as Uint8Array<ArrayBuffer> })
          .catch((err: unknown) => {
            throw translate(err, path, 'write', false);
          }),
      truncate: (size) =>
        writable.truncate(size).catch((err: unknown) => {
          throw translate(err, path, 'write', false);
        }),
      close: async () => {
        this.wrote(handle);
        await writable.close().catch((err: unknown) => {
          this.wrote(handle);
          throw translate(err, path, 'commit', false);
        });
        this.wrote(handle);
        this.committed(target);
      },
    };
  }

  async readFile(path: string): Promise<string> {
    return new TextDecoder().decode(await this.readFileBuffer(path));
  }

  private async writeTarget(path: string, create = false): Promise<[string, boolean]> {
    const [target, existed] = await this.locateWrite(path, create);
    this.refuse(target);
    return [target, existed];
  }

  private async locateWrite(path: string, create: boolean): Promise<[string, boolean]> {
    try {
      return [(await this.locate(path, true)).path, true];
    } catch (err) {
      if (!missing(err)) throw err;
    }
    const [entry, above] = await this.meta.get(create ? [path, parentOf(path)] : [path]);
    const wanted = entry?.link === undefined ? path : resolvePath(parentOf(path), entry.link);
    const parent = await this.exactly(() => this.locate(parentOf(wanted), true));
    const target = resolvePath(parent.path, baseOf(wanted));
    if (create) {
      this.refuse(target);
      if (target !== path) await this.prepareCreation(target);
      else if (entry?.ino === undefined) await this.childIdentity(target, above);
    }
    return [target, false];
  }

  private async fileFor(
    path: string,
    create = true
  ): Promise<[FileSystemFileHandle, boolean, string]> {
    const [target, existed] = await this.writeTarget(path, create);
    if (!existed && !create) throw fsError('ENOENT', path);
    if (existed) {
      const [entry] = await this.meta.get([target]);
      if (entry?.fifo || entry?.socket) throw fsError('ENXIO', path);
    }
    const [dir, name] = await this.parent(target);
    try {
      const handle = await this.inDir(dir, (parent) =>
        this.io(parent.getFileHandle(name, { create }))
      );
      if (!existed) this.touch(directoryStamp(), parentOf(target));
      return [handle, existed, target];
    } catch (err) {
      const code = (err as { name?: unknown })?.name === 'TypeMismatchError' ? 'EISDIR' : null;
      throw code ? fsError(code, path) : translate(err, path);
    }
  }

  async writeFile(path: string, content: Uint8Array | string, owner?: NewOwner): Promise<void> {
    const [file, existed, target] = await this.fileFor(path, owner?.existing !== true);
    if (!existed) await this.stampNew(target, owner, false);
    if (!existed && content.length === 0) return;
    let writable: FileSystemWritableFileStream | undefined;
    this.wrote(file);
    try {
      writable = await this.io(file.createWritable());
      await writable.write(content as FileSystemWriteChunkType);
      await writable.close();
      if (typeof content !== 'string' && content.length >= CHECKED_BYTES) {
        const extent = new Extent();
        extent.cut(content.length);
        extent.check((await file.getFile()).size);
      }
    } catch (err) {
      await writable?.abort().catch(() => undefined);
      throw translate(err, path, 'commit', false);
    } finally {
      this.wrote(file);
    }
    this.committed(target);
  }

  private async listing(path: string): Promise<[string, Array<[string, Handle | MetaEntry]>]> {
    const found = await this.locate(path, true);
    const handle = found.handle as Handle;
    if (handle.kind !== 'directory') throw fsError('ENOTDIR', path);
    const children = new Map<string, Handle | MetaEntry>();
    this.others++;
    for await (const child of handle.values()) children.set(child.name, child);
    if (this.absent.size > 0) {
      const base = found.path === '/' ? '' : found.path;
      for (const name of children.keys()) this.absent.delete(`${base}/${name}`);
    }
    for (const link of await this.meta.links(found.path)) {
      const name = baseOf(link.path);
      if (!children.has(name)) children.set(name, link);
    }
    for (const [intent, source] of this.pendingSources) {
      if (
        !this.ownReservation(intent) &&
        !this.rollTargets.has(intent) &&
        !this.stalled.get(intent)?.readable &&
        parentOf(source) === found.path
      )
        children.delete(baseOf(source));
    }
    for (const backup of this.hiddenBackups) {
      if (parentOf(backup) === found.path) children.delete(baseOf(backup));
    }
    return [found.path, [...children].sort(([a], [b]) => (a < b ? -1 : 1))];
  }

  async readdir(path: string): Promise<string[]> {
    return (await this.listing(path))[1].map(([name]) => name);
  }

  async readdirStat(path: string): Promise<Array<[string, FsStat | null]>> {
    const [dir, children] = await this.listing(path);
    const base = dir === '/' ? '' : dir;
    const touched = children.map(([name]) => this.timesOf(`${base}/${name}`));
    const metas = await this.meta.get(children.map(([name]) => `${base}/${name}`));
    const handed = this.owners ? await this.handedTo(dir) : undefined;
    const owned = (stat: FsStat, entry: MetaEntry | undefined): FsStat =>
      handed ? { ...stat, ...(ownOf(entry) ?? handed) } : stat;
    return Promise.all(
      children.map(async ([name, child], i): Promise<[string, FsStat | null]> => {
        if (!isHandle(child)) return [name, owned(this.linkStat(child), child)];
        const stat = await this.statOf(`${base}/${name}`, child, metas[i], touched[i]).catch(
          () => null
        );
        return [name, stat && owned(stat, metas[i])];
      })
    );
  }

  private async prepareCreation(path: string, exclusive = false): Promise<number | undefined> {
    const read = exclusive || this.shared() ? (this.meta.fresh ?? this.meta.get) : this.meta.get;
    const [self, parent] = await read.call(this.meta, [path, parentOf(path)]);
    if (self?.link !== undefined) throw fsError('EEXIST', path);
    if (self?.replayOwner || (exclusive && self && !self.vacated)) await this.meta.remove([path]);
    else if (self?.ino !== undefined) return self.ino;
    return this.childIdentity(path, parent);
  }

  private async childIdentity(
    path: string,
    parent: MetaEntry | undefined
  ): Promise<number | undefined> {
    if (parent?.ino === undefined || parent.ino === inodeOf(parent.path)) return undefined;
    let ino: number | undefined;
    await this.meta.update(path, (entry) => {
      const stamped = entry?.ino !== undefined ? entry : { ...entry, ...vacatedAt(path) };
      ino = stamped.ino;
      return stamped;
    });
    return ino;
  }

  private async prepareClaimed(
    dir: FileSystemDirectoryHandle,
    name: string,
    path: string,
    claimed: Handle
  ) {
    const at = await this.claimedLocation(dir, name, claimed, path);
    try {
      return { at, ino: await this.prepareCreation(at, true) };
    } catch (err) {
      if ((err as { code?: string }).code === 'EEXIST') {
        const rollback = (
          dir as FileSystemDirectoryHandle & {
            discardEmptyClaim?(name: string, claim: Handle): Promise<void>;
          }
        ).discardEmptyClaim;
        try {
          await rollback?.call(dir, name, claimed);
        } catch {}
        this.forget(at);
      }
      throw err;
    }
  }

  private async createDirectory(
    dir: FileSystemDirectoryHandle,
    name: string,
    path: string,
    owner: NewOwner | undefined,
    exclusive = false
  ) {
    const claimed = exclusive ? await this.claimNew(dir, name, 'directory', path) : undefined;
    const prepared = claimed
      ? await this.prepareClaimed(dir, name, path, claimed)
      : { at: path, ino: await this.prepareCreation(path, exclusive) };
    path = prepared.at;
    const { ino } = prepared;
    const handle = claimed ?? (await this.io(dir.getDirectoryHandle(name, { create: true })));
    if (!exclusive) this.remember(path, handle, true);
    const stamp = directoryStamp();
    const fields = await this.newFields(path, owner, true);
    if (ino !== undefined && fields) {
      const parent = parentOf(path);
      await this.batched([
        { path: parent, change: (entry) => directoryTime(parent, entry, stamp) },
        {
          path,
          change: (entry) =>
            entry?.ino === ino
              ? directoryTime(path, { ...occupied(entry), path, ...fields }, stamp)
              : entry,
        },
      ]);
      this.notifyDirectories([parent, path]);
    } else {
      if (fields)
        await this.meta.update(path, (entry) => ({ ...occupied(entry), path, ...fields }));
      this.touchCreated(stamp, parentOf(path), path, ino);
    }
  }

  async mkdir(path: string, options: MkdirOptions = {}): Promise<void> {
    if (!options.recursive || options.parent) return this.mkdirExcl(path, options);
    let found: Located | undefined;
    try {
      found = await this.exactly(() => this.locate(path, true));
    } catch (err) {
      if (!missing(err)) throw err;
    }
    if (found) {
      const directory = found.handle?.kind === 'directory';
      if (directory) return;
      throw fsError('ENOTDIR', path);
    }
    const { owner } = options;
    const mode = owner?.parents;
    const above = owner && {
      uid: owner.uid,
      gid: owner.gid,
      ...(mode !== undefined ? { mode, parents: mode } : {}),
    };
    await this.mkdir(parentOf(path), { recursive: true, ...(above ? { owner: above } : {}) });
    const parent = await this.locate(parentOf(path), true);
    if (parent.handle?.kind !== 'directory') throw fsError('ENOTDIR', path);
    const made = resolvePath(parent.path, baseOf(path));
    this.forget(made);
    this.refuse(made);
    await this.createDirectory(parent.handle, baseOf(path), made, owner);
  }

  private async mkdirExcl(path: string, { owner, parent: ref }: MkdirOptions): Promise<void> {
    if (normalizePath(path) === '/') throw fsError('EEXIST', path);
    const at = parentOf(path);
    const parent = ref
      ? this.directoryRefs.get(ref)
      : await this.exactly(() => this.locate(at, true));
    if (!parent || (ref && parent.path !== at)) throw fsError('ESTALE', path);
    if (parent.handle?.kind !== 'directory') throw fsError('ENOTDIR', path);
    const dir = parent.handle;
    const name = baseOf(path);
    const physical = resolvePath(parent.path, name);
    await this.locked(
      physical,
      async () => {
        if (ref) {
          const where = await this.io(this.root.resolve(dir)).catch(() => null);
          if (!where || `/${where.join('/')}` !== parent.path) throw fsError('ESTALE', path);
        }
        if (await this.handleExists(dir, name)) throw this.taken(physical, path);
        this.forget(physical);
        this.refuse(physical);
        await this.createDirectory(dir, name, physical, owner, true);
      },
      dir
    );
  }

  async createExclusive(path: string, owner?: NewOwner): Promise<void> {
    if (normalizePath(path) === '/') throw fsError('EEXIST', path);
    const parent = await this.exactly(() => this.locate(parentOf(path), true));
    if (parent.handle?.kind !== 'directory') throw fsError('ENOTDIR', path);
    const dir = parent.handle;
    const name = baseOf(path);
    const physical = resolvePath(parent.path, name);
    await this.locked(
      physical,
      async () => {
        if (await this.handleExists(dir, name)) throw this.taken(physical, path);
        this.forget(physical);
        this.refuse(physical);
        const claimed = await this.claimNew(dir, name, 'file', physical);
        const { at: made, ino } = claimed
          ? await this.prepareClaimed(dir, name, physical, claimed)
          : { at: physical, ino: await this.prepareCreation(physical, true) };
        const handle = claimed ?? (await this.io(dir.getFileHandle(name, { create: true })));
        const stamp = directoryStamp();
        void this.remember(made, handle, true);
        await this.stampNew(made, owner, false);
        this.touchCreated(stamp, parentOf(made), made, ino);
      },
      dir
    );
  }

  private taken(physical: string, path: string): Error {
    this.forget(physical);
    return fsError('EEXIST', path);
  }

  private async handleExists(dir: FileSystemDirectoryHandle, name: string): Promise<boolean> {
    this.calls++;
    try {
      await dir.getDirectoryHandle(name);
      return true;
    } catch (err) {
      if ((err as { name?: unknown })?.name === 'TypeMismatchError') return true;
      if ((err as { name?: unknown })?.name === 'NotFoundError') return false;
      throw err;
    }
  }

  private async removalStats(found: Located, recursive: boolean): Promise<FsStat[]> {
    if (!this.channel || found.handle?.kind !== 'directory') return [];
    const paths = recursive ? await this.remote!.heldDirectories(found.path) : [];
    if (!paths.length) return [await this.describe(found)];
    const held = await Promise.all(
      paths
        .filter((p) => p.startsWith(found.path + '/') && normalizePath(p) === p)
        .map(async (path) => {
          const handle = await this.exactly(() => this.handle(path)).catch((err: unknown) => {
            if (!missing(err)) throw err;
          });
          return handle?.kind === 'directory' ? { path, handle } : undefined;
        })
    );
    const dirs = [
      { path: found.path, handle: found.handle },
      ...held.filter((d) => d !== undefined),
    ];
    const names = [...new Set(dirs.flatMap(({ path }) => (this.owners ? chain(path) : [path])))];
    const values = await (this.meta.fresh ?? this.meta.get).call(this.meta, names);
    const entries = new Map(names.map((p, i) => [p, values[i]]));
    return Promise.all(
      dirs.map(async ({ path, handle }) => {
        const meta = entries.get(path);
        const stat = await this.statOf(path, handle, meta, this.timesOf(path));
        if (this.owners) {
          Object.assign(
            stat,
            ownOf(meta) ??
              inherit(
                chain(path)
                  .slice(0, -1)
                  .map((p) => entries.get(p))
              )
          );
        }
        return this.markStat(path, stat);
      })
    );
  }

  private async removalParentId(path: string): Promise<string | undefined> {
    const parent = await PLAIN.lstat.call(this, parentOf(path));
    return parent.isDirectory ? `${parent.dev ?? 0}:${parent.ino}` : undefined;
  }

  private async removePhysical(path: string, recursive: boolean): Promise<void> {
    const [dir, name] = await this.parent(path);
    await this.inDir(dir, async (parent) => {
      const remove = () => unlocked(name, () => this.io(parent.removeEntry(name, { recursive })));
      if (!recursive && path === '/' + UNLINKED_DIR && this.usesPathMarks()) {
        if (
          !(await whenLast(
            this.locks as unknown as SharedLocks,
            this.scratchDirectoryLock(),
            remove
          ))
        )
          throw fsError('EBUSY', path);
      } else await remove();
    }).catch((err: unknown) => {
      throw translate(err, path);
    });
  }

  async rm(
    path: string,
    options: { recursive?: boolean; force?: boolean; file?: boolean } = {}
  ): Promise<void> {
    let found: Located;
    try {
      found = await this.locate(path, false);
    } catch (err) {
      const error = translate(err, path) as Error & { code: string };
      if (options.force && error.code === 'ENOENT') return;
      throw error;
    }
    if (options.file && found.handle?.kind === 'directory') throw fsError('EISDIR', path);
    this.refuse(found.path, true);
    const [removed, ...descendants] = await this.removalStats(found, options.recursive === true);
    const parentId = removed && (await this.removalParentId(found.path));
    let stamp: DirectoryStamp | undefined;
    if (found.handle) {
      try {
        await this.removePhysical(found.path, options.recursive === true);
      } catch (err) {
        if (options.force && (err as { code?: string }).code === 'ENOENT') return;
        throw err;
      }
      stamp = directoryStamp();
      const file = found.handle.kind === 'file';
      if (!file || this.remote?.watched()) this.changed(found.path);
      else this.forget(found.path);
      this.movePending(found.path);
      if (file && this.meta.absent?.(found.path)) {
        this.touch(stamp, parentOf(found.path));
        return;
      }
      if (file && this.meta.removeFile) {
        await this.meta.removeFile(found.path);
        this.touch(stamp, parentOf(found.path));
        return;
      }
    }
    await this.meta.remove(
      [found.path],
      found.handle?.kind === 'directory' ? vacatedAt(found.path) : undefined
    );
    const changed = stamp ?? directoryStamp();
    if (removed)
      this.channel?.postMessage({ removed, descendants, parentId, order: changed.order });
    this.touch(changed, parentOf(found.path));
  }

  links(): boolean {
    return false;
  }

  linkEntryStat(path: string, follow: boolean): Promise<FsStat> {
    return this.exactly(() => (follow ? this.stat(path) : this.lstat(path)));
  }

  async link(from: string, to: string, follow?: boolean): Promise<void> {
    await (follow ? this.stat(from) : this.lstat(from));
    if (!(await this.exactly(() => this.stat(parentOf(to)))).isDirectory)
      throw fsError('ENOTDIR', to);
    const taken = await this.exactly(() => this.lstat(to)).then(
      () => true,
      (err) => {
        if (missing(err)) return false;
        throw err;
      }
    );
    if (taken) throw fsError('EEXIST', to);
    throw fsError('EPERM', `${from}: this file system has no hard links`);
  }

  async mayMatchDirectory(paths: readonly string[], matches: DirectoryMatch): Promise<boolean> {
    if (paths.some((p) => matches(p, `0:${inodeOf(p)}`))) return true;
    if (this.amongPeers()) await this.lookForRenames();
    const read = this.shared() ? this.meta.fresh : this.meta.get;
    if (!read || this.peerMoves.size || this.renamesInFlight()) return true;
    const before = this.changes;
    const names = [...new Set(paths.flatMap(chain))];
    const entries = await read.call(this.meta, names).catch(() => undefined);
    return (
      !entries ||
      before !== this.changes ||
      this.peerMoves.size > 0 ||
      entries.some(
        (e) =>
          e?.link !== undefined ||
          (e?.ino !== undefined && paths.includes(e.path) && matches(e.path, `0:${e.ino}`))
      )
    );
  }

  async rename(from: string, to: string): Promise<void> {
    const call = this.renameCall;
    this.renameCall = undefined;
    const directory = from.endsWith('/') || to.endsWith('/');
    if (directory) {
      from = from.replace(/\/+$/, '') || '/';
      to = to.replace(/\/+$/, '') || '/';
    } else if (from === to) return;
    for (;;) {
      try {
        return await this.renameOnce(from, to, directory, call);
      } catch (err) {
        if (err !== RETRY) throw err;
      }
    }
  }

  private async renameOnce(
    from: string,
    to: string,
    directory: boolean,
    call?: Inflight
  ): Promise<void> {
    const source = await this.locate(from, false);
    this.refuse(source.path, true);
    this.forget(source.path);
    const parent = await this.exactly(() => this.locate(parentOf(to), true));
    if (parent.handle?.kind !== 'directory') throw fsError('ENOTDIR', to);
    const destination = resolvePath(parent.path, baseOf(to));
    this.refuse(destination, true);
    if (directory && source.handle?.kind !== 'directory') throw fsError('ENOTDIR', from);
    if (source.path === destination) return;
    const inside = this.usesPathMarks()
      ? view(this, {
          insideLocalReplay: true,
          rollGroup: source.handle?.kind === 'directory' ? crypto.randomUUID() : undefined,
        })
      : this;
    await this.entering(destination, () => inside.moveTo(source, parent, destination, to, call));
    this.privateRename?.moved(source.path, destination);
  }

  private async moveTo(
    source: Located,
    parent: Located,
    destination: string,
    to: string,
    call?: Inflight
  ) {
    const sourceStat = await this.describe(source);
    if (sourceStat.isDirectory && within(destination, source.path)) throw fsError('EINVAL', to);
    const target = await this.exactly(() => this.locate(destination, false)).catch((err) => {
      if (missing(err)) return null;
      throw err;
    });
    const targetStat = target && (await this.describe(target));
    await this.checkRenameTarget(sourceStat, targetStat, destination, to);
    if (sourceStat.isDirectory) await this.pinHeld(this.heldUnder(source.path));
    const now = Date.now();
    const stamp = sourceStat.isDirectory ? directoryStamp(now) : undefined;
    const moving = await this.movedOwner(source);
    const carry = (entry: MetaEntry | undefined): MetaEntry => ({
      ino: inodeOf(source.path),
      ...occupied(entry),
      ...moving,
      path: destination,
      ...(stamp ? dirCtime(entry, stamp) : { ctimeMs: now }),
    });
    const left = vacatedAt(source.path);
    if (source.link) {
      if (target?.handle) await this.rm(destination);
      await this.meta.move(source.path, destination, carry, left);
      this.touch(directoryStamp(), parentOf(source.path), parent.path);
      return;
    }
    const dir = parent.handle as FileSystemDirectoryHandle;
    const name = baseOf(destination);
    const swap = targetStat?.isDirectory === true;
    let lock: string | undefined;
    const hooks: { notify?: () => void; started?: () => Promise<void> } = {};
    const staging = swap ? `.${name}.${crypto.randomUUID()}` : name;
    const copying = needsCopy(source.handle as Handle, swap);
    const staged = resolvePath(parent.path, staging);
    if (this.usePrivateCopy(source.handle as Handle, copying))
      return this.privateCopy(source, parent, destination, target?.handle, moving);
    const place = async () => {
      this.forget(destination);
      const root = { ino: sourceStat.ino, ...moving };
      const owned = lock ? { lock } : {};
      hooks.notify?.();
      if (this.rollGroup && copying)
        return this.placeRollTree(
          source.handle as FileSystemDirectoryHandle,
          dir,
          { from: source.path, to: destination, root, ...owned, rollForward: this.rollGroup },
          !!target,
          hooks.started,
          carry,
          left
        );
      const [first, second] = copying
        ? await this.copyIntents(source, staged, destination, target?.handle, root, owned)
        : [];
      const copies = new Copies(
        this.meta,
        first,
        this.markableTarget(staged),
        first ? this.stableTarget(staged) : undefined
      );
      await hooks.started?.().catch(async (err: unknown) => {
        for (const intent of [first, second]) {
          if (intent) await this.meta.update(intent, () => undefined);
        }
        throw err;
      });
      const movesBefore = this.fileMoves;
      const moved = await this.replacingTarget(targetStat !== null, () =>
        this.place(source.handle as Handle, dir, staging, copies, copying)
      ).catch(async (err) => {
        if (first && err instanceof DirectoryPreparationError)
          throw await this.holdPreparedFailure(first, err, !copies.fileStarted, second);
        if (first) {
          if ((err as { code?: string }).code === 'EEXIST') {
            if (this.fileMoves === movesBefore) {
              if (second) await this.retireIntent(second);
              await this.retireIntent(first);
            }
          } else await this.rollBack(staged, source.path, [first, second]);
        }
        throw err;
      });
      const boundStage = await this.boundCopyStage(second, moved, copies, staged);
      const firstTarget = boundStage ? staged : destination;
      if (swap) await PLAIN.rm.call(this, destination);
      if (second)
        await this.intend(
          {
            from: staged,
            to: destination,
            root,
            ...(boundStage && { nativeSource: boundStage }),
            ...this.stableFormat(),
            ...owned,
          },
          second
        );
      left.copyCommit = await copies.manifest?.marker(firstTarget);
      await this.meta.move(source.path, firstTarget, carry, left);
      this.movePending(source.path, firstTarget);
      if (!moved && first)
        await this.releaseSource(first, source.path, firstTarget, left.ino, lock);
      else if (first) await this.retireIntent(first);
      if (second)
        await this.publishStage(second, dir, staged, destination, copies, boundStage, carry, lock);
      await this.restamp(destination, copies);
      this.changed(source.path, destination);
      this.touch(directoryStamp(), parentOf(source.path), parent.path);
    };
    if (!copying) return sourceStat.isDirectory ? place() : this.movingFile(source.path, place);
    if (this.remote && !this.locks) throw fsError('EBUSY', source.path);
    const { promise, resolve } = Promise.withResolvers<void>();
    const entry = { from: source.path, to: destination, done: promise };
    await this.sealPortableMove(entry, call);
    this.renamingDirs.add(entry);
    try {
      await this.writesDrained(source.path);
      const locks = this.locks;
      if (locks) {
        lock = `${this.renameLocks()}${crypto.randomUUID()}`;
        this.ownLocks.add(lock);
        call?.release();
        await this.admitted(locks, lock, source.path, destination, place, hooks);
      } else await place();
    } catch (err) {
      if (this.rollGroup) await this.deferUnfinishedRoll(this.rollGroup, err);
      throw err;
    } finally {
      if (lock) this.ownLocks.delete(lock);
      this.replayBarriers.delete(entry);
      this.renamingDirs.delete(entry);
      resolve();
    }
  }

  private async boundCopyStage(
    second: string | undefined,
    moved: boolean,
    copies: Copies,
    staged: string
  ) {
    if (!second || moved || !copies.preparedTarget) return undefined;
    const id = await copies.manifest!.directoryId('');
    if (!id || this.stableTargetId(staged) !== id) throw fsError('ESTALE', staged);
    return id;
  }

  private async publishStage(
    second: string,
    dir: FileSystemDirectoryHandle,
    staged: string,
    destination: string,
    copies: Copies,
    boundStage: string | undefined,
    carry: MetaMoveRoot,
    lock?: string
  ) {
    const hidden = await dir.getDirectoryHandle(baseOf(staged));
    if (boundStage && (await cleanupId(hidden)) !== boundStage) throw fsError('ESTALE', staged);
    copies.manifest = new RenameManifest(this.meta, second, this.markableTarget(destination));
    copies.preparedTarget = this.stableTarget(destination);
    const placed = await this.place(hidden, dir, baseOf(destination), copies, true).catch(
      async (err) => {
        if (err instanceof DirectoryPreparationError)
          throw await this.holdPreparedFailure(second, err, false);
        throw err;
      }
    );
    const mark = vacatedAt(staged, placed ? undefined : await copies.manifest.marker(destination));
    if (boundStage) {
      await this.meta.move(staged, destination, carry, mark);
      this.movePending(staged, destination);
    } else if (!placed) await this.meta.update(staged, () => mark);
    if (!placed) await this.releaseSource(second, staged, destination, mark.ino, lock);
    else await this.retireIntent(second);
  }

  private async copyIntents(
    source: Located,
    staged: string,
    to: string,
    target: Handle | undefined,
    root: RenameRoot,
    owned: { lock?: string }
  ) {
    const swap = staged !== to,
      handle = source.handle as Handle;
    const first = await this.intend({
      from: source.path,
      to: staged,
      root,
      ...this.stableFormat(),
      ...(swap && movable(handle) && { nativeSource: await cleanupId(handle) }),
      ...owned,
    });
    const second = swap
      ? await this.intend({
          from: staged,
          to,
          root,
          replace: true,
          replaceId: await cleanupId(target!),
          ...this.stableFormat(),
          ...owned,
        })
      : undefined;
    return [first, second] as const;
  }

  private async checkRenameTarget(
    source: FsStat,
    target: FsStat | null,
    destination: string,
    to: string
  ) {
    if (target?.isDirectory && !source.isDirectory) throw fsError('EISDIR', to);
    if (target && !target.isDirectory && source.isDirectory) throw fsError('ENOTDIR', to);
    if (target?.isDirectory && (await this.readdir(destination)).length)
      throw fsError('ENOTEMPTY', to);
  }

  private async placeRollTree(
    source: FileSystemDirectoryHandle,
    parent: FileSystemDirectoryHandle,
    plan: Omit<RenameRecord, 'at'> & { rollForward: string },
    original: boolean,
    started: (() => Promise<void>) | undefined,
    carry: MetaMoveRoot,
    left: MetaEntry & { ino: number }
  ) {
    const { from, to, lock, rollForward } = plan,
      name = baseOf(to),
      intent = await this.intend(plan),
      copies = new Copies(this.meta, intent, to);
    const log = copies.manifest!;
    copies.rollForward = true;
    let target: FileSystemDirectoryHandle;
    try {
      await started?.();
      if (
        (await this.root.resolve(source))?.join('/') !== from.slice(1) ||
        (await this.root.resolve(parent))?.join('/') !== parentOf(to).slice(1)
      )
        throw fsError('ESTALE', to);
      if ((await this.meta.under(to)).some((r) => r.path !== to)) throw fsError('ENOTEMPTY', to);
      if (original) {
        const current = await directoryAt(parent, name);
        if (!current) throw fsError('ESTALE', to);
        for await (const _ of current.keys()) throw fsError('ENOTEMPTY', to);
        target = current;
      } else target = await this.copyDirectory(parent, name);
      await log.bindRollRoot(to, original, rollForward);
    } catch (err) {
      await this.retireIntent(intent);
      throw err;
    }
    await log.record(await copiedEntry(source, ''));
    for await (const child of source.values())
      await this.copy(child, target, child.name, { copies }, '/' + child.name);
    await this.verifyReplayCopy(source, target, true);
    await this.checkReplaySidecar(to, undefined, log);
    await this.replayLocated(source, from, target, to);
    left.copyCommit = await log.marker(to);
    await this.meta.move(from, to, carry, left);
    this.movePending(from, to);
    await this.releaseSource(intent, from, to, left.ino, lock);
    await this.restamp(to, copies);
    this.changed(from, to);
    this.touch(directoryStamp(), parentOf(from), parentOf(to));
  }

  private async holdPreparedFailure(
    intent: string,
    err: DirectoryPreparationError,
    reversible: boolean,
    second?: string
  ) {
    const [entry] = await this.recoveryRead([intent]).catch(() => []);
    const r = entry?.rename;
    if (!entry || !r?.preparedDirectories)
      return err.code === 'ENOSPC' ? pendingPreparation(err, intent) : err;
    if (err.code === 'ENOSPC') {
      let aborted = false;
      try {
        aborted = reversible && !!(await this.meta.abortPreparation?.(intent, r.at, second));
        if (aborted) {
          await this.cleanAbortedPreparation(intent, r);
          return err;
        }
      } catch {}
      await this.deferReplay(entry, err);
      return pendingPreparation(err, r.from + ' -> ' + r.to, aborted);
    }
    if (err.code === 'EEXIST' && !(await this.meta.under(targetDirectoryRoot(intent))).length) {
      if (second) await this.retireIntent(second);
      await this.retireIntent(intent);
      return err;
    }
    await this.deferReplay(entry, err);
    return err;
  }

  private async cleanAbortedPreparation(intent: string, r: RenameRecord) {
    await discardPreparedDirectories(this.root, this.meta, intent, r.to, r.replaceId);
    await this.retireIntent(intent);
    this.forget(r.to);
  }

  private async deferUnfinishedRoll(group: string, err: unknown) {
    for (const [intent, roll] of this.rollTargets) {
      if (roll.group !== group) continue;
      const [entry] = await this.meta.under(intent);
      if (entry?.rename?.rollForward === group && entry.rename.sourceCleanup === undefined)
        await this.deferReplay(entry, err);
    }
  }

  private async admitted(
    locks: LockManagerLike,
    lock: string,
    from: string,
    to: string,
    place: () => Promise<void>,
    hooks: { notify?: () => void; started?: () => Promise<void> }
  ): Promise<void> {
    const remote = this.remote;
    const older = remote?.legacy() ?? [];
    if (older.length > 0) {
      this.ackBusy++;
      if (!this.warnedLegacy) {
        this.warnedLegacy = true;
        console.warn(
          `slicc-kernel: renaming ${from} to ${to} gave up (EBUSY): a tab running an older slicc-kernel shares this root and can't be waited for; reload it to rename directories (#1309)`
        );
      }
      throw fsError('EBUSY', from);
    }
    if (remote && !this.shared() && !(await remote.joinedAll(RENAME_ACK_MAX_MS))) {
      this.ackBusy++;
      console.warn(
        `slicc-kernel: renaming ${from} to ${to} gave up (EBUSY): a tab sharing the root did not finish joining in ${RENAME_ACK_MAX_MS} ms (#1140)`
      );
      throw fsError('EBUSY', from);
    }
    if (!remote || !this.shared()) {
      await locks.request(lock, place);
      return;
    }
    let clash: PeerMove | undefined;
    let run: Promise<unknown> | undefined;
    await locks.request(`${RENAME_ADMIT}${this.rootName ?? ''}`, async () => {
      if (await this.renamingElsewhere()) await this.learnRenames();
      clash = this.clashing(from, to);
      if (clash) return;
      const { promise, resolve } = Promise.withResolvers<void>();
      let told: Promise<string[]> | undefined;
      hooks.notify = () => {
        told = remote.renamingTree({ from, to, lock });
      };
      hooks.started = async () => {
        resolve();
        this.renameAcks++;
        const at = performance.now();
        const stuck = await (told as Promise<string[]>);
        this.ackMs.push(performance.now() - at);
        if (this.ackMs.length > ACK_SAMPLES) this.ackMs.shift();
        if (stuck.length === 0) return;
        this.ackBusy++;
        console.warn(
          `slicc-kernel: renaming ${from} to ${to} gave up (EBUSY): peer tab ${stuck.join(', ')} is alive but did not answer in ${RENAME_ACK_MAX_MS} ms (#1140)`
        );
        throw fsError('EBUSY', from);
      };
      run = locks.request(lock, async () => {
        await place();
        remote.renamedTree(lock);
      });
      await Promise.race([promise, run.then(nothing, nothing)]);
    });
    if (clash) {
      this.peerWaited++;
      await this.peerMoved(clash);
      throw RETRY;
    }
    await run;
  }

  private renameAcks = 0;
  private warnedLegacy = false;
  private ackBusy = 0;
  private readonly ackMs: number[] = [];
  private readonly ownLocks = new Set<string>();
  private heldReplayLock?: string;

  private ownsRename(lock: string): boolean {
    return this.heldReplayLock === lock || this.ownLocks.has(lock);
  }
  private readonly peerMoves = new Map<string, PeerMove>();
  private readonly peerWaits = new Map<string, Promise<void>>();
  private readonly inflight = new Set<Inflight>();
  private renameCall: Inflight | undefined;
  private looking: Promise<void> | undefined;
  private lookedAt = Number.NEGATIVE_INFINITY;

  private peerWaited = 0;
  private queries = 0;

  renameWaits(): NonNullable<ReturnType<NonNullable<KernelFs['renameWaits']>>> {
    return {
      acks: this.renameAcks,
      busy: this.ackBusy,
      waits: this.peerWaited,
      queries: this.queries,
      ackMs: this.ackMs,
    };
  }

  private notePeer(lock: string, tree: [string, string]): PeerMove {
    let known = this.peerMoves.get(lock);
    if (!known) {
      known = { lock, trees: [] };
      this.peerMoves.set(lock, known);
    }
    if (!known.trees.some(([a, b]) => a === tree[0] && b === tree[1])) known.trees.push(tree);
    return known;
  }

  private renameLocks(): string {
    return this.renamePrefix;
  }

  private renameHere(name: string | undefined): boolean {
    if (name === undefined) return false;
    return name.startsWith(this.renameLocks()) || LEGACY_RENAME_LOCK.test(name);
  }

  private async learnRenames(): Promise<void> {
    for (const { rename } of await this.meta.under(RENAMES)) {
      if (rename?.lock === undefined || this.ownsRename(rename.lock)) continue;
      this.notePeer(rename.lock, [rename.from, rename.to]);
    }
  }

  private async renamingElsewhere(): Promise<boolean> {
    const { held = [] } = await (this.locks as LockManagerLike).query();
    return held.some(({ name }) => this.renameHere(name) && !this.ownsRename(name as string));
  }

  private lookForRenames(): Promise<void> {
    const locks = this.locks;
    const age = performance.now() - this.lookedAt;
    if (!locks || age < SHARED_TTL_MS / 2) return Promise.resolve();
    this.looking ??= (async () => {
      for (;;) {
        const asked = performance.now();
        this.queries++;
        const { held = [] } = await locks.query();
        const unknown = () =>
          held.some(
            ({ name }) =>
              this.renameHere(name) &&
              !this.ownsRename(name as string) &&
              !this.peerMoves.has(name as string)
          );
        if (unknown()) await this.learnRenames();
        if (!unknown()) {
          this.lookedAt = asked;
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, INTENT_POLL_MS));
      }
    })().finally(() => {
      this.looking = undefined;
    });
    if (age >= SHARED_TTL_MS) return this.looking;
    this.looking.catch(nothing);
    return Promise.resolve();
  }

  private async heardRename({ from, to, lock }: PeerRename): Promise<void> {
    if (this.ownLocks.has(lock)) return;
    this.notePeer(lock, [from, to]);
    this.lookedAt = performance.now();
    await this.drainOverlaps(from, to);
    await this.pinHeld(this.remote?.directoriesUnder?.(from) ?? []);
  }

  private async sealPortableMove(entry: { from: string; to: string }, call?: Inflight) {
    if (!this.usesPathMarks()) return;
    call?.release();
    await this.sealLocalReplay(entry);
  }

  private async sealLocalReplay(barrier: { from: string; to: string }): Promise<void> {
    const { from, to } = barrier;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(fsError('EBUSY', from)), RENAME_ACK_MAX_MS);
    });
    try {
      while (this.aloneCalls || this.inflight.size) {
        const snapshot = [...this.inflight],
          running = new Set(snapshot);
        await Promise.race([this.drainOverlaps(from, to, snapshot), expired]);
        if (!this.aloneCalls && [...this.inflight].every((op) => running.has(op))) break;
      }
      for (const move of [...this.renamingDirs, ...this.replayBarriers]) {
        if ([move.from, move.to].some((at) => touches(at, [[from, to]], false, true)))
          throw fsError('EBUSY', from);
      }
      this.replayBarriers.add(barrier);
    } finally {
      clearTimeout(timer);
    }
  }

  private async drainOverlaps(
    from: string,
    to: string,
    running = [...this.inflight]
  ): Promise<void> {
    const trees: Array<[string, string]> = [[from, to]];
    const reached = await Promise.all(
      running.map(async (op) => {
        const near = (at: string) => touches(at, trees, true, op.removing === true);
        if (op.paths.some(near)) return true;
        for (const at of op.paths) {
          const forms = await this.resolvedForms(at);
          if (forms.some(near)) return true;
        }
        return false;
      })
    );
    const busy = running.filter((op, i) => reached[i] && this.inflight.has(op));
    if (this.aloneCalls > 0) {
      this.aloneDrain ??= Promise.withResolvers<void>();
      busy.push({ paths: [], waiting: this.aloneDrain, release: nothing });
    }
    await Promise.all(
      busy.map((op) => {
        op.waiting ??= Promise.withResolvers<void>();
        return op.waiting.promise;
      })
    );
  }

  private peerAt(at: string, listing: boolean, removing = false): PeerMove | undefined {
    for (const move of this.peerMoves.values()) {
      if (this.ownsRename(move.lock)) continue;
      if (touches(at, move.trees, listing, removing)) return move;
    }
    return undefined;
  }

  private clashing(from: string, to: string): PeerMove | undefined {
    for (const move of this.peerMoves.values()) {
      if (move.lock === this.heldReplayLock) continue;
      for (const tree of move.trees) {
        for (const mine of [from, to]) {
          if (tree.some((theirs) => within(mine, theirs) || within(theirs, mine))) return move;
        }
      }
    }
    return undefined;
  }

  private peerMoved(move: PeerMove): Promise<void> {
    const locks = this.locks as LockManagerLike;
    let wait = this.peerWaits.get(move.lock);
    if (wait !== undefined) return wait;
    wait = (async () => {
      if (!move.done)
        await locks.request(move.lock, async () => {
          if (move.done) return;
          const left = (await this.meta.under(RENAMES))
            .filter((entry) => entry.rename?.lock === move.lock)
            .sort(byIntent);
          const inside = view(this, { heldReplayLock: move.lock });
          for (const entry of left) await inside.finishRename(entry);
        });
      for (const entry of await this.meta.under(RENAMES)) {
        if (entry.rename?.lock !== move.lock) continue;
        this.observeRoll(entry.path, entry.rename);
        if (entry.rename.sourceCleanup !== undefined)
          this.syncSourceReservation(entry.path, entry.rename.from);
        else if (entry.rename.retry) this.holdReplay(entry.path, entry.rename, entry.rename.retry);
      }
      this.peerMoves.delete(move.lock);
      for (const [from, to] of move.trees) {
        this.forget(from);
        this.forget(to);
        this.meta.forgetTrees?.([from, to]);
      }
    })().finally(() => this.peerWaits.delete(move.lock));
    this.peerWaits.set(move.lock, wait);
    return wait;
  }

  private async peerSettled(at: string, listing: boolean, removing: boolean): Promise<string[]> {
    await this.lookForRenames();
    for (let reals: string[] | undefined; ; ) {
      const forms = [at, ...(reals ?? [])];
      const move = forms.map((form) => this.peerAt(form, listing, removing)).find(Boolean);
      if (move) {
        this.peerWaited++;
        await this.peerMoved(move);
        continue;
      }
      if (reals !== undefined || at === '/' || this.peerMoves.size === 0) return forms;
      reals = await this.resolvedForms(at);
      if (reals.length === 0) return forms;
    }
  }

  private readonly replayBarriers = new Set<{ from: string; to: string }>();
  private insideLocalReplay = false;

  private admitLocal(paths: readonly string[], listing: boolean, removing: boolean) {
    for (const { from, to } of this.replayBarriers) {
      if (paths.some((p) => touches(p, [[from, to]], listing, removing)))
        throw fsError('EBUSY', from);
    }
  }

  private aloneCalls = 0;
  private aloneDrain: { promise: Promise<void>; resolve: () => void } | undefined;

  async alonePlain(
    name: string,
    inner: (...args: unknown[]) => Promise<unknown>,
    args: unknown[]
  ): Promise<unknown> {
    if (
      ((this.replayBarriers.size || this.peerMoves.size) && !this.insideLocalReplay) ||
      (name === 'rename' && this.usesPathMarks())
    )
      return this.peerOp(name, args, inner);
    this.aloneCalls++;
    try {
      if (this.hasReservations()) await this.reservedOp(name, args);
      return await inner.apply(this, args);
    } finally {
      this.aloneCalls--;
      if (this.aloneCalls === 0 && this.aloneDrain) {
        this.aloneDrain.resolve();
        this.aloneDrain = undefined;
      }
    }
  }

  private async resolvedForms(at: string): Promise<string[]> {
    if (at === '/') return [];
    const parent = await PLAIN.realpath.call(this, parentOf(at), true).catch(() => parentOf(at));
    const named = resolvePath(parent, baseOf(at));
    const target = await PLAIN.realpath.call(this, at, true).catch(() => named);
    return [...new Set([named, target])].filter((form) => form !== at);
  }

  private creationJoined = false;

  async creationOp(
    name: string,
    args: unknown[],
    inner: (...args: unknown[]) => Promise<unknown>
  ): Promise<unknown> {
    if (this.privateRename) return this.privateOp(name, args, inner);
    let inside: OpfsFs = this;
    if (this.remote && this.locks && !this.creationJoined) {
      await this.remote.peered();
      inside = view(this, { creationJoined: true });
    }
    return inside.amongPeers()
      ? inside.peerOp(name, args, inner)
      : inside.alonePlain(name, inner, args);
  }

  amongPeers(): boolean {
    return this.remote !== undefined && this.locks !== undefined && this.shared();
  }

  async peerOp(
    name: string,
    args: unknown[],
    inner: (...args: unknown[]) => Promise<unknown>
  ): Promise<unknown> {
    if (name === 'append') await this.remote?.peered();
    const paths = (
      name === 'symlink' ? args.slice(1, 2) : PAIRED.has(name) ? args.slice(0, 2) : args.slice(0, 1)
    )
      .filter((path): path is string => typeof path === 'string')
      .map(normalizePath);
    const listing = LISTINGS.has(name);
    const removing = REMOVALS.has(name);
    const checked = [...paths];
    if (this.replayBarriers.size && !this.insideLocalReplay)
      this.admitLocal(paths, listing, removing);
    while (this.amongPeers() || this.peerMoves.size) {
      checked.length = 0;
      for (const at of paths) checked.push(...(await this.peerSettled(at, listing, removing)));
      if (!checked.some((at) => this.peerAt(at, listing, removing))) break;
    }
    if (this.replayBarriers.size && !this.insideLocalReplay) {
      for (const at of paths) checked.push(...(await this.resolvedForms(at)));
      this.admitLocal(checked, listing, removing);
    }
    const busy: Inflight = { paths: checked, removing, release: () => undefined };
    const done = () => {
      this.inflight.delete(busy);
      busy.waiting?.resolve();
    };
    busy.release = done;
    this.inflight.add(busy);
    if (this.hasReservations()) {
      try {
        await this.reservedOp(name, args);
      } catch (err) {
        done();
        throw err;
      }
    }
    if (name === 'rename') this.renameCall = busy;
    if (name !== 'writeSession') return await inner.apply(this, args).finally(done);
    const session = (await inner.apply(this, args).catch((err: unknown) => {
      done();
      throw err;
    })) as WriteSession;
    return { ...session, close: () => session.close().finally(done) };
  }

  async privateOp(
    name: string,
    args: unknown[],
    inner: (...args: unknown[]) => Promise<unknown>
  ): Promise<unknown> {
    const gate = this.privateRename;
    if (!gate || this.insidePrivateOp) return inner.apply(this, args);
    const paths = (
      name === 'symlink' ? args.slice(1, 2) : args.slice(0, PAIRED.has(name) ? 2 : 1)
    ) as string[];
    const op = new PrivatePaths(paths, LISTINGS.has(name), REMOVALS.has(name));
    const inside = view(this, {
      insidePrivateOp: true,
      privateSession: name === 'writeSession' ? op : undefined,
      privateRedirect: (from: string, to: string) => gate.redirect(op, from, to),
    });
    await gate.enter(op);
    const leave = () => gate.leave(op);
    let sessionOwnsAdmission = false;
    let native = false;
    try {
      if (this.hasReservations()) await this.reservedOp(name, args);
      if (name === 'writeSession') {
        const session = (await inner.apply(inside, args)) as WriteSession;
        sessionOwnsAdmission = true;
        let closed: Promise<void> | undefined;
        return { ...session, close: () => (closed ??= session.close().finally(leave)) };
      }
      if (name !== 'rename') return await inner.apply(inside, args);
      try {
        return await inner.apply(inside, args);
      } catch (err) {
        native = err === PRIVATE_NATIVE;
        if (!native && err !== PRIVATE_COPY) throw err;
      }
    } finally {
      if (!sessionOwnsAdmission) leave();
    }
    const exclusive = view(inside, {
      privateCopyReady: true,
      beforePrivateCopy: () => gate.drain(op, false),
    });
    return gate.exclusive(op, () => inner.apply(exclusive, args), native);
  }

  private swapEntry(path: string): Promise<Handle | undefined> {
    return this.exactly(() => this.handle(path)).catch((err: unknown) => {
      if (!missing(err)) throw err;
      return undefined;
    });
  }

  private privateCopyReady = false;
  private beforePrivateCopy?: () => Promise<void>;

  private usePrivateCopy(handle: Handle, staging: boolean): boolean {
    if (!this.privateRename) return false;
    if (this.privateCopyReady) return true;
    if (staging && movable(handle)) throw PRIVATE_NATIVE;
    if (staging || !movable(handle)) throw PRIVATE_COPY;
    return false;
  }

  private async swapNative(
    source: Located,
    parent: FileSystemDirectoryHandle,
    name: string,
    target: FileSystemDirectoryHandle,
    emptyBackup: string,
    intent: string
  ): Promise<boolean> {
    let staged = false;
    const reset = async () => {
      if (staged && !(await this.moved(target, parent, name, false))) throw fsError('EIO', name);
      await this.dropSwapIntent(intent, emptyBackup);
    };
    try {
      staged = await this.moved(target, parent, baseOf(emptyBackup), false);
      if (staged) this.forget(resolvePath(parentOf(emptyBackup), name));
      if (staged && (await this.moved(source.handle as Handle, parent, name, false))) return true;
    } catch (err) {
      await reset();
      throw err;
    }
    await reset();
    return false;
  }

  private async privateCopy(
    source: Located,
    parent: Located,
    to: string,
    target: Handle | undefined,
    owner: Owner | undefined
  ): Promise<void> {
    const handle = source.handle as Handle;
    const dir = parent.handle as FileSystemDirectoryHandle;
    const name = baseOf(to);
    const [entry] = await this.meta.get([source.path]);
    const root = { ino: occupied(entry).ino ?? inodeOf(source.path), ...owner };
    if (target?.kind === 'directory' && movable(target) && movable(handle)) {
      const backup = '.slicc-empty-' + crypto.randomUUID();
      const emptyBackup = resolvePath(parent.path, backup);
      const intent = await this.intend({ from: source.path, to, root, emptyBackup });
      if (await this.swapNative(source, dir, name, target, emptyBackup, intent)) {
        this.forget(source.path);
        this.forget(to);
        await this.commitPrivateCopy(
          source.path,
          to,
          root,
          intent,
          new Copies(this.meta, intent),
          emptyBackup
        );
        return;
      }
    }
    await this.beforePrivateCopy?.();
    const { intent, copies, original } = await this.privateCopyIntent(source, to, target, root);
    try {
      await this.duplicate(handle, dir, name, copies, '', original);
      await copies.manifest?.flush();
    } catch (err) {
      if (err instanceof DirectoryPreparationError)
        throw await this.holdPreparedFailure(intent, err, !copies.fileStarted);
      if ((err as { code?: string }).code === 'EEXIST') {
        await this.retireIntent(intent);
        throw err;
      }
      if (!target)
        await dir.removeEntry(name, { recursive: true }).catch((e) => {
          if ((e as { name: string }).name !== 'NotFoundError') throw e;
        });
      else if (target.kind === 'directory') {
        for await (const child of target.keys())
          await target.removeEntry(child, { recursive: true });
      }
      this.forget(to);
      await this.retireIntent(intent);
      throw translate(err, to, 'write');
    }
    await this.commitPrivateCopy(source.path, to, root, intent, copies);
  }

  private async privateCopyIntent(
    source: Located,
    to: string,
    target: Handle | undefined,
    root: RenameRoot
  ) {
    const stable = source.handle?.kind === 'directory' ? this.stableTarget(to) : undefined,
      original = target?.kind === 'directory' ? target : undefined;
    const replaceId = stable && original ? await cleanupId(original) : undefined;
    if (stable && original && !replaceId) throw fsError('ESTALE', to);
    const intent = await this.intend({
      from: source.path,
      to,
      root,
      privateCopy: true,
      ...(stable && { preparedDirectories: true }),
      ...(replaceId && { replace: true, replaceId }),
    });
    if (replaceId && this.stableTargetId(to) !== replaceId) {
      await this.retireIntent(intent);
      throw fsError('ESTALE', to);
    }
    return { intent, original, copies: new Copies(this.meta, intent, undefined, stable) };
  }

  private async dropSwapIntent(intent: string, backup: string) {
    await this.meta.update(intent, () => undefined);
    this.hiddenBackups.delete(backup);
  }

  private async cleanSwapIntent(intent: string, backup: string): Promise<void> {
    try {
      await this.clearPrivateBackup(backup);
    } catch {
      return;
    }
    await this.dropSwapIntent(intent, backup);
  }

  private async clearPrivateBackup(backup: string) {
    await this.removePhysical(backup, false).catch((err: unknown) => {
      if (!missing(err)) throw err;
    });
  }

  private async commitPrivateCopy(
    from: string,
    to: string,
    root: RenameRoot,
    intent: string,
    copies: Copies,
    emptyBackup?: string,
    lock?: string,
    guard?: MetaMoveGuard
  ): Promise<boolean> {
    const { ino, ...owner } = root;
    const entries = guard ? [] : await this.meta.get([from, to]);
    let mark = entries[0];
    if (!mark?.vacated || entries[1]?.ino !== ino) {
      mark = vacatedAt(from, await copies.manifest?.marker(to));
      const carry: MetaMoveRoot = (entry) => ({
        ...occupied(entry),
        ...owner,
        ino,
        path: to,
        ...(copies.has('') ? { ctimeMs: Date.now() } : dirCtime(entry, directoryStamp())),
      });
      if (guard) {
        if (!(await this.meta.moveIfVacant?.(from, to, carry, mark, guard))) return false;
      } else await this.meta.move(from, to, carry, mark);
    }
    this.movePending(from, to);
    if (!emptyBackup) await this.releaseSource(intent, from, to, mark.ino as number, lock);
    await this.restamp(to, copies);
    this.changed(from, to);
    this.touch(directoryStamp(), parentOf(from), parentOf(to));
    if (emptyBackup) {
      await this.intend({ from, to, root, emptyBackup, cleanupOnly: true }, intent);
      await this.cleanSwapIntent(intent, emptyBackup);
    }
    return true;
  }

  private recoveryRead(paths: readonly string[]) {
    return (this.meta.recoveryRead ?? this.meta.fresh ?? this.meta.get).call(this.meta, paths);
  }

  private async sourceId(path: string): Promise<string | undefined> {
    const [dir, name] = await this.parent(path);
    const parent = await this.dir(dir);
    let handle: Handle;
    try {
      handle = await this.child(parent, name, 'directory');
    } catch (err) {
      if ((err as { name?: string }).name !== 'TypeMismatchError') throw err;
      handle = await this.child(parent, name, 'file');
    }
    return cleanupId(handle);
  }

  private async retireIntent(intent: string) {
    if (this.usesPathMarks()) await new RenameManifest(this.meta, intent).clearMarks();
    await this.meta.remove([intent, manifestRoot(intent), targetDirectoryRoot(intent)]);
    if (this.pendingSources.has(intent)) this.syncSourceReservation(intent);
  }

  private async releaseSource(
    intent: string,
    from: string,
    to: string,
    id: number,
    lock?: string,
    unverified = false
  ) {
    this.stalled.delete(intent);
    this.rollTargets.delete(intent);
    this.syncSourceReservation(intent, from);
    await this.intend(
      {
        from,
        to,
        sourceCleanup: id,
        ...(unverified && { unverifiedSource: true }),
        ...(lock && { lock }),
      },
      intent
    );
    await this.cleanSource(intent, from, id);
  }

  private async removeReserved(
    intent: string,
    from: string,
    reservation: MetaEntry,
    rename: NonNullable<MetaEntry['rename']>,
    signal?: AbortSignal
  ) {
    const commit = reservation.copyCommit?.intent === intent ? reservation.copyCommit : undefined;
    const entries = commit?.entries ?? rename.copiedEntries;
    const [dir, name] = await this.parent(from);
    const owns = async () => {
      const [mark, record] = await this.recoveryRead([from, intent]);
      return (
        mark?.vacated === true &&
        mark.ino === reservation.ino &&
        record?.rename !== undefined &&
        record.rename.sourceCleanup === reservation.ino &&
        record.rename.from === from &&
        record.rename.at === rename.at &&
        mark.copyCommit?.intent === reservation.copyCommit?.intent
      );
    };
    if (rename.unverifiedSource || !entries) {
      return this.inDir(dir, (parent) =>
        removeLegacyEntry(
          parent,
          name,
          rename.unverifiedSource ? undefined : rename.physicalSource,
          owns,
          signal
        )
      );
    }
    const expected = entries.find((entry) => entry.path === '')?.id ?? rename.physicalSource;
    if (expected === undefined || (await this.sourceId(from)) === expected) {
      await this.inDir(dir, (parent) =>
        removeCopied(
          parent,
          name,
          entries,
          owns,
          signal,
          commit?.indexed ? (paths) => storedStamps(this.meta, intent, paths) : undefined
        )
      );
    }
  }

  private async cleanSource(intent: string, from: string, id: number, signal?: AbortSignal) {
    const remove = async () => {
      if (signal?.aborted) return;
      const [current] = await this.meta.under(intent);
      if (current?.rename?.sourceCleanup === id) {
        const [reservation] = await this.recoveryRead([from]);
        if (reservation?.vacated && reservation.ino === id) {
          try {
            await this.removeReserved(intent, from, reservation, current.rename, signal);
          } catch (err) {
            if (!missing(err) && (err as { name?: string }).name !== 'NotFoundError') return;
          }
          await this.meta.update(from, (current) =>
            current?.vacated && current.ino === reservation.ino ? vacatedAt(from) : current
          );
        }
        await this.retireIntent(intent);
      }
      this.syncSourceReservation(intent);
    };
    this.syncSourceReservation(intent, from);
    await localCleanup(intent, signal, async () => {
      if (!this.locks) return remove();
      const key = this.lockPrefix + intent;
      if (signal) await this.locks.request(key, { signal }, remove);
      else await this.locks.request(key, remove);
    });
  }

  private async duplicate(
    handle: Handle,
    parent: FileSystemDirectoryHandle,
    name: string,
    copies: Copies,
    rest: string,
    original?: FileSystemDirectoryHandle
  ): Promise<void> {
    if (handle.kind === 'file') {
      copies.fileStarted = true;
      return this.copyBytes(handle, parent, name, { copies }, rest);
    }
    await copies.manifest?.record(await copiedEntry(handle, rest));
    const dir = original ?? (await this.newCopyDirectory(parent, name, copies, rest));
    if (!copies.preparedTarget) await copies.manifest?.bindDirectory(rest, dir);
    this.others++;
    for await (const child of handle.values())
      await this.duplicate(child, dir, child.name, copies, rest + '/' + child.name);
  }

  private readonly hiddenBackups = new Set<string>();
  private readonly pendingSources = new Map<string, string>();
  private readonly rollTargets = new Map<string, { to: string; group: string }>();
  private rollGroup?: string;
  private discovering?: Promise<void>;
  private discoveryFailed = false;

  private hasReservations() {
    return this.pendingSources.size > 0 || !!this.discovering || this.discoveryFailed;
  }

  private observeRoll(intent: string, r: RenameRecord | undefined) {
    const prepared = r?.preparedDirectories && (r.retry || this.stalled.get(intent)?.at === r.at);
    if (r && (r.rollForward || prepared) && r.sourceCleanup === undefined) {
      this.rollTargets.set(intent, { to: r.to, group: r.rollForward ?? intent });
      this.pendingSources.set(intent, r.from);
    } else this.rollTargets.delete(intent);
  }

  private async observeRollPhase(intent: string, r: RenameRecord | undefined) {
    this.observeRoll(intent, r);
    if (!r || !this.rollTargets.has(intent)) return false;
    const [source] = await this.recoveryRead([r.from]);
    if (!source?.vacated || source.copyCommit?.intent !== intent || source.copyCommit.to !== r.to)
      return false;
    this.rollTargets.delete(intent);
    this.stalled.delete(intent);
    return true;
  }

  private discoverRolls() {
    if (this.discovering !== undefined) return this.discovering;
    this.discovering = this.meta
      .under(RENAMES)
      .then((records) => {
        for (const entry of records) this.observeRoll(entry.path, entry.rename);
        this.discoveryFailed = false;
      })
      .catch((err) => {
        this.discoveryFailed = true;
        throw err;
      })
      .finally(() => {
        this.discovering = undefined;
      });
    return this.discovering;
  }

  private ownReservation(intent: string) {
    return (
      intent === this.recoveringIntent ||
      (this.rollGroup !== undefined && this.rollTargets.get(intent)?.group === this.rollGroup)
    );
  }

  private readonly retryAfter = new Map<string, number>();
  private readonly stalled = new Map<
    string,
    { at: number; from: string; to: string; wait: ReplayWait; readable?: boolean }
  >();
  private readonly nudged = new Set<string>();
  private recoveringIntent?: string;

  private replayWait(intent: string, r: RenameRecord | undefined): ReplayWait | undefined {
    if (!r) return undefined;
    const local = this.stalled.get(intent);
    return local?.at === r.at && (!r.retry || local.wait.until >= r.retry.until)
      ? local.wait
      : r.retry;
  }

  private holdReplay(intent: string, r: RenameRecord, wait: ReplayWait) {
    this.stalled.set(intent, {
      at: r.at,
      from: r.from,
      to: r.to,
      wait,
      readable: r.retainedCopy || !!r.rollForward || r.preparedDirectories,
    });
    this.observeRoll(intent, r);
    this.syncSourceReservation(intent, r.from);
  }

  private async deferReplay(entry: MetaEntry, err: unknown) {
    const r = entry.rename;
    if (!r) return;
    const previous = this.replayWait(entry.path, r);
    const delay = Math.min(
      MAX_REPLAY_BACKOFF_MS,
      previous ? Math.max(SOURCE_BACKOFF_MS, previous.delay * 2) : SOURCE_BACKOFF_MS
    );
    const wait = { delay, until: Date.now() + delay };
    let live = true,
      reported = !!previous;
    try {
      if (r.preparedDirectories) await this.recoveryRead([entry.path]);
      await (this.meta.updateDurably ?? this.meta.update).call(this.meta, entry.path, (current) => {
        const active = current?.rename;
        if (!active || active.at !== r.at || active.from !== r.from || active.to !== r.to) {
          live = false;
          return current;
        }
        reported ||= !!active.retry;
        return { ...current, path: entry.path, rename: { ...active, retry: wait } };
      });
    } catch {}
    if (!live) return;
    this.holdReplay(entry.path, r, wait);
    if (!reported) {
      const cause = err as { code?: unknown; name?: unknown } | null;
      console.warn(
        'slicc-kernel: rename recovery deferred for ' +
          r.from +
          ' -> ' +
          r.to +
          '; source reserved',
        typeof cause?.code === 'string' ? cause.code : (cause?.name ?? 'I/O error')
      );
    }
  }

  private nudgeReplay(entry: MetaEntry, wait: ReplayWait) {
    if (waitingToReplay(wait) || this.nudged.has(entry.path)) return false;
    this.nudged.add(entry.path);
    void this.replayWithLock(entry).finally(() => this.nudged.delete(entry.path));
    return true;
  }

  private async retrySource(
    intent: string,
    from: string,
    mayClean: boolean,
    deadline: number
  ): Promise<boolean> {
    const now = performance.now();
    if (now >= deadline) return false;
    const eligible = mayClean && now >= (this.retryAfter.get(intent) ?? -Infinity);
    let attempted = false;
    if (eligible) this.retryAfter.set(intent, Infinity);
    const controller = new AbortController();
    const { promise, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(() => {
      controller.abort();
      resolve();
    }, deadline - now);
    const retry = async () => {
      const [entry] = await this.meta.under(intent);
      controller.signal.throwIfAborted();
      const committed = await this.observeRollPhase(intent, entry?.rename);
      controller.signal.throwIfAborted();
      const id = entry?.rename?.sourceCleanup;
      if (id === undefined) {
        const wait =
          this.replayWait(intent, entry?.rename) ??
          (entry?.rename?.rollForward ? { until: 0, delay: 0 } : undefined);
        if (wait && entry) {
          if (mayClean) attempted = this.nudgeReplay(entry, wait);
        } else if (!committed && !this.rollTargets.has(intent)) this.syncSourceReservation(intent);
      } else if (eligible) {
        attempted = true;
        await this.cleanSource(intent, from, id, controller.signal);
      }
    };
    const attempt = retry()
      .catch(nothing)
      .finally(() => {
        clearTimeout(timer);
        if (eligible && this.pendingSources.has(intent))
          this.retryAfter.set(intent, performance.now() + SOURCE_BACKOFF_MS);
      });
    await Promise.race([promise, attempt]);
    return attempted;
  }

  private syncSourceReservation(intent: string, from?: string): void {
    const path = from ?? this.pendingSources.get(intent);
    if (from === undefined) {
      this.rollTargets.delete(intent);
      this.pendingSources.delete(intent);
      this.retryAfter.delete(intent);
      this.stalled.delete(intent);
    } else this.pendingSources.set(intent, from);
    if (path) this.forget(path);
  }

  private async reservedOp(name: string, args: unknown[]): Promise<void> {
    if (this.discovering !== undefined || this.discoveryFailed) await this.discoverRolls();
    const touched = name === 'symlink' ? args.slice(1, 2) : args.slice(0, PAIRED.has(name) ? 2 : 1);
    let attempted = false;
    let deadline: number | undefined;
    for (const [intent, source] of this.pendingSources) {
      if (this.ownReservation(intent)) continue;
      const blocks = () =>
        touched.some((p) =>
          this.reservationAt(intent, source, normalizePath(p as string), REMOVALS.has(name), false)
        );
      if (!READS.includes(name as (typeof READS)[number]) && blocks()) {
        deadline ??= performance.now() + SOURCE_RETRY_MS;
        if (await this.retrySource(intent, source, !attempted, deadline)) attempted = true;
        if (this.pendingSources.has(intent) && blocks()) throw fsError('EBUSY', source);
      } else {
        await this.refreshReservation(intent);
      }
    }
  }

  private async refreshReservation(intent: string) {
    const [entry] = await this.meta.under(intent);
    if (await this.observeRollPhase(intent, entry?.rename)) return;
    if (entry?.rename?.sourceCleanup !== undefined) this.stalled.delete(intent);
    else if (!this.rollTargets.has(intent) && !this.replayWait(intent, entry?.rename))
      this.syncSourceReservation(intent);
  }

  private reservationAt(
    intent: string,
    source: string,
    path: string,
    ancestor: boolean,
    reading: boolean
  ) {
    const roll = this.rollTargets.get(intent);
    const near = (root: string) =>
      within(path, root) || (ancestor && (path === '/' || within(root, path)));
    if (reading && (roll || this.stalled.get(intent)?.readable)) return false;
    return near(source) || (!reading && !!roll && near(roll.to));
  }

  private sourceReservation(path: string, ancestor = false, reading = false): string | undefined {
    for (const [intent, source] of this.pendingSources)
      if (
        !this.ownReservation(intent) &&
        this.reservationAt(intent, source, path, ancestor, reading)
      )
        return source;
    return undefined;
  }

  private reserveWrite(path: string, ancestor = false): void {
    if (this.sourceReservation(path, ancestor)) throw fsError('EBUSY', path);
  }

  private readonly renamingDirs = new Set<{ from: string; to: string; done: Promise<void> }>();

  private intents = 0;

  private async intend(
    rename: Omit<NonNullable<MetaEntry['rename']>, 'at'>,
    at = `${RENAMES}/${crypto.randomUUID()}`
  ): Promise<string> {
    const record = { ...rename, at: Date.now() * 1000 + (this.intents++ % 1000) };
    await (rename.preparedDirectories
      ? (this.meta.updateDurably ?? this.meta.update)
      : this.meta.update
    ).call(this.meta, at, () => ({ path: at, rename: record }));
    this.observeRoll(at, record);
    if (rename.emptyBackup) this.hiddenBackups.add(rename.emptyBackup);
    return at;
  }

  private async rollBack(from: string, to: string, intents: Array<string | undefined>) {
    try {
      if (await this.real(from)) {
        const moved = await this.locate(from, false);
        const back = await this.locate(parentOf(to), true);
        await this.copy(
          moved.handle as Handle,
          back.handle as FileSystemDirectoryHandle,
          baseOf(to),
          { restoring: true }
        );
        const [dir, name] = await this.parent(from);
        await this.inDir(dir, (parent) => parent.removeEntry(name, { recursive: true }));
      }
      this.forget(from);
      this.forget(to);
      for (const intent of intents) if (intent) await this.retireIntent(intent);
    } catch {}
  }

  private replaying: Promise<unknown> = Promise.resolve();

  private orphans(): Promise<unknown> {
    this.replaying = this.replaying.then(() => this.finishRenames(true)).catch(() => 0);
    return this.replaying;
  }

  private async finishRenames(orphaned = false): Promise<number> {
    const locks = this.locks;
    const held = new Set<string | undefined>();
    if (orphaned && locks) {
      const { held: h = [], pending = [] } = await locks.query();
      for (const lock of [...h, ...pending]) held.add(lock.name);
    }
    const records = await this.meta.under(RENAMES);
    if (this.stalled.size) {
      const live = new Set(records.map((e) => e.path));
      for (const intent of this.stalled.keys())
        if (!live.has(intent)) this.syncSourceReservation(intent);
    }
    for (const entry of records) {
      const r = entry.rename,
        wait = this.replayWait(entry.path, r);
      this.observeRoll(entry.path, r);
      if (orphaned && r?.rollForward && r.lock && held.has(r.lock) && !this.ownsRename(r.lock))
        this.notePeer(r.lock, [r.from, r.to]);
      if (r && wait) this.holdReplay(entry.path, r, wait);
      else if (this.stalled.delete(entry.path))
        this.syncSourceReservation(entry.path, r?.sourceCleanup !== undefined ? r.from : undefined);
    }
    const intents = records
      .filter(
        (entry) =>
          entry.rename !== undefined &&
          (!orphaned ||
            (locks !== undefined &&
              entry.rename.lock !== undefined &&
              !held.has(entry.rename.lock)))
      )
      .sort(
        (a, b) =>
          (a.rename as NonNullable<MetaEntry['rename']>).at -
          (b.rename as NonNullable<MetaEntry['rename']>).at
      );
    for (const entry of intents) await this.replayWithLock(entry);
    return intents.length;
  }

  private async replayWithLock(entry: MetaEntry) {
    const lock = entry.rename?.lock;
    try {
      if (this.locks && lock)
        await this.locks.request(lock, () =>
          view(this, { heldReplayLock: lock }).finishRename(entry)
        );
      else await this.finishRename(entry);
    } catch (err) {
      await this.deferReplay(entry, err);
    }
  }

  private async finishPrivateSwap(
    intent: string,
    from: string,
    to: string,
    root: RenameRoot,
    backup: string,
    left: boolean
  ) {
    const [src, dest] = await this.meta.get([from, to]);
    if (dest?.ino === root.ino && (src?.vacated || src?.ino !== root.ino)) {
      await this.intend({ from, to, root, emptyBackup: backup, cleanupOnly: true }, intent);
      return this.cleanSwapIntent(intent, backup);
    }
    if (!left) {
      if ((await this.swapEntry(to))?.kind !== 'directory') throw fsError('EIO', to);
      await this.commitPrivateCopy(from, to, root, intent, new Copies(this.meta, intent), backup);
      return;
    }
    const staged = await this.swapEntry(backup);
    if (staged) {
      if (await this.swapEntry(to)) {
        await this.intend({ from, to, root, emptyBackup: backup, cleanupOnly: true }, intent);
        return this.cleanSwapIntent(intent, backup);
      }
      const dir = await this.dir(parentOf(to));
      if (!(await this.moved(staged, dir, baseOf(to), false))) throw fsError('EIO', to);
    }
    await this.dropSwapIntent(intent, backup);
  }

  private async vacantLegacyGeneration(
    from: string,
    to: string,
    generation: number
  ): Promise<boolean> {
    const [mark, ...parents] = await this.recoveryRead([from, ...prefixes(parentOf(to))]);
    return (
      mark?.vacated === true &&
      mark.ino === generation &&
      !mark.copyCommit &&
      !parents.some((p) => p?.vacated || p?.link !== undefined) &&
      (await this.meta.under(to)).length === 0
    );
  }

  private async markMigration(
    intent: string,
    rename: NonNullable<MetaEntry['rename']>,
    migration: Migration,
    expected: Migration | undefined
  ): Promise<boolean> {
    let saved = false;
    await (this.meta.updateDurably ?? this.meta.update).call(this.meta, intent, (entry) => {
      const r = entry?.rename;
      if (
        !r ||
        r.sourceCleanup !== undefined ||
        r.at !== rename.at ||
        r.from !== rename.from ||
        r.to !== rename.to ||
        !samePhase(r.migration, expected)
      )
        return entry;
      saved = true;
      return { ...entry, path: intent, rename: { ...r, migration } };
    });
    return saved;
  }

  private async migrationLocated(from: string, to: string, proof: Migration): Promise<boolean> {
    return (
      (await stillAt(this.root, from, proof.source)) &&
      (await stillAt(this.root, parentOf(to), proof.parent)) &&
      (await stillAt(this.root, to, proof.target))
    );
  }

  private async legacyTarget(
    intent: string,
    rename: NonNullable<MetaEntry['rename']>,
    parent: FileSystemDirectoryHandle,
    origin: Pick<Migration, 'generation' | 'source' | 'parent'>,
    at: (path: string) => string | undefined
  ) {
    const { from, to } = rename,
      above = parentOf(to);
    const { generation, source: sourceId, parent: parentId } = origin;
    const name = baseOf(to);
    let expected = rename.migration;
    if (
      expected &&
      (expected.generation !== generation ||
        expected.source !== sourceId ||
        expected.parent !== parentId)
    )
      return undefined;
    return this.locked(
      to,
      async () => {
        if (
          !(await this.vacantLegacyGeneration(from, to, generation)) ||
          !(await stillAt(this.root, above, parentId))
        )
          return undefined;
        const found = await directoryAt(parent, name);
        if (found) return { target: found, existing: true, expected };
        if (expected && !expected.preparing) return undefined;
        const target = await bindDirectory(
          parent,
          name,
          async (id) => {
            const prep: Migration = {
              generation,
              source: sourceId,
              parent: parentId,
              target: id,
              preparing: true,
            };
            if (!(await this.markMigration(intent, rename, prep, expected))) return false;
            expected = prep;
            return true;
          },
          () => at(from) === sourceId && at(above) === parentId
        );
        return target && { target, existing: false, expected };
      },
      parent
    );
  }

  private async recoverLegacyTree(
    intent: string,
    rename: NonNullable<MetaEntry['rename']>,
    generation: number
  ): Promise<boolean> {
    const { from, to, root } = rename;
    const stage = /^\..+\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
    if (!root || rename.replace || stage.test(baseOf(from)) || stage.test(baseOf(to))) return false;
    const lookup = (
      this.root as FileSystemDirectoryHandle & { directoryIdAt?(path: string): string | undefined }
    ).directoryIdAt;
    if (!lookup || !this.meta.moveIfVacant) return false;
    const above = parentOf(to),
      source = await directoryAt(this.root, from),
      parent = await directoryAt(this.root, above);
    if (!source || !parent) return false;
    const sourceId = await cleanupId(source),
      parentId = await cleanupId(parent);
    if (!sourceId || !parentId) return false;
    const dest = await this.legacyTarget(
      intent,
      rename,
      parent,
      { generation, source: sourceId, parent: parentId },
      lookup.bind(this.root)
    );
    if (!dest) return false;
    const { target, existing, expected } = dest,
      targetId = await cleanupId(target);
    if (!targetId) return false;
    const proof = { generation, source: sourceId, parent: parentId, target: targetId };
    if (expected && !sameMigration(expected, proof)) return false;
    if (existing) {
      const count = await matchingChildren(source, target, false);
      if (count === undefined || (!count && !expected)) return false;
    }
    if (
      !(await this.migrationLocated(from, to, proof)) ||
      !(await this.markMigration(intent, rename, proof, expected))
    )
      return false;
    const copies = new Copies(this.meta, intent),
      manifest = copies.manifest as RenameManifest;
    await this.meta.remove([manifestRoot(intent)]);
    if (
      !(await fillMissing(
        source,
        target,
        {
          directory: (dir, n, rest) =>
            this.locked(to + rest, () => claimChild(dir, n, 'directory'), dir),
          file: (dir, n, rest, file) =>
            this.locked(to + rest, async () => publishFile(dir, n, file), dir),
          record: (entry) => manifest.record(entry),
          stamp: (path, before, made) => {
            copies.set(path, { before, made });
          },
        },
        existing
      ))
    )
      return false;
    await manifest.flush();
    if ((await matchingChildren(source, target, true)) === undefined) return false;
    const [owner] = await this.recoveryRead([intent]);
    if (
      !owner?.rename?.migration ||
      owner.rename.at !== rename.at ||
      !samePhase(owner.rename.migration, proof) ||
      !(await this.vacantLegacyGeneration(from, to, generation)) ||
      !(await this.migrationLocated(from, to, proof))
    )
      return false;
    return this.commitPrivateCopy(
      from,
      to,
      { ...root, ino: generation },
      intent,
      copies,
      undefined,
      rename.lock,
      {
        paths: [intent, from, ...prefixes(above)],
        accepts: ([current, mark, ...parents]) =>
          !!current?.rename?.migration &&
          current.rename.at === rename.at &&
          current.rename.sourceCleanup === undefined &&
          samePhase(current.rename.migration, proof) &&
          mark?.vacated === true &&
          mark.ino === generation &&
          !mark.copyCommit &&
          !parents.some((p) => p?.vacated || p?.link !== undefined) &&
          lookup.call(this.root, from) === sourceId &&
          lookup.call(this.root, above) === parentId &&
          lookup.call(this.root, to) === targetId,
      }
    );
  }

  private async recoverOrDefer(
    entry: MetaEntry,
    r: RenameRecord,
    generation: number
  ): Promise<boolean> {
    const wait = this.replayWait(entry.path, r);
    if (wait && waitingToReplay(wait)) {
      this.holdReplay(entry.path, r, wait);
      return true;
    }
    try {
      return await this.recoverLegacyTree(entry.path, r, generation);
    } catch (err) {
      await this.deferReplay(entry, err);
      return true;
    }
  }

  private async oldCopy(intent: string, from: string, to: string, at: number, generation: number) {
    const run = async () => {
      const [entry, mark, placed] = await this.recoveryRead([intent, from, to]);
      const r = entry?.rename;
      if (!r || r.sourceCleanup !== undefined || r.from !== from || r.to !== to || r.at !== at)
        return;
      if (mark?.vacated && mark.copyCommit?.intent === intent && mark.ino !== undefined)
        return this.releaseSource(intent, from, mark.copyCommit.to, mark.ino, r.lock);
      if (!mark?.vacated || mark.ino !== generation || mark.copyCommit)
        return this.retireIntent(intent);
      if (!placed && (await this.recoverOrDefer(entry, r, generation))) return;
      const [owner, source, destination] = await this.recoveryRead([intent, from, to]);
      if (
        owner?.rename?.at !== at ||
        owner.rename.sourceCleanup !== undefined ||
        !source?.vacated ||
        source.ino !== generation ||
        source.copyCommit
      )
        return;
      await this.releaseSource(
        intent,
        from,
        to,
        generation,
        r.lock,
        !r.root || destination?.ino !== r.root.ino
      );
    };
    await legacyGate.run(intent, async () => {
      if (this.locks) await this.locks.request(this.lockPrefix + 'legacy-copy:' + intent, run);
      else await run();
    });
  }

  private async resumeCopiedTree(
    intent: string,
    rename: NonNullable<MetaEntry['rename']>
  ): Promise<void> {
    const { from, to, root } = rename;
    const [mark] = await this.meta.get([from]);
    if (mark?.vacated && mark.ino !== undefined && mark.copyCommit?.intent === intent) {
      const commit = mark.copyCommit,
        id = mark.ino;
      return this.withReplayBarrier(from, to, () =>
        this.releaseSource(intent, from, commit.to, id, rename.lock)
      );
    }
    if (rename.migration) {
      const generation = rename.migration.generation;
      return this.withReplayBarrier(from, to, () =>
        this.oldCopy(intent, from, to, rename.at, generation)
      );
    }
    if (mark?.vacated && mark.ino !== undefined && mark.ino !== root?.ino) {
      if (mark.copyCommit) return this.retireIntent(intent);
      const id = mark.ino;
      return this.withReplayBarrier(from, to, () => this.oldCopy(intent, from, to, rename.at, id));
    }
    return this.admitReplay(intent, rename);
  }

  private async updateReplayLock(intent: string, rename: RenameRecord, change: MetaChange) {
    if (!rename.preparedDirectories) return this.meta.update(intent, change);
    await this.recoveryRead([intent]);
    return (this.meta.updateDurably ?? this.meta.update).call(this.meta, intent, change);
  }

  private async admitReplay(intent: string, rename: RenameRecord): Promise<void> {
    const { from, to } = rename;
    const run = async (inside: OpfsFs, activeLock?: string) => {
      const [live] = rename.preparedDirectories
        ? await this.recoveryRead([intent])
        : await (this.meta.fresh ?? this.meta.get).call(this.meta, [intent]);
      const record = live?.rename;
      if (
        !record ||
        record.at !== rename.at ||
        record.from !== from ||
        record.to !== to ||
        record.sourceCleanup !== undefined
      )
        return;
      await inside.withReplayBarrier(from, to, () =>
        inside.precommitCopy(intent, activeLock ? { ...record, lock: activeLock } : record)
      );
    };
    if (this.privateRename) {
      const op = new PrivatePaths([from, to], false, true);
      return this.privateRename.exclusive(op, () => run(view(this, { insidePrivateOp: true })));
    }
    const locks = this.locks,
      peer = this.remote;
    if (!peer || !locks || peer.legacy().length) throw fsError('EBUSY', from);
    const lock = this.renameLocks() + crypto.randomUUID(),
      barrier = { from, to },
      hooks: { notify?: () => void; started?: () => Promise<void> } = {};
    await this.sealLocalReplay(barrier);
    this.ownLocks.add(lock);
    try {
      await this.admitted(
        locks,
        lock,
        from,
        to,
        async () => {
          let published = false;
          try {
            await this.updateReplayLock(intent, rename, (current) => {
              if (current?.rename?.at !== rename.at || current.rename.sourceCleanup !== undefined)
                return current;
              published = true;
              return { ...current, path: intent, rename: { ...current.rename, lock } };
            });
            hooks.notify?.();
            await hooks.started?.();
            if (published) await run(view(this, { insideLocalReplay: true }), lock);
          } finally {
            if (published)
              await this.updateReplayLock(intent, rename, (current) =>
                current?.rename?.lock === lock
                  ? { ...current, path: intent, rename: { ...current.rename, lock: rename.lock } }
                  : current
              );
          }
        },
        hooks
      );
    } finally {
      this.replayBarriers.delete(barrier);
      this.ownLocks.delete(lock);
      peer.renamedTree(lock);
    }
  }

  private usesPathMarks(): boolean {
    return !!this.remote && !!this.locks && !canClaimChild(this.root);
  }
  private markableTarget(to: string) {
    return this.usesPathMarks() ? to : undefined;
  }

  private async precommitCopy(intent: string, rename: RenameRecord) {
    if (rename.preparationAborted) return this.cleanAbortedPreparation(intent, rename);
    if (rename.rollForward && !rename.targetBound) return this.retireIntent(intent);
    const { from, to, root } = rename;
    const physical = await this.swapEntry(from),
      left = physical !== undefined;
    if (
      physical &&
      rename.nativeSource !== undefined &&
      (await cleanupId(physical)) !== rename.nativeSource
    )
      throw fsError('EBUSY', from);
    await this.meta.remove([manifestRoot(intent)]);
    const copies = new Copies(
      this.meta,
      intent,
      this.markableTarget(to),
      rename.preparedDirectories ? to : undefined
    );
    copies.rollForward = !!rename.rollForward;
    if (
      copies.rollForward &&
      (!left || !(await copies.manifest?.markedDirectory('', !!(await directoryAt(this.root, to)))))
    )
      throw fsError('EBUSY', to);
    if (left) {
      const replaceId =
        rename.preparedDirectories && rename.privateCopy && rename.replace
          ? rename.replaceId
          : await this.replayReplacement(intent, rename);
      await this.placeReplay(rename, copies, replaceId);
    }
    if (!rename.privateCopy) return this.commitCoordinatedReplay(intent, rename, left, copies);
    if (!left) return this.retireIntent(intent);
    await this.commitPrivateCopy(
      from,
      to,
      root ?? { ino: inodeOf(from) },
      intent,
      copies,
      undefined,
      rename.lock
    );
  }

  private async placeReplay(rename: RenameRecord, copies: Copies, replaceId?: string) {
    const { from, to } = rename,
      source = (await this.locate(from, false)).handle as Handle,
      parent = (await this.locate(parentOf(to), true)).handle as FileSystemDirectoryHandle;
    await this.checkReplaySidecar(to, replaceId, copies.manifest);
    if (
      (rename.retainedCopy ||
        (rename.preparedDirectories && rename.privateCopy && rename.replace)) &&
      source.kind === 'directory'
    ) {
      const existing = await directoryAt(parent, baseOf(to));
      if (existing && (await matchingChildren(source, existing, false)) === undefined)
        throw fsError('EBUSY', to);
    }
    const made = await this.replayCopy(source, parent, baseOf(to), to, copies, '', replaceId);
    await this.verifyReplayCopy(
      source,
      made,
      !rename.retainedCopy && !rename.privateCopy && !replaceId
    );
    await this.checkReplaySidecar(to, replaceId, copies.manifest);
    await this.replayLocated(source, from, made, to);
    this.forget(from);
    this.forget(to);
  }

  private async checkReplaySidecar(to: string, replaceId?: string, manifest?: RenameManifest) {
    const rows = await this.meta.under(to);
    for (const r of rows) {
      const valid =
        r.replayOwner !== undefined
          ? await manifest?.allowsDirectory(r)
          : r.path === to && (r.vacated || replaceId) && !r.copyCommit && r.link === undefined;
      if (!valid) throw fsError('EBUSY', to);
    }
  }

  private async verifyReplayCopy(source: Handle, target: Handle, allowMoved: boolean) {
    if (source.kind === 'file' && target.kind === 'file') {
      if (!(await bytesMatch(await source.getFile(), await target.getFile())))
        throw fsError('EBUSY', source.name);
    } else if (source.kind === 'directory' && target.kind === 'directory') {
      if (allowMoved) {
        if ((await matchingChildren(target, source, false)) === undefined)
          throw fsError('EBUSY', source.name);
      } else if ((await matchingChildren(source, target, true)) === undefined)
        throw fsError('EBUSY', source.name);
    } else throw fsError('EBUSY', source.name);
  }

  private async replayLocated(source: Handle, from: string, target: Handle, to: string) {
    if (
      (await this.root.resolve(source))?.join('/') !== from.slice(1) ||
      (await this.root.resolve(target))?.join('/') !== to.slice(1)
    )
      throw fsError('EBUSY', to);
  }

  private async replayCopy(
    source: Handle,
    parent: FileSystemDirectoryHandle,
    name: string,
    to: string,
    copies: Copies,
    rest: string,
    guardedTarget?: string
  ): Promise<Handle> {
    const at = to + rest;
    if (source.kind === 'file') {
      if (
        copies.rollForward &&
        (await this.locked(
          at,
          async () =>
            !(await this.handleExists(parent, name)) &&
            (await this.moveBoundChild(source, parent, name)),
          parent
        ))
      )
        return parent.getFileHandle(name);
      const file = await this.io(source.getFile());
      const made = await this.locked(
        at,
        async () => {
          if (await this.handleExists(parent, name)) {
            const current = await parent.getFileHandle(name);
            if (!(await bytesMatch(file, await current.getFile()))) throw fsError('EBUSY', at);
            return current;
          }
          if (canClaimChild(parent)) {
            const claim = await publishFile(parent, name, file);
            if (!claim) throw fsError('EEXIST', at);
            return claim;
          }
          if (!this.locks) throw fsError('EBUSY', at);
          if (copies.manifest?.portablePath(rest))
            return this.publishPortable(parent, name, at, file);
          const target = await parent.getFileHandle(name, { create: true });
          await this.writeCopy(target, file);
          return target;
        },
        parent
      );
      await copies.manifest?.record(await copiedEntry(source, rest, file));
      copies.set(rest, { before: file.lastModified, made });
      return made;
    }
    const target = await this.locked(
      at,
      async () => {
        if (copies.preparedTarget && guardedTarget === undefined)
          return this.preparedDirectory(parent, name, copies, rest, true);
        const recorded = await copies.manifest?.directoryId(rest),
          expected = guardedTarget ?? recorded;
        const found = await directoryAt(parent, name);
        const marked =
          expected === undefined && (await copies.manifest?.markedDirectory(rest, !!found));
        if (found) {
          if (expected === undefined ? !marked : (await cleanupId(found)) !== expected)
            throw fsError('EBUSY', at);
          return found;
        }
        if (expected !== undefined || (!canClaimChild(parent) && !this.locks))
          throw fsError('EBUSY', at);
        const claimed = await this.copyDirectory(parent, name);
        await copies.manifest?.bindDirectory(rest, claimed, true);
        return claimed;
      },
      parent
    );
    await copies.manifest?.record(await copiedEntry(source, rest));
    for await (const child of source.values())
      await this.replayCopy(child, target, child.name, to, copies, rest + '/' + child.name);
    return target;
  }

  private async replayReplacement(
    intent: string,
    rename: RenameRecord
  ): Promise<string | undefined> {
    if (!rename.replace) return undefined;
    const { from, to, replaceId } = rename,
      existing = await this.swapEntry(to);
    if (!existing) {
      if (rename.targetBound) throw fsError('EBUSY', to);
      return undefined;
    }
    if (
      existing.kind !== 'directory' ||
      replaceId === undefined ||
      (await cleanupId(existing)) !== replaceId
    )
      throw fsError('EBUSY', to);
    if (rename.targetBound) {
      const source = await directoryAt(this.root, from);
      if (!source || (await matchingChildren(source, existing, false)) === undefined)
        throw fsError('EBUSY', to);
    } else {
      for await (const _ of existing.keys()) throw fsError('ENOTEMPTY', to);
      let saved = false;
      await (this.meta.updateDurably ?? this.meta.update).call(this.meta, intent, (entry) => {
        const r = entry?.rename;
        if (
          !r?.replace ||
          r.from !== from ||
          r.to !== to ||
          r.at !== rename.at ||
          r.replaceId !== replaceId ||
          r.sourceCleanup !== undefined
        )
          return entry;
        saved = true;
        return { ...entry, path: intent, rename: { ...r, targetBound: true } };
      });
      if (!saved) throw fsError('EBUSY', to);
    }
    return replaceId;
  }

  private async commitNativeStage(intent: string, rename: RenameRecord): Promise<void> {
    const { from, to, nativeSource, root } = rename;
    const dir = await directoryAt(this.root, to);
    if (
      !root ||
      !dir ||
      nativeSource === undefined ||
      (await cleanupId(dir)) !== nativeSource ||
      (await this.swapEntry(from))
    )
      throw fsError('EBUSY', from);
    const lookup = (
      this.root as FileSystemDirectoryHandle & { directoryIdAt?(path: string): string | undefined }
    ).directoryIdAt;
    const approved = ([entry, mark]: readonly (MetaEntry | undefined)[]) =>
      entry?.rename?.at === rename.at &&
      entry.rename.from === from &&
      entry.rename.to === to &&
      entry.rename.nativeSource === nativeSource &&
      entry.rename.sourceCleanup === undefined &&
      !mark?.copyCommit &&
      (mark?.ino ?? inodeOf(from)) === root.ino;
    const carry: MetaMoveRoot = (m) => ({ ...occupied(m), ...root, path: to });
    const between = [intent, from],
      left = vacatedAt(from);
    if (lookup && this.meta.moveIfVacant) {
      const moved = await this.meta.moveIfVacant(from, to, carry, left, {
        paths: between,
        accepts: (rows) =>
          approved(rows) &&
          lookup.call(this.root, to) === nativeSource &&
          lookup.call(this.root, from) === undefined,
      });
      if (!moved) throw fsError('EBUSY', from);
    } else {
      const rows = await (this.meta.fresh ?? this.meta.get).call(this.meta, between);
      if (
        !approved(rows) ||
        (await this.meta.under(to)).length ||
        !(await stillAt(this.root, to, nativeSource)) ||
        (await this.swapEntry(from))
      )
        throw fsError('EBUSY', from);
      await this.meta.move(from, to, carry, left);
    }
    this.movePending(from, to);
    await this.retireIntent(intent);
    this.changed(from, to);
  }

  private async commitCoordinatedReplay(
    intent: string,
    rename: RenameRecord,
    left: boolean,
    copies: Copies
  ) {
    const { from, to, root } = rename;
    if (!left) {
      if (rename.nativeSource !== undefined) return this.commitNativeStage(intent, rename);
      if ((await this.meta.under(from)).some((e) => !e.vacated)) throw fsError('EBUSY', from);
    }
    const mark = left ? vacatedAt(from, await copies.manifest?.marker(to)) : undefined;
    if (
      (left && this.usesPathMarks()) ||
      (await this.meta.under(from)).some((entry) => !entry.vacated)
    ) {
      await this.meta.move(
        from,
        to,
        (moved) => ({
          ...occupied(moved),
          ...root,
          ino: occupied(moved).ino ?? root?.ino ?? inodeOf(from),
          path: to,
        }),
        mark
      );
    } else if (mark) await this.meta.update(from, () => mark);
    if (mark) await this.releaseSource(intent, from, to, mark.ino, rename.lock);
    else await this.retireIntent(intent);
    this.remote?.emit({ paths: [], trees: [], moved: { from, to } });
  }

  private earlierReplay(intent: string, r: RenameRecord): boolean {
    for (const [path, other] of this.stalled) {
      if (path === intent || other.at > r.at || (other.at === r.at && path > intent)) continue;
      if (
        [r.from, r.to].some((a) => [other.from, other.to].some((b) => within(a, b) || within(b, a)))
      )
        return true;
    }
    return false;
  }

  private async finishRename(entry: MetaEntry): Promise<void> {
    let latest = entry;
    try {
      const [current] = await this.meta.under(entry.path);
      if (!current?.rename) {
        if (this.stalled.has(entry.path)) this.syncSourceReservation(entry.path);
        return;
      }
      latest = current;
      if (this.earlierReplay(entry.path, current.rename)) return;
      const wait = this.replayWait(entry.path, current.rename);
      if (wait) {
        this.holdReplay(entry.path, current.rename, wait);
        if (waitingToReplay(wait)) return;
      }
      const fs =
        wait || current.rename.rollForward
          ? view(this, { recoveringIntent: entry.path, rollGroup: current.rename.rollForward })
          : this;
      await fs.replayRecord(current, current.rename);
    } catch (err) {
      await this.deferReplay(latest, err);
    }
  }

  private async replayRecord(entry: MetaEntry, rename: RenameRecord): Promise<void> {
    const { from, to, root, emptyBackup, cleanupOnly, sourceCleanup } = rename;
    if (rename.preparationAborted) return this.admitReplay(entry.path, rename);
    if (sourceCleanup !== undefined) return this.cleanSource(entry.path, from, sourceCleanup);
    if (emptyBackup) this.hiddenBackups.add(emptyBackup);
    if (emptyBackup && cleanupOnly) return this.cleanSwapIntent(entry.path, emptyBackup);
    this.forget(from);
    this.forget(to);
    if (emptyBackup && root)
      return this.withReplayBarrier(from, to, async () =>
        this.finishPrivateSwap(
          entry.path,
          from,
          to,
          root,
          emptyBackup,
          !!(await this.swapEntry(from))
        )
      );
    await this.resumeCopiedTree(entry.path, rename);
  }

  private async withReplayBarrier(from: string, to: string, run: () => Promise<void>) {
    const { promise, resolve } = Promise.withResolvers<void>();
    const barrier = { from, to, done: promise };
    this.renamingDirs.add(barrier);
    try {
      await run();
    } finally {
      this.renamingDirs.delete(barrier);
      resolve();
    }
  }

  async settledRename(path: unknown): Promise<void> {
    if ((this.renamingDirs.size === 0 && this.copying.size === 0) || typeof path !== 'string')
      return;
    const at = normalizePath(path);
    for (let real: string | undefined; ; ) {
      const busy = this.busyAt(at) ?? (real === undefined ? undefined : this.busyAt(real));
      if (busy) {
        await busy.done;
        continue;
      }
      if (real !== undefined || at === '/') return;
      const parent = await this.realpath(parentOf(at), true).catch(() => parentOf(at));
      real = resolvePath(parent, baseOf(at));
      if (real === at) return;
    }
  }

  private busyAt(at: string): { done: Promise<void> } | undefined {
    return this.renameAt(at) ?? this.copying.get(at);
  }

  private readonly copying = new Map<string, { done: Promise<void> }>();

  async copyFile(from: string, to: string, options: CopyOptions): Promise<void> {
    const source = await this.locate(from, true);
    if (source.handle?.kind !== 'file') throw fsError('EINVAL', `${from}: not a regular file`);
    const [entry] = await this.meta.get([source.path]);
    if (entry?.fifo || entry?.socket) throw fsError('EINVAL', `${from}: not a regular file`);
    const parent = await this.exactly(() => this.locate(parentOf(to), true));
    if (parent.handle?.kind !== 'directory') throw fsError('ENOTDIR', to);
    const destination = resolvePath(parent.path, baseOf(to));
    if (destination === source.path) throw fsError('EINVAL', `${from}: copied onto itself`);
    const file = await this.reading(source.path, (handle) => handle.getFile());
    const { promise, resolve } = Promise.withResolvers<void>();
    while (this.copying.has(destination)) await this.copying.get(destination)?.done;
    this.copying.set(destination, { done: promise });
    try {
      await this.copyInto(file, destination, to, options);
    } finally {
      this.copying.delete(destination);
      resolve();
    }
  }

  private async copyInto(file: File, destination: string, to: string, options: CopyOptions) {
    let created = false;
    if (options.exclusive) {
      await this.createExclusive(destination, options.owner);
      created = true;
    }
    let target = destination;
    let writable: FileSystemWritableFileStream | undefined;
    let handle: FileSystemFileHandle | undefined;
    try {
      const kept = created ? this.files.get(destination) : undefined;
      if (kept) {
        if (options.owner?.fifo || options.owner?.socket) throw fsError('ENXIO', to);
        handle = kept;
      } else {
        const [made, existed, at] = await this.fileFor(destination);
        handle = made;
        target = at;
        if (!existed && !created) {
          created = true;
          await this.stampNew(target, options.owner, false);
        }
        const [entry] = await this.meta.get([target]);
        if (entry?.fifo || entry?.socket) throw fsError('ENXIO', to);
      }
      this.wrote(handle);
      writable = await handle.createWritable();
      await writable.write(file);
      await writable.close();
    } catch (err) {
      await writable?.abort().catch(() => undefined);
      if (created) await this.rm(target, { file: true }).catch(() => undefined);
      throw translate(err, to, 'commit', false);
    } finally {
      if (handle) this.wrote(handle);
    }
    this.committed(target);
  }

  private renameAt(at: string): { done: Promise<void> } | undefined {
    for (const m of this.renamingDirs) {
      if (
        within(at, m.from) ||
        within(at, m.to) ||
        at === parentOf(m.from) ||
        at === parentOf(m.to)
      )
        return m;
    }
    return undefined;
  }

  private async replacingTarget<T>(replaces: boolean, op: () => Promise<T>): Promise<T> {
    if (!replaces) return op();
    const { promise, resolve } = Promise.withResolvers<void>();
    const before = this.replacing;
    this.replacing = Promise.all([before, promise]).then(() => undefined);
    this.replacements++;
    this.changes++;
    try {
      return await op();
    } finally {
      this.replacements++;
      this.changes++;
      resolve();
    }
  }

  private async modified(path: string): Promise<number> {
    const handle = await this.handle(path);
    return handle.kind === 'file' ? (await this.snapshot(handle)).lastModified : 0;
  }

  private async restamp(path: string, copies: Copies): Promise<void> {
    if (copies.size === 0) return;
    const copied = [...copies];
    const entries = await this.meta.get(copied.map(([rest]) => path + rest));
    for (const [i, [rest, { before, made }]] of copied.entries()) {
      if (entries[i]?.mtimeFor !== before) continue;
      const mtimeFor = (await this.io(made.getFile())).lastModified;
      await this.meta.update(path + rest, (entry) => entry && { ...entry, mtimeFor });
    }
  }

  private async place(
    handle: Handle,
    dir: FileSystemDirectoryHandle,
    name: string,
    copies: Copies,
    admitted: boolean
  ) {
    if (await this.moved(handle, dir, name, admitted)) return true;
    if (!admitted) {
      if (this.privateRename) throw PRIVATE_COPY;
      throw fsError('EBUSY', name);
    }
    const before = this.fileMoves;
    try {
      await this.copy(handle, dir, name, { copies, keepSource: this.usesPathMarks() });
      await copies.manifest?.flush();
    } catch (err) {
      if (
        !(err instanceof DirectoryPreparationError) &&
        (err as { code?: string }).code !== 'EEXIST' &&
        handle.kind === 'directory' &&
        this.fileMoves === before
      ) {
        await this.io(dir.removeEntry(name, { recursive: true }));
      }
      throw translate(err, name);
    }
    return false;
  }

  private fileMoves = 0;

  private async moved(
    handle: Handle,
    dir: FileSystemDirectoryHandle,
    name: string,
    canCopyLocked: boolean
  ) {
    const move = (handle as Handle & MovableHandle).move;
    if (!move) return false;
    for (let attempt = 0; ; attempt++) {
      this.others++;
      try {
        await move.call(handle, dir, name);
        return true;
      } catch (err) {
        const error = err as { name?: string; code?: unknown } | null;
        if (
          error?.name === 'NotSupportedError' ||
          error?.code === 'ENOTSUP' ||
          error?.code === 'EOPNOTSUPP'
        )
          return false;
        if (!LOCKED.has(error?.name ?? '')) throw translate(err, name, 'write');
        if (canCopyLocked) return false;
        const delay = SYNC_BACKOFF_MS[attempt];
        if (handle.kind !== 'file' || delay === undefined) throw fsError('EBUSY', name);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  private async moveBoundChild(
    file: FileSystemFileHandle & MovableHandle,
    dir: FileSystemDirectoryHandle,
    name: string
  ) {
    if (!file.move) return false;
    try {
      await file.move(dir, name);
    } catch (err) {
      const error = err as { name?: string; code?: string };
      if (
        error?.name === 'NotSupportedError' ||
        error?.code === 'ENOTSUP' ||
        error?.code === 'EOPNOTSUPP'
      )
        return false;
      throw err;
    }
    return true;
  }

  private async moveChild(
    file: FileSystemFileHandle & MovableHandle,
    dir: FileSystemDirectoryHandle,
    name: string
  ): Promise<boolean> {
    if (!file.move) return false;
    this.others++;
    try {
      await file.move(dir, name);
    } catch {
      return false;
    }
    this.fileMoves++;
    return true;
  }

  private stableTargetId(path: string) {
    return (
      this.root as FileSystemDirectoryHandle & { directoryIdAt?(p: string): string | undefined }
    ).directoryIdAt?.(path);
  }

  private stableTarget(to: string) {
    return canPrepareDirectory(this.root) ? to : undefined;
  }
  private stableFormat(): Pick<RenameRecord, 'preparedDirectories'> {
    return canPrepareDirectory(this.root) ? { preparedDirectories: true } : {};
  }

  private newCopyDirectory(
    parent: FileSystemDirectoryHandle,
    name: string,
    copies: Copies | undefined,
    rest: string
  ) {
    return copies?.preparedTarget
      ? this.preparedDirectory(parent, name, copies, rest, false)
      : this.copyDirectory(parent, name);
  }

  private preparedDirectory(
    parent: FileSystemDirectoryHandle,
    name: string,
    copies: Copies,
    rest: string,
    replay: boolean
  ) {
    return preparedDirectory(
      this.root,
      parent,
      name,
      copies.preparedTarget! + rest,
      copies.manifest!,
      rest,
      replay
    );
  }

  private async copyDirectory(parent: FileSystemDirectoryHandle, name: string) {
    if (canClaimChild(parent)) {
      const claimed = await claimChild(parent, name, 'directory');
      if (!claimed) throw fsError('EEXIST', name);
      return claimed;
    }
    if (await this.handleExists(parent, name)) throw fsError('EEXIST', name);
    return this.io(parent.getDirectoryHandle(name, { create: true }));
  }

  private async copy(
    handle: Handle,
    dir: FileSystemDirectoryHandle,
    name: string,
    options: { copies?: Copies; restoring?: true; keepSource?: boolean } = {},
    rest = ''
  ): Promise<void> {
    if (handle.kind === 'file') {
      if (options.restoring && (await this.handleExists(dir, name))) return;
      if (options.copies) options.copies.fileStarted = true;
      if (options.copies?.rollForward) {
        if (await this.moveBoundChild(handle, dir, name)) return;
      } else if (!options.keepSource && (await this.moveChild(handle, dir, name))) return;
      return this.copyBytes(handle, dir, name, options, rest);
    }
    await options.copies?.manifest?.record(await copiedEntry(handle, rest));
    const target = options.restoring
      ? await this.io(dir.getDirectoryHandle(name, { create: true }))
      : await this.newCopyDirectory(dir, name, options.copies, rest);
    const keep =
      !options.copies?.preparedTarget &&
      (await options.copies?.manifest?.bindDirectory(rest, target));
    const nested =
      keep && !options.copies?.rollForward && !options.keepSource
        ? { ...options, keepSource: true }
        : options;
    this.others++;
    for await (const child of handle.values()) {
      await this.copy(child, target, child.name, nested, `${rest}/${child.name}`);
    }
  }

  private async copyBytes(
    handle: FileSystemFileHandle,
    dir: FileSystemDirectoryHandle,
    name: string,
    options: { copies?: Copies },
    rest: string
  ): Promise<void> {
    const file = await this.io(handle.getFile());
    await options.copies?.manifest?.record(await copiedEntry(handle, rest, file));
    const at = options.copies?.manifest?.portablePath(rest);
    let made: FileSystemFileHandle;
    if (at) made = await this.locked(at, () => this.publishPortable(dir, name, at, file), dir);
    else {
      made = await this.io(dir.getFileHandle(name, { create: true }));
      await this.writeCopy(made, file);
    }
    options.copies?.set(rest, {
      before: options.copies.get(rest)?.before ?? file.lastModified,
      made,
    });
  }

  private scratchDirectoryLock() {
    return this.lockPrefix + 'scratch-directory';
  }

  private async claimScratch(lock: LockManagerLike, stage: string) {
    let claim!: { scratch: FileSystemDirectoryHandle; tmp: FileSystemFileHandle };
    await lock.request(this.scratchDirectoryLock(), async () => {
      const scratch = await this.root.getDirectoryHandle(UNLINKED_DIR, { create: true });
      if (await this.handleExists(scratch, stage)) throw fsError('EEXIST', stage);
      claim = { scratch, tmp: await scratch.getFileHandle(stage, { create: true }) };
    });
    return claim;
  }

  private async publishPortable(
    dir: FileSystemDirectoryHandle,
    name: string,
    at: string,
    file: File
  ): Promise<FileSystemFileHandle> {
    const lock = this.locks;
    if (!lock) throw fsError('EBUSY', at);
    if (canClaimChild(dir)) {
      const made = await publishFile(dir, name, file);
      if (!made) throw fsError('EEXIST', at);
      return made;
    }
    const stage = SHARED_PREFIX + crypto.randomUUID().replaceAll('-', '');
    let made!: FileSystemFileHandle;
    await lock.request(keptLock('/' + UNLINKED_DIR + '/' + stage), async () => {
      const { scratch, tmp } = await this.claimScratch(lock, stage);
      let placed = false;
      try {
        const move = (tmp as FileSystemFileHandle & MovableHandle).move;
        if (!move) throw fsError('EBUSY', at);
        await this.writeCopy(tmp, file);
        if (await this.handleExists(dir, name)) throw fsError('EEXIST', at);
        await move.call(tmp, dir, name);
        placed = true;
        made = await dir.getFileHandle(name);
      } finally {
        if (!placed) await scratch.removeEntry(stage).catch(nothing);
      }
    });
    return made;
  }

  private async writeCopy(made: FileSystemFileHandle, file: File) {
    const writable = await this.io(made.createWritable());
    try {
      await writable.write(file);
      await writable.close();
    } catch (err) {
      await writable.abort().catch(nothing);
      throw err;
    }
  }

  async symlink(target: string, path: string, owner?: NewOwner): Promise<void> {
    if (overPath(target)) throw fsError('ENAMETOOLONG', path);
    const parent = await this.exactly(() => this.locate(parentOf(path), true));
    if (parent.handle?.kind !== 'directory') throw fsError('ENOTDIR', path);
    const at = resolvePath(parent.path, baseOf(path));
    this.refuse(at);
    if (
      await this.exactly(() => this.locate(at, false)).then(
        () => true,
        (err) => !missing(err)
      )
    ) {
      throw fsError('EEXIST', path);
    }
    const now = Date.now();
    const fields = await this.newFields(at, owner && { uid: owner.uid, gid: owner.gid }, false);
    await this.entering(at, () =>
      this.meta.update(at, (entry) => ({
        path: at,
        link: target,
        dir: parent.path,
        ino: entry?.vacated && entry.ino !== undefined ? entry.ino : inodeOf(at),
        mtimeMs: now,
        ctimeMs: now,
        ...fields,
      }))
    );
    this.touch(directoryStamp(), parent.path);
  }

  async realpath(path: string, follow: boolean): Promise<string> {
    return (await this.locate(path, follow)).path;
  }

  async readlink(path: string): Promise<string> {
    const found = await this.locate(path, false);
    if (found.link) return found.link.link as string;
    throw fsError('EINVAL', path);
  }

  async chmod(path: string, mode: number): Promise<void> {
    const found = await this.locate(path, true);
    this.refuse(found.path);
    const [known] = await this.meta.get([found.path]);
    const directory = found.handle?.kind === 'directory';
    if ((this.mode(found.path, directory, known) & PERM_MASK) === (mode & PERM_MASK)) return;
    const ctimeMs = Date.now();
    const stamp = directory ? directoryStamp(ctimeMs) : undefined;
    await this.meta.update(found.path, (entry) => ({
      ...entry,
      path: found.path,
      mode: mode & PERM_MASK,
      ...(stamp ? dirCtime(entry, stamp) : { ctimeMs }),
    }));
  }

  async utimes(path: string, atime: Date, mtime: Date): Promise<void> {
    await swapped(async () => this.setTimes(await this.locate(path, true), atime, mtime));
  }

  async lutimes(path: string, atime: Date, mtime: Date): Promise<void> {
    await swapped(async () => this.setTimes(await this.locate(path, false), atime, mtime));
  }

  private async setTimes(found: Located, atime: Date, mtime: Date): Promise<void> {
    this.refuse(found.path);
    const { link } = found;
    if (link) {
      const ctimeMs = Date.now();
      await this.meta.update(found.path, (entry) => ({
        ...link,
        ...entry,
        atimeMs: atime.getTime(),
        mtimeMs: mtime.getTime(),
        ctimeMs,
      }));
      return;
    }
    const handle = found.handle as Handle;
    const file = handle.kind === 'file' ? await this.io(handle.getFile()) : undefined;
    this.dropDirTime(found.path);
    this.fileTimes.delete(found.path);
    const ctimeMs = Date.now();
    const stamp = handle.kind === 'directory' ? directoryStamp(ctimeMs) : undefined;
    await this.meta.update(found.path, (entry) => ({
      ...entry,
      path: found.path,
      atimeMs: atime.getTime(),
      ...(stamp ? dirCtime(entry, stamp) : { ctimeMs, timesAt: ctimeMs, timesBy: this.id }),
      ...(stamp && directoryOrder(entry, 'mtimeAt') >= stamp.order
        ? {}
        : {
            mtimeMs: mtime.getTime(),
            mtimeFor: file?.lastModified ?? 0,
            ...(stamp && { mtimeAt: stamp.order }),
          }),
    }));
  }

  private async present(paths: readonly string[]): Promise<(path: string) => Promise<boolean>> {
    type Listing = Map<string, FileSystemHandle> | undefined | null;
    const listed = new Map<string, Promise<Listing>>();
    const done = new Map<string, Listing>();
    const list = (dir: string): Promise<Listing> => {
      const known = listed.get(dir);
      if (known !== undefined) return known;
      const listing = (async (): Promise<Listing> => {
        const above = dir === '/' ? undefined : await list(parentOf(dir));
        if (above === null) return null;
        const handle = dir === '/' ? this.root : above?.get(baseOf(dir));
        if (handle?.kind !== 'directory') return undefined;
        this.calls++;
        const children = new Map<string, FileSystemHandle>();
        try {
          for await (const child of (handle as FileSystemDirectoryHandle).values())
            children.set(child.name, child);
        } catch {
          return null;
        }
        return children;
      })().then((children) => {
        done.set(dir, children);
        return children;
      });
      listed.set(dir, listing);
      return listing;
    };
    const dirs = [...new Set(paths.filter((p) => split(p).length > 0).map(parentOf))];
    let next = 0;
    const lister = async () => {
      while (next < dirs.length) await list(dirs[next++] as string);
    };
    await Promise.all(Array.from({ length: Math.min(RECONCILE_LISTINGS, dirs.length) }, lister));
    return async (path) => {
      if (split(path).length === 0) return true;
      const listing = done.get(parentOf(path));
      if (listing === null) return this.real(path);
      return listing?.has(baseOf(path)) === true;
    };
  }

  async reconcile(): Promise<number> {
    if (this.remote && (await this.remote.peered())) {
      await this.orphans();
      return 0;
    }
    await this.finishRenames();
    let removed = 0;
    const entries = await this.meta.all();
    const carried = new Set(entries.filter((e) => !e.vacated).map((e) => e.ino));
    const deferred = [...this.stalled.values()];
    const checked = entries.filter(
      (e) =>
        !e.rename &&
        !e.copyStamp &&
        !e.replayDirectory &&
        !e.replayPath &&
        !(e.vacated && carried.has(inodeOf(e.path))) &&
        !deferred.some((r) => within(e.path, r.from) || within(e.path, r.to))
    );
    const real = await this.present(
      checked.flatMap((e) => (e.link === undefined ? [e.path] : [e.path, parentOf(e.path)]))
    );
    for (const entry of checked) {
      const stale =
        entry.link === undefined
          ? !(await real(entry.path))
          : (await real(entry.path)) || !(await real(parentOf(entry.path)));
      if (!stale) continue;
      const seen = JSON.stringify(entry);
      await this.meta.update(entry.path, (now) =>
        now === undefined || JSON.stringify(now) === seen ? undefined : now
      );
      removed++;
    }
    return removed;
  }
}

function removedDirectory(value: unknown): FsStat | undefined {
  const st = value as Partial<FsStat> | undefined;
  if (
    st?.isDirectory === true &&
    typeof st.directoryPath === 'string' &&
    Number.isSafeInteger(st.ino) &&
    st.mtime instanceof Date &&
    st.atime instanceof Date &&
    st.ctime instanceof Date
  )
    return st as FsStat;
  return undefined;
}

function movedOf(moved: unknown): { from: string; to: string; order?: number } | undefined {
  const m = moved as { from?: unknown; to?: unknown; order?: unknown } | undefined;
  return typeof m?.from === 'string' && typeof m.to === 'string' && !within(m.to, m.from)
    ? {
        from: m.from,
        to: m.to,
        ...(typeof m.order === 'number' && Number.isSafeInteger(m.order) && { order: m.order }),
      }
    : undefined;
}

function nothing(): undefined {
  return undefined;
}

function touches(
  at: string,
  trees: ReadonlyArray<readonly [string, string]>,
  listing = true,
  removing = false
): boolean {
  return trees.some(
    ([from, to]) =>
      within(at, from) ||
      within(at, to) ||
      (listing && (at === parentOf(from) || at === parentOf(to))) ||
      (removing && (at === '/' || within(from, at) || within(to, at)))
  );
}

function byIntent(a: MetaEntry, b: MetaEntry): number {
  return (
    (a.rename as NonNullable<MetaEntry['rename']>).at -
    (b.rename as NonNullable<MetaEntry['rename']>).at
  );
}

const PLAIN = {
  lstat: OpfsFs.prototype.lstat,
  rm: OpfsFs.prototype.rm,
  realpath: OpfsFs.prototype.realpath,
};

const READS = [
  'stat',
  'lstat',
  'exists',
  'readFile',
  'readFileBuffer',
  'pread',
  'readdir',
  'readdirStat',
  'readlink',
  'realpath',
  'version',
  'readVersioned',
] as const;
const WRITES = [
  'append',
  'copyFile',
  'writeFile',
  'pwrite',
  'truncate',
  'writeSession',
  'mkdir',
  'rm',
  'link',
  'rename',
  'symlink',
  'chmod',
  'utimes',
  'lutimes',
  'chown',
] as const;

{
  const proto = OpfsFs.prototype as unknown as Record<
    string,
    (...args: unknown[]) => Promise<unknown>
  >;
  const inner = proto.createExclusive as (...args: unknown[]) => Promise<unknown>;
  proto.createExclusive = function (this: OpfsFs, ...args: unknown[]) {
    return this.creationOp('createExclusive', args, inner);
  };
}

for (const [names, op] of [
  [READS, 'read'],
  [WRITES, 'write'],
] as const) {
  for (const name of names) {
    const proto = OpfsFs.prototype as unknown as Record<
      string,
      (...args: unknown[]) => Promise<unknown>
    >;
    const inner = proto[name] as (...args: unknown[]) => Promise<unknown>;
    proto[name] = async function (this: OpfsFs, ...args: unknown[]) {
      try {
        if (name === 'mkdir') {
          const options = args[1] as MkdirOptions | undefined;
          if (!options?.recursive || options.parent)
            return await this.creationOp(name, args, inner);
        }
        if (this.privateRename) return await this.privateOp(name, args, inner);
        if (op === 'read') await this.settledRename(args[0]);
        if (this.amongPeers() || name === 'writeSession')
          return await this.peerOp(name, args, inner);
        return await this.alonePlain(name, inner, args);
      } catch (err) {
        throw translate(err, String(args[0]), op, false);
      }
    };
  }
}
