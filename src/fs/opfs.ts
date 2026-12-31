import { WakingLimits } from '../waking-limit.ts';
import { SHARED_TTL_MS } from './changes.ts';
import { devCreation, generatedDev } from './dev-removal.ts';
import { FileBindings } from './file-bindings.ts';
import {
  type Arriving,
  arrive,
  arrived,
  type Given,
  type Handed,
  handedRights,
  handOver,
  hasRights,
  leavesOpen,
  leftRights,
  narrowed,
  olderTopAlone,
  retract,
  rightsOf,
  sameRights,
  sentFolder,
  sentWhole,
  stillGiven,
  takeBack,
  topAlone,
  untouched,
  withRights,
} from './handed-rights.ts';
import { type HeldFile, HeldFiles } from './held-files.ts';
import { KeptRights, type Rights } from './kept-rights.ts';
import { checkLanding } from './landing.ts';
import { bindDirectory, canClaimChild, claimChild, directoryAt, stillAt } from './legacy-copy.ts';
import {
  fillMissing,
  type Migration,
  matchingChildren,
  publishFile,
  sameMigration,
  samePhase,
} from './legacy-partial.ts';
import { longParent, overName, overPath } from './limits.ts';
import {
  CLOSED_GONE,
  freshInode,
  type LateMove,
  MemoryMeta,
  type MetaChange,
  type MetaEntry,
  type MetaMoveGuard,
  type MetaMoveRoot,
  type MetaStore,
  type MetaTransactions,
  type MetaUpdate,
  rowsAfterMove,
  vacatedAt,
} from './meta.ts';
import { Invalidations } from './meta-reads.ts';
import { decodeText, nameSize } from './name-bytes.ts';
import { noticeOf } from './notice.ts';
import { type NprocStore, nprocStore } from './nproc.ts';
import { openAccess } from './open-access.ts';
import { crossesReplay, OrphanPass } from './orphan-pass.ts';
import { chain, inherit, ownOf, ROOT_OWNER, sameOwner } from './owners.ts';
import { PathMap, SpelledMap } from './path-map.ts';
import { PrivatePaths, PrivateRename } from './private-rename.ts';
import { holdsProtected, isProtected } from './protect.ts';
import { type FileOwner, type QuotaLocks, Quotas, type QuotaUsage } from './quota.ts';
import {
  type HoldAsk,
  type HoldOutcome,
  HoldYield,
  type Joining,
  type KeepHandlers,
  type LockManagerLike,
  lockManager,
  type PeerRename,
  RENAME_ACK_MAX_MS,
  type Releasing,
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
  type CopyRecord,
  manifestRoot,
  type RecordCopy,
  RenameManifest,
  storedStamps,
} from './rename-manifest.ts';
import { isContentOf, isGlanceOf, isUnsure, stampOf } from './replaced.ts';
import type { Room } from './room.ts';
import { anySpelling } from './spelling.ts';
import {
  acrossLink,
  askRoom,
  type BoundOptions,
  type CheckedParent,
  type CopyOptions,
  type DirectoryEntry,
  type DirectoryMatch,
  type DirectoryMode,
  directoryRef,
  type FsStat,
  fileRef,
  fsError,
  inodeOf,
  isOutdated,
  type KernelFs,
  type MkdirOptions,
  type NewOwner,
  normalizePath,
  type Owner,
  type OwnerChange,
  outdated,
  type PeerKeeps,
  type Peers,
  type Perm,
  type PwriteOptions,
  type Reach,
  type Reaching,
  type RmOptions,
  reach,
  reachOf,
  redirected,
  resolvePath,
  type TruncateOptions,
} from './types.ts';
import { PathGate, UNLINKED_DIR } from './unlinked.ts';
import { view } from './view.ts';
import { bytesSource, fileSource, gone, ReadGate, type Source, WriteAside } from './write-aside.ts';

const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;
const S_IFLNK = 0o120000;
const S_IFSOCK = 0o140000;
const S_IFIFO = 0o010000;
const PERM_MASK = 0o7777;
const BOUND_ATTEMPTS = 8;

type DirectoryIds = FileSystemDirectoryHandle & {
  directoryIdAt?(path: string): string | undefined;
  readonly freeDirectoryIds?: boolean;
};
const S_ISGID = 0o2000;
const READ_ATTEMPTS = 3;
const COPY_PART = 4 * 1024 * 1024;
const PART_MS = 1000;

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
const HOLD_ENDS = 4096;
const STALE: ReadonlySet<string> = new Set(['NotFoundError', 'TypeMismatchError']);
const REPLACED_ATTEMPTS = 4;
const RECONCILE_LISTINGS = 8;
const COUNTED_AT_ONCE = 16;
const COUNT_PASSES = 8;
const EXECUTABLE = /\/node_modules\/(?:@[^/]+\/)?[^/]+\/bin\//;

type Handle = FileSystemFileHandle | FileSystemDirectoryHandle;

interface MovableHandle {
  move?(parent: FileSystemDirectoryHandle, name: string): Promise<void>;
}

const RENAMES = '/.slicc-renames';
const HIDDEN = `/${UNLINKED_DIR}`;
const STAGED = /^\.(.+)\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const ORDINARY_KEPT = 1024;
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
const CONTENTS = new Set(['readFileBuffer', 'pread', 'pwrite', 'append', 'truncate']);
const TO_SECOND = new Set(['rename', 'link', 'copyFile', 'symlink']);
const CHANGES_RIGHTS = new Set(['chmod', 'chown', 'utimes', 'lutimes', 'rm']);
const CLOCK_SLACK_MS = 5000;
const RETRY = Symbol('retry');
const MEETINGS = 4;
const MET: ReadonlySet<unknown> = new Set([
  'NotFoundError',
  'UnknownError',
  'TypeMismatchError',
  'InvalidModificationError',
]);
const PRIVATE_COPY = Symbol('private-copy');
const UNBOUND = Symbol('unbound');
const PRIVATE_NATIVE = Symbol('private-native');
const ACK_SAMPLES = 4096;
const INTENT_POLL_MS = 5;
const SOURCE_RETRY_MS = 250;
const SOURCE_BACKOFF_MS = 1000;
const MAX_REPLAY_BACKOFF_MS = 60000;
const TRY_AGAIN_MS = 3000;
const REPLACE_WAIT_MS = 500;
const LATE_MOVE_MS = 250;
const LOOK_AGAIN_MS = 5000;
const LATE_MOVES = 'late-move';
const MAKE_TRIES = 5;
const RECORD_TRIES = 8;
const TRY_WAIT_MS = 1000;
const TRY_AGAIN_SHARE = 10;
const CLEAR_WAIT_MS = 10_000;
type RenameRecord = NonNullable<MetaEntry['rename']>;
type ReplayWait = NonNullable<RenameRecord['retry']>;
type LeftRename = MetaEntry & { rename: RenameRecord };
type Leg = Pick<RenameRecord, 'from' | 'to'>;
function noRoom(err: unknown): boolean {
  const { code, name } = (err ?? {}) as { code?: unknown; name?: unknown };
  return code === 'ENOSPC' || name === 'QuotaExceededError';
}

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

class Copies extends Map<
  string,
  { before: number; made: FileSystemFileHandle; source?: FileSystemFileHandle }
> {
  manifest?: RenameManifest;
  left: Rights | undefined;

  constructor(meta: MetaStore, intent?: string, kept?: CopyRecord) {
    super();
    if (intent) this.manifest = new RenameManifest(meta, intent, kept);
  }

  async leftBehind(to: string): Promise<Partial<MetaEntry>> {
    const copyCommit = await this.manifest?.marker(to);
    return copyCommit ? { ...this.left, copyCommit } : {};
  }

  async mark(from: string, to: string) {
    return { ...vacatedAt(from), ...(await this.leftBehind(to)) };
  }
}
type RenameRoot = NonNullable<NonNullable<MetaEntry['rename']>['root']>;
type Stamp = { size?: number; mtime?: number };
interface Unmoved {
  only(change: MetaChange): MetaChange;
  held(): void;
}
interface Handing {
  target?: Handle | undefined;
  intent?: string | undefined;
  staged?: boolean;
  ino?: number;
}
interface GivenRights {
  left: Rights;
  started?: MetaEntry | undefined;
  undo: () => Promise<void>;
  refused?: () => Promise<unknown>;
  hold?: () => Promise<void>;
  again?: () => Promise<unknown>;
}
type Discard = () => Promise<boolean>;
interface PrivateSwap {
  from: string;
  to: string;
  root: RenameRoot;
  emptyBackup: string;
  replaced: Rights;
}

const namedBy = (name: string, args: unknown[]) =>
  (name === 'symlink' ? args.slice(1, 2) : args.slice(0, PAIRED.has(name) ? 2 : 1)).map((path) =>
    normalizePath(String(path))
  );

function stagedFolder({ from, to, home, sourceCleanup }: RenameRecord): string | undefined {
  const name = STAGED.exec(baseOf(from))?.[1];
  const known = home !== undefined || sourceCleanup !== undefined;
  const own = name === baseOf(to) && parentOf(from) === parentOf(to);
  return name !== undefined && (known || own) ? from : undefined;
}

const unfinishedAt = ({ from, to, home, sourceCleanup }: RenameRecord, path: string) =>
  sourceCleanup === undefined && [from, to, home].includes(path);

const takesWhatIsAt = (
  { from, home, emptyBackup, root }: RenameRecord,
  path: string,
  ino: number | undefined
) =>
  from === path ||
  (home === undefined && emptyBackup === undefined) ||
  (ino !== undefined && ino === root?.ino);

function needsCopy(handle: Handle, swap: boolean): boolean {
  return swap || (handle.kind === 'directory' && !movable(handle));
}

function sameStamp(a: Stamp | undefined, b: Stamp | undefined): boolean {
  return a?.size !== undefined && a.size === b?.size && a.mtime === b.mtime;
}

function modeOf({ mode }: Rights): Pick<Rights, 'mode'> {
  return mode === undefined ? {} : { mode };
}

function movable(handle: Handle): boolean {
  return typeof (handle as Handle & MovableHandle).move === 'function';
}

interface CachedDirectory {
  handle: FileSystemDirectoryHandle;
  observed: number;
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
  | 'moveIfVacant'
  | 'updateDurably'
  | 'quietly';

const FILE_ID_TRIES = 3;
const UNSTORED: ReadonlySet<unknown> = new Set(['ENOSPC', 'EIO']);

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
  if (meta.moveIfVacant) names.push('moveIfVacant');
  if (meta.updateDurably) names.push('updateDurably');
  if (meta.quietly) names.push('quietly');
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
  if (meta.spellings) ops.spellings = meta.spellings.bind(meta);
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

function occupied(stored: MetaEntry | undefined, linked = false): Partial<MetaEntry> {
  const entry = linked ? stored : arrived(stored);
  if (!entry?.vacated) return entry ?? {};
  const { vacated: _, copyCommit: _copy, ...kept } = entry;
  return kept;
}

function newRecord(path: string, entry: MetaEntry | undefined): Partial<MetaEntry> {
  if (!entry || entry.vacated) return occupied(entry);
  const made = freshInode(path);
  return entry.taken ? { ino: made, taken: true, made } : { made };
}

const occupiedAt = (_path: string, entry: MetaEntry | undefined) => occupied(entry);

function numbering(owner: NewOwner | undefined, record: typeof newRecord): typeof newRecord {
  const numbered = owner?.numbered;
  if (!numbered) return record;
  return (path, entry) => {
    const row = record(path, entry);
    numbered(row.ino ?? inodeOf(path));
    return row;
  };
}

const landed = (entry: MetaEntry | undefined): boolean =>
  entry !== undefined &&
  !entry.vacated &&
  (entry.arriving !== undefined || entry.ino !== undefined);

const numberAt = (path: string, row: MetaEntry | undefined) => row?.ino ?? inodeOf(path);

function startedWith(
  path: string,
  started: MetaEntry | undefined,
  row: MetaEntry | undefined
): boolean {
  if (!started || !row) return started === row;
  const known =
    started.ino === undefined
      ? numberAt(path, row) === inodeOf(path) && sameRights(row, rightsOf(started))
      : row.ino === started.ino;
  return (
    known &&
    row.made === started.made &&
    row.vacated === started.vacated &&
    row.link === started.link &&
    JSON.stringify(row.arriving) === JSON.stringify(started.arriving)
  );
}

function sameFile(a: MetaEntry | undefined, b: MetaEntry | undefined): boolean {
  const facts = (row: MetaEntry | undefined) => [
    row?.ino,
    row?.made,
    row?.vacated,
    row?.link,
    row?.arriving,
    rightsOf(row),
  ];
  return JSON.stringify(facts(a)) === JSON.stringify(facts(b));
}

function linkInode(path: string, entry: MetaEntry | undefined, carried: boolean) {
  const taken = entry?.taken === true || carried;
  const vacant = entry?.vacated ? entry.ino : undefined;
  return {
    ino: vacant ?? (taken ? freshInode(path) : inodeOf(path)),
    ...(taken && { taken }),
  };
}

interface DirectoryStamp {
  ms: number;
  order: number;
  ino?: number | undefined;
  file?: true;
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

function createdTime(
  path: string,
  entry: MetaEntry | undefined,
  stamp: DirectoryStamp
): MetaEntry | undefined {
  if (!stamp.file) return directoryTime(path, entry, stamp);
  return { ...entry, path, ctimeMs: Math.max(entry?.ctimeMs ?? 0, stamp.ms) };
}

function statTimes(
  meta: MetaEntry | undefined,
  touched: DirectoryStamp | number | undefined,
  modified?: number
) {
  const base = modified ?? 0;
  const saved = meta?.mtimeFor === base ? (meta.mtimeMs ?? base) : base;
  const pending = typeof touched === 'number' ? touched : touched?.ms;
  if (typeof touched === 'object' && touched.file) {
    const ctime = Math.max(touched.ms, meta?.ctimeMs ?? 0, base);
    return {
      mtime: new Date(saved),
      atime: new Date(meta?.atimeMs ?? saved),
      ctime: new Date(ctime),
    };
  }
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

interface DirRename {
  from: string;
  to: string;
  done: Promise<void>;
}

class ListingAfter {
  readonly done: Promise<void>;

  constructor(move: DirRename) {
    this.done = move.done;
  }
}

function crosses(move: DirRename, at: string): boolean {
  return (
    within(at, move.from) ||
    within(at, move.to) ||
    at === parentOf(move.from) ||
    at === parentOf(move.to)
  );
}

interface Positioned {
  write(at: number, bytes: Uint8Array): unknown;
  truncate(size: number): unknown;
  grow(size: number): unknown;
}

const UNCHANGED = Symbol('unchanged');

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

const inPlace = (handle: FileSystemFileHandle) => 'createSyncAccessHandle' in handle;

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
  createSyncAccessHandle(options?: { mode?: string }): Promise<SyncAccess>;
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
  if (!(handle as Partial<SyncCapable>).createSyncAccessHandle) return undefined;
  for (let attempt = 0; ; attempt++) {
    try {
      return await openAccess(handle as SyncCapable, { mode: 'readwrite-unsafe' });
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

function lockedOut(err: unknown): boolean {
  const error = err as { name?: unknown; code?: unknown } | null;
  return error?.code === 'EBUSY' || LOCKED.has(error?.name as string);
}

function cutBack(access: SyncAccess, size: number, end: number): void {
  try {
    const now = access.getSize?.() ?? size;
    if (now > size && now <= end) access.truncate(size);
  } catch {}
}

function accessed(access: SyncAccess, op: (io: Positioned) => unknown): void {
  const extent = new Extent();
  op({
    write: (at, bytes) => {
      const end = at + bytes.length;
      const size = access.getSize?.() ?? end;
      const inside = Math.min(bytes.length, Math.max(0, size - at));
      try {
        writeAll(access, at + inside, bytes.subarray(inside));
        writeAll(access, at, bytes.subarray(0, inside));
      } catch (err) {
        cutBack(access, size, end);
        throw err;
      }
      extent.wrote(end);
    },
    truncate: (n) => {
      access.truncate(n);
      extent.cut(n);
    },
    grow: (n) => {
      if (!access.getSize) throw fsError('ENOTSUP', 'grow');
      if (access.getSize() >= n) return;
      writeAll(access, n - 1, new Uint8Array(1));
      extent.wrote(n);
    },
  });
  access.flush();
  if (access.getSize) extent.check(access.getSize());
}

async function positioned(
  handle: FileSystemFileHandle,
  op: (io: Positioned) => unknown,
  store: (access: SyncAccess) => Promise<void>,
  opened: () => Promise<void>,
  growing = false
) {
  const extent = new Extent();
  const access = await openSync(handle);
  if (access) {
    try {
      await store(access);
    } finally {
      access.close();
    }
    return;
  }
  if (growing && 'createSyncAccessHandle' in handle) throw fsError('EBUSY', handle.name);
  const writable = await handle.createWritable({ keepExistingData: true });
  try {
    await opened();
    const done = await op({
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
      grow: async (n) => {
        if ((await handle.getFile()).size >= n) return UNCHANGED;
        await writable.truncate(n);
        extent.cut(n);
      },
    });
    if (done === UNCHANGED) return await writable.abort();
  } catch (err) {
    await writable.abort();
    throw err;
  }
  await writable.close();
  if (extent.big() || !inPlace(handle)) extent.check((await handle.getFile()).size);
}

export interface WriteSession {
  write(at: number, bytes: Uint8Array): Promise<void>;
  truncate(size: number): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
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
  private readonly kept = new KeptRights();
  private readonly meta: MetaStore;
  readonly nproc: NprocStore;
  private readonly dirs: PathMap<CachedDirectory>;
  private readonly files: PathMap<FileSystemFileHandle>;
  private readonly absent: PathMap<{ at: number; op: number }>;
  private readonly forgets = new Invalidations();
  private lookups = 0;
  private changes = 0;
  private replacing: Promise<void> = Promise.resolve();
  private replacements = 0;
  private readonly glances = new WeakMap<
    FileSystemFileHandle,
    { at: number; op: number; file: File; changes: number }
  >();
  private readonly found = new WeakMap<FileSystemFileHandle, number>();

  private readonly channel: BroadcastChannel | undefined;
  private readonly remote: RemoteWatch | undefined;
  private readonly ranged: boolean;
  private readonly room: Room | undefined;
  private owners = false;
  private rejectLinks = false;
  private readonly mounts: { mounted?: (path: string) => boolean } = {};
  private readonly locks: LockManagerLike | undefined;
  private readonly lockPrefix: string;
  private readonly appendPrefix: string;
  private readonly growPrefix: string;
  readonly rootName: string | undefined;
  private readonly renamePrefix: string;
  readonly chmodDirectory?: KernelFs['chmodDirectory'];
  readonly statDirectory?: KernelFs['statDirectory'];
  readonly bindsFiles?: true;
  private readonly objects: boolean;
  private readonly onDisk: boolean;
  private readonly recordCopy: RecordCopy | undefined;
  private readonly aside: WriteAside | undefined;
  private readonly turnGate = new PathGate();
  private readonly readGate = new ReadGate();
  private readonly bindings = new FileBindings();

  constructor(
    root: FileSystemDirectoryHandle,
    meta: MetaStore = new MemoryMeta(),
    channel?: string,
    options: {
      ranged?: boolean;
      locks?: LockManagerLike | null;
      holdFiles?: boolean;
      room?: Room | undefined;
      onDisk?: boolean;
      recordCopy?: RecordCopy;
      aside?: boolean | undefined;
    } = {}
  ) {
    this.root = root;
    this.onDisk = options.onDisk === true;
    this.recordCopy = options.recordCopy;
    const Names = this.onDisk ? SpelledMap : PathMap;
    this.dirs = new Names();
    this.files = new Names();
    this.absent = new Names();
    const aside = options.aside === true && options.ranged === true;
    this.holding = options.holdFiles === true && channel !== undefined && !aside;
    this.objects = typeof (root as DirectoryIds).directoryIdAt === 'function';
    if (this.objects) {
      this.chmodDirectory = this.chmodBound;
      this.statDirectory = this.statBound;
      this.bindsFiles = true;
    }
    this.privateRename = channel === undefined ? new PrivateRename() : undefined;
    this.meta = this.kept.over(sidecar(meta));
    this.nproc = nprocStore(this.meta, unread);
    this.ranged = options.ranged === true;
    this.room = options.room;
    this.locks = options.locks === undefined ? lockManager() : (options.locks ?? undefined);
    if (aside)
      this.aside = new WriteAside({
        locks: this.locks,
        folder: (again) => this.hiddenFolder(again),
      });
    this.lockPrefix = `slicc-excl:${channel ?? ''}:`;
    this.appendPrefix = `slicc-append:${escapeRoot(channel ?? '')}:`;
    this.growPrefix = `slicc-grow:${escapeRoot(channel ?? '')}:`;
    this.rootName = channel;
    this.renamePrefix = `${RENAME_LOCK}${escapeRoot(channel ?? '')}:`;
    this.channel = channel === undefined ? undefined : new BroadcastChannel(channel);
    this.remote =
      channel === undefined
        ? undefined
        : new RemoteWatch(`${channel}:watch`, { locks: this.locks ?? null, holds: this.holding });
    if (this.remote) {
      this.remote.holdPausing = (ask) => this.peerPausing(ask);
      this.remote.unheld = () => void this.heldFiles.drop();
      this.remote.quiet = () => {
        const pending = [...this.inFlight];
        return this.quiet()
          .then(() => Promise.all(pending))
          .then(() => this.settle?.());
      };
      this.remote.gone = () => {
        void this.orphans();
        for (const move of [...this.peerMoves.values()]) void this.peerMoved(move);
      };
      this.remote.renaming = (rename) => this.heardRename(rename);
      this.remote.holdsChanged = () => this.holdsMoved();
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
        if (outside) void this.quota?.doubt('under').catch(nothing);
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

  private async steady(path: string, directory: boolean): Promise<void> {
    if (directory) await this.pinHeld(this.heldUnder(path));
    else await this.replacement(path);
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

  onRelease(releasing: Releasing): void {
    if (this.remote) this.remote.releasing = releasing;
  }

  joinReleases(joining: Joining): Promise<void> | undefined {
    return this.remote?.joinReleases(joining);
  }

  writesLanded(path: string): Promise<void> {
    return this.writesDrained(normalizePath(path));
  }

  private readonly holding: boolean;

  private readonly heldFiles = new HeldFiles((path) => this.heldAccess(path));

  private async heldAccess(path: string): Promise<SyncAccess | undefined> {
    const found = await this.locate(path, true).catch(() => undefined);
    if (found?.handle?.kind !== 'file') return undefined;
    return openSync(found.handle as FileSystemFileHandle);
  }

  async holdWrite(path: string): Promise<HeldFile | undefined> {
    if (!this.holding || !this.remote) return undefined;
    const found = await this.locate(path, true).catch(() => undefined);
    const handle = found?.handle;
    if (!found || handle?.kind !== 'file' || !('createSyncAccessHandle' in handle))
      return undefined;
    const [entry] = await this.meta.get([found.path]);
    if (entry?.fifo || entry?.socket) return undefined;
    if (!(await this.remote.holdsAllowed())) return undefined;
    this.heldFiles.enable();
    return this.heldFiles.hold(found.path);
  }

  async pauseHolds(path: string): Promise<((replaced: boolean) => void) | undefined> {
    if (!this.holding || this.heldFiles.size === 0) return undefined;
    const resume = await this.heldFiles.pause(normalizePath(path));
    return (replaced) => resume(replaced ? () => undefined : undefined);
  }

  private async peerPausing(ask: HoldAsk): Promise<(outcome: HoldOutcome) => void> {
    const tree = normalizePath(ask.tree);
    const resume = await this.heldFiles.pause(tree);
    const to = typeof ask.to === 'string' ? normalizePath(ask.to) : ask.to;
    const moved = (at: string) => (p: string) => at + p.slice(tree.length);
    return (outcome) => {
      if (!outcome.unknown) {
        if (outcome.at === null) resume(() => undefined);
        else if (typeof outcome.at === 'string') resume(moved(normalizePath(outcome.at)));
        else resume();
        return;
      }
      this.forget(tree);
      void this.exists(tree).then(
        (there) => resume(there || typeof to !== 'string' ? undefined : moved(to)),
        () => resume()
      );
    };
  }

  private positionedAt(
    target: string,
    handle: FileSystemFileHandle,
    op: (io: Positioned) => unknown,
    { growing = false, end = 0, may }: { growing?: boolean; end?: number; may?: Reach } = {}
  ): Promise<void> {
    const store = async (access: SyncAccess) => {
      await this.openedAs(may, target);
      if (access.getSize === undefined || access.getSize() >= end) return accessed(access, op);
      await this.lengthening(target, 'exclusive', async () => accessed(access, op));
    };
    const opened = () => this.openedAs(may, target);
    if (this.aside)
      return this.there(target).then((file) => positioned(file, op, store, opened, true));
    const apart = () =>
      this.streamed(target, handle, () => positioned(handle, op, store, opened, growing));
    if (this.heldFiles.size === 0) return apart();
    return this.heldFiles.use(target, store).then((used) => (used ? undefined : apart()));
  }

  private there(target: string): Promise<FileSystemFileHandle> {
    return this.inDir(parentOf(target), (dir) => this.io(dir.getFileHandle(baseOf(target)))).catch(
      (err: unknown) => {
        throw gone(err, target);
      }
    );
  }

  private async hiddenFolder(again: boolean): Promise<FileSystemDirectoryHandle> {
    if (again) this.forget(HIDDEN);
    try {
      return await this.dir(HIDDEN);
    } catch (err) {
      if (!missing(err)) throw err;
    }
    const owner = this.owners ? { uid: 0, gid: 0, mode: 0o700 } : undefined;
    await this.makeFolder(HIDDEN, owner).catch((err: unknown) => {
      if ((err as { code?: unknown }).code !== 'EEXIST') throw err;
    });
    return this.dir(HIDDEN);
  }

  private putAside(
    aside: WriteAside,
    target: string,
    source: Source,
    ready?: () => Promise<void>
  ): Promise<void> {
    const steps = {
      ready,
      shown: <T>(op: () => Promise<T>) => this.lengthening(target, 'exclusive', op),
      step: () => this.step(),
    };
    return this.inDir(parentOf(target), (dir) =>
      aside.whole({ dir, name: baseOf(target) }, source, steps)
    ).catch((err: unknown) => {
      throw gone(err, target);
    });
  }

  private async turn<T>(paths: readonly string[], op: () => Promise<T>): Promise<T> {
    const [first, ...rest] = paths;
    if (first === undefined) return op();
    const next = () => this.turn(rest, op);
    const { locks } = this;
    if (!locks || !this.remote) return this.turnGate.run(first, next);
    let result!: T;
    await locks.request(`${this.appendPrefix}${first}`, async () => {
      result = await next();
    });
    return result;
  }

  private renaming<T>(from: string, to: string, op: () => Promise<T>): Promise<T> {
    if (!this.aside) return op();
    return this.turn([from, to].sort(), () => this.lengthening(to, 'exclusive', op));
  }

  private lengthening<T>(
    physical: string,
    mode: 'shared' | 'exclusive',
    op: () => Promise<T>
  ): Promise<T> {
    const among = () => this.lengtheningAmongPeers(physical, mode, op);
    return this.aside ? this.readGate.run(physical, mode, among) : among();
  }

  private async lengtheningAmongPeers<T>(
    physical: string,
    mode: 'shared' | 'exclusive',
    op: () => Promise<T>
  ): Promise<T> {
    if (!this.locks || !this.remote || !this.shared()) return op();
    let result!: T;
    await this.locks.request(`${this.growPrefix}${physical}`, { mode }, async () => {
      result = await op();
    });
    return result;
  }

  private bytesOf(
    physical: string,
    handle: FileSystemFileHandle,
    from = 0,
    to?: number
  ): Promise<{ file: { size: number; lastModified: number }; bytes: Uint8Array }> {
    return this.lengthening(physical, 'shared', async () => {
      const file = await this.io(handle.getFile());
      const { size, lastModified } = file;
      const part = to === undefined ? file : file.slice(from, to);
      return { file: { size, lastModified }, bytes: new Uint8Array(await part.arrayBuffer()) };
    });
  }

  private readonly streams = new Map<string, Promise<unknown>>();

  private streamed<T>(
    target: string,
    handle: FileSystemFileHandle,
    op: () => Promise<T>
  ): Promise<T> {
    if ('createSyncAccessHandle' in handle) return op();
    const run = (this.streams.get(target) ?? Promise.resolve()).then(op);
    const settled = run.catch(() => undefined);
    this.streams.set(target, settled);
    void settled.then(() => {
      if (this.streams.get(target) === settled) this.streams.delete(target);
    });
    return run;
  }

  private contents(
    target: string,
    handle: FileSystemFileHandle,
    size: () => number,
    op: () => Promise<void>
  ): Promise<void> {
    if (this.aside) return this.endingAt(target, () => this.sized(target, handle, size, op));
    const whole = async () => {
      await op();
      const want = size();
      if (inPlace(handle) && want < CHECKED_BYTES) return;
      if ((await handle.getFile()).size < want) throw unstored();
    };
    if (inPlace(handle)) return this.sized(target, handle, size, () => this.held(target, whole));
    return this.endingAt(target, () =>
      this.sized(target, handle, size, () =>
        this.held(target, () => this.streamed(target, handle, whole))
      )
    );
  }

  failed(err: unknown, path: unknown, op: OpfsOp): Error {
    const error = translate(err, String(path), op, false);
    if ((error as { code?: unknown }).code === 'ENOSPC') this.room?.refused();
    return error;
  }

  private async held<T>(
    tree: string,
    op: () => Promise<T>,
    moved?: (path: string) => string | undefined
  ): Promise<T> {
    let rank: string | undefined;
    for (;;) {
      try {
        return await this.heldOnce(tree, op, moved, rank);
      } catch (err) {
        if (!(err instanceof HoldYield)) throw err;
        rank = err.rank;
        await err.after;
      }
    }
  }

  private async heldOnce<T>(
    tree: string,
    op: () => Promise<T>,
    moved: ((path: string) => string | undefined) | undefined,
    rank: string | undefined
  ): Promise<T> {
    if (!this.holding || !this.remote) return op();
    const own = this.heldFiles.size > 0 ? await this.heldFiles.pause(tree) : undefined;
    const at = moved ? (moved(tree) ?? null) : undefined;
    const remote = this.remote;
    let peers: ((at?: string | null) => void) | undefined;
    let ok = false;
    try {
      if (remote.heldWithin(tree).length > 0) peers = await remote.holdRelease(tree, at, rank);
      let result: T;
      try {
        result = await op();
      } catch (err) {
        if (peers || !lockedOut(err)) throw err;
        peers = await remote.holdRelease(tree, at, rank);
        result = await op();
      }
      ok = true;
      return result;
    } finally {
      peers?.(ok ? at : undefined);
      own?.(ok ? moved : undefined);
    }
  }

  private async heldMove<T>(
    from: string,
    to: string,
    over: boolean,
    op: () => Promise<T>
  ): Promise<T> {
    const onto = over && this.heldFiles.size > 0 ? await this.heldFiles.pause(to) : undefined;
    let ok = false;
    try {
      const result = await this.held(from, op, (p) => to + p.slice(from.length));
      ok = true;
      return result;
    } finally {
      onto?.(ok ? () => undefined : undefined);
    }
  }

  announceHolds(
    add: ReadonlyArray<[string, string | undefined]>,
    drop: readonly string[],
    wait: boolean
  ): Promise<void> {
    return this.remote?.hold(add, drop, wait) ?? Promise.resolve();
  }

  peerHolds(listener: (paths: string[]) => void): void {
    this.holdsListener = listener;
  }

  private holdsListener: ((paths: string[]) => void) | undefined;
  private peerHeldNow: ReadonlySet<string> = new Set();
  private readonly holdEnds = new Map<string, number>();
  private ends = 0;
  private forgotten = 0;

  private holdsMoved(): void {
    const paths = (this.remote as RemoteWatch).peerHeldPaths();
    const now = new Set(paths);
    for (const path of this.peerHeldNow) if (!now.has(path)) this.unheld(normalizePath(path));
    this.peerHeldNow = now;
    this.holdsListener?.(paths);
  }

  private unheld(path: string): void {
    if (!this.holdEnds.has(path) && this.holdEnds.size >= HOLD_ENDS) {
      this.forgotten = this.ends;
      this.holdEnds.clear();
    }
    this.holdEnds.set(path, ++this.ends);
    const handle = this.files.get(path);
    if (handle) this.glances.delete(handle);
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

  private committed(target: string, replaced = false): void {
    this.fileTimes.delete(target);
    if (this.remote?.watched() || this.remote?.crowded()) this.remote.wrote(target, replaced);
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
    this.quota ??= this.startQuotas();
  }

  private quota: Quotas | undefined;
  private replayedEarly = false;

  private startQuotas(): Quotas {
    const { remote } = this;
    return new Quotas({
      meta: this.meta,
      root: escapeRoot(this.rootName ?? ''),
      peers: remote && {
        tab: remote.tab,
        name: remote.name,
        locks: this.locks as QuotaLocks | undefined,
        onPeer: (listener) => {
          remote.newPeer = listener;
          for (const peer of remote.peerTabs()) listener(peer);
        },
      },
      replayed: this.replayedEarly,
      owner: (path) => this.fileOwner(path),
      scan: (uids) => this.storedBy(uids),
      halfMoved: (uids) => this.halfMoved(uids),
      forget: () => this.meta.forgetTrees?.(['/']),
    });
  }

  async setUserQuota(uid: number, limit: number | undefined): Promise<void> {
    if (!this.quota) throw fsError('ENOTSUP', 'a user ceiling needs owners');
    return this.quota.set(uid, limit).catch(uncounted);
  }

  async userQuota(uid: number): Promise<QuotaUsage | undefined> {
    return this.quota?.usage(uid).catch(uncounted);
  }

  private async fileOwner(path: string): Promise<FileOwner> {
    const entries = await this.meta.get(chain(path));
    const self = entries.at(-1);
    const { uid } = ownOf(self) ?? inherit(entries.slice(0, -1));
    return { uid, key: self?.ino ?? inodeOf(path) };
  }

  private async storedBy(uids: ReadonlySet<number>): Promise<Map<number, number>> {
    const sums = new Map<number, number>();
    const entries = new Map((await this.meta.all()).map((entry) => [entry.path, entry]));
    const add = async (uid: number, file: FileSystemFileHandle) => {
      const { size } = await this.io(file.getFile()).catch((err: unknown) => {
        if (missing(translate(err, file.name))) return { size: 0 };
        throw err;
      });
      sums.set(uid, (sums.get(uid) ?? 0) + size);
    };
    const walk = async (at: string, dir: FileSystemDirectoryHandle, uid: number) => {
      const files: FileSystemFileHandle[] = [];
      const dirs: FileSystemDirectoryHandle[] = [];
      for (const child of await this.everyChild(dir)) {
        const entry = entries.get(resolvePath(at, child.name));
        if (ownOf(entry) || entry?.heir) continue;
        if (child.kind === 'file') files.push(child);
        else dirs.push(child);
      }
      while (files.length > 0)
        await Promise.all(files.splice(0, COUNTED_AT_ONCE).map((file) => add(uid, file)));
      for (const child of dirs) await walk(resolvePath(at, child.name), child, uid);
    };
    for (const entry of entries.values()) {
      const own = ownOf(entry)?.uid;
      const handed = inherit([entry]).uid;
      if (!uids.has(own ?? 0) && !uids.has(handed)) continue;
      const handle = await this.exactly(() => this.handle(entry.path)).catch((err: unknown) => {
        if (missing(err)) return undefined;
        throw err;
      });
      if (handle?.kind === 'file' && own !== undefined && uids.has(own)) await add(own, handle);
      if (handle?.kind === 'directory' && uids.has(handed)) await walk(entry.path, handle, handed);
    }
    return sums;
  }

  private async halfMoved(uids: ReadonlySet<number>): Promise<ReadonlySet<number>> {
    const found = new Set<number>();
    for (const entry of await this.meta.under(RENAMES)) {
      const { rename } = entry;
      if (!rename || rename.unmoved || rename.cleanupOnly || rename.sourceCleanup !== undefined)
        continue;
      const wait = this.replayWait(entry.path, rename);
      if (wait) this.nudgeReplay(entry, wait);
      const { from, to, root } = rename;
      const above = await (this.meta.fresh ?? this.meta.get).call(this.meta, chain(from));
      const rows = [...(await this.meta.under(from)), ...(await this.meta.under(to))];
      const owners = rows.flatMap(({ uid, heir }) => [uid, heir?.[0]]);
      for (const uid of [root?.uid, inherit(above).uid, ...owners])
        if (uid !== undefined && uids.has(uid)) found.add(uid);
    }
    return found;
  }

  private unmoved(): Pick<RenameRecord, 'unmoved'> {
    return this.quota?.active ? { unmoved: true } : {};
  }

  private moves(intents: ReadonlyArray<string | undefined>): Promise<void> {
    const started = (entry: MetaEntry | undefined) => {
      if (!entry?.rename?.unmoved) return entry;
      const { unmoved: _, ...rename } = entry.rename;
      return { ...entry, rename };
    };
    const paths = intents.filter((path) => path !== undefined);
    return this.batched(paths.map((path) => ({ path, change: started })));
  }

  private async everyChild(dir: FileSystemDirectoryHandle): Promise<Iterable<Handle>> {
    const known = new Map<string, Handle>();
    for (let pass = 0; pass < COUNT_PASSES; pass++) {
      const before = known.size;
      this.others++;
      for await (const child of dir.values())
        if (!known.has(child.name)) known.set(child.name, child);
      if (pass > 0 && known.size === before) break;
    }
    return known.values();
  }

  private sized<T>(
    target: string,
    handle: FileSystemFileHandle,
    want: (before: number) => number,
    op: () => Promise<T>
  ): Promise<T> {
    if (!this.quota) return op();
    const size = async () => (await this.io(handle.getFile())).size;
    return this.quota.resize(target, { size, want }, op);
  }

  private dropped<T>(path: string, handle: Handle | undefined, op: () => Promise<T>): Promise<T> {
    if (!this.quota || handle?.kind !== 'file') return op();
    const size = async () => (await this.io(handle.getFile())).size;
    return this.quota.removing(path, size, op);
  }

  private moving<T>(uids: readonly (number | undefined)[] | undefined, op: () => Promise<T>) {
    return this.quota ? this.quota.moving(uids, op) : op();
  }

  private wiping<T>(op: () => Promise<T>): Promise<T> {
    return this.quota ? this.quota.wiping(op) : op();
  }

  crossings(mounted: (path: string) => boolean): void {
    this.mounts.mounted = mounted;
  }

  private crossing(of: string, to: string): void {
    if (this.mounts.mounted?.(to)) throw redirected(of, to);
  }

  async hasOwner(path: string): Promise<boolean> {
    return !this.kept.has(path, 'uid') && ownOf((await this.meta.get([path]))[0]) !== undefined;
  }

  async hasMode(path: string): Promise<boolean> {
    return !this.kept.has(path, 'mode') && (await this.meta.get([path]))[0]?.mode !== undefined;
  }

  async ancestry(path: string): Promise<Perm[]> {
    return this.permsOf(await this.seen(chain(path)));
  }

  private async permsOf(entries: ReadonlyArray<MetaEntry | undefined>): Promise<Perm[]> {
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

  private async mayReach(may: Reach, at: string, own?: [MetaEntry | undefined]): Promise<void> {
    const rows = await this.seen(chain(at));
    if (own) rows.splice(-1, 1, own[0]);
    const perms = await this.permsOf(rows);
    const last = perms.at(-1) as Perm;
    const row = rows.at(-1);
    const there = row !== undefined && !row.vacated;
    const ino = numberAt(at, row);
    const was = this.renumbered.get(ino);
    perms[perms.length - 1] = {
      ...last,
      ino,
      ...(was !== undefined && { was }),
      ...(there && { there }),
    };
    if (!may(perms, at)) throw outdated(at);
  }

  private async rowNow(at: string): Promise<MetaEntry | undefined> {
    return (await (this.meta.fresh ?? this.meta.get).call(this.meta, [at]))[0];
  }

  private async sameWhile(may: Reach | undefined, path: string): Promise<() => Promise<void>> {
    if (!may || !this.amongPeers()) return async () => undefined;
    const at = normalizePath(path);
    const asked = [at, CLOSED_GONE];
    const [before, gone] = await this.meta.get(asked);
    await this.mayReach(may, at, [before]);
    return async () => {
      const [now, since] = await (this.meta.fresh ?? this.meta.get).call(this.meta, asked);
      if (!sameFile(before, now) || gone?.made !== since?.made) throw outdated(at);
    };
  }

  private async readAs<T>(
    may: Reach | undefined,
    path: string,
    read: () => Promise<T>
  ): Promise<T> {
    const unchanged = await this.sameWhile(may, path);
    const got = await read();
    await unchanged();
    return got;
  }

  private async openedAs(may: Reach | undefined, at: string): Promise<void> {
    if (may && this.amongPeers()) await this.mayReach(may, at, [await this.rowNow(at)]);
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
    const usual = this.mode(path, directory, undefined) & PERM_MASK;
    if (mode !== undefined && (mode !== usual || (self?.mode ?? usual) !== usual)) {
      fields.mode = mode;
    }
    if (self) fields.heir = undefined;
    if (ownOf(self) || !sameOwner(want, inherit(entries))) Object.assign(fields, want);
    return Object.keys(fields).length > 0 ? fields : undefined;
  }

  private async stampNew(
    path: string,
    owner: NewOwner | undefined,
    directory: boolean,
    record = newRecord,
    leave?: (entry: MetaEntry | undefined) => boolean
  ): Promise<boolean> {
    await this.movedOff(path);
    const owned = await this.newFields(path, owner, directory);
    if (owner?.socket && owner.fifo) throw new Error('a new node is a socket or a FIFO, not both');
    const kind = directory
      ? undefined
      : owner?.socket
        ? 'socket'
        : owner?.fifo
          ? 'fifo'
          : undefined;
    const unique = kind === 'fifo' ? { ino: freshInode(path) } : {};
    const fields = kind ? { ...owned, ...unique, [kind]: true as const } : owned;
    if (fields === undefined) return true;
    const adopts = record === occupiedAt;
    const own = directory || adopts ? record : this.ownNumber(record);
    return this.stampRow(path, fields, numbering(owner, own), leave);
  }

  private ownNumber(record: typeof newRecord): typeof newRecord {
    if (!this.amongPeers()) {
      this.renumbered.clear();
      return record;
    }
    return (path, entry) => ({ ino: freshInode(path), ...record(path, entry) });
  }

  private async stampRow(
    path: string,
    fields: Partial<MetaEntry>,
    record: typeof newRecord,
    leave?: (entry: MetaEntry | undefined) => boolean
  ): Promise<boolean> {
    let left = false;
    await this.meta.update(path, (entry) => {
      left = leave?.(entry) === true;
      return left ? entry : { ...record(path, entry), path, ...fields };
    });
    return !left;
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

  refusesLinks(): boolean {
    return this.rejectLinks;
  }

  private readonly forPrograms: boolean = false;

  programs(): KernelFs {
    return view(this, { forPrograms: true }) as unknown as KernelFs;
  }

  private refuseName(path: string, code?: 'ENOENT'): void {
    const refused = this.forPrograms ? devCreation(path, undefined) : undefined;
    if (refused) throw fsError(code ?? refused, path);
  }

  private ignoreGenerated(at: string, path: string): Promise<void> | undefined {
    if (this.forPrograms && generatedDev(at)) throw fsError('ENOENT', path);
    if (!at.includes('/.')) return undefined;
    return this.temporary(at).then((hidden) => {
      if (hidden) throw fsError('ENOENT', path);
    });
  }

  private readonly ordinary = new Set<string>();

  private async temporary(path: string): Promise<boolean> {
    const like = prefixes(path).filter((at) => STAGED.test(baseOf(at)) && !this.ordinary.has(at));
    if (like.length === 0) return false;
    const records = await this.meta.under(RENAMES);
    const staged = new Set(records.map(({ rename }) => rename && stagedFolder(rename)));
    if (like.some((at) => staged.has(at))) return true;
    if (this.ordinary.size + like.length > ORDINARY_KEPT) this.ordinary.clear();
    for (const at of like) this.ordinary.add(at);
    return false;
  }

  private readonly movingOff = new Map<string, Promise<void>>();

  private async movedOff(path: string): Promise<void> {
    for (let done = this.movingOff.get(path); done; done = this.movingOff.get(path)) await done;
  }

  private async moveOff<T>(path: string, op: () => Promise<T>): Promise<T> {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.movingOff.set(path, promise);
    try {
      return await op();
    } finally {
      if (this.movingOff.get(path) === promise) this.movingOff.delete(path);
      resolve();
    }
  }

  private async mayMake(path: string, code?: 'ENOENT'): Promise<void> {
    await this.movedOff(path);
    this.refuseName(path, code);
    if ((await this.temporary(path)) || (await this.sentFrom(path))) throw fsError('EBUSY', path);
    const intent = await this.awaitedBy(path);
    if (intent !== undefined) throw this.refusal(intent, path);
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

  withoutDirectoryChanges<T>(open: () => Promise<T>): Promise<T> {
    return this.directoryNamespace('exclusive', open);
  }

  private namespaceKey(): string {
    return `slicc-directory-namespace:${escapeRoot(this.rootName ?? '')}`;
  }

  private async directoryNamespace<T>(
    mode: 'exclusive' | 'shared',
    op: () => Promise<T>
  ): Promise<T> {
    if (this.rootName === undefined) return op();
    if (!this.locks) throw fsError('ENOTSUP', 'shared directory open');
    let result!: T;
    await this.locks.request(this.namespaceKey(), { mode }, async () => {
      result = await op();
    });
    return result;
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
      if (this.remote && !(this.creationJoined ? this.shared() : await this.remote.peered()))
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
    path: string,
    checked = false
  ) {
    if (!canClaimChild(dir)) return undefined;
    const where = this.root.resolve(dir);
    const parts = checked ? await this.io(where).catch(() => null) : await where;
    if (!parts) throw outdated(path);
    const at = resolvePath('/' + parts.join('/'), name);
    if (checked && at !== path) throw outdated(path);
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
    if (!parts) throw outdated(path);
    const at = resolvePath('/' + parts.join('/'), name);
    if (at !== path) {
      if (!(await this.stillClaimed(dir, name, child))) throw outdated(path);
      this.forget(path);
    }
    return at;
  }

  private async stillClaimed(
    dir: FileSystemDirectoryHandle,
    name: string,
    child: Handle
  ): Promise<boolean> {
    const found =
      child.kind === 'file' ? await dir.getFileHandle(name) : await dir.getDirectoryHandle(name);
    if (found === child) return true;
    const id = await cleanupId(child);
    return id !== undefined && (await cleanupId(found)) === id;
  }

  async chown(path: string, change: OwnerChange): Promise<void> {
    if (!this.owners) return;
    if (change.kind === 'new') {
      const at = resolvePath((await this.locate(parentOf(path), true)).path, baseOf(path));
      this.refuse(at);
      const { uid = 0, gid = 0, mode } = change;
      const own = { uid, gid, ...(mode !== undefined ? { mode } : {}) };
      await this.stampNew(at, own, false, occupiedAt);
      return;
    }
    const still = await this.sameAs(change[reach], path);
    const found = await this.locate(path, change.follow !== false);
    this.refuse(found.path);
    const { stored, current, next: given, heir } = await this.handOver(found, change);
    const own = ownOf(stored);
    const same =
      own !== undefined &&
      sameOwner(own, given) &&
      stored?.heir === heir &&
      this.modeStays(found, stored, change.mode);
    if (same && !this.kept.has(found.path)) return;
    const ctimeMs = Date.now();
    const stamp = found.handle?.kind === 'directory' ? directoryStamp(ctimeMs) : undefined;
    const apply = async () => {
      const next = still.only((entry) => {
        const now = found.link ? entry : arrived(entry);
        const { heir: _, ...rest } = now ?? found.link ?? { path: found.path };
        return {
          ...rest,
          path: found.path,
          ...given,
          ...(heir ? { heir } : {}),
          ...(change.mode !== undefined ? { mode: change.mode & PERM_MASK } : {}),
          ...(stamp ? dirCtime(entry, stamp) : { ctimeMs }),
        };
      });
      await this.changeRights(found.path, next);
      still.held();
    };
    if (!this.quota) return apply();
    if (stamp && change.kind === 'adopt') return this.quota.adopting(apply);
    const handle = found.handle?.kind === 'file' ? found.handle : undefined;
    if (!handle || given.uid === current.uid) return apply();
    const size = async () => (await this.io(handle.getFile())).size;
    return this.quota.give(found.path, given.uid, size, apply);
  }

  private modeStays(found: Located, stored: MetaEntry | undefined, mode: number | undefined) {
    if (mode === undefined) return true;
    const now = this.mode(found.path, found.handle?.kind === 'directory', stored);
    return (now & PERM_MASK) === (mode & PERM_MASK);
  }

  private async handOver(found: Located, change: OwnerChange) {
    const [stored] = found.link ? [found.link] : await this.meta.get([found.path]);
    const current = await this.ownerAt(found.path, stored);
    const next = { uid: change.uid ?? current.uid, gid: change.gid ?? current.gid };
    const handing = found.handle?.kind === 'directory' && !sameOwner(next, current);
    const heir =
      change.kind === 'adopt'
        ? undefined
        : (stored?.heir ??
          (handing ? ([current.uid, current.gid] as [number, number]) : undefined));
    return { stored, current, next, heir };
  }

  peered(): boolean {
    return this.amongPeers();
  }

  async keepRights(path: string, change: OwnerChange, owed = false): Promise<boolean> {
    const found = await this.locate(path, false);
    this.refuse(found.path);
    if (!found.handle) return false;
    await this.replacement(found.path);
    const { stored, current, next, heir } = await this.handOver(found, change);
    const { uid, mode } = change;
    this.kept.keep(
      found.path,
      {
        ...(uid !== undefined && { ...next, heir }),
        ...(mode !== undefined &&
          !this.modeStays(found, stored, mode) && { mode: mode & PERM_MASK }),
      },
      stored,
      owed
    );
    if (!sameOwner(next, current)) await this.quota?.replayed();
    if (owed && found.handle.kind === 'directory') await this.storeOrDrop(found.path);
    return true;
  }

  private async movedOwner(source: Located): Promise<Owner | undefined> {
    if (!this.owners) return undefined;
    const [stored] = source.link ? [source.link] : await this.meta.get([source.path]);
    return ownOf(stored) ? undefined : this.ownerAt(source.path, stored);
  }

  private async walk(parts: string[], from: number, start: FileSystemDirectoryHandle) {
    let dir = start;
    const began = this.forgets.start();
    try {
      for (let at = from; at < parts.length; at++) {
        this.calls++;
        dir = await dir.getDirectoryHandle(parts[at] as string);
        const path = `/${parts.slice(0, at + 1).join('/')}`;
        if (this.outdated(began, path)) continue;
        this.dirs.set(path, { handle: dir, observed: performance.now() });
        this.foundParent(path);
      }
    } finally {
      this.forgets.end(began);
    }
    return dir;
  }

  private async dir(path: string): Promise<FileSystemDirectoryHandle> {
    const parts = split(path);
    let from = parts.length;
    let cached: FileSystemDirectoryHandle | undefined;
    for (; from > 0 && !cached; from--)
      cached = this.dirs.get(`/${parts.slice(0, from).join('/')}`)?.handle;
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
    const cached = this.dirs.get(path),
      observed = performance.now();
    if (cached?.handle === dir && observed - cached.observed < CHECK_MS) return true;
    this.calls++;
    if (!(await (this.onDisk ? this.stillThere(path) : this.placedAt(path, dir)))) return false;
    this.recordObservation(path, dir, cached, observed);
    return true;
  }

  private async placedAt(path: string, dir: FileSystemDirectoryHandle): Promise<boolean> {
    const where = await this.root.resolve(dir).catch(() => null);
    return where !== null && `/${where.join('/')}` === path;
  }

  private async stillThere(path: string): Promise<boolean> {
    const [above, name] = await this.parent(path);
    const parent = above === '/' ? this.root : this.dirs.get(above)?.handle;
    return (
      parent?.getDirectoryHandle(name).then(
        () => true,
        () => false
      ) ?? false
    );
  }

  private recordObservation(
    path: string,
    dir: FileSystemDirectoryHandle,
    cached: CachedDirectory | undefined,
    observed: number
  ): void {
    if (cached?.handle === dir && this.dirs.get(path) === cached)
      cached.observed = Math.max(cached.observed, observed);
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
    this.forgets.note({ trees: [this.onDisk ? anySpelling(path) : path] });
    this.dirs.forgetTree(path);
    this.files.forgetTree(path);
    this.absent.forgetTree(path);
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
        this.dirs.set(path, { handle, observed: performance.now() });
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
    const began = this.forgets.start();
    try {
      return await this.handleSince(path, began);
    } finally {
      this.forgets.end(began);
    }
  }

  private rememberSince(path: string, began: number, handle: Handle, looked = false): Handle {
    return this.outdated(began, path) ? handle : this.remember(path, handle, looked);
  }

  private outdated(began: number, path: string): boolean {
    return this.forgets.entryStale(began, this.onDisk ? anySpelling(path) : path);
  }

  private async handleSince(path: string, began: number): Promise<Handle> {
    if (this.sourceReservation(path)) throw fsError('ENOENT', path);
    this.lookups++;
    if (split(path).length === 0) return this.root;
    const cached = this.files.get(path);
    const fresh = cached && performance.now() - (this.found.get(cached) ?? -CHECK_MS) < CHECK_MS;
    if (cached && !fresh) this.files.delete(path);
    if (cached && fresh) {
      if (this.glanced(cached)) return this.remember(path, cached);
      try {
        await this.glance(cached, path);
        return this.rememberSince(path, began, cached);
      } catch (err) {
        if (!STALE.has((err as { name?: string })?.name as string))
          throw translate(err, path, 'read');
        this.files.delete(path);
        this.glances.delete(cached);
      }
    }
    const kept = this.dirs.get(path)?.handle;
    if (kept && (await this.current(path, kept))) return kept;
    if (kept) this.dirs.deleteTree(path);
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
        return this.rememberSince(path, began, await this.child(parent, name, first), true);
      } catch (err) {
        if ((err as { name?: unknown })?.name !== 'TypeMismatchError') throw err;
      }
      return this.rememberSince(path, began, await this.child(parent, name, second), true);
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
    const walk = { path, crossed: false };
    try {
      return await this.locatedAlong(walk, follow);
    } catch (err) {
      throw walk.crossed ? acrossLink(err) : err;
    }
  }

  private async locatedAlong(
    walk: { readonly path: string; crossed: boolean },
    follow: boolean
  ): Promise<Located> {
    const { path } = walk;
    let current = path;
    for (let hops = 0; hops <= MAX_LINKS; hops++) {
      await this.ignoreGenerated(current, path);
      try {
        return { path: current, handle: await this.handle(current) };
      } catch (err) {
        if (!missing(err)) throw err;
        const link = await this.linkAlong(current);
        if (!link) throw err;
        if (link.path === current && !follow) return { path: current, link };
        if (this.rejectLinks) throw fsError('ELOOP', path);
        walk.crossed = true;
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
        this.checkListingTarget(current);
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
    const made = this.dirTimes.get(path);
    const written = this.fileTimes.get(path);
    if (!made) return written;
    return made.file && written !== undefined && written >= made.ms ? written : made;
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

  async dropSpellings(path: string): Promise<void> {
    const plain = anySpelling(path);
    const depth = split(path).length;
    const pending = [...this.dirTimes.keys(), ...this.fileTimes.keys()]
      .map((at) => `/${split(at).slice(0, depth).join('/')}`)
      .filter((at) => at !== path && anySpelling(at) === plain);
    for (const at of new Set([...pending, ...(this.meta.spellings?.(path) ?? [])])) {
      if (await this.real(at)) continue;
      this.movePending(at);
      await this.meta.remove([at]);
    }
  }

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

  private touchCreated(stamp: DirectoryStamp, path: string, own: DirectoryStamp): void {
    const parent = parentOf(path);
    this.notifyDirectories([parent, path]);
    this.queueDirTime(parent, stamp);
    this.queueDirTime(path, own);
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
            if (!entry?.vacated) return createdTime(path, entry, stamp);
            if (stamp.ino !== undefined && stamp.ino === entry.ino)
              return createdTime(path, { ...occupied(entry), path }, stamp);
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

  private async glance(handle: FileSystemFileHandle, path: string): Promise<File> {
    const at = performance.now();
    const op = this.lookups;
    const before = this.changes;
    const ends = this.ends;
    this.calls++;
    const file = await handle.getFile();
    const kept = before === this.changes && (this.holdEnds.get(path) ?? this.forgotten) <= ends;
    if (kept) this.glances.set(handle, { at, op, file, changes: before });
    else this.glances.delete(handle);
    return file;
  }

  private wrote(handle: FileSystemFileHandle): void {
    this.changes++;
    this.glances.delete(handle);
  }

  private async snapshot(handle: FileSystemFileHandle, path: string): Promise<File> {
    return this.glanced(handle) ?? this.glance(handle, path);
  }

  private fileOf(handle: FileSystemFileHandle, path: string): Promise<File> {
    return this.remote?.peerHeld(path).length
      ? this.glance(handle, path)
      : this.snapshot(handle, path);
  }

  private async statOf(
    path: string,
    handle: Handle,
    meta: MetaEntry | undefined,
    touched: DirectoryStamp | number | undefined
  ): Promise<FsStat> {
    const directory = handle.kind === 'directory';
    const file = directory ? undefined : await this.fileOf(handle as FileSystemFileHandle, path);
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
      ...(meta?.ino === undefined && { pathIno: true as const }),
      ...(meta?.fid !== undefined ? { fid: meta.fid } : {}),
      ...(this.ranged && file ? { ranged: true, stamp: this.stampAt(path, file) } : {}),
    };
  }

  private stampAt(path: string, file: File): string {
    return stampOf(this.remote?.replacements.countOf(path) ?? 0, file);
  }

  private readonly carriedInodes = new Set<number>();
  private readonly renumbered = new Map<number, number>();

  private async apart(
    paths: readonly string[],
    entries: Array<MetaEntry | undefined>
  ): Promise<Array<MetaEntry | undefined>> {
    if (this.carriedInodes.size === 0) return entries;
    const shared = paths.filter(
      (path, i) => entries[i]?.ino === undefined && this.carriedInodes.has(inodeOf(path))
    );
    if (shared.length === 0) return entries;
    const live = new Set(
      (await this.meta.all()).filter((entry) => !entry.vacated).map(({ ino }) => ino)
    );
    const doubled = shared.filter((path) => live.has(inodeOf(path)));
    try {
      await this.batched(
        doubled.map((path) => ({
          path,
          change: (entry) =>
            entry?.ino === undefined
              ? { ...entry, path, ino: freshInode(path), taken: true }
              : entry,
        }))
      );
    } catch {
      return entries;
    }
    for (const path of shared) this.carriedInodes.delete(inodeOf(path));
    return this.meta.get(paths);
  }

  private async separateInodes(entries: readonly MetaEntry[]): Promise<void> {
    const live = entries.filter((entry) => !entry.vacated && entry.ino !== undefined);
    const holders = new Map<number | undefined, string>();
    for (const { path, ino } of live) if (ino === inodeOf(path)) holders.set(ino, path);
    const doubled: MetaEntry[] = [];
    for (const entry of live) {
      const holder = holders.get(entry.ino);
      if (holder === undefined) holders.set(entry.ino, entry.path);
      else if (holder !== entry.path && !this.deferred(entry.path)) doubled.push(entry);
    }
    await this.batched(
      doubled.map((entry) => {
        const { path } = entry;
        const seen = JSON.stringify(entry);
        return {
          path,
          change: (now) =>
            now && JSON.stringify(now) === seen ? { ...now, ino: freshInode(path) } : now,
        };
      })
    ).catch(nothing);
    const guarded = new Set(entries.filter((e) => e.taken).map((e) => inodeOf(e.path)));
    for (const [ino, path] of holders)
      if (ino !== undefined && ino !== inodeOf(path) && !guarded.has(ino))
        this.carriedInodes.add(ino);
  }

  private deferred(path: string): boolean {
    for (const waits of [this.stalled, this.behind])
      for (const { from, to } of waits.values())
        if (within(path, from) || within(path, to)) return true;
    return false;
  }

  private failedHere(path: string): boolean {
    for (const [from, { to }] of this.unfinished) if (path === from || path === to) return true;
    return false;
  }

  private readonly foldersSent = new Map<string, string>();

  private async sentFrom(path: string): Promise<boolean> {
    const to = this.foldersSent.get(path);
    if (to === undefined) return false;
    const [row] = await this.meta.get([to]);
    if (row?.arriving?.folder && row.arriving.from === path) return true;
    this.foldersSent.delete(path);
    return false;
  }

  private async awaitedBy(path: string): Promise<string | undefined> {
    if (!this.failedHere(path) && !this.deferred(path)) return undefined;
    if (await this.swapEntry(path)) return undefined;
    const records = await this.meta.under(RENAMES);
    this.forgetFinished(records);
    const left = records.filter(({ rename }) => rename && unfinishedAt(rename, path));
    const [entry] = await this.meta.get([path]);
    const ino = entry?.vacated ? undefined : entry?.ino;
    return left.find(({ rename }) => takesWhatIsAt(rename as RenameRecord, path, ino))?.path;
  }

  private linkStat(entry: MetaEntry): FsStat {
    const time = new Date(entry.mtimeMs ?? 0);
    return {
      isFile: false,
      isDirectory: false,
      isSymbolicLink: true,
      size: nameSize(entry.link as string),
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
      const root = this.root as DirectoryIds;
      const key = root.freeDirectoryIds ? root.directoryIdAt?.(found.path) : undefined;
      if (key !== undefined) st.directoryKey = `:${key}`;
    } else if (this.objects && found.handle?.kind === 'file') {
      const ref = await this.bindings.refOf(found.handle as FileSystemFileHandle);
      if (ref) st[fileRef] = ref;
    }
    return st;
  }

  private async boundAt(
    options: BoundOptions | undefined,
    path: string
  ): Promise<{ handle: FileSystemFileHandle; at: string } | undefined> {
    const handle = this.objects ? this.bindings.handleOf(options?.bound) : undefined;
    if (!handle) return undefined;
    const where = await this.io(this.root.resolve(handle)).catch(() => null);
    if (!where) throw fsError('ESTALE', path);
    return { handle, at: normalizePath(`/${where.join('/')}`) };
  }

  private async staled<T>(path: string, op: () => Promise<T>): Promise<T> {
    try {
      return await op();
    } catch (err) {
      const error = translate(err, path) as Error & { domName?: string };
      throw missing(error) || error.domName === 'NotFoundError' ? fsError('ESTALE', path) : error;
    }
  }

  private async boundWrite<T>(
    options: BoundOptions | undefined,
    path: string,
    op: (handle: FileSystemFileHandle, at: string) => Promise<T>
  ): Promise<T | typeof UNBOUND> {
    const first = await this.boundAt(options, path);
    if (!first) return UNBOUND;
    if (this.renamesInFlight()) await this.writeWaits(first.at);
    const bound = (await this.boundAt(options, path)) ?? first;
    const ended = this.writeStarted(bound.at);
    try {
      return await this.staled(path, () => op(bound.handle, bound.at));
    } finally {
      ended();
    }
  }

  private async boundStat(path: string, options: BoundOptions | undefined) {
    const bound = await this.boundAt(options, path);
    if (!bound) return undefined;
    return this.staled(path, async () => {
      await this.io(bound.handle.getFile());
      return this.describe({ path: bound.at, handle: bound.handle });
    });
  }

  private markStat(path: string, stat: FsStat): FsStat {
    if (stat.isDirectory) stat.directoryPath = path;
    return isProtected(this.guarded, path) ? { ...stat, readonly: true } : stat;
  }

  private async described(found: Located): Promise<FsStat> {
    if (found.link) return this.owned(this.linkStat(found.link), found.path, found.link);
    const touched = this.timesOf(found.path);
    if (!this.owners) {
      const [meta] = await this.apart([found.path], await this.seen([found.path]));
      return this.allowed(await this.statOf(found.path, found.handle as Handle, meta, touched));
    }
    const entries = await this.seen(chain(found.path));
    const [meta] = await this.apart([found.path], [entries.pop()]);
    const stat = await this.statOf(found.path, found.handle as Handle, meta, touched);
    const owner = ownOf(meta) ?? inherit(entries);
    return this.allowed({ ...stat, ...owner });
  }

  private allowed(stat: FsStat): FsStat {
    if (!stat.isFile) return stat;
    if (this.quota?.limits(stat.uid)) return { ...stat, metered: true };
    const { room } = this;
    return room ? { ...stat, [askRoom]: () => room.ask() } : stat;
  }

  async stat(path: string, options?: BoundOptions): Promise<FsStat> {
    const bound = options?.bound ? await this.boundStat(path, options) : undefined;
    if (bound) return bound;
    return this.unreplaced(() =>
      swapped(async () => this.describe(await this.located(path, true)))
    );
  }

  lstat(path: string, _options?: Reaching): Promise<FsStat> {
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

  private reading<T>(
    path: string,
    op: (handle: FileSystemFileHandle, at: string) => Promise<T>
  ): Promise<T> {
    return this.unreplaced(async () => {
      for (let attempt = 1; ; attempt++) {
        const found = await this.locate(path, true);
        const handle = found.handle as Handle;
        if (handle.kind === 'directory') throw fsError('EISDIR', path);
        try {
          return await this.retrying(path, () => op(handle, found.path), false);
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

  async readFileBuffer(path: string, options?: BoundOptions): Promise<Uint8Array> {
    const bound = await this.boundAt(options, path);
    if (bound)
      return this.staled(path, async () => (await this.bytesOf(bound.at, bound.handle)).bytes);
    const { bytes } = await this.readAs(options?.[reach], path, () =>
      this.reading(path, (handle, at) => this.bytesOf(at, handle))
    );
    await this.refuseNode(path, bytes.length === 0);
    return bytes;
  }

  async readVersioned(
    path: string,
    cached = false
  ): Promise<{ bytes: Uint8Array; version: string }> {
    return this.reading(path, async (handle, at) => {
      const stamp = await this.stamp(path, cached);
      const { file, bytes } = await this.bytesOf(at, handle);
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

  private async asOpened(
    stamp: string | undefined,
    file: { size: number; lastModified: number },
    handle: FileSystemFileHandle,
    at: string,
    path: string
  ): Promise<void> {
    if (stamp === undefined) return;
    if (isContentOf(stamp, file)) {
      if (!isUnsure(stamp) || !this.remote) return;
      await this.remote.replacementOf(at);
      if (!this.remote.replacements.risen(at, stamp)) return;
    }
    this.glances.delete(handle);
    throw fsError('ESTALE', path);
  }

  async pread(
    path: string,
    offset: number,
    length: number,
    stamp?: string,
    options?: BoundOptions
  ): Promise<Uint8Array> {
    const bound = await this.boundAt(options, path);
    const end = offset + length;
    if (bound)
      return this.staled(path, async () => {
        const { file, bytes } = await this.bytesOf(bound.at, bound.handle, offset, end);
        await this.asOpened(stamp, file, bound.handle, bound.at, path);
        return bytes;
      });
    const look = async (handle: FileSystemFileHandle, at: string) => {
      const seen = this.aside ? undefined : this.glanced(handle);
      if (seen && length > 0 && end <= seen.size && isGlanceOf(stamp, seen)) {
        const bytes = await this.lengthening(at, 'shared', () =>
          this.io(seen.slice(offset, end).arrayBuffer())
        ).then(
          (buffer) => new Uint8Array(buffer),
          () => undefined
        );
        if (bytes?.length === length) return bytes;
        this.glances.delete(handle);
      }
      const { file, bytes } = await this.bytesOf(at, handle, offset, end);
      await this.refuseNode(path, file.size === 0);
      await this.asOpened(stamp, file, handle, at, path);
      return bytes;
    };
    return this.readAs(options?.[reach], path, () => this.reading(path, look));
  }

  async pwrite(
    path: string,
    offset: number,
    bytes: Uint8Array,
    _transfer?: boolean,
    options?: PwriteOptions
  ): Promise<void> {
    const bound = await this.boundWrite(options, path, async (handle, target) => {
      await this.placed(target, handle, () => this.writeAt(handle, target, path, offset, bytes));
    });
    if (bound !== UNBOUND) return;
    const may = options?.[reach];
    const at = normalizePath(path);
    const movedAway = this.renamesInFlight() ? await this.writeWaits(at) : false;
    const ended = this.writeStarted(at);
    const write = async () => {
      const [kept, target, existed] = await this.keptFor(path);
      if (kept) {
        try {
          await this.placed(target, kept, () =>
            this.writeAt(kept, target, path, offset, bytes, may)
          );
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
      await this.placed(target, handle, () =>
        this.writeAt(handle, target, path, offset, bytes, may)
      );
    };
    try {
      await write();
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
    bytes: Uint8Array,
    may?: Reach
  ): Promise<void> {
    await this.counting(target);
    this.wrote(handle);
    try {
      await this.retrying(
        path,
        () =>
          this.sized(
            target,
            handle,
            (before) => Math.max(before, offset + bytes.length),
            () =>
              this.io(
                this.positionedAt(target, handle, (io) => io.write(offset, bytes), {
                  end: offset + bytes.length,
                  ...(may && { may }),
                })
              )
          ),
        true
      );
    } finally {
      this.wrote(handle);
      await this.recounting(handle, target);
    }
    this.room?.stored(bytes.length);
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

  async truncate(path: string, size: number, options?: TruncateOptions): Promise<void> {
    const grow = options?.grow === true;
    if (grow && this.shared() && !this.locks) throw fsError('ENOTSUP', path);
    const bound = await this.boundWrite(options, path, (handle, target) =>
      this.ending(target, () => this.truncateAt(handle, target, path, size, grow))
    );
    if (bound !== UNBOUND) return;
    const at = normalizePath(path);
    if (this.renamesInFlight()) await this.writeWaits(at);
    const ended = this.writeStarted(at);
    try {
      await this.ending(path, () => this.truncated(path, size, grow, options?.[reach]));
    } finally {
      ended();
    }
  }

  async append(path: string, bytes: Uint8Array, options?: PwriteOptions): Promise<number> {
    const crowded = this.locks !== undefined && this.remote !== undefined && this.shared();
    if (!crowded && options?.alone !== true) {
      throw fsError('ENOTSUP', `${path}: appended by position while no other tab shares the root`);
    }
    const bound = await this.boundWrite(options, path, (handle, target) =>
      this.ending(target, async () => {
        const end = (await this.io(handle.getFile())).size;
        await this.writeAt(handle, target, path, end, bytes);
        return end + bytes.length;
      })
    );
    if (bound !== UNBOUND) return bound;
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
        await this.writeAt(handle, found.path, path, end, bytes, options?.[reach]);
        return end + bytes.length;
      });
    } finally {
      ended();
    }
  }

  private async ending<T>(path: string, op: () => Promise<T>): Promise<T> {
    if (!this.aside && (!this.locks || !this.remote || !this.shared())) return op();
    return this.endingAt((await this.locate(path, true)).path, op);
  }

  private placed(
    target: string,
    handle: FileSystemFileHandle,
    op: () => Promise<void>
  ): Promise<void> {
    const alone =
      !this.aside && 'createSyncAccessHandle' in handle && !this.remote?.peerHeld(target).length;
    return alone ? op() : this.endingAt(target, op);
  }

  private async endingAt<T>(physical: string, op: () => Promise<T>): Promise<T> {
    if (this.aside) return this.turn([physical], op);
    if (!this.locks || !this.remote || !this.shared()) return op();
    let result!: T;
    await this.locks.request(`${this.appendPrefix}${physical}`, async () => {
      result = await op();
    });
    return result;
  }

  private async truncated(path: string, size: number, grow: boolean, may?: Reach): Promise<void> {
    const handle = await this.existing(path, true);
    await this.refuseNode(path, (await this.io(handle.getFile())).size === 0);
    const resolve = this.ranged || this.remote?.watched();
    const target = resolve || this.counted.length > 0 ? (await this.locate(path, true)).path : path;
    await this.truncateAt(handle, target, path, size, grow, may);
  }

  private async truncateAt(
    handle: FileSystemFileHandle,
    target: string,
    path: string,
    size: number,
    grow: boolean,
    may?: Reach
  ): Promise<void> {
    const op = (io: Positioned) => (grow ? io.grow(size) : io.truncate(size));
    const at = () => this.positionedAt(target, handle, op, { growing: grow, ...(may && { may }) });
    const cut = () => (this.aside && !grow ? this.lengthening(target, 'exclusive', at) : at());
    await this.counting(target);
    this.wrote(handle);
    try {
      await this.retrying(
        path,
        () =>
          this.sized(
            target,
            handle,
            (before) => (grow ? Math.max(before, size) : size),
            () => this.io(cut())
          ),
        true
      );
    } finally {
      this.wrote(handle);
      await this.recounting(handle, target);
    }
    this.room?.stored(size);
    this.written(target);
  }

  async writeSession(path: string, truncate: boolean): Promise<WriteSession> {
    const [handle, , target] = await this.fileFor(path);
    if (this.quota?.limits((await this.fileOwner(target)).uid)) throw fsError('ENOTSUP', path);
    this.privateSession?.bind(target);
    const resume = this.holding ? await this.heldFiles.pause(target) : undefined;
    const stored = async () => (await handle.getFile()).size;
    let end = 0;
    const writable = await this.retrying(
      path,
      () =>
        this.patiently(stored, () =>
          this.io(handle.createWritable({ keepExistingData: !truncate }))
        ),
      true
    ).catch((err: unknown) => {
      resume?.();
      throw err;
    });
    return {
      write: (at, bytes) => {
        end = Math.max(end, at + bytes.length);
        return writable
          .write({ type: 'write', position: at, data: bytes as Uint8Array<ArrayBuffer> })
          .catch((err: unknown) => {
            throw translate(err, path, 'write', false);
          });
      },
      truncate: (size) =>
        writable.truncate(size).catch((err: unknown) => {
          throw translate(err, path, 'write', false);
        }),
      close: async () => {
        this.wrote(handle);
        await this.patiently(
          async () => Math.max(end, await stored()),
          () => writable.close()
        )
          .catch((err: unknown) => {
            this.wrote(handle);
            throw translate(err, path, 'commit', false);
          })
          .finally(() => resume?.());
        this.wrote(handle);
        this.committed(target);
      },
      abort: () => writable.abort().finally(() => resume?.()),
    };
  }

  async readFile(path: string, names?: true): Promise<string> {
    return decodeText(await this.readFileBuffer(path), names);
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
    if (entry?.link !== undefined && this.rejectLinks) throw fsError('ELOOP', path);
    const wanted = entry?.link === undefined ? path : resolvePath(parentOf(path), entry.link);
    const parent = await this.exactly(() => this.locate(parentOf(wanted), true));
    const target = resolvePath(parent.path, baseOf(wanted));
    if (create) {
      await this.mayMake(target, 'ENOENT');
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
        this.io(parent.getFileHandle(name, { create: create && !existed }))
      );
      if (!existed) this.touch(directoryStamp(), parentOf(target));
      return [handle, existed, target];
    } catch (err) {
      const reason = (err as { name?: unknown })?.name;
      if (existed && create && reason === 'NotFoundError') {
        this.forget(target);
        return this.fileFor(path);
      }
      throw reason === 'TypeMismatchError' ? fsError('EISDIR', path) : translate(err, path);
    }
  }

  async writeFile(
    path: string,
    content: Uint8Array | string,
    owner?: NewOwner,
    options?: BoundOptions
  ): Promise<void> {
    const bound = await this.boundWrite(options, path, (handle, target) =>
      this.rewrite(handle, target, path, content)
    );
    if (bound !== UNBOUND) return;
    const create = owner?.existing !== true;
    const may = options?.[reach];
    const make = async () => {
      const seen = create && may !== undefined && !owner?.fresh && this.amongPeers();
      const found = await this.fileOrNew(path, create && !seen, owner, may).catch(
        (err: unknown) => {
          throw seen && missing(err) ? outdated(path) : err;
        }
      );
      if (found.existed && owner?.fresh) throw outdated(path);
      return found;
    };
    for (let tries = 1; ; tries++) {
      const { file, existed, target, alone, row } = await (create && this.shared()
        ? this.makingAmongPeers(path, make)
        : make());
      if (!existed && content.length === 0) return;
      const opened = async () => {
        if (!alone) return this.openedAs(may, target);
        if (!sameFile(row, await this.rowNow(target))) throw outdated(path);
      };
      try {
        return await this.rewrite(file, target, path, content, opened);
      } catch (err) {
        if (!this.aside || !create || !missing(err) || tries === MAKE_TRIES) throw err;
        this.forget(target);
      }
    }
  }

  private async fileOrNew(
    path: string,
    create: boolean,
    owner: NewOwner | undefined,
    may: Reach | undefined
  ): Promise<{
    file: FileSystemFileHandle;
    existed: boolean;
    target: string;
    alone?: true;
    row?: MetaEntry | undefined;
  }> {
    const peered = may !== undefined && this.amongPeers();
    const began = Date.now();
    const [before] = peered ? await this.meta.get([normalizePath(path)]) : [];
    const [file, existed, target] = await this.fileFor(path, create);
    if (existed) return { file, existed, target };
    if (!peered) {
      await this.recorded(target, file, owner, () => this.stampNew(target, owner, false));
      return { file, existed, target };
    }
    if (!(await this.madeSince(began, file))) throw outdated(path);
    const stamp = () => this.stampAlone(target, owner, before);
    const row = await this.recorded(target, file, owner, stamp, before);
    return { file, existed, target, alone: true, row };
  }

  private async recorded<T>(
    path: string,
    handle: Handle,
    owner: NewOwner | undefined,
    record: () => Promise<T>,
    before?: MetaEntry
  ): Promise<T> {
    try {
      return await record();
    } catch (err) {
      if (UNSTORED.has((err as { code?: unknown }).code))
        await this.unmake(path, handle, owner, before);
      throw err;
    }
  }

  private async unmake(
    path: string,
    handle: Handle,
    owner: NewOwner | undefined,
    before: MetaEntry | undefined,
    discard?: Discard
  ): Promise<void> {
    try {
      const rows = await this.recoveryRead([path]).catch(nothing);
      const row = rows?.[0];
      if (this.recordedMeanwhile(row, before) || (await this.unmade(path, handle, discard))) return;
      const fields = await this.newFields(path, owner, handle.kind === 'directory').catch(nothing);
      this.kept.keep(path, rightsOf(fields ?? owner), row, true);
    } finally {
      this.forget(path);
    }
  }

  private recordedMeanwhile(row: MetaEntry | undefined, before: MetaEntry | undefined): boolean {
    if (!row || row.vacated || !this.amongPeers()) return false;
    return (hasRights(row) || landed(row)) && !sameFile(before, row);
  }

  private async unmade(path: string, handle: Handle, discard?: Discard): Promise<boolean> {
    const open =
      this.heldUnder(parentOf(path)).includes(path) || this.remote?.heldWithin(path).length;
    try {
      if (!open && discard && !(await discard())) return true;
      if (handle.kind === 'file' && (await this.io(handle.getFile())).size > 0) return true;
      if (open || discard) return false;
      await this.removePhysical(path, false, handle);
      return true;
    } catch (err) {
      return missing(err);
    }
  }

  private discarding(
    dir: FileSystemDirectoryHandle,
    name: string,
    claim: Handle
  ): Discard | undefined {
    const parent = dir as FileSystemDirectoryHandle & {
      discardEmptyClaim?(name: string, claim: Handle): Promise<void>;
    };
    if (!parent.discardEmptyClaim) return undefined;
    return async () => {
      await parent.discardEmptyClaim?.(name, claim).catch(nothing);
      return this.stillClaimed(dir, name, claim).catch(() => false);
    };
  }

  unstored(path: string): (() => Promise<void>) | undefined {
    return this.kept.owed().includes(path) ? () => this.storeOrDrop(path) : undefined;
  }

  private async storeOrDrop(path: string): Promise<void> {
    const stored = await this.meta
      .update(path, (row) => row)
      .then(
        () => true,
        () => false
      );
    if (stored) return;
    await this.recoveryRead([path]);
    if (!this.kept.owed().includes(path)) return;
    const handle = await this.swapEntry(path);
    if (!handle || (await this.unmade(path, handle))) this.kept.forget(path);
    this.changed(path);
  }

  async recordFirst(name: string, args: unknown[]): Promise<void> {
    if (CHANGES_RIGHTS.has(name)) return;
    const owed = this.kept.owed();
    if (owed.length === 0) return;
    const at = normalizePath(String(args[TO_SECOND.has(name) ? 1 : 0]));
    const forms = [at, ...(await this.resolvedForms(at))];
    for (const path of owed)
      if (forms.some((form) => within(form, path))) await this.meta.update(path, (row) => row);
  }

  private async madeSince(began: number, file: FileSystemFileHandle): Promise<boolean> {
    const { size, lastModified } = await this.io(file.getFile());
    return size === 0 && lastModified >= began - CLOCK_SLACK_MS;
  }

  private async stampAlone(
    path: string,
    owner: NewOwner | undefined,
    before: MetaEntry | undefined
  ): Promise<MetaEntry | undefined> {
    const made = freshInode(path);
    let marked = false;
    const another = (row: MetaEntry | undefined) =>
      row?.arriving !== undefined || (row !== undefined && !row.vacated && !sameFile(before, row));
    const record = (at: string, entry: MetaEntry | undefined) => {
      marked = true;
      return { ...newRecord(at, entry), made };
    };
    const stamped = await this.stampNew(path, owner, false, record, another);
    const row = await this.rowNow(path);
    const ours = marked ? row?.made === made && row.arriving === undefined : !another(row);
    if (!stamped || !ours) throw outdated(path);
    return row;
  }

  private async makingAmongPeers<T>(path: string, make: () => Promise<T>): Promise<T> {
    const [target, existed] = await this.writeTarget(path);
    if (existed) return make();
    const parent = await this.dir(parentOf(target));
    return this.locked(
      target,
      () => {
        this.forget(target);
        return make();
      },
      parent
    );
  }

  private async putWhole(target: string, put: () => Promise<void>): Promise<void> {
    this.remote?.replacing(target);
    try {
      await put();
    } catch (err) {
      this.remote?.unreplaced(target);
      throw err;
    }
  }

  private async rewrite(
    file: FileSystemFileHandle,
    target: string,
    path: string,
    content: Uint8Array | string,
    opened?: () => Promise<void>
  ): Promise<void> {
    let writable: FileSystemWritableFileStream | undefined;
    this.wrote(file);
    try {
      const size = () =>
        typeof content === 'string' ? new TextEncoder().encode(content).length : content.length;
      await this.contents(target, file, size, async () => {
        const { aside } = this;
        if (aside)
          return this.putWhole(target, () =>
            this.putAside(aside, target, bytesSource(content), opened)
          );
        const stream = await this.io(file.createWritable());
        writable = stream;
        await opened?.();
        await stream.write(content as FileSystemWriteChunkType);
        await this.putWhole(target, () => stream.close());
      });
    } catch (err) {
      await writable?.abort().catch(() => undefined);
      throw translate(err, path, 'commit', false);
    } finally {
      this.wrote(file);
    }
    this.committed(target, true);
    this.room?.stored(content.length);
  }

  private async hideNames(dir: string, children: Map<string, Handle | MetaEntry>): Promise<void> {
    for (const [intent, source] of this.pendingSources)
      if (intent !== this.recoveringIntent && parentOf(source) === dir)
        children.delete(baseOf(source));
    for (const backup of this.hiddenBackups)
      if (parentOf(backup) === dir) children.delete(baseOf(backup));
    for (const name of children.keys()) {
      const at = resolvePath(dir, name);
      const generated = this.forPrograms && dir === '/dev' && generatedDev(at);
      if (generated || (STAGED.test(name) && (await this.temporary(at)))) children.delete(name);
    }
  }

  private async listing(path: string): Promise<[string, Array<[string, Handle | MetaEntry]>]> {
    const found = await this.locate(path, true);
    const handle = found.handle as Handle;
    if (handle.kind !== 'directory') throw fsError('ENOTDIR', path);
    const children = new Map<string, Handle | MetaEntry>();
    this.others++;
    for await (const child of handle.values()) children.set(child.name, child);
    if (found.path === '/') await this.room?.hide(children);
    if (this.absent.size > 0) {
      const base = found.path === '/' ? '' : found.path;
      for (const name of children.keys()) this.absent.delete(`${base}/${name}`);
    }
    for (const link of await this.meta.links(found.path)) {
      const name = baseOf(link.path);
      if (!children.has(name)) children.set(name, link);
    }
    await this.hideNames(found.path, children);
    return [found.path, [...children].sort(([a], [b]) => (a < b ? -1 : 1))];
  }

  async readdir(path: string): Promise<string[]> {
    return (await this.listing(path))[1].map(([name]) => name);
  }

  async readdirStat(path: string): Promise<Array<[string, FsStat | null]>> {
    const [dir, children] = await this.listing(path);
    const base = dir === '/' ? '' : dir;
    const touched = children.map(([name]) => this.timesOf(`${base}/${name}`));
    const paths = children.map(([name]) => `${base}/${name}`);
    const metas = await this.apart(paths, await this.seen(paths));
    const handed = this.owners ? await this.handedTo(dir) : undefined;
    const owned = (stat: FsStat, entry: MetaEntry | undefined): FsStat =>
      handed ? { ...stat, ...(ownOf(entry) ?? handed) } : stat;
    return Promise.all(
      children.map(async ([name, child], i): Promise<[string, FsStat | null]> => {
        if (!isHandle(child)) return [name, owned(this.linkStat(child), child)];
        const stat = await this.statOf(`${base}/${name}`, child, metas[i], touched[i]).catch(
          () => null
        );
        return [name, stat && this.allowed(owned(stat, metas[i]))];
      })
    );
  }

  private async prepareCreation(
    path: string,
    exclusive = false,
    there?: () => Promise<boolean>
  ): Promise<number | undefined> {
    await this.movedOff(path);
    const read = exclusive || this.shared() ? (this.meta.fresh ?? this.meta.get) : this.meta.get;
    const [found, parent] = await read.call(this.meta, [path, parentOf(path)]);
    const self = exclusive && found?.arriving ? await this.arrivedAt(path) : found;
    if (self?.link !== undefined) throw fsError('EEXIST', path);
    if (exclusive && self && !self.vacated) {
      const left = { path, ...newRecord(path, self) };
      const mark = left.taken ? { ...left, vacated: true as const } : left;
      if (!this.amongPeers()) await this.meta.remove([path], mark);
      else if ((await there?.()) || !(await this.cleared(path, self, mark)))
        throw this.taken(path, path);
      if (left.ino !== undefined) return left.ino;
      return this.childIdentity(path, parent);
    }
    if (self?.ino !== undefined) return self.vacated ? self.ino : undefined;
    return this.childIdentity(path, parent);
  }

  private async arrivedAt(path: string): Promise<MetaEntry | undefined> {
    const end = performance.now() + REPLACE_WAIT_MS;
    for (;;) {
      const [row] = await this.recoveryRead([path]);
      const tab = row?.arriving?.tab;
      if (!row || !tab || tab === this.remote?.tab) return row;
      if (await this.takeOver(row).catch(() => false)) continue;
      if (performance.now() >= end) throw fsError('EBUSY', path);
      await new Promise((resolve) => setTimeout(resolve, INTENT_POLL_MS));
    }
  }

  private async stampMade(
    path: string,
    stamp: (leave?: (entry: MetaEntry | undefined) => boolean) => Promise<boolean>
  ): Promise<void> {
    const leave = this.amongPeers() ? landed : undefined;
    while (!(await stamp(leave)))
      if (landed(await this.arrivedAt(path))) throw this.taken(path, path);
  }

  private async cleared(path: string, stale: MetaEntry, mark: MetaEntry): Promise<boolean> {
    let kept = false;
    const below = (await this.meta.under(path)).filter((row) => row.path !== path);
    await this.batched([
      {
        path,
        change: (entry) => {
          kept = !startedWith(path, stale, entry);
          return kept ? entry : mark;
        },
      },
      ...below.map((row) => ({
        path: row.path,
        change: (entry: MetaEntry | undefined) => (kept ? entry : undefined),
      })),
    ]);
    return !kept;
  }

  private async childIdentity(
    path: string,
    parent: MetaEntry | undefined
  ): Promise<number | undefined> {
    if (parent?.ino === undefined || parent.ino === inodeOf(parent.path)) return undefined;
    let ino: number | undefined;
    await this.meta.update(path, (entry) => {
      const stamped = entry?.ino !== undefined ? entry : { ...entry, ...vacatedAt(path) };
      ino = stamped.vacated ? stamped.ino : undefined;
      return stamped;
    });
    return ino;
  }

  private async creating(
    dir: FileSystemDirectoryHandle,
    name: string,
    path: string,
    kind: Handle['kind'],
    exclusive: boolean | 'unclaimed',
    checked: boolean,
    owner: NewOwner | undefined,
    commit: (at: string, handle: Handle, ino?: number) => Promise<() => void>
  ): Promise<void> {
    await this.mayMake(path, kind === 'file' ? 'ENOENT' : undefined);
    const claimed =
      exclusive === true ? await this.claimNew(dir, name, kind, path, checked) : undefined;
    let at = path;
    let made: Handle | undefined;
    let publish: () => void;
    try {
      if (claimed) at = await this.claimedLocation(dir, name, claimed, path);
      const there = async () =>
        claimed ? !(await this.stillClaimed(dir, name, claimed)) : this.handleExists(dir, name);
      const ino = await this.prepareCreation(at, exclusive !== false, there);
      const handle =
        claimed ??
        (await this.io<Handle>(
          kind === 'file'
            ? dir.getFileHandle(name, { create: true })
            : dir.getDirectoryHandle(name, { create: true })
        ));
      made = handle;
      publish = await commit(at, handle, ino);
    } catch (error) {
      const discard = claimed && this.discarding(dir, name, claimed);
      if (made && UNSTORED.has((error as { code?: unknown }).code))
        await this.unmake(at, made, owner, undefined, discard);
      else await discard?.();
      if (claimed) this.forget(at);
      const other = (error as { name?: unknown } | null)?.name === 'TypeMismatchError';
      throw other && exclusive ? this.taken(at, path) : error;
    }
    return publish();
  }

  private createDirectory(
    dir: FileSystemDirectoryHandle,
    name: string,
    requested: string,
    owner: NewOwner | undefined,
    exclusive: boolean | 'unclaimed' = false,
    checked = false
  ) {
    return this.creating(
      dir,
      name,
      requested,
      'directory',
      exclusive,
      checked,
      owner,
      async (path, handle, ino) => {
        if (!exclusive) this.remember(path, handle, true);
        const stamp = directoryStamp();
        const fields = await this.newFields(path, owner, true);
        if (ino !== undefined && fields) {
          owner?.numbered?.(ino);
          const parent = parentOf(path);
          await this.stampMade(path, async (leave) => {
            let left = false;
            await this.batched([
              { path: parent, change: (entry) => directoryTime(parent, entry, stamp) },
              {
                path,
                change: (entry) => {
                  left = leave?.(entry) === true;
                  return entry?.ino === ino && !left
                    ? directoryTime(path, { ...occupied(entry), path, ...fields }, stamp)
                    : entry;
                },
              },
            ]);
            return !left;
          });
          return () => this.notifyDirectories([parent, path]);
        }
        if (fields)
          await this.stampMade(path, (leave) =>
            this.stampRow(path, fields, numbering(owner, newRecord), leave)
          );
        return () => this.touchCreated(stamp, path, { ...stamp, ino });
      }
    );
  }

  async mkdir(path: string, options: MkdirOptions = {}): Promise<void> {
    if (!options.recursive || options.parent) return this.mkdirExcl(path, options);
    if (await this.isFolder(path)) return;
    const { owner } = options;
    const mode = owner?.parents;
    const above = owner && {
      uid: owner.uid,
      gid: owner.gid,
      ...(mode !== undefined ? { mode, parents: mode } : {}),
    };
    await this.mkdir(parentOf(path), { recursive: true, ...(above ? { owner: above } : {}) });
    for (let tries = 1; ; tries++) {
      try {
        return await this.makeFolder(path, owner);
      } catch (err) {
        if ((err as { code?: unknown }).code !== 'EEXIST') throw err;
        if (await this.isFolder(path)) return;
        if (tries === MAKE_TRIES) throw err;
      }
    }
  }

  private async makeFolder(path: string, owner: NewOwner | undefined): Promise<void> {
    const parent = await this.locate(parentOf(path), true);
    if (parent.handle?.kind !== 'directory') throw fsError('ENOTDIR', path);
    const dir = parent.handle;
    const name = baseOf(path);
    const made = resolvePath(parent.path, name);
    this.forget(made);
    this.refuse(made);
    const make = async () => {
      if (await this.handleExists(dir, name)) throw this.taken(made, path);
      const among = this.amongPeers();
      await this.createDirectory(dir, name, made, owner, among && 'unclaimed');
    };
    await this.locked(made, make, dir);
  }

  private async isFolder(path: string): Promise<boolean> {
    let found: Located | undefined;
    try {
      found = await this.exactly(() => this.locate(path, true));
    } catch (err) {
      if (!missing(err)) throw err;
    }
    if (!found) return false;
    if (found.handle?.kind !== 'directory') throw fsError('ENOTDIR', path);
    return true;
  }

  private async createInParent(
    path: string,
    ref: object | undefined,
    create: (
      dir: FileSystemDirectoryHandle,
      name: string,
      physical: string,
      checked: boolean
    ) => Promise<void>
  ): Promise<void> {
    if (normalizePath(path) === '/') throw fsError('EEXIST', path);
    const at = parentOf(path);
    const parent = ref
      ? this.directoryRefs.get(ref)
      : await this.exactly(() => this.locate(at, true));
    if (!parent || (ref && parent.path !== at)) throw outdated(path);
    if (parent.handle?.kind !== 'directory') throw fsError('ENOTDIR', path);
    const dir = parent.handle;
    const name = baseOf(path);
    const physical = resolvePath(parent.path, name);
    await this.locked(
      physical,
      async () => {
        const checkedClaim = ref !== undefined && canClaimChild(dir);
        if (ref && !checkedClaim) {
          const cached = this.dirs.get(parent.path),
            observed = performance.now();
          const where = await this.io(this.root.resolve(dir)).catch(() => null);
          if (!where || `/${where.join('/')}` !== parent.path) throw outdated(path);
          this.recordObservation(parent.path, dir, cached, observed);
        }
        await this.checkCreation(dir, name, physical, path, checkedClaim);
        this.forget(physical);
        await create(dir, name, physical, checkedClaim);
      },
      dir
    );
  }

  private async checkCreation(
    dir: FileSystemDirectoryHandle,
    name: string,
    physical: string,
    path: string,
    atomic: boolean
  ) {
    if (!atomic && (await this.handleExists(dir, name))) throw this.taken(physical, path);
    try {
      this.refuse(physical);
    } catch (err) {
      if (atomic && (await this.handleExists(dir, name))) throw this.taken(physical, path);
      throw err;
    }
  }

  private mkdirExcl(path: string, { owner, parent }: MkdirOptions): Promise<void> {
    return this.createInParent(path, parent, (dir, name, physical, checked) =>
      this.createDirectory(dir, name, physical, owner, true, checked)
    );
  }

  createExclusive(path: string, owner?: NewOwner, into?: CheckedParent): Promise<void> {
    return this.createInParent(path, into?.parent, (dir, name, physical, checked) =>
      this.creating(
        dir,
        name,
        physical,
        'file',
        true,
        checked,
        owner,
        async (made, handle, ino) => {
          const stamp = directoryStamp();
          const own = { ...stamp, file: true as const, ino };
          void this.remember(made, handle, true);
          await this.stampMade(made, (leave) =>
            this.stampNew(made, owner, false, newRecord, leave)
          );
          return () => this.touchCreated(stamp, made, own);
        }
      )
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

  private removeHandle(path: string, recursive: boolean, handle: Handle): Promise<void> {
    const remove = () => this.removePhysical(path, recursive, handle);
    return recursive && handle.kind === 'directory' ? this.wiping(remove) : remove();
  }

  private async removePhysical(path: string, recursive: boolean, handle?: Handle): Promise<void> {
    if (this.aside && handle?.kind === 'file')
      return this.turn([normalizePath(path)], () => this.removeNow(path, recursive, handle));
    return this.removeNow(path, recursive, handle);
  }

  private async removeNow(path: string, recursive: boolean, handle?: Handle): Promise<void> {
    const [dir, name] = await this.parent(path);
    const remove = () =>
      this.dropped(normalizePath(path), handle, () =>
        this.inDir(dir, (parent) =>
          unlocked(name, () => this.io(parent.removeEntry(name, { recursive })))
        )
      );
    await this.held(normalizePath(path), remove, () => undefined).catch((err: unknown) => {
      throw translate(err, path);
    });
  }

  private async finishedAt(path: string): Promise<void> {
    if (this.amongPeers()) await this.seen([normalizePath(path)]);
  }

  async rm(path: string, options: RmOptions = {}): Promise<void> {
    await this.finishedAt(path);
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
        await this.removeHandle(found.path, options.recursive === true, found.handle);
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
        await this.meta
          .removeFile(found.path)
          .catch(() => this.kept.removed(found.path, undefined));
        this.touch(stamp, parentOf(found.path));
        return;
      }
    }
    const left = found.handle?.kind === 'directory' ? vacatedAt(found.path) : undefined;
    await this.meta.remove([found.path], left).catch((err: unknown) => {
      if (!found.handle) throw err;
      return this.kept.removed(found.path, left);
    });
    const changed = stamp ?? directoryStamp();
    if (removed)
      this.channel?.postMessage({ removed, descendants, parentId, order: changed.order });
    this.touch(changed, parentOf(found.path));
  }

  links(): boolean {
    return false;
  }

  linkEntryStat(path: string, follow: boolean, options?: Reaching): Promise<FsStat> {
    return this.exactly(() => (follow ? this.stat(path, options) : this.lstat(path, options)));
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

  async rename(from: string, to: string, _options?: Reaching): Promise<void> {
    const call = this.renameCall;
    this.renameCall = undefined;
    const directory = from.endsWith('/') || to.endsWith('/');
    if (directory) {
      from = from.replace(/\/+$/, '') || '/';
      to = to.replace(/\/+$/, '') || '/';
    } else if (from === to) return;
    await this.finishedAt(to);
    for (let met = 0; ; ) {
      try {
        return await this.renameOnce(from, to, directory, call);
      } catch (err) {
        if (err === RETRY) continue;
        const why = await this.metAnother(err, from, to);
        if (why !== RETRY || ++met === MEETINGS) throw why === RETRY ? err : why;
      }
    }
  }

  private async metAnother(err: unknown, from: string, to: string): Promise<unknown> {
    const { code, domName, name } = err as { code?: unknown; domName?: unknown; name?: unknown };
    if (!MET.has(typeof code === 'string' ? domName : name)) return err;
    for (const path of [from, to]) this.forget(`/${split(path)[0]}`);
    try {
      const source = await this.exactly(() => this.locate(from, false));
      const parent = await this.exactly(() => this.locate(parentOf(to), true));
      if (parent.handle?.kind !== 'directory') return fsError('ENOTDIR', to);
      const target = await this.swapEntry(resolvePath(parent.path, baseOf(to)));
      const folder = source.handle?.kind === 'directory';
      if (target && (target.kind === 'directory') !== folder)
        return fsError(folder ? 'ENOTDIR' : 'EISDIR', to);
      if (folder) return err;
      return (domName ?? name) === 'InvalidModificationError' ? fsError('EISDIR', to) : RETRY;
    } catch (why) {
      return missing(why) ? why : err;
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
    await this.mayMake(destination);
    this.refuse(destination, true);
    if (directory && source.handle?.kind !== 'directory') throw fsError('ENOTDIR', from);
    if (source.path === destination) return;
    try {
      await this.entering(destination, () => this.moveTo(source, parent, destination, to, call));
    } catch (error) {
      if (error instanceof Error && source.handle?.kind === 'directory')
        this.leftUnfinished(source.path, destination, error);
      throw error;
    }
    this.unfinished.delete(source.path);
    this.privateRename?.moved(source.path, destination);
  }

  private async landing<T>(
    { path, handle }: Located,
    to: { dir: FileSystemDirectoryHandle; name: string },
    move: () => Promise<T>
  ): Promise<T> {
    if (!this.aside || handle?.kind !== 'file') return move();
    const from = { dir: await this.dir(parentOf(path)), name: baseOf(path) };
    const size = await this.io((handle as FileSystemFileHandle).getFile()).then(
      (file) => file.size,
      () => undefined
    );
    const moved = await move();
    await checkLanding(from, to, size);
    return moved;
  }

  private readonly unfinished = new Map<string, { to: string; error: Error }>();

  private leftUnfinished(from: string, to: string, error: Error): void {
    this.unfinished.set(from, { to, error });
    this.tryAfter = Date.now() + TRY_AGAIN_MS;
  }

  private async refuseUnfinished(from: string, to: string, ino: number): Promise<void> {
    const failed = this.unfinished.get(from);
    if (!failed || !within(to, failed.to)) return;
    const left = (await this.meta.under(RENAMES)).some(
      ({ rename }) =>
        rename?.from === from && rename.root?.ino === ino && rename.sourceCleanup === undefined
    );
    if (left) throw failed.error;
    this.unfinished.delete(from);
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
    await this.refuseUnfinished(source.path, destination, sourceStat.ino);
    await this.refuseNeeded(source.path, destination);
    if (sourceStat.isDirectory) await this.storeHeld(source.path);
    const target = await this.exactly(() => this.locate(destination, false)).catch((err) => {
      if (missing(err)) return null;
      throw err;
    });
    const targetStat = target && (await this.describe(target));
    if (targetStat?.isDirectory && !sourceStat.isDirectory) throw fsError('EISDIR', to);
    if (targetStat && !targetStat.isDirectory && sourceStat.isDirectory) {
      throw fsError('ENOTDIR', to);
    }
    if (targetStat?.isDirectory && (await this.readdir(destination)).length > 0) {
      throw fsError('ENOTEMPTY', to);
    }
    await this.steady(source.path, sourceStat.isDirectory);
    const now = Date.now();
    const stamp = sourceStat.isDirectory ? directoryStamp(now) : undefined;
    const moving = await this.movedOwner(source);
    const ino = () => (sourceStat.pathIno ? inodeOf : freshInode)(source.path);
    const carry = (entry: MetaEntry | undefined): MetaEntry => ({
      ino: ino(),
      ...occupied(entry, source.link !== undefined),
      ...moving,
      path: destination,
      ...(stamp ? dirCtime(entry, stamp) : { ctimeMs: now }),
    });
    const left = vacatedAt(source.path);
    if (source.link) {
      if (target?.handle) await this.rm(destination);
      await this.moveRecord(source, destination, carry, left, source.link);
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
      return this.heldMove(source.path, destination, target !== null, () =>
        this.privateCopy(source, parent, destination, target?.handle, moving)
      );
    const flag = this.unmoved();
    const onward = { from: staged, to: destination, home: source.path };
    const placing = async () => {
      this.forget(destination);
      const root = { ino: sourceStat.ino, ...moving };
      const owned = lock ? { lock } : {};
      hooks.notify?.();
      const at = this.intentStamp();
      const second =
        copying && swap
          ? await this.intend({ ...onward, replace: true, root, ...owned, ...flag, at: at + 1 })
          : undefined;
      const first = copying
        ? await this.intend({ from: source.path, to: staged, root, ...owned, ...flag, at }).catch(
            async (err: unknown) => {
              if (second) await this.meta.update(second, nothing).catch(nothing);
              throw err;
            }
          )
        : undefined;
      const copies = new Copies(this.meta, first);
      await hooks.started?.().catch(async (err: unknown) => {
        for (const intent of [first, second]) {
          if (intent) await this.meta.update(intent, () => undefined);
        }
        throw err;
      });
      const uids = sourceStat.isDirectory ? undefined : [sourceStat.uid, targetStat?.uid];
      const settle = () =>
        settling(copies, first, second).catch(async (err) => {
          await this.holdLeft([first, second], err).catch(nothing);
          throw err;
        });
      await this.moving(uids, () => (copying ? settle() : this.moveOff(source.path, settle)));
      await this.restamp(destination, copies);
      this.changed(source.path, destination);
      this.touch(directoryStamp(), parentOf(source.path), parent.path);
    };
    const settling = async (
      copies: Copies,
      first: string | undefined,
      second: string | undefined
    ) => {
      const root = { ino: sourceStat.ino, ...moving };
      const owned = lock ? { lock } : {};
      let given: GivenRights | undefined;
      const moved = await this.replacingTarget(targetStat !== null, async () => {
        await this.moves(flag.unmoved ? [first, second] : []);
        return this.dropped(destination, target?.handle, async () => {
          const how = { target: target?.handle, intent: first, staged: swap, ino: ino() };
          given = await this.hand(source, staged, root, how);
          copies.left = given.left;
          return this.landing(source, { dir, name }, () =>
            this.place(source.handle as Handle, dir, staging, copies, copying)
          );
        });
      }).catch(async (err) => {
        if (first) await this.rollBack(staged, source.path, [first, second], given?.undo);
        else await given?.undo().catch(nothing);
        throw err;
      });
      if (swap) await PLAIN.rm.call(this, destination);
      if (second) await this.intend({ ...onward, root, ...owned }, second);
      Object.assign(left, await copies.leftBehind(destination));
      const commit = () =>
        copying
          ? this.meta.move(source.path, destination, carry, left)
          : this.moveRecord(source, destination, carry, left, given?.started);
      await commit().catch((err: unknown) => this.commitHeld(err, commit, given, left));
      this.movePending(source.path, destination);
      if (!moved && first)
        await this.releaseSource(first, source.path, destination, left.ino, lock);
      else if (first) await this.retireIntent(first);
      if (swap && second) {
        const hidden = await dir.getDirectoryHandle(staging);
        copies.manifest = new RenameManifest(this.meta, second);
        const placed = await this.place(hidden, dir, name, copies, copying);
        if (!placed) {
          const mark = vacatedAt(staged, await copies.manifest.marker(destination));
          await this.meta.update(staged, (entry) => ({ ...entry, ...mark }));
          await this.releaseSource(second, staged, destination, mark.ino, lock);
          if (!this.pendingSources.has(second)) await this.meta.remove([staged]).catch(nothing);
        } else await this.retireIntent(second, staged);
      }
    };
    const place = () => this.heldMove(source.path, destination, target !== null, placing);
    if (!copying)
      return sourceStat.isDirectory
        ? place()
        : this.movingFile(source.path, () => this.renaming(source.path, destination, place));
    if (this.remote && !this.locks) throw fsError('EBUSY', source.path);
    const { promise, resolve } = Promise.withResolvers<void>();
    const entry = { from: source.path, to: destination, done: promise };
    this.renamingDirs.add(entry);
    try {
      await this.writesDrained(source.path);
      const locks = this.locks;
      if (locks) {
        lock = `${this.renameLocks()}${crypto.randomUUID()}`;
        this.ownLocks.add(lock);
        call?.release();
        await this.listingsDrained(entry);
        await this.admitted(locks, lock, source.path, destination, place, hooks);
      } else await place();
    } finally {
      if (lock) this.ownLocks.delete(lock);
      this.renamingDirs.delete(entry);
      resolve();
    }
  }

  private async listingsDrained(move: DirRename): Promise<void> {
    const resolving = view(this, { olderRenames: new Set<DirRename>() });
    for (const { forms, done } of [...this.listings]) {
      const crossing =
        forms.some((at) => crosses(move, at)) ||
        (await resolving.resolvedForms(forms[0])).some((at) => crosses(move, at));
      if (crossing) await done;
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
      if (rename?.lock === undefined || this.ownLocks.has(rename.lock)) continue;
      this.notePeer(rename.lock, [rename.from, rename.to]);
    }
  }

  private async renamingElsewhere(): Promise<boolean> {
    const { held = [] } = await (this.locks as LockManagerLike).query();
    return held.some(({ name }) => this.renameHere(name) && !this.ownLocks.has(name as string));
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
              !this.ownLocks.has(name as string) &&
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
    const trees: Array<[string, string]> = [[from, to]];
    const running = [...this.inflight];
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
    await this.pinHeld(this.remote?.directoriesUnder?.(from) ?? []);
  }

  private peerAt(at: string, listing: boolean, removing = false): PeerMove | undefined {
    for (const move of this.peerMoves.values()) {
      if (this.ownLocks.has(move.lock)) continue;
      if (touches(at, move.trees, listing, removing)) return move;
    }
    return undefined;
  }

  private clashing(from: string, to: string): PeerMove | undefined {
    for (const move of this.peerMoves.values()) {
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
          for (const entry of left) {
            await this.finishRename(entry);
            this.replayedEarly = true;
            await this.quota?.replayed();
          }
        });
      for (const entry of await this.meta.under(RENAMES)) {
        if (entry.rename?.lock !== move.lock) continue;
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

  private aloneCalls = 0;
  private aloneDrain: { promise: Promise<void>; resolve: () => void } | undefined;

  readonly insideDirectoryChange = false;

  directoryChange<T>(run: (fs: OpfsFs) => Promise<T>): Promise<T> {
    if (this.insideDirectoryChange || !this.locks || this.rootName === undefined) return run(this);
    return this.directoryNamespace('shared', () =>
      run(view(this, { insideDirectoryChange: true }))
    );
  }

  async alonePlain(
    name: string,
    inner: (...args: unknown[]) => Promise<unknown>,
    args: unknown[]
  ): Promise<unknown> {
    this.aloneCalls++;
    try {
      if (this.pendingSources.size) await this.reservedOp(name, args);
      return await inner.apply(this, args);
    } finally {
      this.aloneCalls--;
      if (this.aloneCalls === 0 && this.aloneDrain) {
        this.aloneDrain.resolve();
        this.aloneDrain = undefined;
      }
    }
  }

  private async resolvedForms(at: string, strict = false): Promise<string[]> {
    if (at === '/') return [];
    const fallback = (err: unknown, path: string) => {
      if (strict && !missing(err)) throw err;
      return path;
    };
    const parent = await PLAIN.realpath
      .call(this, parentOf(at), true)
      .catch((err: unknown) => fallback(err, parentOf(at)));
    const named = resolvePath(parent, baseOf(at));
    const target = await PLAIN.realpath
      .call(this, at, true)
      .catch((err: unknown) => fallback(err, named));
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
    return inside.amongPeers() || inside.orphanWork()
      ? inside.peerOp(name, args, inner, true)
      : inside.alonePlain(name, inner, args);
  }

  private orphanPass?: OrphanPass;
  private readonly replayMoves = new Set<DirRename>();

  private orphanWork() {
    return this.orphanPass !== undefined || this.replayMoves.size !== 0;
  }

  private creationBlocked(paths: string[]): Promise<void> | undefined {
    for (const move of this.replayMoves)
      if (paths.some((p) => crossesReplay(p, move))) return move.done;
    return this.orphanPass?.blocked(paths);
  }

  amongPeers(): boolean {
    return this.remote !== undefined && this.locks !== undefined && this.shared();
  }

  async peerOp(
    name: string,
    args: unknown[],
    inner: (...args: unknown[]) => Promise<unknown>,
    creation = false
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
    const unsettled = (wasPeered: boolean) =>
      this.amongPeers() && (!wasPeered || checked.some((at) => this.peerAt(at, listing, removing)));
    for (;;) {
      checked.length = 0;
      const peered = this.amongPeers();
      if (peered) {
        for (const at of paths) checked.push(...(await this.peerSettled(at, listing, removing)));
        if (unsettled(true)) continue;
      } else checked.push(...paths);
      if (!creation || !this.orphanWork()) break;
      let wait = this.creationBlocked(checked);
      if (wait === undefined) {
        for (const at of paths) checked.push(...(await this.resolvedForms(at, true)));
        wait = this.creationBlocked(checked);
      }
      if (wait !== undefined) await wait;
      else if (!unsettled(peered)) break;
      await this.remote?.peered();
    }
    if (creation && !this.amongPeers()) return this.alonePlain(name, inner, args);
    return this.inPeers(name, args, inner, checked, removing);
  }

  private async reaching(name: string, args: unknown[]): Promise<void> {
    const may = CONTENTS.has(name) ? undefined : reachOf(args);
    if (!may) return;
    const paths = name === 'symlink' ? args.slice(1, 2) : args.slice(0, PAIRED.has(name) ? 2 : 1);
    for (const path of paths) await this.mayReach(may, normalizePath(path as string));
  }

  private async inPeers(
    name: string,
    args: unknown[],
    inner: (...args: unknown[]) => Promise<unknown>,
    checked: string[],
    removing: boolean
  ) {
    const busy: Inflight = { paths: checked, removing, release: () => undefined };
    const done = () => {
      this.inflight.delete(busy);
      busy.waiting?.resolve();
    };
    busy.release = done;
    this.inflight.add(busy);
    if (this.pendingSources.size) {
      try {
        await this.reservedOp(name, args);
      } catch (err) {
        done();
        throw err;
      }
    }
    if (name === 'rename') this.renameCall = busy;
    if (name !== 'writeSession')
      return await this.reaching(name, args)
        .then(() => inner.apply(this, args))
        .finally(done);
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
      if (this.pendingSources.size) await this.reservedOp(name, args);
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
    handle: Handle,
    parent: FileSystemDirectoryHandle,
    target: FileSystemDirectoryHandle,
    swap: PrivateSwap,
    intent: string
  ): Promise<boolean> {
    const { from, to, root, emptyBackup } = swap;
    const name = baseOf(to);
    let staged = false;
    let undo: (() => Promise<void>) | undefined;
    const reset = async () => {
      if (staged && !(await this.moved(target, parent, name, false))) throw fsError('EIO', name);
      await undo?.();
      await this.dropSwapIntent(intent, emptyBackup);
    };
    try {
      staged = await this.moved(target, parent, baseOf(emptyBackup), false);
      if (staged) {
        this.forget(to);
        undo = (await this.handRights(from, to, root)).undo;
        if (await this.moved(handle, parent, name, false)) return true;
      }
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
    const [entry, over] = await this.meta.get([source.path, to]);
    const root = { ino: occupied(entry).ino ?? inodeOf(source.path), ...owner };
    if (target?.kind === 'directory' && movable(target) && movable(handle)) {
      const backup = '.slicc-empty-' + crypto.randomUUID();
      const emptyBackup = resolvePath(parent.path, backup);
      const swap = { from: source.path, to, root, emptyBackup, replaced: rightsOf(over) };
      const intent = await this.intend(swap);
      const swapped = await this.moving(undefined, async () => {
        if (!(await this.swapNative(handle, dir, target, swap, intent))) return false;
        this.forget(source.path);
        this.forget(to);
        return this.commitPrivateCopy(
          source.path,
          to,
          root,
          intent,
          new Copies(this.meta, intent),
          emptyBackup
        );
      }).catch(async (err) => {
        await this.holdLeft([intent], err).catch(nothing);
        throw err;
      });
      if (swapped) return;
    }
    await this.beforePrivateCopy?.();
    await this.moving(undefined, () => this.recordedCopy(source, dir, to, target, root));
  }

  private async recordedCopy(
    source: Located,
    dir: FileSystemDirectoryHandle,
    to: string,
    target: Handle | undefined,
    root: RenameRoot
  ): Promise<void> {
    const { kind } = source.handle as Handle;
    const step = { from: source.path, to, kind, onto: target !== undefined };
    const record = await this.recordCopy?.(step);
    try {
      await this.privateCopied(source, dir, to, target, root, record);
      const whole = (await record?.moved()) ?? true;
      if (!whole) await this.showSource(source.path);
    } finally {
      record?.release();
    }
  }

  private async showSource(from: string): Promise<void> {
    for (const [intent, source] of this.pendingSources) {
      if (source !== from) continue;
      await this.retireIntent(intent);
      this.syncSourceReservation(intent);
    }
    await this.meta.remove([from]);
  }

  private async privateCopied(
    source: Located,
    dir: FileSystemDirectoryHandle,
    to: string,
    target: Handle | undefined,
    root: RenameRoot,
    record?: CopyRecord
  ): Promise<void> {
    const handle = source.handle as Handle;
    const name = baseOf(to);
    const directory = handle.kind === 'directory';
    const intent = await this.intend({ from: source.path, to, root, privateCopy: true });
    const copies = new Copies(this.meta, intent, record);
    let given: GivenRights | undefined;
    try {
      await this.dropped(to, target, async () => {
        given = await this.hand(source, to, root, { target, intent });
        copies.left = given.left;
        await this.duplicate(handle, dir, name, copies, '');
      });
      await copies.manifest?.flush();
      await record?.copied();
    } catch (err) {
      if (!target)
        await dir.removeEntry(name, { recursive: true }).catch((e) => {
          if ((e as { name: string }).name !== 'NotFoundError') throw e;
        });
      else if (target.kind === 'directory') {
        for await (const child of target.keys())
          await target.removeEntry(child, { recursive: true });
      }
      this.forget(to);
      await given?.undo();
      await this.retireIntent(intent);
      await record?.undone();
      throw translate(err, to, 'write');
    }
    if (directory)
      await this.commitPrivateCopy(source.path, to, root, intent, copies).catch(async (err) => {
        await this.holdLeft([intent], err).catch(nothing);
        throw err;
      });
    else await this.commitPrivateFile(source.path, to, root, intent, copies, given?.refused);
  }

  private async commitPrivateFile(
    from: string,
    to: string,
    root: RenameRoot,
    intent: string,
    copies: Copies,
    refused?: () => Promise<unknown>
  ): Promise<void> {
    const { ino, ...owner } = root;
    const mark = await copies.mark(from, to);
    const carry: MetaMoveRoot = (entry) => ({
      ...occupied(entry),
      ...owner,
      ino,
      path: to,
      ctimeMs: Date.now(),
    });
    try {
      await this.meta.move(from, to, carry, mark);
    } catch (err) {
      if (!(await this.ownCommit(intent, from, to, mark.ino, ino))) {
        await refused?.();
        throw err;
      }
    }
    this.movePending(from, to);
    const id = mark.ino;
    this.syncSourceReservation(intent, from);
    try {
      await this.intend({ from, to, sourceCleanup: id }, intent);
    } catch (err) {
      if (!(await this.ownCleanup(intent, from, to, id))) throw err;
    }
    await this.cleanSource(intent, from, id);
    await this.restamp(to, copies);
    this.changed(from, to);
    this.touch(directoryStamp(), parentOf(from), parentOf(to));
  }

  private async ownCleanup(intent: string, from: string, to: string, id: number) {
    const rows = await this.recoveryRead([intent]).catch(() => undefined);
    const record = rows?.[0]?.rename;
    return record?.sourceCleanup === id && record.from === from && record.to === to;
  }

  private async ownCommit(
    intent: string,
    from: string,
    to: string,
    generation: number,
    ino: number
  ): Promise<boolean> {
    const rows = await this.recoveryRead([from, to]).catch(() => undefined);
    const [mark, placed] = rows ?? [];
    return (
      mark?.vacated === true &&
      mark.ino === generation &&
      mark.copyCommit?.intent === intent &&
      mark.copyCommit.to === to &&
      placed?.vacated !== true &&
      placed?.ino === ino
    );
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
      mark = await copies.mark(from, to);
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

  private async handedTree(
    from: string,
    to: string,
    owner: RenameRoot | undefined,
    stored?: readonly MetaEntry[]
  ) {
    const rows = stored ?? (await this.meta.under(from));
    const [over] = await this.meta.get([to]);
    return handedRights(from, to, owner, rows, over);
  }

  private async handRights(
    from: string,
    to: string,
    owner: RenameRoot | undefined,
    staging?: string,
    native?: { ino: number }
  ): Promise<GivenRights> {
    const stored = await this.meta.under(from);
    for (const { path, arriving } of stored)
      if (arriving?.folder && (await this.swapEntry(path))) throw fsError('EBUSY', path);
    const handed = await this.handedTree(from, to, owner, stored);
    const arriving = native && sentFolder(from, native.ino, stored, owner);
    const left = leftRights(to, handed);
    const staged = staging !== undefined;
    const give = async (rows: readonly Handed[]): Promise<GivenRights> => {
      const given = rows.map((each) =>
        arriving && each.path === to ? { ...each, arriving } : each
      );
      const undo = await this.giveRights(given, staged);
      const hold = async () => {
        await undo();
        this.holdRights(handed, []);
      };
      const again = () => this.handRights(from, to, owner, staging);
      const started = stored.find(({ path }) => path === from);
      return { left, started, undo, ...(staged && { hold, again }) };
    };
    try {
      return await give(handed);
    } catch {}
    try {
      return await give(topAlone(to, handed));
    } catch (err) {
      if (!staged) throw err;
    }
    await this.meta.update(staging, (entry) => entry);
    this.holdRights(handed, []);
    return { left, undo: () => this.batched(handed.map((each) => takeBack(each, undefined))) };
  }

  private async handFolder(
    from: string,
    to: string,
    root: RenameRoot,
    ino = root.ino
  ): Promise<GivenRights> {
    const given = await this.handRights(from, to, root, undefined, { ino });
    const refused = async () => {
      if (await this.moveBack(from, to, given.started)) await given.undo().catch(nothing);
      else await this.holdSent(from, to, root).catch(nothing);
    };
    return { ...given, refused };
  }

  private async rightsAt(path: string, entry: MetaEntry | undefined) {
    const owner = this.owners ? await this.ownerAt(path, entry) : undefined;
    return { ...owner, mode: this.mode(path, false, entry) & PERM_MASK };
  }

  private hand(source: Located, to: string, root: RenameRoot, how: Handing): Promise<GivenRights> {
    if (source.handle?.kind === 'directory') {
      if (!how.intent) return this.handFolder(source.path, to, root, how.ino);
      return this.handRights(source.path, to, root, how.staged ? how.intent : undefined);
    }
    return this.handFile(source, to, { ...root, ino: how.ino ?? root.ino }, how);
  }

  private async handFile(
    source: Located,
    to: string,
    root: RenameRoot,
    { target, intent }: Handing
  ): Promise<GivenRights> {
    const { path: from } = source;
    const [row, over] = await this.meta.get([from, to]);
    const left = { ...rightsOf(row), ...rightsOf(root) };
    const want = await this.rightsAt(to, { path: to, ...left });
    const now = await this.rightsAt(to, over);
    let started = row;
    const back = () => this.moveBack(from, to, started);
    const stale = !target && over !== undefined && !over.vacated && over.link === undefined;
    if (sameRights(want, now) && !stale)
      return { left, started, undo: async () => {}, ...(!target && !intent && { refused: back }) };
    const taken = target !== undefined || over?.link !== undefined;
    const { ino = root.ino } = occupied(row);
    const replaced = taken && {
      rights: rightsOf(over),
      ...(target && !intent && (await this.toldApart(source.handle as Handle, target))),
    };
    const tab = this.remote?.locked ? { tab: this.remote.tab } : {};
    const given: Given = {
      path: to,
      rights: target ? narrowed(want, now) : left,
      arriving: intent
        ? undefined
        : { from, ino, ...modeOf(left), ...tab, ...(replaced && { over: replaced }) },
    };
    let before: MetaEntry | undefined;
    const changes = [arrive(given, (entry) => (before = entry))];
    if (!intent)
      changes.unshift({
        path: from,
        change: (entry) => (started = { ino, ...occupied(entry), path: from }),
      });
    await this.batched(changes);
    const undo = () =>
      this.batched([retract(given, before)]).catch(async (err: unknown) => {
        if (taken) await this.holdGiven(given, now);
        throw err;
      });
    const refused = async () => {
      if (target) await this.holdGiven(given, want);
      else if (!intent && (await back())) await undo().catch(nothing);
    };
    return { left, started, undo, refused };
  }

  private async moveBack(
    from: string,
    to: string,
    started: MetaEntry | undefined
  ): Promise<boolean> {
    try {
      if (!startedWith(from, started, (await this.recoveryRead([from]))[0])) return false;
      const [dir, name] = await this.parent(from);
      const file = await this.swapEntry(to);
      return await this.inDir(dir, async (parent) => {
        if (!file || (await this.handleExists(parent, name))) return false;
        return this.moved(file, parent, name, true);
      });
    } catch {
      return false;
    } finally {
      this.changed(from, to);
    }
  }

  private async holdGiven(given: Given, held: Rights): Promise<void> {
    const rows = await this.recoveryRead([given.path]).catch(() => undefined);
    if (rows && stillGiven(rows[0], given)) this.kept.keep(given.path, held, rows[0]);
  }

  private async toldApart(source: Handle, target: Handle) {
    const [sent, there] = await Promise.all([source, target].map((file) => this.stampOf(file)));
    return { ...(sent && { sent }), ...(!sameStamp(sent, there) && there) };
  }

  private async stampOf(handle: Handle | undefined): Promise<Required<Stamp> | undefined> {
    if (handle?.kind !== 'file') return undefined;
    const { size, lastModified } = await this.io(handle.getFile());
    return { size, mtime: lastModified };
  }

  private async unmovedYet(there: Handle, { from, over }: Arriving): Promise<boolean> {
    if (over && sameStamp(await this.stampOf(there), over)) return true;
    return (
      over?.sent !== undefined &&
      sameStamp(await this.stampOf(await this.swapEntry(from)), over.sent)
    );
  }

  private async replacement(path: string): Promise<string | undefined> {
    const end = performance.now() + REPLACE_WAIT_MS;
    let owner: Rights | undefined;
    for (let [row] = await this.meta.get([path]); ; [row] = await this.recoveryRead([path])) {
      const { uid, arriving } = row ?? {};
      if (owner && owner.uid !== uid) throw fsError('EBUSY', path);
      if (!arriving?.over || this.kept.has(path)) return JSON.stringify(arriving);
      const there = await this.swapEntry(path);
      if (there?.kind !== 'file' || !(await this.unmovedYet(there, arriving)))
        return JSON.stringify(arriving);
      if (performance.now() >= end) throw fsError('EBUSY', path);
      owner = { ...(uid !== undefined && { uid }) };
      await new Promise((resolve) => setTimeout(resolve, INTENT_POLL_MS));
    }
  }

  private async changeRights(path: string, change: MetaChange): Promise<void> {
    const known = await this.replacement(path);
    let busy = false;
    await this.meta.update(path, (entry) => {
      busy = entry?.arriving?.over !== undefined && JSON.stringify(entry.arriving) !== known;
      return busy ? entry : change(entry);
    });
    if (busy) throw fsError('EBUSY', path);
  }

  private takeOverAfter = Number.NEGATIVE_INFINITY;

  private async seen(paths: readonly string[]): Promise<Array<MetaEntry | undefined>> {
    const rows = await this.meta.get(paths);
    let taken = false;
    for (const row of rows)
      if (row?.arriving?.tab) taken = (await this.takeOver(row).catch(() => false)) || taken;
    return taken ? this.meta.get(paths) : rows;
  }

  private async takeOver({ path, arriving }: MetaEntry): Promise<boolean> {
    const { remote } = this;
    const tab = arriving?.tab;
    if (!remote || !tab || tab === remote.tab || performance.now() < this.takeOverAfter)
      return false;
    return remote.ifGone(tab, async () => {
      const [row] = await this.recoveryRead([path]);
      if (row?.arriving?.tab !== tab) return;
      if ((await this.finishArrivals([row])).size > 0)
        this.takeOverAfter = performance.now() + TRY_AGAIN_MS;
      void this.lookAgain().catch(nothing);
    });
  }

  private async giveRights(
    handed: readonly Given[],
    staged: boolean
  ): Promise<() => Promise<void>> {
    const before = new Map<string, MetaEntry | undefined>();
    const undo = async () => {
      const given = handed.filter(({ path }) => before.has(path));
      if (given.length > 0)
        await this.batched(given.map((each) => takeBack(each, before.get(each.path))));
    };
    const held = handed.some(({ path }) => this.kept.has(path));
    const topLast = held ? handed : handed.toReversed();
    try {
      if (handed.length > 0)
        await this.batched(topLast.map((each) => handOver(each, staged, before)));
    } catch (err) {
      await undo().catch(nothing);
      throw err;
    }
    return undo;
  }

  private async moveRecord(
    source: Located,
    to: string,
    carry: MetaMoveRoot,
    left: MetaEntry,
    started: MetaEntry | undefined
  ): Promise<void> {
    const { path: from, handle } = source;
    let own = started;
    for (let tries = 0; ; tries++) {
      let other = false;
      const root: MetaMoveRoot = (entry) => {
        other = !startedWith(from, own, entry);
        if (other) throw fsError('EBUSY', from);
        return carry(entry);
      };
      try {
        return await this.meta.move(from, to, root, left);
      } catch (err) {
        if (!other || tries === RECORD_TRIES) throw err;
      }
      if (!handle) {
        this.meta.forgetTrees?.([from]);
        throw RETRY;
      }
      const [row] = await this.recoveryRead([from]);
      if (!(await this.stillOwn(from, own, row)))
        return this.moveBeside(source, to, own, carry, left);
      own = row;
    }
  }

  private async stillOwn(
    from: string,
    own: MetaEntry | undefined,
    row: MetaEntry | undefined
  ): Promise<boolean> {
    if (!row || row.vacated || row.arriving || row.link !== undefined) return false;
    if (row.made !== own?.made) return false;
    const known = numberAt(from, row) === numberAt(from, own) || sameRights(row, rightsOf(own));
    return known && !(await this.swapEntry(from));
  }

  private moveBeside(
    { path: from, handle }: Located,
    to: string,
    own: MetaEntry | undefined,
    carry: MetaMoveRoot,
    left: MetaEntry
  ): Promise<void> {
    const ino = freshInode(from);
    this.renumbered.set(ino, numberAt(from, own));
    return this.meta.update(to, (now) => {
      if (handle?.kind === 'directory') return { ...arrived(now), path: to, ino };
      const over = now ? [now] : [];
      return rowsAfterMove(from, to, carry, [{ ...own, path: from, ino }], over, left)[0];
    });
  }

  private async commitHeld(
    refused: unknown,
    commit: () => Promise<void>,
    given: GivenRights | undefined,
    left: MetaEntry
  ): Promise<void> {
    if (!given?.hold && !given?.refused) throw refused;
    const rows = await this.recoveryRead([left.path]).catch(() => undefined);
    if (!rows || rows[0]?.ino === left.ino) throw refused;
    await given.refused?.();
    if (!given.hold) throw refused;
    await given.hold();
    try {
      await commit();
    } catch (err) {
      await given.again?.().catch(nothing);
      throw err;
    }
  }

  private holdRights(handed: readonly Handed[], rows: ReadonlyArray<MetaEntry | undefined>): void {
    for (const [i, { path, rights }] of handed.entries()) this.kept.keep(path, rights, rows[i]);
  }

  private async holdMissing(rename: RenameRecord) {
    const { from, to, home, root, sourceCleanup, emptyBackup } = rename;
    if (sourceCleanup !== undefined) return;
    const [mark] = await this.meta.get([from]);
    if (mark?.vacated && mark.ino !== undefined && mark.ino !== root?.ino) return;
    const placed = await this.carriesNumber(to, root);
    if (home !== undefined && !placed) return;
    if (emptyBackup && (placed || (await this.swapEntry(from)))) return;
    const [source, target] = placed ? [to, from] : [from, to];
    if (!(await this.swapEntry(target))) return;
    const handed = await this.handedTree(source, target, root);
    const rows = await this.meta.get(handed.map(({ path }) => path));
    const stored = rows[handed.findIndex(({ path }) => path === target)];
    if (leavesOpen(target, handed, stored) && !rows.every(hasRights)) this.holdRights(handed, rows);
    else this.holdBelow(target, handed, rows);
  }

  private holdBelow(
    top: string,
    handed: readonly Handed[],
    rows: ReadonlyArray<MetaEntry | undefined>
  ): void {
    const lacks = (i: number) => handed[i]?.path !== top && !hasRights(rows[i]);
    this.holdRights(
      handed.filter((_, i) => lacks(i)),
      rows.filter((_, i) => lacks(i))
    );
  }

  private async holdSent(from: string, to: string, root: RenameRoot): Promise<void> {
    this.foldersSent.set(from, to);
    const handed = await this.handedTree(from, to, root);
    this.holdBelow(to, handed, await this.meta.get(handed.map(({ path }) => path)));
  }

  private async holdLeft(intents: ReadonlyArray<string | undefined>, err: unknown): Promise<void> {
    for (const intent of intents) {
      if (intent) this.leftFor(intent, err);
      const [entry] = intent ? await this.recoveryRead([intent]) : [];
      const rename = entry?.rename;
      if (!intent || !rename) continue;
      await this.holdMissing(rename);
      const wait = { delay: SOURCE_BACKOFF_MS, until: Date.now() + SOURCE_BACKOFF_MS };
      if (await this.rowsMoved(intent, rename)) this.holdReplay(intent, rename, wait);
    }
  }

  private async rowsMoved(intent: string, { from }: RenameRecord): Promise<boolean> {
    const [mark] = await this.recoveryRead([from]);
    return mark?.vacated === true && mark.copyCommit?.intent === intent;
  }

  private async storeHeld(tree: string): Promise<void> {
    const held = this.kept.heldUnder(tree);
    if (held.length > 0) await this.batched(held.map((path) => ({ path, change: (row) => row })));
  }

  private readonly roomless = new Set<string>();

  private leftFor(intent: string, err: unknown): void {
    if (noRoom(err)) this.roomless.add(intent);
    else this.roomless.delete(intent);
  }

  private refusal(intent: string, path: string): Error {
    return fsError(!this.trying && this.roomless.has(intent) ? 'ENOSPC' : 'EBUSY', path);
  }

  async clearWay(name: string, args: unknown[]): Promise<void> {
    const paths = namedBy(name, args);
    const real = await Promise.all(paths.map((path) => this.namedAt(path)));
    const blocked = () => this.inTheWay(name, paths, real);
    const waits = async () =>
      (await Promise.all(real.map((at) => this.awaitedBy(at)))).some(Boolean);
    const again = name === 'rename' && this.leftMove(args) !== undefined;
    if (!again && !(await blocked()) && !(await waits())) return;
    const { ended, took } = this.tried;
    if (this.trying || Date.now() - ended >= Math.min(TRY_AGAIN_MS, took)) {
      await this.trial(CLEAR_WAIT_MS);
      this.forgetFinished(await this.meta.under(RENAMES));
    }
    const still = await blocked();
    if (still) throw this.refusal(still.intent, still.path);
  }

  private async inTheWay(name: string, paths: string[], real: string[]) {
    const removes = REMOVALS.has(name);
    for (const [intent, { from }] of this.stalled)
      if (paths.some((at) => within(at, from) || (removes && within(from, at))))
        return { intent, path: from };
    const intent = removes ? await this.neededBy(real[0] as string, real[1]) : undefined;
    return intent === undefined ? undefined : { intent, path: paths[0] as string };
  }

  leftMove(args: unknown[]): Leg | undefined {
    const [source, target] = namedBy('rename', args) as [string, string];
    const left = [...this.stalled.values(), ...this.behind.values()].map(
      ({ from, to, home = from }) => ({ from: home, to })
    );
    for (const [from, { to }] of this.unfinished) left.push({ from, to });
    return left.find(
      ({ from, to }) => from === source && [to, resolvePath(to, baseOf(from))].includes(target)
    );
  }

  async finishedMeanwhile({ from, to }: Leg): Promise<boolean> {
    if (!this.tried.done.some((leg) => leg.from === from && leg.to === to)) return false;
    return !(await this.swapEntry(from));
  }

  private async namedAt(path: string): Promise<string> {
    const parent = await this.locate(parentOf(path), true).catch(nothing);
    return parent ? resolvePath(parent.path, baseOf(path)) : path;
  }

  private async refuseNeeded(path: string, onto: string): Promise<void> {
    const intent = await this.neededBy(path, onto);
    if (intent !== undefined) throw this.refusal(intent, path);
  }

  private async neededBy(path: string, onto = path): Promise<string | undefined> {
    const near = (from: string) => [path, onto].some((at) => within(at, from) || within(from, at));
    const known = [...this.unfinished].map(([from, { to }]) => ({ from, to }));
    known.push(...this.stalled.values(), ...this.behind.values());
    if (!known.some(({ from, to }) => near(from) || within(path, to))) return undefined;
    const records = await this.meta.under(RENAMES);
    this.forgetFinished(records);
    for (const { path: intent, rename } of records) {
      if (!rename || rename.sourceCleanup !== undefined) continue;
      const { from, to, home } = rename;
      if (!near(from) && !(home !== undefined && within(path, to))) continue;
      if (await this.rowsMoved(intent, rename)) continue;
      if ((await this.swapEntry(from)) && (await this.swapEntry(to))) return intent;
    }
    return undefined;
  }

  private async returnRights(from: string, to: string, root: RenameRoot, replaced: Rights) {
    if ((await this.swapEntry(to))?.kind !== 'directory') return;
    if ((await this.listing(to))[1].length > 0) return;
    const handed = await this.handedTree(from, to, root);
    if (handed.length === 0) return;
    const rows = await this.meta.get(handed.map(({ path }) => path));
    const alone = [...topAlone(to, handed), ...olderTopAlone(to, handed)];
    await this.batched(
      handed.map((each, i) => {
        const { path } = each;
        if (path !== to)
          return takeBack(each, rows[i]?.ino === undefined ? undefined : { path, vacated: true });
        const given = alone.find(({ rights }) => sameRights(rows[i], rights)) ?? each;
        return takeBack(given, { path, ...replaced });
      })
    );
  }

  private async retireIntent(intent: string, ...trees: string[]) {
    await this.meta.remove([intent, manifestRoot(intent), ...trees]);
    if (this.stalled.has(intent)) this.syncSourceReservation(intent);
  }

  private async releaseSource(
    intent: string,
    from: string,
    to: string,
    id: number,
    lock?: string,
    unverified = false
  ) {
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
      this.step();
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
            const { rename } = current;
            await this.wiping(() => this.removeReserved(intent, from, reservation, rename, signal));
          } catch (err) {
            if (!missing(err) && (err as { name?: string }).name !== 'NotFoundError') return;
          }
          await this.meta.update(from, (current) =>
            current?.vacated && current.ino === reservation.ino
              ? vacatedAt(from, undefined, current.taken)
              : current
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
    rest: string
  ): Promise<void> {
    if (handle.kind === 'file') return this.copyBytes(handle, parent, name, { copies }, rest);
    await copies.manifest?.record(await copiedEntry(handle, rest));
    const dir = await this.io(parent.getDirectoryHandle(name, { create: true }));
    this.others++;
    for await (const child of handle.values())
      await this.duplicate(child, dir, child.name, copies, rest + '/' + child.name);
  }

  private readonly hiddenBackups = new Set<string>();
  private readonly pendingSources = new Map<string, string>();
  private readonly retryAfter = new Map<string, number>();
  private readonly stalled = new Map<
    string,
    { at: number; from: string; to: string; home?: string | undefined; wait: ReplayWait }
  >();
  private readonly behind = new Map<string, RenameRecord>();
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
    this.stalled.set(intent, { at: r.at, from: r.from, to: r.to, home: r.home, wait });
    this.syncSourceReservation(intent, r.from);
  }

  private async deferReplay(entry: MetaEntry, err: unknown) {
    const r = entry.rename;
    if (!r) return;
    this.leftFor(entry.path, err);
    const previous = this.replayWait(entry.path, r);
    const delay = Math.min(
      MAX_REPLAY_BACKOFF_MS,
      previous ? Math.max(SOURCE_BACKOFF_MS, previous.delay * 2) : SOURCE_BACKOFF_MS
    );
    const wait = { delay, until: Date.now() + delay };
    let live = true,
      reported = !!previous;
    try {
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
    this.tryAfter = Date.now() + TRY_AGAIN_MS;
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

  private tryAfter = 0;
  private trying: Promise<void> | undefined;
  private tried = { ended: Number.NEGATIVE_INFINITY, took: 0, done: [] as Leg[] };

  renamesLeft(): boolean {
    return this.unfinished.size > 0 || this.stalled.size > 0 || this.behind.size > 0;
  }

  async tryAgain(name: string, args: unknown[]): Promise<void> {
    const listing = LISTINGS.has(name);
    const paths = namedBy(name, args);
    const near = (at: string) =>
      paths.some((path) => within(path, at) || (listing && path === parentOf(at)));
    if (![...this.namesLeft()].some(near)) return;
    if (this.trying || Date.now() >= this.tryAfter) await this.trial(TRY_WAIT_MS);
  }

  private async trial(ms: number): Promise<void> {
    this.trying ??= this.finishLeft().finally(() => {
      this.trying = undefined;
    });
    const { promise, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(resolve, ms);
    await Promise.race([this.trying, promise]);
    clearTimeout(timer);
  }

  private *namesLeft(): Generator<string> {
    for (const [from, { to }] of this.unfinished) yield* [from, to];
    for (const { from, to, home = from } of [...this.stalled.values(), ...this.behind.values()])
      yield* [from, to, home];
  }

  private async finishLeft(): Promise<void> {
    const began = Date.now();
    const failed = new Map(this.unfinished);
    const done: Leg[] = [];
    try {
      const records = await this.meta.under(RENAMES);
      this.forgetFinished(records);
      const sources = new Map([...failed].map(([from, { to }]) => [to, from]));
      const sourceOf = ({ rename: { from, to, home, sourceCleanup } }: LeftRename) =>
        home ?? (sourceCleanup === undefined ? undefined : sources.get(to)) ?? from;
      const known = (entry: LeftRename) =>
        this.stalled.has(entry.path) || this.behind.has(entry.path) || failed.has(sourceOf(entry));
      const renames = records.filter((entry): entry is LeftRename => entry.rename !== undefined);
      const left = Map.groupBy(renames.filter(known).sort(byIntent), sourceOf);
      for (const [source, steps] of left)
        if (await this.finishAgain(source, steps))
          done.push({ from: source, to: (steps.at(-1) as LeftRename).rename.to });
        else failed.delete(source);
      for (const [from, seen] of failed)
        if (this.unfinished.get(from) === seen) this.unfinished.delete(from);
    } catch {
    } finally {
      const ended = Date.now();
      const took = ended - began;
      this.tried = { ended, took, done };
      this.tryAfter = ended + Math.max(TRY_AGAIN_MS, TRY_AGAIN_SHARE * took);
    }
  }

  private async finishAgain(source: string, steps: LeftRename[]): Promise<boolean> {
    const { to } = (steps.at(-1) as LeftRename).rename;
    const replay = async () => {
      for (const { path } of steps) await this.replayIntent(path, true);
    };
    try {
      const gate = this.privateRename;
      if (!gate) return await this.movedAgain(source, to, steps, replay);
      if (this.heldUnder(source).length > 0) return false;
      await gate.exclusive(new PrivatePaths([source, to], false, true), replay);
      gate.moved(source, to);
      return true;
    } catch (err) {
      await this.holdLeft(
        steps.map(({ path }) => path),
        err
      ).catch(nothing);
      for (const { path, rename } of steps)
        if (rename.home !== undefined && !this.stalled.has(path)) this.behind.set(path, rename);
      return false;
    } finally {
      this.replayedEarly = true;
      await this.quota?.replayed();
    }
  }

  private async movedAgain(
    source: string,
    to: string,
    steps: LeftRename[],
    replay: () => Promise<void>
  ): Promise<boolean> {
    const lock = steps[0]?.rename.lock;
    const { locks } = this;
    if (!locks || !lock) return false;
    const { promise, resolve } = Promise.withResolvers<void>();
    const entry = { from: source, to, done: promise };
    const hooks: { notify?: () => void; started?: () => Promise<void> } = {};
    const place = () =>
      this.heldMove(source, to, true, async () => {
        hooks.notify?.();
        await hooks.started?.();
        await replay();
      });
    let done = false;
    const free = { mode: 'shared', ifAvailable: true } as const;
    await (locks as QuotaLocks).request(this.namespaceKey(), free, async (held) => {
      if (!held) return;
      this.renamingDirs.add(entry);
      this.ownLocks.add(lock);
      this.peerMoves.delete(lock);
      try {
        await this.writesDrained(source);
        await this.listingsDrained(entry);
        await this.admitted(locks, lock, source, to, place, hooks);
        done = true;
      } finally {
        this.ownLocks.delete(lock);
        this.renamingDirs.delete(entry);
        resolve();
      }
    });
    return done;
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
      const id = entry?.rename?.sourceCleanup;
      if (id === undefined) {
        const wait = this.replayWait(intent, entry?.rename);
        if (wait && entry) {
          if (mayClean) attempted = this.nudgeReplay(entry, wait);
        } else this.syncSourceReservation(intent);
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
      this.pendingSources.delete(intent);
      this.retryAfter.delete(intent);
      this.stalled.delete(intent);
    } else this.pendingSources.set(intent, from);
    if (path) this.forget(path);
  }

  private async reservedOp(name: string, args: unknown[]): Promise<void> {
    const touched = name === 'symlink' ? args.slice(1, 2) : args.slice(0, PAIRED.has(name) ? 2 : 1);
    let attempted = false;
    let deadline: number | undefined;
    for (const [intent, source] of this.pendingSources) {
      if (intent === this.recoveringIntent) continue;
      if (
        !READS.includes(name as (typeof READS)[number]) &&
        touched.some((p) => {
          const at = normalizePath(p as string);
          return within(at, source) || (REMOVALS.has(name) && (at === '/' || within(source, at)));
        })
      ) {
        deadline ??= performance.now() + SOURCE_RETRY_MS;
        if (await this.retrySource(intent, source, !attempted, deadline)) attempted = true;
        if (this.pendingSources.has(intent)) throw this.refusal(intent, source);
      } else {
        const [entry] = await this.meta.under(intent);
        if (entry?.rename?.sourceCleanup === undefined && !this.replayWait(intent, entry?.rename))
          this.syncSourceReservation(intent);
      }
    }
  }

  private sourceReservation(path: string, ancestor = false): string | undefined {
    for (const [intent, source] of this.pendingSources)
      if (
        intent !== this.recoveringIntent &&
        (within(path, source) || (ancestor && within(source, path)))
      )
        return intent;
    return undefined;
  }

  private reserveWrite(path: string, ancestor = false): void {
    const intent = this.sourceReservation(path, ancestor);
    if (intent !== undefined) throw this.refusal(intent, path);
  }

  private readonly renamingDirs = new Set<DirRename>();
  private readonly listings = new Set<{ forms: string[]; done: Promise<void> }>();
  private olderRenames: ReadonlySet<DirRename> | undefined;

  private intents = 0;

  private intentStamp(): number {
    return Date.now() * 1000 + (this.intents++ % 1000);
  }

  private async intend(
    rename: Omit<RenameRecord, 'at'> & { at?: number },
    path = `${RENAMES}/${crypto.randomUUID()}`
  ): Promise<string> {
    const record = { ...rename, at: rename.at ?? this.intentStamp() };
    await this.meta.update(path, () => ({ path, rename: record }));
    if (rename.emptyBackup) this.hiddenBackups.add(rename.emptyBackup);
    return path;
  }

  private async rollBack(
    from: string,
    to: string,
    intents: Array<string | undefined>,
    undo?: () => Promise<void>
  ) {
    try {
      if (await this.real(from)) {
        const moved = await this.exactly(() => this.handle(from));
        const back = await this.locate(parentOf(to), true);
        await this.copy(moved, back.handle as FileSystemDirectoryHandle, baseOf(to), {
          restoring: true,
        });
        const [dir, name] = await this.parent(from);
        await this.inDir(dir, (parent) => parent.removeEntry(name, { recursive: true }));
      }
      this.forget(from);
      this.forget(to);
      await undo?.();
      for (const intent of intents) if (intent) await this.retireIntent(intent);
    } catch {}
  }

  private replaying: Promise<unknown> = Promise.resolve();

  private orphans(): Promise<unknown> {
    this.replaying = this.replaying.then(async () => {
      const pass = new OrphanPass();
      this.orphanPass = pass;
      let failed: { error: unknown } | undefined;
      try {
        return await this.finishRenames(true, pass);
      } catch (error) {
        failed = { error };
        return 0;
      } finally {
        this.orphanPass = undefined;
        pass.end(failed);
      }
    });
    return this.replaying;
  }

  private forgetFinished(records: readonly MetaEntry[]): void {
    const live = new Set(records.map(({ path }) => path));
    for (const intent of this.stalled.keys())
      if (!live.has(intent)) this.syncSourceReservation(intent);
    for (const left of [this.behind, this.roomless])
      for (const intent of left.keys()) if (!live.has(intent)) left.delete(intent);
  }

  private async finishRenames(orphaned = false, pass?: OrphanPass): Promise<number> {
    const locks = this.locks;
    const held = new Set<string | undefined>();
    if (orphaned && locks) {
      const { held: h = [], pending = [] } = await locks.query();
      for (const lock of [...h, ...pending]) held.add(lock.name);
    }
    const records = await this.meta.under(RENAMES);
    this.forgetFinished(records);
    for (const entry of records) {
      const r = entry.rename,
        wait = this.replayWait(entry.path, r);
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
      .sort(byIntent);
    for (const entry of intents) {
      if (entry.rename) pass?.dispatch(entry.rename);
      await this.replayWithLock(entry);
    }
    return intents.length;
  }

  private async replayWithLock(entry: MetaEntry) {
    const lock = entry.rename?.lock;
    try {
      if (this.locks && lock) await this.locks.request(lock, () => this.finishRename(entry));
      else await this.finishRename(entry);
    } catch (err) {
      await this.deferReplay(entry, err);
    } finally {
      this.replayedEarly = true;
      await this.quota?.replayed();
    }
  }

  private async finishPrivateSwap(
    intent: string,
    from: string,
    to: string,
    root: RenameRoot,
    backup: string,
    left: boolean,
    replaced?: Rights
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
      this.forget(to);
    }
    if (replaced) await this.returnRights(from, to, root, replaced);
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
    if (!root || rename.replace || [from, to].some((at) => STAGED.test(baseOf(at)))) return false;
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
      const commit = mark.copyCommit;
      return this.releaseSource(intent, from, commit.to, mark.ino, rename.lock);
    }
    if (rename.migration)
      return this.oldCopy(intent, from, to, rename.at, rename.migration.generation);
    if (mark?.vacated && mark.ino !== undefined && mark.ino !== root?.ino) {
      if (mark.copyCommit) return this.retireIntent(intent);
      return this.oldCopy(intent, from, to, rename.at, mark.ino);
    }
    const left = await this.real(from);
    await this.meta.remove([manifestRoot(intent)]);
    if (rename.privateCopy) {
      if (left) {
        const src = await this.locate(from, false);
        const dir = await this.locate(parentOf(to), true);
        const copies = new Copies(this.meta, intent);
        const known = root ?? { ino: inodeOf(from) };
        const target = await this.swapEntry(to);
        copies.left = (await this.hand(src, to, known, { target, intent })).left;
        await this.duplicate(
          src.handle as Handle,
          dir.handle as FileSystemDirectoryHandle,
          baseOf(to),
          copies,
          ''
        );
        await this.commitPrivateCopy(from, to, known, intent, copies);
      } else await this.retireIntent(intent);
      return;
    }
    await this.resumeCoordinatedCopy(intent, rename, left);
  }

  private async carriesNumber(path: string, root: RenameRoot | undefined): Promise<boolean> {
    const [entry] = await this.meta.get([path]);
    return root !== undefined && entry?.ino === root.ino;
  }

  private async takenBy(path: string): Promise<'folder' | 'empty' | 'other' | undefined> {
    if (this.sourceReservation(path)) throw fsError('EBUSY', path);
    const there = await this.swapEntry(path);
    if (there?.kind === 'directory')
      return (await this.listing(path))[1].length === 0 ? 'empty' : 'folder';
    const [entry] = await this.meta.get([path]);
    return there || entry?.link !== undefined ? 'other' : undefined;
  }

  private async placeFor(intent: string, rename: RenameRecord): Promise<string> {
    const { to, replace, home } = rename;
    const taken = await this.takenBy(to);
    const goesHome = taken === 'other' || (taken === 'folder' && home !== undefined);
    if (goesHome && (home === undefined || (await this.takenBy(home))))
      throw fsError('ENOTEMPTY', to);
    const at = goesHome ? (home as string) : to;
    if (replace || at !== to)
      await this.meta.update(intent, (entry) => {
        if (!entry?.rename) return entry;
        const { replace: _, ...rest } = entry.rename;
        return { ...entry, rename: { ...rest, to: at } };
      });
    if (taken === 'empty') await PLAIN.rm.call(this, to);
    return at;
  }

  private async rowsFirst(
    from: string,
    to: string,
    root: RenameRoot | undefined,
    carry: MetaMoveRoot
  ): Promise<boolean> {
    if (!(await this.carriesNumber(from, root))) return false;
    const rights = leftRights(from, await this.handedTree(from, from, root));
    const left = hasRights(rights) ? { path: from, vacated: true as const, ...rights } : undefined;
    await this.meta.move(from, to, carry, left);
    return true;
  }

  private async resumeCoordinatedCopy(
    intent: string,
    rename: RenameRecord,
    left: boolean
  ): Promise<void> {
    const { from, to, replace, home, root } = rename;
    const copies = new Copies(this.meta, intent);
    const carry: MetaMoveRoot = (moved) => ({
      ...occupied(moved),
      ...root,
      ino: occupied(moved).ino ?? root?.ino ?? inodeOf(from),
      path: to,
    });
    const staged = replace || home !== undefined;
    if (left && !(await this.carriesNumber(to, root))) {
      const at = staged ? await this.placeFor(intent, rename) : to;
      if (at !== to) return this.replayIntent(intent, true);
      if (!staged || !(await this.rowsFirst(from, to, root, carry))) {
        copies.left = (await this.handRights(from, to, root)).left;
        if (staged && root)
          await this.meta.update(to, (entry) => ({ ...entry, path: to, ino: root.ino }));
      }
    }
    if (left) {
      const source = await this.exactly(() => this.handle(from));
      const target = await this.locate(parentOf(to), true);
      await this.copy(source, target.handle as FileSystemDirectoryHandle, baseOf(to), { copies });
      this.forget(from);
      this.forget(to);
    }
    const mark = left ? await copies.mark(from, to) : undefined;
    const placed = await this.carriesNumber(to, root);
    if (!placed && (await this.meta.under(from)).some((entry) => !entry.vacated)) {
      await this.meta.move(from, to, carry, mark);
    } else if (mark)
      await this.meta.update(from, (entry) => ({
        ...rightsOf(entry),
        ...mark,
        ...(entry?.taken && { taken: true }),
      }));
    if (mark) await this.releaseSource(intent, from, to, mark.ino, rename.lock);
    else await this.retireIntent(intent);
    this.remote?.emit({ paths: [], trees: [], moved: { from, to } });
  }

  private earlierReplay(intent: string, r: RenameRecord): boolean {
    if (r.sourceCleanup !== undefined) return false;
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
    try {
      await this.replayIntent(entry.path);
    } catch (err) {
      const [current] = await this.meta.under(entry.path).catch(() => []);
      if (current?.rename) await this.holdMissing(current.rename).catch(nothing);
      await this.deferReplay(current?.rename ? current : entry, err);
    }
  }

  private async replayIntent(intent: string, again = false): Promise<void> {
    const [current] = await this.meta.under(intent);
    if (!current?.rename) {
      if (this.stalled.has(intent)) this.syncSourceReservation(intent);
      return;
    }
    await this.holdMissing(current.rename);
    this.behind.delete(intent);
    if (
      !(await this.rowsMoved(intent, current.rename)) &&
      this.earlierReplay(intent, current.rename)
    ) {
      this.behind.set(intent, current.rename);
      return;
    }
    const wait = this.replayWait(intent, current.rename);
    if (wait && !again) {
      this.holdReplay(intent, current.rename, wait);
      if (waitingToReplay(wait)) return;
    }
    if (current.rename.unmoved) await this.moving(undefined, () => this.moves([intent]));
    const fs = wait ? view(this, { recoveringIntent: intent }) : this;
    await fs.replayRecord(current, current.rename);
  }

  private async replayRecord(entry: MetaEntry, rename: RenameRecord): Promise<void> {
    const { from, to, root, emptyBackup, cleanupOnly, sourceCleanup, replaced } = rename;
    if (sourceCleanup !== undefined) return this.cleanSource(entry.path, from, sourceCleanup);
    if (emptyBackup) this.hiddenBackups.add(emptyBackup);
    if (emptyBackup && cleanupOnly) return this.cleanSwapIntent(entry.path, emptyBackup);
    const { promise, resolve } = Promise.withResolvers<void>();
    const barrier = { from, to, done: promise };
    this.renamingDirs.add(barrier);
    this.replayMoves.add(barrier);
    this.forget(from);
    this.forget(to);
    try {
      if (emptyBackup && root) {
        await this.finishPrivateSwap(
          entry.path,
          from,
          to,
          root,
          emptyBackup,
          !!(await this.swapEntry(from)),
          replaced
        );
        return;
      }
      await this.resumeCopiedTree(entry.path, rename);
    } finally {
      this.replayMoves.delete(barrier);
      this.renamingDirs.delete(barrier);
      resolve();
    }
  }

  async settledRename(path: unknown): Promise<string[]> {
    if (typeof path !== 'string') return [];
    const at = normalizePath(path);
    if ((this.olderRenames ?? this.renamingDirs).size === 0 && this.copying.size === 0) return [at];
    for (let real: string | undefined; ; ) {
      const busy = this.busyAt(at) ?? (real === undefined ? undefined : this.busyAt(real));
      if (busy) {
        await busy.done;
        continue;
      }
      if (real !== undefined) return [at, real];
      if (at === '/') return [at];
      const parent = await this.realpath(parentOf(at), true).catch(() => parentOf(at));
      real = resolvePath(parent, baseOf(at));
      if (real === at) return [at];
    }
  }

  async admittedListing(
    name: string,
    inner: (...args: unknown[]) => Promise<unknown>,
    args: unknown[]
  ): Promise<unknown> {
    for (;;) {
      const forms = await this.settledRename(args[0]);
      if (forms.length === 0) return this.listed(this, name, inner, args);
      if (forms.some((at) => this.busyAt(at))) continue;
      const { promise, resolve } = Promise.withResolvers<void>();
      const listing = { forms, done: promise };
      this.listings.add(listing);
      let after: ListingAfter;
      try {
        return await this.listed(
          view(this, { olderRenames: new Set(this.renamingDirs) }),
          name,
          inner,
          args
        );
      } catch (err) {
        if (!(err instanceof ListingAfter)) throw err;
        after = err;
      } finally {
        this.listings.delete(listing);
        resolve();
      }
      await after.done;
    }
  }

  private listed(
    fs: OpfsFs,
    name: string,
    inner: (...args: unknown[]) => Promise<unknown>,
    args: unknown[]
  ): Promise<unknown> {
    return fs.amongPeers() ? fs.peerOp(name, args, inner) : fs.alonePlain(name, inner, args);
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
    const unchanged = await this.sameWhile(options[reach], source.path);
    const file = await this.reading(source.path, (handle, at) =>
      this.lengthening(at, 'shared', async () => {
        const now = () => handle.getFile();
        const found = await now();
        if (!this.aside) return found;
        return fileSource(found, now, (op) => this.lengthening(at, 'shared', op));
      })
    );
    const { promise, resolve } = Promise.withResolvers<void>();
    while (this.copying.has(destination)) await this.copying.get(destination)?.done;
    this.copying.set(destination, { done: promise });
    try {
      await this.copyInto(file, source.path, destination, to, options, unchanged);
    } finally {
      this.copying.delete(destination);
      resolve();
    }
  }

  private async copyInto(
    file: File | Source,
    source: string,
    destination: string,
    to: string,
    options: CopyOptions,
    unchanged: () => Promise<void>
  ) {
    let created = false;
    if (options.exclusive) {
      await PLAIN.createExclusive.call(this, destination, options.owner);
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
        const found = await this.fileOrNew(destination, true, options.owner, options[reach]);
        handle = found.file;
        target = found.target;
        created ||= !found.existed;
        const [entry] = await this.meta.get([target]);
        if (entry?.fifo || entry?.socket) throw fsError('ENXIO', to);
      }
      this.wrote(handle);
      const into = handle;
      await this.contents(
        target,
        into,
        () => file.size,
        async () => {
          const ready = async () => {
            await this.openedAs(options.over, target);
            await unchanged();
          };
          const { aside } = this;
          if (aside)
            return this.putWhole(target, () => this.putAside(aside, target, file as Source, ready));
          const copy = await into.createWritable();
          writable = copy;
          await this.openedAs(options.over, target);
          await this.lengthening(source, 'shared', () => copy.write(file as File));
          await unchanged();
          await this.putWhole(target, () => copy.close());
        }
      );
    } catch (err) {
      await writable?.abort().catch(() => undefined);
      if (created && !isOutdated(err))
        await PLAIN.rm.call(this, target, { file: true }).catch(() => undefined);
      throw translate(err, to, 'commit', false);
    } finally {
      if (handle) this.wrote(handle);
    }
    this.committed(target, true);
  }

  private checkListingTarget(at: string): undefined {
    if (!this.olderRenames) return;
    for (const move of this.olderRenames)
      if (this.renamingDirs.has(move) && crosses(move, at)) throw new ListingAfter(move);
  }

  private renameAt(at: string): { done: Promise<void> } | undefined {
    if (this.olderRenames) return this.checkListingTarget(at);
    for (const m of this.renamingDirs) if (crosses(m, at)) return m;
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
    return handle.kind === 'file' ? (await this.snapshot(handle, path)).lastModified : 0;
  }

  private async restamp(path: string, copies: Copies): Promise<void> {
    if (copies.size === 0) return;
    const copied = [...copies];
    for (const [, { made, source }] of copied)
      if (source) await this.bindings.handOver(source, made);
    const entries = await this.meta.get(copied.map(([rest]) => path + rest));
    for (const [i, [rest, { before, made }]] of copied.entries()) {
      if (entries[i]?.mtimeFor !== before) continue;
      const mtimeFor = (await this.io(made.getFile())).lastModified;
      this.step();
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
      await this.copy(handle, dir, name, { copies });
      await copies.manifest?.flush();
    } catch (err) {
      if (handle.kind === 'directory' && this.fileMoves === before) {
        await this.io(dir.removeEntry(name, { recursive: true }));
      }
      throw translate(err, name);
    }
    return false;
  }

  private fileMoves = 0;

  private readonly watching = new Set<() => void>();

  async reporting<T>(step: () => void, op: () => Promise<T>): Promise<T> {
    const watch = () => step();
    this.watching.add(watch);
    try {
      return await op();
    } finally {
      this.watching.delete(watch);
    }
  }

  private step(): void {
    for (const watch of this.watching) watch();
  }

  async patiently<T>(size: () => number | Promise<number>, op: () => Promise<T>): Promise<T> {
    if (this.watching.size === 0) return op();
    const time = new WakingLimits({ tidy: true }).limited(Number.POSITIVE_INFINITY, nothing);
    let allowed: number | undefined;
    const timer = setInterval(async () => {
      allowed ??= (await Promise.resolve(size()).catch(() => 0)) * (PART_MS / COPY_PART);
      if (time.waited() < allowed) this.step();
      else stop();
    }, PART_MS);
    const stop = () => {
      clearInterval(timer);
      time.stop();
    };
    try {
      return await op();
    } finally {
      stop();
    }
  }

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

  private async copy(
    handle: Handle,
    dir: FileSystemDirectoryHandle,
    name: string,
    options: { copies?: Copies; restoring?: true } = {},
    rest = ''
  ): Promise<void> {
    if (handle.kind === 'file') {
      if (options.restoring && (await this.handleExists(dir, name))) return;
      if (await this.moveChild(handle, dir, name)) return;
      return this.copyBytes(handle, dir, name, options, rest);
    }
    await options.copies?.manifest?.record(await copiedEntry(handle, rest));
    const target = await this.io(dir.getDirectoryHandle(name, { create: true }));
    this.others++;
    for await (const child of handle.values()) {
      await this.copy(child, target, child.name, options, `${rest}/${child.name}`);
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
    const made = await this.io(dir.getFileHandle(name, { create: true }));
    const { aside } = this;
    const copied = () => {
      this.step();
      options.copies?.set(rest, {
        before: options.copies.get(rest)?.before ?? file.lastModified,
        made,
        source: handle,
      });
    };
    if (aside) {
      const source = fileSource(file, () => handle.getFile());
      const steps = { shown: <T>(op: () => Promise<T>) => op(), step: () => this.step() };
      await aside.whole({ dir, name }, source, steps);
      return copied();
    }
    const writable = await this.io(made.createWritable());
    try {
      for (let at = 0; at < file.size; at += COPY_PART) {
        await writable.write(file.size > COPY_PART ? file.slice(at, at + COPY_PART) : file);
        this.step();
      }
      await this.patiently(
        () => file.size,
        () => writable.close()
      );
    } catch (err) {
      await writable.abort().catch(nothing);
      throw err;
    }
    copied();
  }

  async symlink(target: string, path: string, owner?: NewOwner): Promise<void> {
    if (overPath(target)) throw fsError('ENAMETOOLONG', path);
    const parent = await this.exactly(() => this.locate(parentOf(path), true));
    if (parent.handle?.kind !== 'directory') throw fsError('ENOTDIR', path);
    const at = resolvePath(parent.path, baseOf(path));
    await this.mayMake(at);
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
        ...linkInode(at, entry, this.carriedInodes.has(inodeOf(at))),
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

  async chmod(path: string, mode: number, _exact?: boolean, options?: Reaching): Promise<void> {
    const still = await this.sameAs(options?.[reach], path);
    const found = await this.locate(path, true);
    this.refuse(found.path);
    const [known] = await this.meta.get([found.path]);
    const directory = found.handle?.kind === 'directory';
    const same = (this.mode(found.path, directory, known) & PERM_MASK) === (mode & PERM_MASK);
    if (same && !this.kept.has(found.path)) return;
    const ctimeMs = Date.now();
    const stamp = directory ? directoryStamp(ctimeMs) : undefined;
    await this.changeRights(
      found.path,
      still.only((entry) => ({
        ...arrived(entry),
        path: found.path,
        mode: mode & PERM_MASK,
        ...(stamp ? dirCtime(entry, stamp) : { ctimeMs }),
      }))
    );
    still.held();
  }

  private async sameAs(may: Reach | undefined, path: string): Promise<Unmoved> {
    if (!may || !this.amongPeers()) return { only: (change) => change, held: () => undefined };
    const at = normalizePath(path);
    const [before] = await this.meta.get([at]);
    await this.mayReach(may, at, [before]);
    let moved = false;
    return {
      only: (change) => (entry) => {
        moved = !sameFile(before, entry);
        return moved ? entry : change(entry);
      },
      held: () => {
        if (moved) throw outdated(at);
      },
    };
  }

  async chmodIdentified(
    path: string,
    mode: number,
    expected: Pick<FsStat, 'ino'>
  ): Promise<boolean> {
    const found = await this.locate(path, true);
    this.refuse(found.path);
    const at = found.path;
    const same = (entry: MetaEntry | undefined) => (entry?.ino ?? inodeOf(at)) === expected.ino;
    const directory = found.handle?.kind === 'directory';
    const want = mode & PERM_MASK;
    const [known] = await this.meta.get([at]);
    if (same(known) && (this.mode(at, directory, known) & PERM_MASK) === want) return true;
    const ctimeMs = Date.now();
    const stamp = directory ? directoryStamp(ctimeMs) : undefined;
    let replaced = false;
    await this.changeRights(at, (entry) => {
      if (!same(entry)) {
        replaced = true;
        return entry;
      }
      return {
        ...arrived(entry),
        path: at,
        mode: want,
        ...(stamp ? dirCtime(entry, stamp) : { ctimeMs }),
      };
    });
    if (replaced) throw fsError('ENOENT', path);
    return true;
  }

  private async statBound(ref: object): Promise<FsStat | undefined> {
    const held = this.directoryRefs.get(ref);
    if (!held) return undefined;
    const where = await this.io(this.root.resolve(held.handle)).catch(() => null);
    if (!where) return undefined;
    return this.describe({ path: normalizePath(`/${where.join('/')}`), handle: held.handle });
  }

  private async chmodBound(
    ref: object,
    mode: DirectoryMode,
    named?: DirectoryEntry
  ): Promise<string | undefined> {
    const held = this.directoryRefs.get(ref);
    const idAt = (this.root as DirectoryIds).directoryIdAt;
    const id = held && (await cleanupId(held.handle));
    if (!held || !idAt || id === undefined) return undefined;
    for (let attempt = 0; attempt < BOUND_ATTEMPTS; attempt++) {
      const where = await this.io(this.root.resolve(held.handle)).catch(() => null);
      if (!where) throw fsError('ENOENT', held.path);
      const at = normalizePath(`/${where.join('/')}`);
      this.refuse(at);
      const st = this.markStat(at, await this.described({ path: at, handle: held.handle }));
      const want = mode(st, at) & PERM_MASK;
      const here = () => idAt.call(this.root, at) === id;
      const left = named && named.path !== at ? named.path : undefined;
      if (left === undefined && (st.mode & PERM_MASK) === want) {
        if (here()) return at;
        continue;
      }
      const stamp = directoryStamp(Date.now());
      let moved = false;
      const changes: MetaUpdate[] = [];
      if (left !== undefined)
        changes.push({
          path: left,
          change: (entry) =>
            this.carried(left, entry, named?.ino, idAt)
              ? { ...entry, path: left, mode: want, ...dirCtime(entry, stamp) }
              : entry,
        });
      changes.push({
        path: at,
        change: (entry) => {
          moved = !here();
          if (moved) return entry;
          const now = left === undefined ? arrived(entry) : entry;
          return { ...now, path: at, mode: want, ...dirCtime(entry, stamp) };
        },
      });
      await this.batched(changes);
      if (!moved) return at;
    }
    throw fsError('EAGAIN', held.path);
  }

  private carried(
    path: string,
    entry: MetaEntry | undefined,
    ino: number | undefined,
    idAt: (path: string) => string | undefined
  ): entry is MetaEntry {
    return (
      entry !== undefined &&
      !entry.vacated &&
      (entry.ino ?? inodeOf(path)) === ino &&
      idAt.call(this.root, path) === undefined
    );
  }

  async utimes(path: string, atime: Date, mtime: Date, options?: Reaching): Promise<void> {
    await swapped(async () => this.setTimes(await this.locate(path, true), atime, mtime, options));
  }

  async lutimes(path: string, atime: Date, mtime: Date, options?: Reaching): Promise<void> {
    await swapped(async () => this.setTimes(await this.locate(path, false), atime, mtime, options));
  }

  private async setTimes(
    found: Located,
    atime: Date,
    mtime: Date,
    options?: Reaching
  ): Promise<void> {
    const still = await this.sameAs(options?.[reach], found.path);
    this.refuse(found.path);
    const { link } = found;
    if (link) {
      const ctimeMs = Date.now();
      await this.meta.update(
        found.path,
        still.only((entry) => ({
          ...link,
          ...entry,
          atimeMs: atime.getTime(),
          mtimeMs: mtime.getTime(),
          ctimeMs,
        }))
      );
      still.held();
      return;
    }
    const handle = found.handle as Handle;
    const file = handle.kind === 'file' ? await this.io(handle.getFile()) : undefined;
    this.dropDirTime(found.path);
    this.fileTimes.delete(found.path);
    const ctimeMs = Date.now();
    const stamp = handle.kind === 'directory' ? directoryStamp(ctimeMs) : undefined;
    await this.meta.update(
      found.path,
      still.only((entry) => ({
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
      }))
    );
    still.held();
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

  private async finishArrivals(entries: readonly MetaEntry[]): Promise<ReadonlySet<string>> {
    const waiting = new Set<string>();
    const until = performance.now() + LATE_MOVE_MS;
    for (const entry of entries) {
      const arriving = entry.arriving as Arriving;
      await this.finishArrival(entry, arriving, until).catch(async () => {
        waiting.add(entry.path).add(arriving.from);
        const { from, ino, folder } = arriving;
        if (folder) await this.holdSent(from, entry.path, { ino, ...folder.owner }).catch(nothing);
      });
    }
    if (entries.length > 0) {
      this.replayedEarly = true;
      await this.quota?.replayed();
    }
    return waiting;
  }

  private async landed(path: string, arriving: Arriving, until: number) {
    for (;;) {
      this.forget(arriving.from);
      this.forget(path);
      const here = await this.swapEntry(path);
      const file = here?.kind === 'file' ? here : undefined;
      const unmoved = !here || (file !== undefined && (await this.unmovedYet(file, arriving)));
      if (!unmoved || !arriving.tab || performance.now() >= until) return { here, file, unmoved };
      await new Promise((resolve) => setTimeout(resolve, INTENT_POLL_MS));
    }
  }

  private async finishArrival(entry: MetaEntry, arriving: Arriving, until: number): Promise<void> {
    const { path, vacated } = entry;
    const { from, ino, over } = arriving;
    const given = { path, rights: rightsOf(entry), arriving };
    const { here, file, unmoved } = await this.landed(path, arriving, until);
    if (here?.kind === 'directory' && arriving.folder)
      return this.finishFolder(path, arriving, arriving.folder);
    const settle = async (rights: Rights, write: () => Promise<void>) => {
      try {
        await write();
        this.changed(from, path);
      } catch (err) {
        if (file) await this.holdGiven(given, await this.rightsAt(path, { path, ...rights }));
        throw err;
      }
    };
    if (unmoved) {
      const before = { path, ...over?.rights, ...(vacated && { vacated }) };
      return settle(before, () => this.takenBack(entry, arriving, retract(given, before)));
    }
    const [source] = await this.recoveryRead([from]);
    const live = source?.ino === ino && !source.vacated && source.link === undefined;
    if (!file || !live || (await this.swapEntry(from)))
      return this.meta.update(path, (now) => (stillGiven(now, given) ? arrived(now) : now));
    const { mode: _, ...owner } = given.rights;
    const rights = { ...owner, ...modeOf(arriving) };
    const carry: MetaMoveRoot = (moved) => ({
      ...withRights(path, moved, rights, false),
      ino,
      ctimeMs: Date.now(),
    });
    await settle(rights, () => this.land(given, source, carry));
  }

  private async takenBack(
    given: MetaEntry,
    arriving: Arriving,
    { path, change }: MetaUpdate
  ): Promise<void> {
    const sent = arriving.tab && (await this.stampOf(await this.swapEntry(arriving.from)));
    if (!sent) return this.batched([{ path, change }]);
    const key = `${LATE_MOVES}/${crypto.randomUUID()}`;
    let late: MetaEntry | undefined;
    const taken = (now: MetaEntry | undefined) => {
      const left = change(now);
      if (left !== now) late = { path: key, late: { at: Date.now(), given, sent } };
      return left;
    };
    await this.batched([
      { path, change: taken },
      { path: key, change: () => late },
    ]);
    this.lookLater(LOOK_AGAIN_MS);
  }

  private lookTimer: ReturnType<typeof setTimeout> | undefined;

  private lookLater(ms: number): void {
    if (this.lookTimer !== undefined) return;
    this.lookTimer = setTimeout(() => {
      this.lookTimer = undefined;
      this.lookAgain().catch(nothing);
    }, ms);
    (this.lookTimer as { unref?: () => void }).unref?.();
  }

  private async lookAgain(): Promise<void> {
    let wait = 0;
    for (const { path: key, late } of await this.meta.under(LATE_MOVES)) {
      const came = late && (await this.landedLate(key, late));
      if (!late || came === true) continue;
      const age = Date.now() - late.at;
      const due = age < 0 || age >= LOOK_AGAIN_MS;
      if (due && came === false) await this.meta.remove([key]);
      else wait = Math.max(wait, due ? LOOK_AGAIN_MS : LOOK_AGAIN_MS - age);
    }
    if (wait > 0) this.lookLater(wait);
  }

  private async cameLate({ given, sent }: LateMove, live: boolean, told: boolean) {
    const { from } = given.arriving as Arriving;
    this.forget(from);
    this.forget(given.path);
    const here = await this.swapEntry(given.path);
    if (!sameStamp(await this.stampOf(here), sent)) return false;
    const left = await this.swapEntry(from);
    if (!left && live) return true;
    return told && !sameStamp(await this.stampOf(left), sent);
  }

  private async landedLate(key: string, late: LateMove): Promise<boolean | undefined> {
    const { path } = late.given;
    const arriving = late.given.arriving as Arriving;
    const { over } = arriving;
    const told = over?.sent === undefined || over.size !== undefined;
    const [source, found] = await this.recoveryRead([arriving.from, path]);
    const live = source?.ino === arriving.ino && !source.vacated;
    if (!(await this.cameLate(late, live, told))) return false;
    if (found?.arriving) return undefined;
    const { mode: _, ...owner } = rightsOf(late.given);
    const rights = { ...owner, ...modeOf(arriving), ...(live && rightsOf(source)) };
    const tab = this.remote?.locked ? { tab: this.remote.tab } : {};
    const again = { path, rights, arriving: { ...arriving, ...modeOf(rights), ...tab } };
    const seen = JSON.stringify(found);
    let waits = false;
    let row: MetaEntry | undefined;
    const noted = (now: MetaEntry | undefined) => {
      waits = now !== undefined;
      return now;
    };
    const arrives = (now: MetaEntry | undefined) => {
      if (!waits || JSON.stringify(now) !== seen) return now;
      row = arrive(again, nothing).change(now);
      return row;
    };
    await this.batched([
      { path: key, change: noted },
      { path, change: arrives },
      { path: key, change: (now) => (row ? undefined : now) },
    ]);
    if (row) await this.finishArrivals([row]);
    return row !== undefined || (waits ? undefined : true);
  }

  private land(given: Given, source: MetaEntry, carry: MetaMoveRoot): Promise<void> {
    const { path } = given;
    const from = source.path;
    const seen = JSON.stringify(source);
    let same = false;
    let left: MetaEntry | undefined;
    return this.batched([
      {
        path: from,
        change: (now) => {
          same = JSON.stringify(now) === seen;
          return now;
        },
      },
      {
        path,
        change: (now) => {
          if (!same || !now || !stillGiven(now, given)) return now;
          const [placed, ...rows] = rowsAfterMove(
            from,
            path,
            carry,
            [source],
            [now],
            vacatedAt(from)
          );
          left = rows.find((row) => row.path === from);
          return placed;
        },
      },
      { path: from, change: (now) => left ?? now },
    ]);
  }

  private async finishFolder(
    path: string,
    arriving: Arriving,
    { owner }: NonNullable<Arriving['folder']>
  ): Promise<void> {
    const { from, ino } = arriving;
    const root = { ino, ...owner };
    const rows = await this.meta.under(from);
    const handed = await this.handedTree(from, path, root, rows);
    const whole = sentWhole(arriving, rows) && untouched(path, handed, await this.meta.under(path));
    if (!whole || (await this.swapEntry(from))) return this.meta.update(path, arrived);
    const carry: MetaMoveRoot = (moved) => ({
      ...occupied(moved),
      ...root,
      path,
      ...dirCtime(moved, directoryStamp()),
    });
    await this.meta.move(from, path, carry, vacatedAt(from));
  }

  async reconcile(): Promise<number> {
    if (this.remote && (await this.remote.peered())) {
      await this.orphans();
      await this.separateInodes(await this.meta.all());
      await this.lookAgain().catch(nothing);
      return 0;
    }
    await this.finishRenames();
    let removed = 0;
    let entries = await this.meta.all();
    const arrivals = entries.filter((e) => e.arriving);
    const waiting = [...(await this.finishArrivals(arrivals))];
    const late = entries.some((e) => e.late);
    if (late || arrivals.length > 0) await this.lookAgain().catch(nothing);
    if (late || arrivals.length > 0) entries = await this.meta.all();
    const kept = entries.flatMap(({ late: move }) => move?.given.arriving?.from ?? []);
    await this.separateInodes(entries);
    const carried = new Set(entries.filter((e) => !e.vacated).map((e) => e.ino));
    const checked = entries.filter(
      (e) =>
        !e.rename &&
        !e.late &&
        !e.copyStamp &&
        !kept.includes(e.path) &&
        !(e.vacated && carried.has(inodeOf(e.path))) &&
        !this.deferred(e.path) &&
        !waiting.some((at) => within(e.path, at))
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
      const own = inodeOf(entry.path);
      const left =
        entry.ino !== own && carried.has(own) ? vacatedAt(entry.path, undefined, true) : undefined;
      await this.meta
        .update(entry.path, (now) =>
          now === undefined || JSON.stringify(now) === seen ? left : now
        )
        .catch(() => this.kept.drop(entry.path, entry, left));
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

function uncounted(err: unknown): never {
  throw translate(err, 'the files of a user with a ceiling', 'read');
}

function unread(err: unknown): never {
  throw translate(err, 'the program ceilings', 'read');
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
  const [first, second] = [a.rename, b.rename] as [RenameRecord, RenameRecord];
  const cleaning = (r: RenameRecord) => Number(r.sourceCleanup !== undefined);
  return cleaning(second) - cleaning(first) || first.at - second.at;
}

const PLAIN = {
  createExclusive: OpfsFs.prototype.createExclusive,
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
  proto.createExclusive = async function (this: OpfsFs, ...args: unknown[]) {
    if (this.renamesLeft()) await this.tryAgain('createExclusive', args);
    await this.recordFirst('createExclusive', args);
    if (this.renamesLeft()) await this.clearWay('createExclusive', args);
    return this.creationOp('createExclusive', args, inner).catch((err: unknown) => {
      throw this.failed(err, args[0], 'write');
    });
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
    const dispatch = async function (this: OpfsFs, ...args: unknown[]) {
      try {
        const again = name === 'rename' ? this.leftMove(args) : undefined;
        if (this.renamesLeft()) await this.tryAgain(name, args);
        if (op === 'write') await this.recordFirst(name, args);
        if (op === 'write' && this.renamesLeft()) await this.clearWay(name, args);
        if (again && (await this.finishedMeanwhile(again))) return undefined;
        if (name === 'copyFile' && (args[2] as CopyOptions).exclusive)
          return await this.creationOp(name, args, inner);
        if (name === 'mkdir') {
          const options = args[1] as MkdirOptions | undefined;
          if (!options?.recursive || options.parent)
            return await this.creationOp(name, args, inner);
        }
        if (this.privateRename) return await this.privateOp(name, args, inner);
        if (LISTINGS.has(name)) return await this.admittedListing(name, inner, args);
        if (op === 'read') await this.settledRename(args[0]);
        if (this.amongPeers() || name === 'writeSession')
          return await this.peerOp(name, args, inner);
        return await this.alonePlain(name, inner, args);
      } catch (err) {
        if (err instanceof ListingAfter) throw err;
        throw this.failed(err, args[0], op);
      }
    };
    proto[name] = REMOVALS.has(name)
      ? function (this: OpfsFs, ...args: unknown[]) {
          return this.directoryChange((fs) => dispatch.apply(fs, args));
        }
      : dispatch;
  }
}
