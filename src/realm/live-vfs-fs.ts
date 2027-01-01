import { permits, X_OK } from '../fs/access.ts';
import { type ChangeView, renameWait, SHARED_TTL_MS } from '../fs/changes.ts';
import { detachedInode } from '../fs/detached-inode.ts';
import { longParent, overName, overPath } from '../fs/limits.ts';
import { nameSize } from '../fs/name-bytes.ts';
import {
  linkedWatch,
  RangedFile,
  type RangedIo,
  type RangedWatch,
  watchedChange,
} from '../fs/ranged.ts';
import { ReadRun } from '../fs/replaced.ts';
import { Slack } from '../fs/room.ts';
import { inodeOf } from '../fs/types.ts';
import { joinName, parentOf } from '../fs/walk.ts';
import type { Cred } from '../kernel/cred.ts';
import { wasiErrno } from '../process/wasi-errno.ts';
import { departedPath } from './emscripten-held-cwd.ts';
import { EMSCRIPTEN_FIXED_DIRS } from './emscripten-mounts.ts';
import {
  type DirectoryAlias,
  type DirectoryLease,
  directoryReparented,
  directoryRoot,
  leaseOf,
  liveBridge,
  namedSource,
  pairBridge,
  routeOf,
  scopedChild,
} from './live-directory.ts';
import {
  backedOpenStat,
  checkDetachedAccess,
  DEPARTED_PARENT,
  type DirectoryRoute,
  HOLD_CREATED,
  HOLD_CURRENT,
  HOLD_QUIET,
  HOLD_READ,
  HOLD_RELOOKUP,
  HOLD_WRITE,
  ReplacedLookup,
  retryOpenLookup,
  roomLeft,
  type SyncFsBridgeStat,
  type SyncFsCreated,
  type SyncFsFileIo,
  type SyncFsPosixBridge,
  type SyncFsUsage,
} from './sync-fs-wire.ts';
import { syncCallCount, syncEpoch } from './sync-sab-bridge.ts';

export type LiveCred = Cred;

const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;
const S_IFLNK = 0o120000;
const S_IFSOCK = 0o140000;
const S_IFIFO = 0o010000;
const S_IFMT = 0o170000;
const PERM_MASK = 0o7777;

const SEEK_CUR = 1;
const SEEK_END = 2;

interface LiveNodeState {
  pendingIdentity?: boolean;
  named?: number | undefined;
  watch?: RangedWatch | undefined;
  stat?: SyncFsBridgeStat;
  bound?: SyncFsBridgeStat;
  statAt?: number;
  filledAt?: number;
  statGen?: number;
  seenAt?: number;

  data?: Uint8Array;
  len: number;
  loaded: boolean;
  dirty: boolean;
  openCount: number;
  writers?: number;

  orphan?: boolean;

  kept?: boolean;

  id?: string;

  listed?: Map<string, SyncFsBridgeStat>;
  types?: Map<string, SyncFsBridgeStat>;
  listedAt?: number;
  listedGen?: number | undefined;

  maxFile?: number;
  slack?: Slack;

  ranges?: boolean;
  ranged?: RangedFile;
  before?: RangedFile;
  seen?: number | undefined;
  handle?: number;
  handles?: Map<number, number>;
  created?: boolean;
  making?: object | undefined;
  hidden?: number | undefined;
}

export interface LiveFsNode {
  sliccFollowLink?(): string;
  id: number;
  name: string;
  mode: number;
  parent: LiveFsNode;
  mount: LiveFsMount;
  node_ops: LiveNodeOps;
  stream_ops: LiveStreamOps;
  live: LiveNodeState;
  mounted?: unknown;
}

export interface LiveFsStream {
  node: LiveFsNode;
  position: number;
  stream_ops?: LiveStreamOps;
  flags: number;
  fd?: number;
  sliccHold?: { handle: number; refs: number };
  sliccDirectory?: DirectoryLease;
  sliccEnclosing?: DirectoryLease;
}

export interface LiveFsMount {
  opts: LiveFsMountOpts;
  mountpoint: string;
  root: LiveFsNode;
}

export interface LiveFsMountOpts {
  root: string;
  bridge: SyncFsPosixBridge;
}

interface LiveAttr {
  dev: number;
  ino: number;
  mode: number;
  nlink: number;
  uid: number;
  gid: number;
  rdev: number;
  size: number;
  atime: Date;
  mtime: Date;
  ctime: Date;
  blksize: number;
  blocks: number;
}

interface LiveSetAttr {
  mode?: number;
  size?: number;
  atime?: number | Date | null;
  mtime?: number | Date | null;
  timestamp?: number;
}

export interface LiveNodeOps {
  getattr(node: LiveFsNode): LiveAttr;
  setattr(node: LiveFsNode, attr: LiveSetAttr): void;
  truncateDetached(node: LiveFsNode): void;
  lookup(parent: LiveFsNode, name: string): LiveFsNode;
  mknod(parent: LiveFsNode, name: string, mode: number, dev: number): LiveFsNode;
  rename(oldNode: LiveFsNode, newDir: LiveFsNode, newName: string): void;
  unlink(parent: LiveFsNode, name: string): void;
  rmdir(parent: LiveFsNode, name: string): void;
  readdir(node: LiveFsNode): string[];
  symlink(parent: LiveFsNode, newName: string, target: string): LiveFsNode;
  readlink(node: LiveFsNode): string;
}

export interface LiveStreamOps {
  getattr(stream: LiveFsStream): LiveAttr;
  open(stream: LiveFsStream): void;

  dup(stream: LiveFsStream): void;
  close(stream: LiveFsStream): void;
  read(
    stream: LiveFsStream,
    buffer: ArrayBufferView,
    offset: number,
    length: number,
    position: number
  ): number;
  write(
    stream: LiveFsStream,
    buffer: ArrayBufferView,
    offset: number,
    length: number,
    position: number
  ): number;
  llseek(stream: LiveFsStream, offset: number, whence: number): number;
  fsync(stream: LiveFsStream): void;
  sliccFlush(stream: LiveFsStream): void;
}

export interface LiveFsApi {
  sliccQuietClose?: boolean;
  createNode(parent: LiveFsNode | null, name: string, mode: number, dev?: number): LiveFsNode;
  getPath?(node: LiveFsNode): string;
  isDir(mode: number): boolean;
  isFile(mode: number): boolean;
  isLink(mode: number): boolean;
  ErrnoError: new (errno: number) => Error & { errno: number };
  closeStream?(fd: number): void;
  doTruncate?(stream: LiveFsStream | null, node: LiveFsNode, size: number): void;
  sliccGrow?(stream: LiveFsStream, size: number): void;
  sliccCut?(node: LiveFsNode, size: number): void;
  sliccTouch?: boolean;
  sliccReading?: LiveFsNode | undefined;
  sliccCred?: LiveCred;
  sliccSearch?: 'access' | 'eaccess' | undefined;
  sliccSearchedPath?(path: string, opts: { parent?: boolean; follow?: boolean }): LiveFsNode;
  sliccRenameDirectory?: boolean | undefined;
  sliccFreshParent?: true | undefined;
  sliccDirectoryHold?(
    path: string,
    st: SyncFsBridgeStat,
    bridge: SyncFsPosixBridge,
    from?: DirectoryRoute,
    pathOnly?: boolean,
    inherited?: number
  ): DirectoryLease | undefined;
  sliccDirectoryAlias?(path: string, cwd: string, followBare?: boolean): DirectoryAlias | undefined;
  sliccOpenFifo?(stream: LiveFsStream, path: string): void;

  nameTable?: (LiveFsNode | null)[] | null;
  hashRemoveNode?(node: LiveFsNode): void;
  hashAddNode?(node: LiveFsNode): void;
  hashName?(parentId: number, name: string): number;
  lookupNode?(parent: LiveFsNode, name: string): LiveFsNode;
  lookupPath?(path: string, opts?: { follow?: boolean; parent?: boolean }): { node: object };
  open?(...args: unknown[]): unknown;
}

export interface LiveVfsPlugin {
  mount(mount: LiveFsMount): LiveFsNode;
  node_ops: LiveNodeOps;
  stream_ops: LiveStreamOps;
  flushDirty(): void;
  follow(node: LiveFsNode): boolean;

  mounts: Set<LiveFsMount>;
  handled?: Set<LiveFsNode>;
}

function toErrno(Fs: LiveFsApi, err: unknown): Error {
  if ((err as { errno?: unknown })?.errno !== undefined && err instanceof Fs.ErrnoError) {
    return err;
  }
  const code = (err as { code?: unknown })?.code;
  const errno = wasiErrno(typeof code === 'string' ? code : 'EIO');
  return new Fs.ErrnoError(errno);
}

export function liveNodePath(node: LiveFsNode): string {
  const parts: string[] = [];
  let cur = node;
  while (cur !== cur.mount.root && directoryRoot(cur) === undefined) {
    parts.push(cur.name);
    cur = cur.parent;
  }
  const root = (directoryRoot(cur) ?? node.mount.opts.root).replace(/\/+$/, '');
  return parts.length === 0 ? root || '/' : `${root}/${parts.reverse().join('/')}`;
}

function exactIn(node: LiveFsNode | null): boolean {
  return node?.mount.opts.bridge.owners === true;
}

export function modeFromStat(st: SyncFsBridgeStat, exact = false): number {
  const type = st.isSymbolicLink
    ? S_IFLNK
    : st.isDirectory
      ? S_IFDIR
      : st.isSocket
        ? S_IFSOCK
        : st.isFifo
          ? S_IFIFO
          : S_IFREG;
  const fallback = st.isDirectory || st.isSymbolicLink ? 0o777 : 0o666;
  const perm = (st.mode ?? fallback) & PERM_MASK;
  return type | (exact ? perm : perm || fallback);
}

function toMs(v: number | Date | null | undefined): number | undefined {
  if (v === undefined || v === null) return undefined;
  return v instanceof Date ? v.getTime() : v;
}

interface LiveOpsTables {
  node?: LiveNodeOps;
  stream?: LiveStreamOps;
}

const EARLY_WHOLE_FILE = 64 * 1024;

function needsLoad(s: LiveNodeState, view: ChangeView | undefined, path: () => string): boolean {
  if (s.loaded && view && !s.dirty) {
    const watch = s.watch ?? { view, stat: () => ({ size: s.len }) };
    const { now, changed } = watchedChange(watch, s.seen ?? 0, path());
    s.seen = now;
    if (changed) {
      s.loaded = false;
      s.stat = undefined;
    }
  }
  if (s.loaded) return false;
  s.seen = view?.now();
  return true;
}

function loadedWatch(
  bridge: SyncFsPosixBridge,
  stat: () => SyncFsBridgeStat,
  st: SyncFsBridgeStat | { size: number }
): RangedWatch | undefined {
  const view = bridge.changes;
  return view && linkedWatch({ view, stat }, st);
}

function rangedFileOf(
  bridge: SyncFsPosixBridge,
  stat: () => SyncFsBridgeStat,
  path: () => string,
  node: LiveFsNode
): RangedFile {
  const seen = bridge.changes?.now();
  const st = stat();
  const watch =
    bridge.changes && linkedWatch({ view: bridge.changes, ino: st.ino, seen, stat }, st);
  const io = heldRangedIo(node, path);
  const file = new RangedFile(io, path(), st.size, st.version, watch, st.stamp);
  const { before } = node.live;
  return before ? file.follows(before) : file;
}
const O_APPEND = 0o2000;

function unlessIo<T>(op: () => T): T | undefined {
  try {
    return op();
  } catch (err) {
    if ((err as { errno?: unknown }).errno === wasiErrno('EIO')) return undefined;
    throw err;
  }
}

const O_ACCMODE = 3;
const O_PATH = 0o10000000;

function wantOf(flags: number): number {
  if (flags & O_PATH) return 0;
  const mode = flags & O_ACCMODE;
  const read = mode === 1 ? 0 : HOLD_READ;
  const write = mode !== 0 ? HOLD_WRITE : 0;
  return read | write;
}

function accessOf(want: number): number {
  return (want & HOLD_READ ? 4 : 0) | (want & HOLD_WRITE ? 2 : 0);
}

function reads(flags: number): boolean {
  return (flags & O_PATH) === 0 && (flags & O_ACCMODE) !== 1;
}

function writes(flags: number): boolean {
  return (flags & O_PATH) === 0 && (flags & O_ACCMODE) !== 0;
}

function young(s: LiveNodeState): boolean {
  return performance.now() - (s.filledAt ?? Number.NEGATIVE_INFINITY) < SHARED_TTL_MS;
}

function cachedStat(node: LiveFsNode, dir: boolean, view?: ChangeView): boolean {
  const s = node.live;
  if (view?.foreign() && !s.dirty) {
    const gen = s.statGen ?? s.named;
    if (s.openCount > 0 || !young(s) || gen === undefined) return false;
    if (view.changedSince(gen, liveNodePath(node)).changed) return false;
  }
  return s.stat !== undefined && (!dir || s.statAt === syncCallCount());
}

function searchParents(
  Fs: LiveFsApi,
  node: LiveFsNode,
  bridge: SyncFsPosixBridge,
  call: <T>(fn: () => T) => T
): void {
  const cred = Fs.sliccCred;
  if (!cred || directoryRoot(node) !== undefined) return;
  let cur = node.parent;
  while (cur) {
    const st =
      bridge.changes && directoryRoot(cur) !== undefined
        ? call(() => leaseOf(cur)!.stat())
        : cur.live.stat;
    if (st && st.uid !== undefined && st.mode !== undefined) {
      const perm = { uid: st.uid, gid: st.gid ?? 0, mode: st.mode & 0o7777 };
      if (st.nlink === 0 || !permits(cred, perm, X_OK, true)) {
        call(() => bridge.access?.(liveNodePath(cur), X_OK, 'eaccess'));
        cur.live.stat = undefined;
        return;
      }
    } else {
      call(() => bridge.access?.(liveNodePath(cur), X_OK, 'eaccess'));
      return;
    }
    if (cur === cur.parent || directoryRoot(cur) !== undefined) break;
    cur = cur.parent;
  }
}

const stale = (s: LiveNodeState): boolean => !!s.orphan && !s.kept;

function linkedStates(bridgeOf: (node: LiveFsNode) => SyncFsPosixBridge) {
  const opens = new Map<LiveNodeState, LiveFsNode>();
  const byId = new Map<string, LiveNodeState>();
  const idOf = (st: SyncFsBridgeStat | undefined): string | undefined =>
    st?.ino === undefined || (st.nlink ?? 1) < 2 ? undefined : `${st.dev}:${st.ino}`;

  function know(s: LiveNodeState, id: string): void {
    s.id = id;
    if (!byId.has(id)) byId.set(id, s);
  }

  function opening(node: LiveFsNode, on: boolean): void {
    const s = node.live;
    if (!on) {
      opens.delete(s);
      if (s.id !== undefined && byId.get(s.id) === s) byId.delete(s.id);
      s.id = undefined;
      return;
    }
    opens.set(s, node);
    const id = idOf(s.stat);
    if (id !== undefined) know(s, id);
  }

  function sharedWith(node: LiveFsNode): LiveNodeState | undefined {
    const st = node.live.stat;
    if (st?.ino === undefined) return undefined;
    const id = `${st.dev}:${st.ino}`;
    if (!byId.has(id) && idOf(st) !== undefined) {
      for (const [s, other] of opens) {
        if (s.id !== undefined || s.orphan) continue;
        let st: SyncFsBridgeStat | undefined;
        try {
          st = bridgeOf(other).lstat(liveNodePath(other));
        } catch {}
        const known = idOf(st);
        if (known !== undefined) know(s, known);
      }
    }
    const s = byId.get(id);
    return s && s !== node.live && !stale(s) ? s : undefined;
  }
  const holder = (node: LiveFsNode): LiveFsNode => opens.get(node.live) ?? node;
  return { opening, sharedWith, know, idOf, holder };
}

function filled(
  s: LiveNodeState,
  stat: SyncFsBridgeStat,
  asked: { statGen: number | undefined; filledAt: number }
): void {
  Object.assign(s, {
    stat,
    pendingIdentity: stat.pendingIdentity === true,
    statAt: syncCallCount(),
    seenAt: syncEpoch(),
    ...asked,
  });
}

interface Asked {
  filledAt: number;
  statGen: number | undefined;
}

function asking(bridge: SyncFsPosixBridge): Asked {
  return { filledAt: performance.now(), statGen: bridge.changes?.now() };
}

function listing(s: LiveNodeState): Asked {
  return { filledAt: s.listedAt ?? Number.NEGATIVE_INFINITY, statGen: s.listedGen };
}

function answeredAt(node: LiveFsNode, asked: Asked): LiveFsNode {
  Object.assign(node.live, asked);
  return node;
}

function freshState(stat?: SyncFsBridgeStat): LiveNodeState {
  const base = { len: 0, loaded: false, dirty: false, openCount: 0 };
  return stat
    ? {
        stat,
        pendingIdentity: stat.pendingIdentity === true,
        statAt: syncCallCount(),
        filledAt: performance.now(),
        seenAt: syncEpoch(),
        ...base,
      }
    : base;
}

function namedChildStat(
  fs: LiveFsApi,
  parent: LiveFsNode,
  name: string
): LiveNodeState | undefined {
  const source = namedSource(parent);
  if (!source || !fs.nameTable || !fs.hashName) return undefined;
  const changes = liveBridge(parent).changes;
  if (!changes) return undefined;
  const gen = changes.now();
  let node: LiveFsNode | null | undefined = fs.nameTable[fs.hashName(source.id, name)];
  while (node && (node.parent !== source || node.name !== name))
    node = (node as LiveFsNode & { name_next?: LiveFsNode }).name_next;
  const s = node?.live;
  if (
    !s?.stat?.isFile ||
    s.dirty ||
    s.openCount ||
    s.statGen !== gen ||
    s.seenAt !== syncEpoch() ||
    !young(s)
  )
    return undefined;
  if (source.mount.opts.bridge.owners) {
    const dir = leaseOf(parent)!.stat();
    if (
      !fs.sliccCred ||
      dir.nlink === 0 ||
      dir.uid === undefined ||
      dir.gid === undefined ||
      dir.mode === undefined ||
      !permits(fs.sliccCred, { uid: dir.uid, gid: dir.gid, mode: dir.mode }, X_OK)
    )
      return undefined;
  }
  return changes.now() === gen ? s : undefined;
}

function inCache(Fs: LiveFsApi, node: LiveFsNode): boolean {
  const table = Fs.nameTable;
  const parent = node.parent as LiveFsNode & { id?: number };
  const hash = Fs.hashName?.(parent.id ?? 0, node.name);
  if (!table || hash === undefined) return true;
  let at: LiveFsNode | null | undefined = table[hash];
  while (at) {
    if (at === node) return true;
    at = (at as LiveFsNode & { name_next?: LiveFsNode | null }).name_next;
  }
  return false;
}

function heldUnder(held: LiveFsNode, from: string): LiveFsNode | undefined {
  let moving: LiveFsNode | undefined = held;
  while (moving && moving !== moving.mount.root && liveNodePath(moving) !== from) {
    if (directoryRoot(moving) !== undefined) return undefined;
    moving = moving.parent;
  }
  return moving && moving !== moving.mount.root && liveNodePath(moving) === from
    ? moving
    : undefined;
}

function relinked(Fs: LiveFsApi, moving: LiveFsNode, to: string): void {
  const slash = to.lastIndexOf('/');
  let dir: LiveFsNode | undefined;
  try {
    dir = Fs.lookupPath?.(slash <= 0 ? '/' : to.slice(0, slash)).node as LiveFsNode;
  } catch {}
  if (!dir || dir.mount !== moving.mount) return;
  const name = to.slice(slash + 1);
  try {
    const existing = Fs.lookupNode?.(dir, name);
    if (existing && existing !== moving) Fs.hashRemoveNode?.(existing);
  } catch {}
  moving.parent.live.listed = undefined;
  dir.live.listed = undefined;
  Fs.hashRemoveNode?.(moving);
  moving.name = name;
  moving.parent = dir;
  directoryReparented();
  Fs.hashAddNode?.(moving);
  moving.live.stat = undefined;
}

function renameFollower(
  Fs: LiveFsApi,
  bridgeOf: (node: LiveFsNode) => SyncFsPosixBridge,
  call: <T>(fn: () => T) => T
) {
  const open = new Set<LiveFsNode>();
  const seen = new Map<SyncFsPosixBridge, number>();
  const follow = (node: LiveFsNode, missing = false): boolean => {
    const bridge = bridgeOf(node);
    const view = bridge.changes;
    const since = seen.get(bridge);
    let now = view?.renames() ?? 0;
    if (missing && view && now === since) now = view.awaitRename(now, renameWait(view));
    const ask = bridge.renames?.bind(bridge);
    if (since === undefined || now === since || !ask) return false;
    const held = [...open].filter((n) => !n.live.orphan && bridgeOf(n) === bridge);
    if (held.length === 0) {
      seen.set(bridge, now);
      return false;
    }
    const reply = call(() =>
      ask(
        since,
        held.map((n) => liveNodePath(n))
      )
    );
    seen.set(bridge, reply.now);
    for (const [from, to] of reply.renames) {
      for (const n of held) {
        const moving = heldUnder(n, from);
        if (moving && inCache(Fs, moving)) relinked(Fs, moving, to);
      }
    }
    return reply.renames.length > 0;
  };
  return {
    open,
    follow,
    track(node: LiveFsNode, on: boolean): void {
      node.live.bound = on && node.live.stat?.ino !== undefined ? node.live.stat : undefined;
      if (!on) {
        open.delete(node);
        return;
      }
      follow(node);
      open.add(node);
    },
    watchRenames(bridge: SyncFsPosixBridge): void {
      if (!seen.has(bridge)) seen.set(bridge, bridge.changes?.renames() ?? 0);
    },
    ownRename(bridge: SyncFsPosixBridge, seq: number | undefined): void {
      const since = seen.get(bridge);
      if (seq !== undefined && since !== undefined && seq === ((since + 1) | 0))
        seen.set(bridge, seq);
    },
  };
}

function followingOnce(write: () => void, follow: () => boolean): void {
  try {
    write();
  } catch (err) {
    if ((err as { errno?: number }).errno !== wasiErrno('ENOENT') || !follow()) throw err;
    write();
  }
}

function openReplaced(
  h: LiveHelpers,
  dir: LiveFsNode,
  name: string,
  moving: LiveFsNode
): { node: LiveFsNode; st: SyncFsBridgeStat } | undefined {
  let node: LiveFsNode | undefined;
  try {
    node = h.Fs.lookupNode?.(dir, name);
  } catch {
    return undefined;
  }
  if (!node || node === moving || node.live?.openCount === 0 || !h.Fs.isFile(node.mode))
    return undefined;
  const st = freshStat(h, node);
  if ((st.nlink ?? 1) > 1) return undefined;
  const ranged = h.rangedOf(node);
  if (ranged) ranged.prefetch();
  else h.ensureLoaded(node);
  return { node, st };
}

function renamedOver(
  h: LiveHelpers,
  dir: LiveFsNode,
  name: string,
  moving: LiveFsNode,
  rename: () => void
): void {
  const replaced = openReplaced(h, dir, name, moving);
  rename();
  if (replaced) {
    h.rangedOf(replaced.node)?.pin();
    orphaned(h, replaced.node, replaced.st);
  }
  try {
    const existing = h.Fs.lookupNode?.(dir, name);
    if (existing && existing !== moving) h.Fs.hashRemoveNode?.(existing);
  } catch {}
}

function renameThrough(
  h: LiveHelpers,
  node: LiveFsNode,
  dir: LiveFsNode,
  from: string,
  to: string
): void {
  const seq = h.call(() =>
    pairBridge(node, dir, from, to).rename(h.Fs.sliccRenameDirectory ? `${from}/` : from, to)
  );
  h.ownRename(h.bridgeOf(node), typeof seq === 'number' ? seq : undefined);
  if (from !== to && (routeOf(node) || routeOf(dir))) {
    for (const other of h.open) {
      const peer = heldUnder(other, from);
      if (peer && peer !== node && inCache(h.Fs, peer)) relinked(h.Fs, peer, to);
    }
  }
}

function heldStream(h: LiveHelpers, stream: LiveFsStream, change: 1 | -1): void {
  const s = stream.node.live;
  if ((stream.flags & 3) === 0 || s.orphan) return;
  const before = s.writers ?? 0;
  s.writers = Math.max(0, before + change);
  if ((before === 0) !== (s.writers === 0)) {
    try {
      const handle = stream.sliccHold?.handle;
      h.bridgeOf(stream.node).hold?.(
        handle === undefined ? liveNodePath(stream.node) : '/',
        s.writers > 0,
        false,
        handle
      );
    } catch {}
  }
}

function adopted(
  node: LiveFsNode,
  st: SyncFsBridgeStat,
  asked: { statGen: number | undefined; filledAt: number }
): boolean {
  const bound = node.live.openCount > 0 ? node.live.bound : undefined;
  if (bound && st.ino !== bound.ino) return false;
  filled(node.live, st, asked);
  node.mode = modeFromStat(st, exactIn(node));
  return true;
}

function openStat(node: LiveFsNode, named: () => SyncFsBridgeStat): SyncFsBridgeStat {
  const handle = node.live.handle;
  const bridge = liveBridge(node);
  return handle !== undefined && bridge.keptStat && leaseOf(node)
    ? bridge.keptStat(handle, true)
    : named();
}

function fileOperand<T>(
  node: LiveFsNode,
  want: number,
  name: () => string,
  run: (io: SyncFsFileIo, at: string) => T
): T {
  const bridge = liveBridge(node);
  for (const [handle, access] of node.live.handles ?? []) {
    if ((access & want) === want && bridge.pinned) return run(bridge.pinned(handle), '/');
  }
  return run(bridge, name());
}

function writeHeld(node: LiveFsNode, path: () => string, bytes: Uint8Array): void {
  fileOperand(node, HOLD_WRITE, path, (io, p) => io.writeFile(p, bytes, true));
}

function heldRangedIo(node: LiveFsNode, path: () => string): RangedIo {
  return {
    pread: (_: string, at: number, n: number, version?: string) =>
      fileOperand(node, HOLD_READ, path, (io, p) => io.pread!(p, at, n, version)),
    pwrite: (_: string, at: number, bytes: Uint8Array, transfer?: boolean) =>
      fileOperand(node, HOLD_WRITE, path, (io, p) => io.pwrite!(p, at, bytes, transfer)),
    truncate: (_: string, size: number, grow?: boolean) =>
      fileOperand(node, HOLD_WRITE, path, (io, p) => io.truncate!(p, size, grow)),
  };
}

function resizeByName(
  bridge: SyncFsPosixBridge,
  path: string,
  size: number,
  inPlace: boolean
): void {
  if (inPlace && bridge.truncate) {
    bridge.truncate(path, size);
    return;
  }
  const bytes = new Uint8Array(size);
  if (size > 0) {
    const cur = bridge.readFile(path);
    bytes.set(cur.subarray(0, Math.min(size, cur.length)));
  }
  bridge.writeFile(path, bytes);
}

function checkResize(
  Fs: LiveFsApi,
  node: LiveFsNode,
  size: number,
  stream: LiveFsStream | null | undefined,
  statOf: (node: LiveFsNode) => SyncFsBridgeStat
): void {
  if (stream && stream.flags & O_PATH) throw new Fs.ErrnoError(wasiErrno('EBADF'));
  if (stream && (stream.flags & 3) === 0) throw new Fs.ErrnoError(wasiErrno('EINVAL'));
  const bridge = liveBridge(node);
  if (node.live.orphan) {
    if (!stream && bridge.owners) throw new Fs.ErrnoError(wasiErrno('ENOENT'));
    return;
  }
  const st = statOf(node);
  if (st.readonly) throw new Fs.ErrnoError(wasiErrno('EROFS'));
  if (!stream && bridge.owners) {
    try {
      const path = liveNodePath(node);
      if (node.live.openCount > 0) {
        if (node.live.handle === undefined || !bridge.resizeAccess)
          throw new Fs.ErrnoError(wasiErrno('ESTALE'));
        bridge.resizeAccess(path, node.live.handle);
      } else {
        if (!bridge.access) throw new Fs.ErrnoError(wasiErrno('ENOTSUP'));
        bridge.access(path, 2, 'open');
      }
    } catch (err) {
      throw toErrno(Fs, err);
    }
  }
  if (st.maxFile !== undefined && size > st.maxFile) throw new Fs.ErrnoError(wasiErrno('EFBIG'));
}

function flushGrown(s: LiveNodeState, before: number, flush: () => void): void {
  try {
    flush();
  } catch (err) {
    s.len = before;
    throw err;
  }
}

function createHelpers(Fs: LiveFsApi, ops: LiveOpsTables) {
  const bridgeOf = liveBridge;
  const dirty = new Set<LiveFsNode>();
  const handled = new Set<LiveFsNode>();
  const linked = linkedStates(bridgeOf);
  const renames = renameFollower(Fs, bridgeOf, (fn) => call(fn));
  function markDirty(node: LiveFsNode): void {
    node.live.dirty = true;
    dirty.add(node);
  }

  function flushDirty(): void {
    for (const node of [...dirty]) {
      const s = node.live;
      if (!s.dirty || stale(s)) {
        dirty.delete(node);
        continue;
      }
      if (!s.ranged && s.len > EARLY_WHOLE_FILE) continue;
      try {
        flushNode(node);
        dirty.delete(node);
      } catch {}
    }
  }

  function call<T>(fn: () => T): T {
    try {
      return fn();
    } catch (err) {
      throw toErrno(Fs, err);
    }
  }

  function metadataCall(fn: () => void): void {
    try {
      call(fn);
    } catch (err) {
      if ((err as { errno?: number }).errno !== wasiErrno('ENOSYS')) throw err;
    }
  }

  function makeNode(parent: LiveFsNode | null, name: string, st: SyncFsBridgeStat): LiveFsNode {
    const node = Fs.createNode(parent, name, modeFromStat(st, exactIn(parent)), 0);
    node.node_ops = ops.node as LiveNodeOps;
    node.stream_ops = ops.stream as LiveStreamOps;
    node.live = freshState(st);
    if (parent) scopedChild(parent, node);
    return node;
  }

  function statOf(node: LiveFsNode): SyncFsBridgeStat {
    if (node.live.orphan) {
      const size = node.live.ranged?.size() ?? node.live.len;
      return { ...(node.live.stat as SyncFsBridgeStat), size };
    }
    const view = bridgeOf(node).changes;
    if (!cachedStat(node, Fs.isDir(node.mode), view)) {
      const asked = { statGen: view?.now(), filledAt: performance.now() };
      const st = call(() =>
        openStat(node, () => bridgeOf(node).lstat(liveNodePath(linked.holder(node))))
      );
      if (!adopted(node, st, asked)) return node.live.bound as SyncFsBridgeStat;
    }
    return node.live.stat as SyncFsBridgeStat;
  }

  function childPath(parent: LiveFsNode, name: string): string {
    const base = liveNodePath(parent);
    return base === '/' ? `/${name}` : `${base}/${name}`;
  }

  function ensureLoaded(node: LiveFsNode): void {
    const s = node.live;
    if (!needsLoad(s, bridgeOf(node).changes, () => liveNodePath(linked.holder(node)))) return;
    const path = () => liveNodePath(linked.holder(node));
    const bytes = call(() => fileOperand(node, HOLD_READ, path, (io, at) => io.readFile(at)));
    Object.assign(s, { data: bytes, len: bytes.length, loaded: true });
    s.watch = loadedWatch(
      bridgeOf(node),
      () => call(() => openStat(node, () => bridgeOf(node).stat(path()))),
      s.stat ?? { size: bytes.length }
    );
  }

  function rangedOf(node: LiveFsNode): RangedFile | undefined {
    const s = node.live;
    if (s.ranged || !s.ranges) return s.ranged;
    const bridge = bridgeOf(node);
    const path = () => liveNodePath(linked.holder(node));
    s.ranged = rangedFileOf(
      bridge,
      () => call(() => openStat(node, () => bridge.stat(path()))),
      path,
      node
    );
    return s.ranged;
  }

  function ensureCapacity(node: LiveFsNode, need: number): Uint8Array {
    const s = node.live;
    const cur = s.data ?? new Uint8Array(0);
    if (cur.length >= need) return cur;
    const grown = new Uint8Array(Math.max(need, cur.length * 2, 256));
    grown.set(cur.subarray(0, s.len));
    s.data = grown;
    return grown;
  }

  function flushNode(node: LiveFsNode): void {
    const s = node.live;
    if (!s.dirty || stale(s) || !(s.data || s.ranged)) return;
    const whole = () => (s.data as Uint8Array).slice(0, s.len);
    const write = () =>
      s.ranged
        ? call(() => s.ranged?.flush())
        : call(() => writeHeld(node, () => liveNodePath(linked.holder(node)), whole()));
    followingOnce(write, () => renames.follow(node, true));
    s.dirty = false;
    if (!s.orphan) s.stat = undefined;
  }

  function truncate(
    node: LiveFsNode,
    size: number,
    stream?: LiveFsStream | null,
    grow = false
  ): void {
    checkResize(Fs, node, size, stream, statOf);
    const s = node.live;
    const ranged = s.openCount > 0 ? rangedOf(node) : undefined;
    if (ranged) {
      const cut = () => call(() => ranged.truncate(size, grow));
      followingOnce(cut, () => renames.follow(node, true));
      markDirty(node);
      return;
    }
    if (s.openCount > 0) {
      if (size > 0) ensureLoaded(node);
      else s.loaded = true;
      if (grow && size <= s.len) return;
      const before = s.len;
      const buf = ensureCapacity(node, size);
      if (size > s.len) buf.fill(0, s.len, size);
      s.len = size;
      markDirty(node);
      if (s.slack?.limited && size > before) flushGrown(s, before, () => flushNode(node));
      return;
    }

    const { ranged: inPlace } = statOf(node);
    call(() => resizeByName(bridgeOf(node), liveNodePath(node), size, inPlace === true));
    s.stat = undefined;
  }

  return {
    Fs,
    bridgeOf,
    handled,
    linked,
    ...renames,
    call,
    metadataCall,
    makeNode,
    statOf,
    childPath,
    ensureLoaded,
    ensureCapacity,
    rangedOf,
    flushNode,
    dirty,
    markDirty,
    flushDirty,
    truncate,
  };
}

type LiveHelpers = ReturnType<typeof createHelpers>;

function flushInode(h: LiveHelpers, node: LiveFsNode): void {
  h.flushNode(node);
  const others = [...h.dirty].filter((other) => other !== node && other.live.dirty);
  if (others.length === 0 || !h.Fs.isFile(node.mode)) return;
  const { dev, ino } = h.statOf(node);
  if (ino === undefined) return;
  for (const other of others) {
    const { bound } = other.live;
    if (bound?.ino === ino && bound.dev === dev) h.flushNode(other);
  }
}

function freshStat(h: LiveHelpers, node: LiveFsNode): SyncFsBridgeStat {
  const { statOf } = h;
  const st = statOf(node);
  if (!st.linkable) return st;
  node.live.stat = undefined;
  return statOf(node);
}

function orphaned(h: LiveHelpers, node: LiveFsNode, st: SyncFsBridgeStat): void {
  const { bridgeOf } = h;
  const s = node.live;
  const nlink = st.nlink ?? 1;
  let kept = false;
  try {
    kept = nlink > 1 && s.handle !== undefined && bridgeOf(node).kept?.(s.handle) === true;
  } catch {}
  if (nlink > 1 && !kept && h.linked.holder(node) !== node) {
    s.stat = undefined;
    return;
  }
  s.orphan = true;
  s.stat = { ...st, nlink: nlink - 1 };
  if (!kept) return;
  s.kept = true;
  const id = h.linked.idOf(st);
  if (id !== undefined) h.linked.know(s, id);
}

function attributes(
  node: LiveFsNode,
  st: SyncFsBridgeStat,
  owned: boolean,
  size: number
): LiveAttr {
  const mtime = new Date(st.mtimeMs ?? 0);
  return {
    dev: st.dev ?? 1,
    ino: st.ino ?? inodeOf(liveNodePath(node)),
    mode: node.mode,
    nlink: st.nlink ?? 1,
    uid: owned ? (st.uid ?? 0) : 0,
    gid: owned ? (st.gid ?? 0) : 0,
    rdev: 0,
    size,
    atime: new Date(st.atimeMs ?? mtime.getTime()),
    mtime,
    ctime: new Date(st.ctimeMs ?? mtime.getTime()),
    blksize: 4096,
    blocks: Math.ceil(size / 4096) * 8,
  };
}

export function checkLiveInode(
  fs: LiveFsApi,
  node: LiveFsNode,
  op: 'open' | 'fchmod',
  flags = 0
): void {
  try {
    checkDetachedAccess(
      node.mount.opts.bridge,
      liveNodePath(node),
      detachedInode({ ...node.live.stat, mode: node.mode }),
      op,
      flags,
      () => fs.sliccCred
    );
  } catch (err) {
    throw toErrno(fs, err);
  }
}

function setattrDetached(h: LiveHelpers, node: LiveFsNode, attr: LiveSetAttr): void {
  if (attr.mode != null) {
    checkLiveInode(h.Fs, node, 'fchmod');
    node.mode = (node.mode & ~PERM_MASK) | (attr.mode & PERM_MASK);
  }
  if (attr.size != null) h.truncate(node, attr.size);
}

function keepListed(
  live: LiveFsNode['live'],
  list: ReturnType<SyncFsPosixBridge['readdirStat']>,
  at: { listedAt: number; listedGen: number | undefined }
): void {
  const listed = new Map<string, SyncFsBridgeStat>();
  const types = new Map<string, SyncFsBridgeStat>();
  for (const [name, st] of list) if (st) (st.typeOnly ? types : listed).set(name, st);
  Object.assign(live, { ...at, listed, types });
}

function createNodeOps(h: LiveHelpers): LiveNodeOps {
  const { Fs, bridgeOf, call, metadataCall, makeNode, statOf, childPath, flushNode, truncate } = h;
  const { ensureLoaded } = h;
  const setTimes = (node: LiveFsNode, path: string, atime: number, mtime: number): void => {
    const now = Fs.sliccTouch === true;
    if (Fs.isLink(node.mode)) {
      metadataCall(() => bridgeOf(node).lutimes(path, atime, mtime, now));
      return;
    }
    flushInode(h, node);
    metadataCall(() => bridgeOf(node).utimes(path, atime, mtime, now));
  };
  const stamped = typeof (Fs as { doSetAttr?: unknown }).doSetAttr !== 'function';
  const timesOf = (node: LiveFsNode, attr: LiveSetAttr): [number, number] | undefined => {
    const mtime = toMs(attr.mtime) ?? (stamped ? attr.timestamp : undefined);
    const atime = toMs(attr.atime);
    if (mtime !== undefined && attr.atime !== null) return [atime ?? mtime, mtime];
    if (atime === undefined && mtime === undefined) return undefined;
    const st = statOf(node);
    return [atime ?? st.atimeMs ?? st.mtimeMs ?? 0, mtime ?? st.mtimeMs ?? 0];
  };
  return {
    getattr(node) {
      try {
        flushNode(node);
      } catch {}
      const owned = bridgeOf(node).owners === true;
      if (owned && Fs.isLink(node.mode) && statOf(node).uid === undefined)
        node.live.stat = undefined;
      const cached = owned && cachedStat(node, Fs.isDir(node.mode), bridgeOf(node).changes);
      const st = statOf(node);
      if (cached) searchParents(Fs, node, bridgeOf(node), call);
      const s = node.live;
      const size = Fs.isDir(node.mode) ? 4096 : (s.ranged?.size() ?? (s.loaded ? s.len : st.size));
      return attributes(node, st, owned, size);
    },
    truncateDetached(node) {
      truncate(node, 0, { node, flags: 1, position: 0 });
    },
    setattr(node, attr) {
      if (node.live.orphan) return setattrDetached(h, node, attr);
      const path = liveNodePath(node);
      if (attr.mode !== undefined && attr.mode !== null) {
        if (Fs.isLink(node.mode)) throw new Fs.ErrnoError(wasiErrno('EOPNOTSUPP'));
        const perm = attr.mode & PERM_MASK;
        const { making, hidden = 0 } = node.live;
        const made = making !== undefined && making === opening.get(Fs);
        const shown = (made ? node.mode | hidden : node.mode) & PERM_MASK;
        if (perm !== shown || (!made && statOf(node).hidesOther)) {
          metadataCall(() => bridgeOf(node).chmod(path, perm, made));
          node.mode = (node.mode & ~PERM_MASK) | perm;
        }
      }
      if (attr.size !== undefined && attr.size !== null && Fs.isFile(node.mode)) {
        truncate(node, attr.size);
      }
      const times = timesOf(node, attr);
      if (times) setTimes(node, path, ...times);
      node.live.stat = undefined;
    },
    lookup(parent, name) {
      const listed = Fs.sliccFreshParent ? undefined : parent.live.listed?.get(name);
      parent.live.listed?.delete(name);
      const cached = listed || Fs.sliccFreshParent ? undefined : namedChildStat(Fs, parent, name);
      const asked = cached
        ? { filledAt: cached.filledAt!, statGen: cached.statGen }
        : listed
          ? listing(parent.live)
          : asking(bridgeOf(parent));
      const st =
        listed ??
        cached?.stat ??
        call(() => bridgeOf(parent).lstat(childPath(parent, name), Fs.sliccFreshParent));
      const open = opening.get(Fs);
      const settled =
        st.pendingIdentity && open && !open.exclusive
          ? call(() => backedOpenStat(bridgeOf(parent), childPath(parent, name), false, open.want))
          : undefined;
      return answeredAt(makeNode(parent, name, settled ?? st), asked);
    },
    mknod(parent, name, given) {
      const mode = Fs.isFile(given) ? askedMode(given, opening.get(h.Fs)?.mode) : given;
      parent.live.listed = undefined;
      const path = childPath(parent, name);
      const bridge = bridgeOf(parent);
      let made: SyncFsCreated | undefined;
      if (Fs.isDir(mode)) {
        call(() => bridge.mkdir(path, mode & PERM_MASK));
      } else if (Fs.isFile(mode)) {
        const exclusive = opening.get(h.Fs)?.exclusive;
        made = call(() =>
          bridge.create
            ? bridge.create(path, mode & PERM_MASK, exclusive !== undefined, exclusive) || undefined
            : void bridge.writeFile(path, new Uint8Array(0))
        );
      } else if ((mode & S_IFMT) === S_IFIFO && bridge.mkfifo) {
        call(() => bridge.mkfifo?.(path, mode & PERM_MASK));
      } else {
        throw new Fs.ErrnoError(wasiErrno('EPERM'));
      }
      const node = makeNode(parent, name, {
        isFile: Fs.isFile(mode),
        ...((mode & S_IFMT) === S_IFIFO ? { isFifo: true } : {}),
        isDirectory: Fs.isDir(mode),
        isSymbolicLink: false,
        size: 0,
        mode,
        mtimeMs: Date.now(),
      });

      node.live.stat = undefined;
      if (Fs.isFile(mode)) node.live.created = true;
      if (made?.hidden !== undefined)
        Object.assign(node.live, { making: opening.get(Fs), hidden: made.hidden });
      return node;
    },
    rename(oldNode, newDir, newName) {
      oldNode.parent.live.listed = undefined;
      newDir.live.listed = undefined;
      const from = liveNodePath(oldNode);
      const to = childPath(newDir, newName);
      flushNode(oldNode);
      renamedOver(h, newDir, newName, oldNode, () => renameThrough(h, oldNode, newDir, from, to));
      oldNode.name = newName;
      oldNode.parent = newDir;
      directoryReparented();
      scopedChild(newDir, oldNode);
      oldNode.live.stat = undefined;
    },
    unlink(parent, name) {
      parent.live.listed = undefined;
      let open: LiveFsNode | undefined;
      try {
        const node = Fs.lookupNode?.(parent, name);
        if (node && node.live?.openCount > 0 && Fs.isFile(node.mode)) open = node;
      } catch {}
      const st = open && freshStat(h, open);
      if (open) {
        const ranged = h.rangedOf(open);
        if (ranged) ranged.pin();
        else ensureLoaded(open);
      }
      call(() => bridgeOf(parent).unlink(childPath(parent, name)));
      if (open && st) orphaned(h, open, st);
    },
    rmdir(parent, name) {
      parent.live.listed = undefined;
      call(() => bridgeOf(parent).rmdir(childPath(parent, name)));
    },
    readdir(node) {
      const listedAt = performance.now();
      const listedGen = bridgeOf(node).changes?.now();
      const listed = call(() => bridgeOf(node).readdirStat(liveNodePath(node)));
      keepListed(node.live, listed, { listedAt, listedGen });
      return ['.', '..', ...listed.map(([name]) => name)];
    },
    symlink(parent, newName, target) {
      parent.live.listed = undefined;
      const path = childPath(parent, newName);
      call(() => bridgeOf(parent).symlink(target, path));
      return makeNode(parent, newName, {
        isFile: false,
        isDirectory: false,
        isSymbolicLink: true,
        size: nameSize(target),
      });
    },
    readlink(node) {
      if (!Fs.isLink(node.mode)) throw new Fs.ErrnoError(wasiErrno('EINVAL'));
      const bridge = bridgeOf(node);
      const path = liveNodePath(node);
      if (bridge.links && Fs.sliccReading !== node) {
        call(() => bridge.access?.(path, 0, 'follow', true));
      }
      return call(() => bridge.readlink(path));
    },
  };
}

function appendThrough(h: LiveHelpers, stream: LiveFsStream, bytes: () => Uint8Array): boolean {
  const node = stream.node;
  const s = node.live;
  let length = 0;
  const after = fileOperand(
    node,
    HOLD_WRITE,
    () => liveNodePath(h.linked.holder(node)),
    (io, at) => {
      if (!io.append) return undefined;
      const body = bytes();
      length = body.length;
      return unlessIo(() => {
        h.flushNode(node);
        return h.call(() => io.append!(at, body));
      });
    }
  );
  if (after === undefined) return false;
  if (!s.ranged) {
    s.data = undefined;
    s.loaded = false;
    s.len = 0;
  }
  if (!s.orphan) s.stat = undefined;
  stream.position = after - length;
  return true;
}

function heldBack(h: LiveHelpers, node: LiveFsNode, growth: number): boolean {
  const slack = node.live.slack as Slack;
  if (slack.due(growth)) {
    h.flushNode(node);
    const path = liveNodePath(h.linked.holder(node));
    slack.renew(roomLeft(h.bridgeOf(node), path, node.live.handle));
  }
  return slack.holds(growth);
}

function growThrough(
  h: LiveHelpers,
  node: LiveFsNode,
  bytes: () => Uint8Array,
  position: number,
  end: number
): boolean {
  const s = node.live;
  const ranged = h.rangedOf(node);
  if (!ranged) h.ensureLoaded(node);
  const growth = end - (ranged ? ranged.size() : s.len);
  if (growth <= 0 || heldBack(h, node, growth)) return false;
  const path = () => liveNodePath(h.linked.holder(node));
  const written = fileOperand(node, HOLD_WRITE, path, (io, at) => {
    const { pwrite } = io;
    if (!pwrite) return false;
    h.flushNode(node);
    h.call(() => pwrite.call(io, at, position, bytes(), true));
    return true;
  });
  if (!written) return false;
  if (ranged) ranged.wrote(position, end - position);
  else {
    s.data = undefined;
    s.loaded = false;
    s.len = 0;
  }
  s.stat = undefined;
  return true;
}

function takeHold(h: LiveHelpers, stream: LiveFsStream, created: boolean): void {
  const { node } = stream;
  const s = node.live;
  if (s.orphan) return;
  const want = wantOf(stream.flags);
  const bridge = h.bridgeOf(node);
  const mode = want | (created && bridge.owners ? HOLD_CREATED : 0);
  const observed = s.openCount > 0 ? (s.bound ?? s.stat) : s.stat;
  const seen = observed && {
    gen: observed.gen,
    ...(observed.ino !== undefined && { ino: observed.ino }),
  };
  const attempt = opening.get(h.Fs);
  const lookup =
    !created && attempt?.relookup ? HOLD_RELOOKUP | (attempt.current ? HOLD_CURRENT : 0) : 0;
  let handle;
  try {
    handle = bridge.hold?.(
      liveNodePath(node),
      true,
      true,
      undefined,
      mode | lookup,
      attempt?.nofollow ? { ...seen, nofollow: true } : seen
    );
  } catch (err) {
    if (!(err instanceof ReplacedLookup)) throw toErrno(h.Fs, err);
    node.parent.live.listed?.delete(node.name);
    if (inCache(h.Fs, node)) h.Fs.hashRemoveNode?.(node);
    throw err;
  }
  if (handle === undefined) return;
  const stat = attempt?.current ? bridge.openedStat?.(handle) : undefined;
  if (attempt && stat) {
    attachCurrent(h, stream, bridge, handle, stat, attempt.truncate);
    attempt.cut = undefined;
  }
  stream.sliccHold = { handle, refs: 1 };
  const live = stream.node.live;
  (live.handles ??= new Map()).set(handle, want);
  live.handle ??= handle;
  h.handled.add(stream.node);
}

function attachCurrent(
  h: LiveHelpers,
  stream: LiveFsStream,
  bridge: SyncFsPosixBridge,
  handle: number,
  stat: SyncFsBridgeStat,
  truncate: boolean
): void {
  const { node } = stream;
  try {
    const pinned = bridge.pinned!(handle);
    if (truncate) pinned.truncate!('/', 0);
    if (inCache(h.Fs, node)) h.Fs.hashRemoveNode?.(node);
    const fresh = h.makeNode(node.parent, node.name, truncate ? { ...stat, size: 0 } : stat);
    fresh.live.maxFile = stat.maxFile;
    fresh.live.slack = new Slack();
    fresh.live.slack.opened(stat.metered, stat.slack !== undefined);
    if (stat.ranged && pinned.pread && pinned.pwrite && pinned.truncate) {
      fresh.live.ranges = true;
      const path = () => liveNodePath(fresh);
      fresh.live.ranged = rangedFileOf(bridge, () => bridge.keptStat!(handle, true), path, fresh);
    }
    stream.node = fresh;
  } catch (err) {
    bridge.hold?.('/', false, true, handle);
    throw toErrno(h.Fs, err);
  }
}

function releaseHold(h: LiveHelpers, stream: LiveFsStream): void {
  const hold = stream.sliccHold;
  if (!hold || --hold.refs !== 0) return;
  const { node } = stream;
  const s = node.live;
  s.handles?.delete(hold.handle);
  s.handle = s.handles?.keys().next().value;
  if (s.handle === undefined) h.handled.delete(node);
  const quiet = h.Fs.sliccQuietClose ? HOLD_QUIET : 0;
  h.call(() => h.bridgeOf(node).hold?.('/', false, true, hold.handle, quiet));
}

function emptiedToOpen(h: LiveHelpers, node: LiveFsNode): boolean {
  const attempt = opening.get(h.Fs);
  if (!attempt?.truncate || !node.live || node.live.orphan) return false;
  const later = cutsOpened(h, node, attempt);
  if (!later && !(node.live.openCount && h.bridgeOf(node).truncate)) return false;
  checkResize(h.Fs, node, 0, null, h.statOf);
  if (later) attempt.cut = node;
  else emptied(h, node);
  return true;
}

function cutsOpened(h: LiveHelpers, node: LiveFsNode, { want }: { want: number }): boolean {
  if ((want & HOLD_WRITE) === 0 || !h.Fs.isFile(node.mode)) return false;
  const bridge = h.bridgeOf(node);
  return !!bridge.hold && !!bridge.truncate && h.statOf(node).ranged === true;
}

function cutAtOpen(h: LiveHelpers, stream: LiveFsStream, close: () => void): void {
  const attempt = opening.get(h.Fs);
  if (!attempt?.cut || attempt.cut !== stream.node) return;
  attempt.cut = undefined;
  try {
    emptied(h, stream.node);
  } catch (err) {
    try {
      close();
    } catch {}
    if (stream.fd !== undefined) h.Fs.closeStream?.(stream.fd);
    throw err;
  }
}

function emptied(h: LiveHelpers, node: LiveFsNode): void {
  const { live } = node;
  h.flushNode(node);
  h.call(() =>
    fileOperand(
      node,
      HOLD_WRITE,
      () => liveNodePath(node),
      (io, at) => io.truncate!(at, 0)
    )
  );
  live.ranged?.reset(0);
  live.stat = live.data = undefined;
  live.loaded = false;
  live.len = 0;
}

function dropOpen(s: LiveNodeState): boolean {
  if (s.openCount === 0) return false;
  s.openCount -= 1;
  return true;
}

function createStreamOps(h: LiveHelpers): LiveStreamOps {
  const { Fs, statOf, ensureLoaded, ensureCapacity, flushNode, bridgeOf, rangedOf } = h;
  const held = (stream: LiveFsStream, change: 1 | -1) => heldStream(h, stream, change);

  const fifo = (stream: LiveFsStream) => {
    const open = h.Fs.sliccOpenFifo;
    try {
      if (!open) throw new Fs.ErrnoError(wasiErrno('ENXIO'));
      open.call(h.Fs, stream, liveNodePath(stream.node));
    } catch (err) {
      if (stream.fd !== undefined) Fs.closeStream?.(stream.fd);
      throw err;
    }
  };
  const directory = (stream: LiveFsStream) => {
    if ((stream.node.mode & S_IFMT) === S_IFIFO && !(stream.flags & O_PATH)) return fifo(stream);
    if ((stream.node.mode & S_IFMT) === S_IFSOCK && !(stream.flags & O_PATH)) {
      if (stream.fd !== undefined) Fs.closeStream?.(stream.fd);
      throw new Fs.ErrnoError(wasiErrno('ENXIO'));
    }
    const bridge = bridgeOf(stream.node);
    if (!bridge.owners || !Fs.isDir(stream.node.mode) || stream.flags & O_PATH) return;
    try {
      h.call(() =>
        bridge.access?.(liveNodePath(stream.node), accessOf(wantOf(stream.flags)), 'open')
      );
    } catch (err) {
      if (stream.fd !== undefined) Fs.closeStream?.(stream.fd);
      throw err;
    }
  };
  return {
    getattr: ({ node }) => node.node_ops.getattr(node),
    open(stream) {
      if (!Fs.isFile(stream.node.mode)) return directory(stream);
      const s = stream.node.live;
      const created = s.created === true;
      s.created = undefined;
      if (s.openCount === 0 && !s.orphan) {
        const bridge = bridgeOf(stream.node);
        s.ranges = !!(
          bridge.pread &&
          bridge.pwrite &&
          bridge.truncate &&
          (statOf(stream.node).ranged || !reads(stream.flags))
        );
        const shared = h.linked.sharedWith(stream.node);
        if (shared) stream.node.live = shared;
        else rangedOf(stream.node);
      }
      if ((stream.flags & 3) !== 0) {
        try {
          const st = statOf(stream.node);
          if (st.readonly) throw new Fs.ErrnoError(wasiErrno('EROFS'));
          stream.node.live.maxFile = st.maxFile;
          (stream.node.live.slack ??= new Slack()).opened(st.metered, st.slack !== undefined);
        } catch (err) {
          if (stream.fd !== undefined) Fs.closeStream?.(stream.fd);
          throw err;
        }
      }
      try {
        takeHold(h, stream, created);
        if (++stream.node.live.openCount === 1) {
          h.track(stream.node, true);
          h.linked.opening(stream.node, true);
        }
      } catch (err) {
        if (stream.fd !== undefined) Fs.closeStream?.(stream.fd);
        throw err;
      }
      held(stream, 1);
      cutAtOpen(h, stream, () => this.close(stream));
    },

    dup(stream) {
      if (!Fs.isFile(stream.node.mode)) return;
      stream.node.live.openCount++;
      if (stream.sliccHold) stream.sliccHold.refs++;
      held(stream, 1);
    },
    close(stream) {
      const node = stream.node;
      if (!Fs.isFile(node.mode)) return;
      const s = node.live;
      if (!dropOpen(s)) return;
      h.follow(node);
      if (s.openCount > 0) {
        try {
          if (writes(stream.flags)) flushNode(node);
        } finally {
          held(stream, -1);
          releaseHold(h, stream);
        }
        return;
      }
      try {
        flushNode(node);
      } finally {
        s.data = undefined;
        s.ranged = undefined;
        s.before = undefined;
        s.ranges = false;
        s.len = 0;
        s.loaded = false;
        held(stream, -1);
        h.track(node, false);
        h.linked.opening(node, false);
        releaseHold(h, stream);
      }
    },
    read(stream, buffer, offset, length, position) {
      const node = stream.node;
      if (!reads(stream.flags)) throw new Fs.ErrnoError(wasiErrno('EBADF'));
      if (Fs.isDir(node.mode)) throw new Fs.ErrnoError(wasiErrno('EISDIR'));
      h.follow(node);
      const ranged = rangedOf(node);
      if (ranged) {
        const out = new Uint8Array(buffer.buffer, buffer.byteOffset + offset, Math.max(0, length));
        return h.call(() => readRanged(stream, ranged, position, out));
      }
      ensureLoaded(node);
      const s = node.live;
      if (position >= s.len || length <= 0) return 0;
      const n = Math.min(length, s.len - position);
      const out = new Uint8Array(buffer.buffer, buffer.byteOffset + offset, n);
      out.set((s.data as Uint8Array).subarray(position, position + n));
      return n;
    },
    write(stream, buffer, offset, length, position) {
      const node = stream.node;
      if (!writes(stream.flags)) throw new Fs.ErrnoError(wasiErrno('EBADF'));
      if (Fs.isDir(node.mode)) throw new Fs.ErrnoError(wasiErrno('EISDIR'));
      if (length <= 0) return 0;
      h.follow(node);
      const s = node.live;
      const end = position + length;
      if (s.maxFile !== undefined && end > s.maxFile) throw new Fs.ErrnoError(wasiErrno('EFBIG'));
      const bytes = () => new Uint8Array(buffer.buffer, buffer.byteOffset + offset, length).slice();
      if (!stale(s) && stream.flags & O_APPEND && appendThrough(h, stream, bytes)) return length;
      if (s.slack?.limited && !stale(s) && growThrough(h, node, bytes, position, end))
        return length;
      const ranged = rangedOf(node);
      if (ranged) {
        const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset + offset, length);
        h.call(() => ranged.write(position, bytes, stale(s) || reads(stream.flags)));
        h.markDirty(node);
        return length;
      }
      ensureLoaded(node);
      const buf = ensureCapacity(node, end);
      if (position > s.len) buf.fill(0, s.len, position);
      buf.set(new Uint8Array(buffer.buffer, buffer.byteOffset + offset, length), position);
      s.len = Math.max(s.len, end);
      h.markDirty(node);
      return length;
    },
    llseek(stream, offset, whence) {
      if (stream.flags & O_PATH) throw new Fs.ErrnoError(wasiErrno('EBADF'));
      let pos = offset;
      if (whence === SEEK_CUR) pos += stream.position;
      else if (whence === SEEK_END && Fs.isFile(stream.node.mode)) {
        const s = stream.node.live;
        pos += rangedOf(stream.node)?.size() ?? (s.loaded ? s.len : statOf(stream.node).size);
      }
      if (pos < 0) throw new Fs.ErrnoError(wasiErrno('EINVAL'));
      return pos;
    },
    sliccFlush(stream) {
      if (stream.flags & O_PATH) throw new Fs.ErrnoError(wasiErrno('EBADF'));
      h.follow(stream.node);
      flushNode(stream.node);
    },
    fsync(stream) {
      this.sliccFlush(stream);
      const handle = stream.sliccHold?.handle;
      if (handle !== undefined && !stream.node.live.orphan)
        h.call(() => bridgeOf(stream.node).sync?.('/', handle));
    },
  };
}

const opening = new WeakMap<
  LiveFsApi,
  | {
      exclusive: boolean;
      want: number;
      relookup: boolean;
      current: boolean;
      truncate: boolean;
      nofollow: boolean;
      mode: number;
      cut?: LiveFsNode | undefined;
    }
  | undefined
>();
const OPEN_BITS = 0o777;
const NEW_FILE = 0o666;

const askedMode = (mode: number, asked: number | undefined): number =>
  asked === undefined ? mode : mode & (~OPEN_BITS | asked);
const O_EXCL = 0o200;

function trackOpenFlags(Fs: LiveFsApi): void {
  const { open } = Fs;
  if (typeof open !== 'function' || opening.has(Fs)) return;
  opening.set(Fs, undefined);
  Fs.open = function (this: unknown, ...args: unknown[]) {
    const previous = opening.get(Fs);
    const [path, flags, asked = NEW_FILE] = args;
    const mode = Number(asked);
    const exclusive =
      typeof flags === 'string' ? flags.includes('x') : (Number(flags) & O_EXCL) !== 0;
    const relookup = typeof path === 'string' && !exclusive && !!Fs.hashRemoveNode;
    const truncate = typeof flags === 'string' ? flags.startsWith('w') : !!(Number(flags) & 0o1000);
    const nofollow = !!(Number(flags) & O_NOFOLLOW);
    const want =
      typeof flags === 'string'
        ? wantOf(flags.includes('+') ? 2 : flags.startsWith('r') ? 0 : 1)
        : wantOf(Number(flags));
    try {
      return retryOpenLookup((current) => {
        opening.set(Fs, { exclusive, relookup, current, truncate, nofollow, want, mode });
        return open.apply(this, args);
      });
    } finally {
      opening.set(Fs, previous);
    }
  };
}

function heldDirectoryOps(node: LiveFsNode, dir: DirectoryLease): LiveStreamOps {
  return {
    ...node.stream_ops,
    getattr: () => {
      const st = dir.stat();
      const owned = liveBridge(node).owners === true;
      return { ...attributes(node, st, owned, 4096), mode: modeFromStat(st, owned) };
    },
  };
}

export function removedDirectory(held: { node: object; sliccDirectory?: DirectoryLease }) {
  const copy = held.sliccDirectory?.removedCopy();
  if (!copy) return undefined;
  const node = copy.lease.view(held.node as LiveFsNode, copy.path);
  return { node, stream_ops: heldDirectoryOps(node, copy.lease), sliccDirectory: copy.lease };
}

export function inheritedDirectory(
  fs: LiveMountFsApi,
  kernel: number,
  path: string,
  stat: SyncFsBridgeStat,
  pathOnly: boolean
) {
  let mount: LiveFsMount | undefined;
  const plugin = fs.filesystems.SLICC_LIVE_FS;
  for (const candidate of plugin?.mounts ?? []) {
    const root = candidate.opts.root;
    if (
      (root === '/' || path === root || path.startsWith(root + '/')) &&
      (!mount || root.length > mount.opts.root.length)
    )
      mount = candidate;
  }
  if (!plugin || !mount || !stat.isDirectory) throw new fs.ErrnoError(wasiErrno('ENOTDIR'));
  const dir = fs.sliccDirectoryHold?.(path, stat, mount.opts.bridge, undefined, pathOnly, kernel);
  if (!dir) throw new fs.ErrnoError(wasiErrno('EBADF'));
  const node = dir.view(mount.root, path);
  node.node_ops = plugin.node_ops;
  node.stream_ops = plugin.stream_ops;
  node.mode = modeFromStat(stat, mount.opts.bridge.owners === true);
  return { node, stream_ops: heldDirectoryOps(node, dir), sliccDirectory: dir };
}

function directoryStreams(h: LiveHelpers, raw: LiveStreamOps): LiveStreamOps {
  return {
    ...raw,
    open(s) {
      raw.open(s);
      try {
        const enclosing = leaseOf(s.node);
        const pathOnly = !!(s.flags & O_PATH);
        if (enclosing && enclosing.pathOnly === pathOnly && directoryRoot(s.node) !== undefined) {
          enclosing.retain();
          s.sliccDirectory = enclosing;
        } else if (h.Fs.isDir(s.node.mode) && h.Fs.sliccDirectoryHold) {
          const path = liveNodePath(s.node);
          const lease = h.call(() =>
            h.Fs.sliccDirectoryHold!(
              path,
              s.node.live.stat ?? h.statOf(s.node),
              h.bridgeOf(s.node),
              routeOf(s.node),
              pathOnly
            )
          );
          if (lease) s.sliccDirectory = lease;
        }
        if (s.sliccDirectory) s.stream_ops = heldDirectoryOps(s.node, s.sliccDirectory);
        if (enclosing && enclosing !== s.sliccDirectory) {
          enclosing.retain();
          s.sliccEnclosing = enclosing;
        }
      } catch (err) {
        raw.close(s);
        if (s.fd !== undefined) h.Fs.closeStream?.(s.fd);
        throw err;
      }
    },
    dup(s) {
      raw.dup(s);
      s.sliccDirectory?.retain();
      s.sliccEnclosing?.retain();
    },
    close(s) {
      try {
        raw.close(s);
      } finally {
        try {
          s.sliccDirectory?.release();
        } finally {
          s.sliccEnclosing?.release();
        }
      }
    },
  };
}

export function createLiveVfsPlugin(Fs: LiveFsApi): LiveVfsPlugin {
  const mounts = new Set<LiveFsMount>();
  const ops: LiveOpsTables = {};
  const h = createHelpers(Fs, ops);
  trackOpenFlags(Fs);
  Fs.sliccGrow = (stream, size) => {
    h.truncate(stream.node, size, stream, true);
    if (!stream.node.live.orphan) stream.node.live.stat = undefined;
  };
  Fs.sliccCut = (node, size) => {
    if (!node.live.orphan) {
      h.truncate(node, size);
      node.live.stat = undefined;
      return;
    }
    checkLiveInode(Fs, node, 'open', 1);
    h.truncate(node, size, { node, flags: 1 } as LiveFsStream);
  };
  const doTruncate = Fs.doTruncate?.bind(Fs);
  if (doTruncate) {
    Fs.doTruncate = (stream, node, size) => {
      if (stream && stream.flags & O_PATH) throw new Fs.ErrnoError(wasiErrno('EBADF'));
      if (!stream && size === 0 && emptiedToOpen(h, node)) return;
      if (!node.live || !Fs.isFile(node.mode) || !h.bridgeOf(node).owners)
        return doTruncate(stream, node, size);
      if (size < 0) throw new Fs.ErrnoError(wasiErrno('EINVAL'));
      h.truncate(node, size, stream);
      if (!node.live.orphan) node.live.stat = undefined;
    };
  }
  const nodeOps = createNodeOps(h);
  const streamOps = directoryStreams(h, createStreamOps(h));
  ops.node = nodeOps;
  ops.stream = streamOps;
  return {
    mounts,
    node_ops: nodeOps,
    stream_ops: streamOps,
    handled: h.handled,
    flushDirty: () => h.flushDirty(),
    follow: (node) => h.follow(node),
    mount(mount) {
      const st = h.call(() => mount.opts.bridge.stat(mount.opts.root));
      h.watchRenames(mount.opts.bridge);
      if (!st.isDirectory) throw new Fs.ErrnoError(wasiErrno('ENOTDIR'));
      const root = h.makeNode(null, '/', st);
      root.mode = modeFromStat(st, mount.opts.bridge.owners === true);
      mounts.add(mount);
      return root;
    },
  };
}

function ownedBy(plugin: LiveVfsPlugin, node: LiveFsNode | null | undefined): node is LiveFsNode {
  return !!node?.live && plugin.mounts.has(node.mount);
}

export function flushLiveVfs(Fs: LiveFsApi, plugin: LiveVfsPlugin): void {
  for (const head of Fs.nameTable ?? []) {
    for (let node = head; node; node = (node as { name_next?: LiveFsNode }).name_next ?? null) {
      const s = node.live;
      if (!ownedBy(plugin, node) || stale(s) || !s.dirty || !(s.data || s.ranged)) continue;
      try {
        if (s.ranged) s.ranged.flush();
        else {
          const bytes = (s.data as Uint8Array).slice(0, s.len);
          writeHeld(node, () => liveNodePath(node), bytes);
        }
        s.dirty = false;
      } catch (err) {
        throw toErrno(Fs, err);
      }
    }
  }
}

function runOf(stream: LiveFsStream): ReadRun {
  const shared = ((stream as { shared?: object }).shared ?? stream) as { sliccRun?: ReadRun };
  shared.sliccRun ??= new ReadRun();
  return shared.sliccRun;
}

function readRanged(
  stream: LiveFsStream,
  ranged: RangedFile,
  position: number,
  out: Uint8Array
): number {
  const n = ranged.readInto(position, out);
  if (out.length > 0) runOf(stream).read(position, ranged.replaced, ranged.path);
  return n;
}

function refresh(s: LiveNodeState): void {
  if (s.dirty || s.orphan) return;
  if (s.ranged?.pinnedVersion !== undefined) {
    s.ranged.forget();
    return;
  }
  s.data = undefined;
  s.before = s.ranged ?? s.before;
  s.ranged = undefined;
  s.len = 0;
  s.loaded = false;
}

export function invalidateLiveVfs(Fs: LiveFsApi, plugin: LiveVfsPlugin): void {
  const table = Fs.nameTable ?? [];
  const drop: LiveFsNode[] = [];
  for (const head of table) {
    for (let node = head; node; node = (node as { name_next?: LiveFsNode }).name_next ?? null) {
      if (!ownedBy(plugin, node)) continue;
      const s = node.live;
      s.stat = undefined;
      s.listed = undefined;
      if (s.openCount === 0) {
        if (node !== node.mount.root && !node.mounted) drop.push(node);
      } else refresh(s);
    }
  }
  if (!Fs.hashRemoveNode) return;
  for (const node of drop) Fs.hashRemoveNode(node);
}

export interface LiveMountFsApi extends LiveFsApi {
  rmdir?(path: string): void;
  unmount?(path: string): void;
  destroyNode?(node: LiveFsNode): void;
  root?: MemfsRoot;
  rename?(from: string, to: string): void;
  lookupPath?(
    path: string,
    opts?: { follow?: boolean; parent?: boolean; follow_mount?: boolean }
  ): { node: object };
  cwd?(): string;
  sliccRename?: true;
  sliccKept?: true;
  sliccStale?: true;
  sliccVanished?: true;
  open?(path: string, flags: number, mode?: number): unknown;
  mkdir?(path: string, mode?: number): unknown;
  symlink?(target: string, path: string): unknown;
  statfsNode?(node: LiveFsNode): Record<string, number>;
  sliccStatfs?: true;
  filesystems: { SLICC_LIVE_FS?: LiveVfsPlugin };
  mkdirTree(path: string): void;
  mount(type: LiveVfsPlugin, opts: LiveFsMountOpts, mountpoint: string): unknown;
}

function outermostDirs(dirs: readonly string[]): string[] {
  const norm = [...new Set(dirs.map((d) => d.replace(/\/+$/, '') || '/'))].sort();
  return norm.filter((d) => !norm.some((o) => o !== d && (o === '/' || d.startsWith(`${o}/`))));
}

function describeMountError(err: unknown): string {
  if (err instanceof Error) return err.message;
  const errno = (err as { errno?: unknown } | null)?.errno;
  return typeof errno === 'number' ? `errno ${errno}` : String(err);
}

export function mountLiveVfsDirs(
  Fs: LiveMountFsApi,
  bridge: SyncFsPosixBridge,
  dirs: readonly string[],
  warn: (message: string) => void
): { plugin: LiveVfsPlugin; mounted: string[] } {
  if (Fs.root?.memfs) Fs.root.node_ops = Fs.root.memfs;
  if (typeof Fs.filesystems !== 'object' || !Fs.filesystems) {
    throw new Error(
      'the module was linked without filesystem support, so the VFS cannot be mounted ' +
        '(link it with -sFORCE_FILESYSTEM=1)'
    );
  }
  const plugin = Fs.filesystems.SLICC_LIVE_FS ?? createLiveVfsPlugin(Fs);
  Fs.filesystems.SLICC_LIVE_FS = plugin;
  guardStatfs(Fs);
  const mounted: string[] = [];
  for (const dir of outermostDirs(dirs)) {
    if (dir === '/') continue;
    try {
      Fs.mkdirTree(dir);
      Fs.mount(plugin, { root: dir, bridge }, dir);
      mounted.push(dir);
    } catch (err) {
      warn(`live VFS mount of ${dir} failed: ${describeMountError(err)}`);
    }
  }
  return { plugin, mounted };
}

function removableMounts(Fs: LiveMountFsApi, plugin: LiveVfsPlugin, root: MemfsRoot): void {
  const { rmdir, unmount, destroyNode } = Fs;
  if (!rmdir || !unmount || !destroyNode || !Fs.lookupPath) return;
  Fs.rmdir = (path) => {
    const node = Fs.lookupPath!(path, { follow_mount: false }).node as LiveFsNode;
    const mounted = node.mounted as LiveFsMount | undefined;
    if (
      node.parent !== root ||
      !mounted ||
      !plugin.mounts.has(mounted) ||
      EMSCRIPTEN_FIXED_DIRS.includes(mounted.mountpoint)
    )
      return rmdir.call(Fs, path);
    plugin.node_ops.rmdir(root, node.name);
    unmount.call(Fs, mounted.mountpoint);
    plugin.mounts.delete(mounted);
    delete root.contents?.[node.name];
    destroyNode.call(Fs, node);
  };
}

type MemfsRoot = LiveFsNode & { contents?: Record<string, unknown>; memfs?: LiveNodeOps };

export function leftToRoot(Fs: LiveMountFsApi, dir: string): boolean {
  const { root, lookupNode, destroyNode } = Fs;
  if (!root?.contents || !lookupNode || !destroyNode) return false;
  const name = dir.slice(1);
  if (!Object.hasOwn(root.contents, name)) return true;
  destroyNode.call(Fs, lookupNode.call(Fs, root, name));
  delete root.contents[name];
  return true;
}

export function liveRoot(Fs: LiveMountFsApi, bridge: SyncFsPosixBridge): void {
  const root = Fs.root;
  const plugin = Fs.filesystems.SLICC_LIVE_FS;
  if (!root || !plugin) return;
  root.mount.opts = { root: '/', bridge };
  root.live = { len: 0, loaded: false, dirty: false, openCount: 0 };
  plugin.mounts.add(root.mount);
  invalidateLiveVfs(Fs, plugin);
  guardRenames(Fs);
  guardKeptDirs(Fs);
  guardKeptNodes(Fs, plugin.handled);
  guardStaleNodes(Fs, plugin);
  guardVanished(Fs);
  guardStatfs(Fs);
  const memfs = root.memfs ?? root.node_ops;
  const live = plugin.node_ops;
  root.memfs = memfs;
  removableMounts(Fs, plugin, root);
  const own = (name: string) => Object.hasOwn(root.contents ?? {}, name);
  root.node_ops = {
    ...memfs,
    lookup: (parent, name) => live.lookup(parent, name),
    mknod: (parent, name, mode, dev) => live.mknod(parent, name, mode, dev),
    unlink: (parent, name) => live.unlink(parent, name),
    rmdir: (parent, name) => (own(name) ? memfs : live).rmdir(parent, name),
    symlink: (parent, name, target) => live.symlink(parent, name, target),
    rename: (node, dir, name) => (node.live ? live : memfs).rename(node, dir, name),
    readdir(node) {
      const names = new Set(memfs.readdir(node));
      for (const name of live.readdir(node)) names.add(name);
      return [...names];
    },
  };
}

function entryName(path: string): string {
  return path.replace(/\/+$/, '').split('/').pop() ?? '';
}

function crosses(Fs: LiveMountFsApi, from: string, to: string): boolean {
  if (!Fs.lookupPath) return false;
  const name = entryName(from);
  try {
    const fromDir = Fs.lookupPath(from, { parent: true }).node as LiveFsNode;
    const node = Fs.lookupNode?.(fromDir, name);
    return !!node && !!node.live !== !!destinationParent(Fs, to).live;
  } catch {
    return false;
  }
}

function guardStatfs(Fs: LiveMountFsApi): void {
  const statfsNode = Fs.statfsNode?.bind(Fs);
  if (!statfsNode || Fs.sliccStatfs) return;
  Fs.sliccStatfs = true;
  Fs.statfsNode = (node) => {
    const defaults = statfsNode(node);
    let usage: SyncFsUsage | null | undefined;
    try {
      usage = node.live ? node.mount?.opts?.bridge?.statfs?.(liveNodePath(node)) : undefined;
    } catch {
      return defaults;
    }
    if (!usage) return defaults;
    const free = Math.max(0, Math.floor((usage.quota - usage.usage) / 4096));
    return {
      ...defaults,
      bsize: 4096,
      frsize: 4096,
      blocks: Math.ceil(usage.quota / 4096),
      bfree: free,
      bavail: free,
    };
  };
}

function guardKeptNodes(Fs: LiveMountFsApi, handled: Set<LiveFsNode> | undefined): void {
  const open = Fs.open?.bind(Fs);
  const forget = Fs.hashRemoveNode?.bind(Fs);
  if (!open || !forget || !Fs.lookupPath || !handled || Fs.sliccKept) return;
  Fs.sliccKept = true;
  Fs.open = (path, flags, mode) => {
    const name = path.slice(path.lastIndexOf('/') + 1);
    if (![...handled].some((held) => held.name === name)) return open(path, flags, mode);
    let node: LiveFsNode | undefined;
    try {
      node = Fs.lookupPath!(path, { follow: true }).node as LiveFsNode;
    } catch {}
    const handle = node?.live?.openCount ? node.live.handle : undefined;
    if (node && handle !== undefined && liveBridge(node).kept?.(handle)) forget(node);
    return open(path, flags, mode);
  };
}

function outdated(node: LiveFsNode, view: ChangeView, before: number): boolean {
  const s = node.live;
  if (
    view.foreign() &&
    s.seenAt !== syncEpoch() &&
    s.openCount === 0 &&
    !s.dirty &&
    node !== node.mount.root &&
    !node.mounted
  )
    return true;
  if (s.named === undefined) {
    s.named = before;
    return false;
  }
  if (s.named === before) return false;
  const { now, changed } = view.changedSince(s.named, liveNodePath(node));
  s.named = now;
  return changed && s.openCount === 0 && !s.dirty && node !== node.mount.root && !node.mounted;
}

function guardStaleNodes(Fs: LiveMountFsApi, plugin: LiveVfsPlugin): void {
  const lookupNode = Fs.lookupNode?.bind(Fs);
  const forget = Fs.hashRemoveNode?.bind(Fs);
  if (!lookupNode || !forget || Fs.sliccStale) return;
  Fs.sliccStale = true;
  Fs.lookupNode = (parent, name) => {
    const view = parent.live ? liveBridge(parent).changes : undefined;
    const before = view?.now() ?? 0;
    const found = lookupNode(parent, name);
    const renamed = ownedBy(plugin, found) && found.live.openCount > 0 && plugin.follow(found);
    const node = renamed ? lookupNode(parent, name) : found;
    if (!ownedBy(plugin, node)) return node;
    const pendingOpen =
      node.live.pendingIdentity && !node.live.created && opening.get(Fs)?.exclusive === false;
    if (!pendingOpen && (!view || !outdated(node, view, before))) return node;
    forget(node);
    const fresh = lookupNode(parent, name);
    if (fresh.live) fresh.live.named = before;
    return fresh;
  };
}

const O_NOFOLLOW = 0o400000;

const RESOLVING: ReadonlyArray<[string, (args: unknown[]) => boolean]> = [
  ['open', (args) => ((args[1] as number) & O_NOFOLLOW) === 0],
  ['stat', (args) => !args[1]],
  ['lstat', () => false],
  ['unlink', () => false],
  ['rename', () => false],
  ['readlink', () => false],
  ['truncate', () => true],
];

function guardVanished(Fs: LiveMountFsApi): void {
  const forget = Fs.hashRemoveNode?.bind(Fs);
  if (!forget || !Fs.lookupPath || Fs.sliccVanished) return;
  Fs.sliccVanished = true;
  const drop: (node: LiveFsNode) => void = forget;
  const ops = Fs as unknown as Record<string, ((...args: unknown[]) => unknown) | undefined>;
  const cached = (path: string, follow: boolean): LiveFsNode | undefined => {
    try {
      const node = Fs.lookupPath!(path, { follow }).node as LiveFsNode;
      return node.live && node.live.openCount === 0 && !node.live.dirty ? node : undefined;
    } catch {
      return undefined;
    }
  };
  let open: ((...args: unknown[]) => unknown) | undefined;
  for (const [name, follows] of RESOLVING) {
    const op = ops[name]?.bind(Fs);
    if (name === 'open') open = op;
    if (op) ops[name] = vanishing(op, follows);
  }
  function vanishing(
    op: (...args: unknown[]) => unknown,
    follows: (args: unknown[]) => boolean
  ): (...args: unknown[]) => unknown {
    return (...args: unknown[]) => {
      try {
        return op(...args);
      } catch (err) {
        const path = args[0];
        const code = (err as { errno?: unknown }).errno;
        const taken = code === wasiErrno('EEXIST') && op === open;
        if ((code !== wasiErrno('ENOENT') && !taken) || typeof path !== 'string') throw err;
        const node = cached(path, follows(args));
        if (!node) throw err;
        drop(node);
        return op(...args);
      }
    };
  }
}

function guardRenames(Fs: LiveMountFsApi): void {
  const rename = Fs.rename?.bind(Fs);
  if (!rename || Fs.sliccRename) return;
  Fs.sliccRename = true;
  Fs.rename = (from, to) => {
    refuseKept(Fs, from);
    refuseKept(Fs, to);
    try {
      if (crosses(Fs, from, to)) throw new Fs.ErrnoError(wasiErrno('EXDEV'));
      rename(from, to);
    } catch (err) {
      if ((err as { errno?: number }).errno === wasiErrno('EXDEV')) checkMovable(Fs, from);
      throw err;
    }
  };
}

const KEPT_DIRS = new Set([...EMSCRIPTEN_FIXED_DIRS, '/dev', '/proc', '/sys']);

const KEPT_LEAVES = new Set([...KEPT_DIRS].map(entryName));

function refuseKept(Fs: LiveMountFsApi, path: string): void {
  if (!KEPT_LEAVES.has(entryName(path))) return;
  let node: LiveFsNode | undefined;
  try {
    node = Fs.lookupPath?.(path, { follow: false }).node as LiveFsNode;
  } catch {}
  if (node?.live && Fs.isDir(node.mode) && KEPT_DIRS.has(liveNodePath(node)))
    throw new Fs.ErrnoError(wasiErrno('EBUSY'));
}

function guardKeptDirs(Fs: LiveMountFsApi): void {
  const rmdir = Fs.rmdir?.bind(Fs);
  if (!rmdir) return;
  Fs.rmdir = (path) => {
    refuseKept(Fs, path);
    rmdir(path);
  };
}

function checkMovable(Fs: LiveMountFsApi, from: string): void {
  const dir = Fs.lookupPath?.(from, { parent: true }).node as LiveFsNode | undefined;
  const node = dir?.live ? dir : (Fs.lookupPath?.(from, { follow: false }).node as LiveFsNode);
  if (!node?.live) return;
  const at = node === dir ? joinName(liveNodePath(node), entryName(from)) : liveNodePath(node);
  if (KEPT_DIRS.has(at)) {
    const kept = Fs.lookupPath?.(from, { follow: false }).node as LiveFsNode;
    if (Fs.isDir(kept.mode)) throw new Fs.ErrnoError(wasiErrno('EBUSY'));
  }
  try {
    liveBridge(node).access?.(at, 0, 'move');
  } catch (err) {
    throw toErrno(Fs, err);
  }
}

function retryMissingLookup<T>(Fs: LiveFsApi, lookup: () => T, onMiss?: () => void): T {
  try {
    return lookup();
  } catch (err) {
    if ((err as { errno?: number }).errno !== wasiErrno('ENOENT') || Fs.sliccFreshParent) throw err;
    onMiss?.();
    const was = Fs.sliccFreshParent;
    Fs.sliccFreshParent = true;
    try {
      return lookup();
    } finally {
      Fs.sliccFreshParent = was;
    }
  }
}

function destinationParent(Fs: LiveFsApi, to: string): LiveFsNode {
  return retryMissingLookup(Fs, () => Fs.lookupPath!(to, { parent: true }).node as LiveFsNode);
}

export interface LiveChownFs extends LiveFsApi {
  lookupPath(path: string, opts?: { follow?: boolean }): { node: object };
  chown?(path: string | object, uid: number, gid: number, dontFollow?: boolean): void;
  fchown?(fd: number, uid: number, gid: number): void;
  getStreamChecked?(fd: number): { node: object; path?: string; sliccHold?: { handle: number } };
}

function idOf(value: number): number | undefined {
  return value === -1 || value === 0xffffffff ? undefined : value >>> 0;
}

function chownHeld(
  Fs: LiveChownFs,
  node: LiveFsNode,
  s: LiveNodeState,
  handle: number,
  uid: number,
  gid: number
): void {
  const bridge = liveBridge(node) as SyncFsPosixBridge;
  try {
    bridge.chown?.('/', idOf(uid), idOf(gid), false, handle);
  } catch (err) {
    throw toErrno(Fs, err);
  }
  if (node.parent?.live) node.parent.live.listed = undefined;
  if (!s.orphan) {
    s.stat = undefined;
    return;
  }
  try {
    const st = bridge.keptStat?.(handle);
    if (st && s.stat) s.stat = { ...s.stat, uid: st.uid, gid: st.gid, mode: st.mode };
  } catch {}
}

export function useLiveChown(Fs: LiveChownFs): void {
  const chown = Fs.chown?.bind(Fs);
  if (!chown) return;
  Fs.chown = (path, uid, gid, dontFollow) => {
    const node = (
      typeof path === 'string' ? Fs.lookupPath(path, { follow: !dontFollow }).node : path
    ) as LiveFsNode;
    if (!node.live || node.live.orphan) return chown(path, uid, gid, dontFollow);
    try {
      liveBridge(node).chown?.(liveNodePath(node), idOf(uid), idOf(gid));
    } catch (err) {
      throw toErrno(Fs, err);
    }
    node.live.stat = undefined;
    if (node.parent?.live) node.parent.live.listed = undefined;
  };
  const { getStreamChecked } = Fs;
  if (!Fs.fchown || !getStreamChecked) return;
  Fs.fchown = (fd, uid, gid) => {
    const stream = getStreamChecked.call(Fs, fd);
    const node = stream.node as LiveFsNode;
    const s = node.live;
    const handle = stream.sliccHold?.handle;
    if (handle !== undefined && (!s.orphan || s.kept))
      return chownHeld(Fs, node, s, handle, uid, gid);
    const target = s !== undefined || stream.path === undefined ? stream.node : stream.path;
    (Fs.chown as NonNullable<LiveChownFs['chown']>)(target, uid, gid);
  };
}

export interface LiveLinkFs extends LiveFsApi {
  sliccCwdGone?(): boolean;
  sliccCwdParent?(): { root: string; id: string };
  lookupPath(path: string, opts?: { follow?: boolean; parent?: boolean }): { node: object };
}

function flushOne(Fs: LiveFsApi, node: LiveFsNode): void {
  const s = node.live;
  if (!s.dirty || s.orphan || !(s.data || s.ranged)) return;
  try {
    if (s.ranged) s.ranged.flush();
    else {
      const bytes = (s.data as Uint8Array).slice(0, s.len);
      writeHeld(node, () => liveNodePath(node), bytes);
    }
  } catch (err) {
    throw toErrno(Fs, err);
  }
  s.dirty = false;
  s.stat = undefined;
}

function linkable(bridge: SyncFsPosixBridge, path: string): boolean {
  try {
    return bridge.lstat(path).linkable === true;
  } catch {
    return false;
  }
}

function parentOperand(
  Fs: Pick<LiveLinkFs, 'sliccCwdGone' | 'sliccCwdParent' | 'ErrnoError'>,
  path: string
): { path: string; route?: DirectoryRoute } {
  if (path.startsWith('/') || !Fs.sliccCwdGone?.()) return { path };
  let parent: { root: string; id: string } | undefined;
  const name = departedPath(path, () => (parent = Fs.sliccCwdParent?.())?.root);
  if (!parent || name === undefined) throw new Fs.ErrnoError(wasiErrno('ENOENT'));
  return { path: name, route: { ...parent, fd: DEPARTED_PARENT, path: name } };
}

function vacant(Fs: LiveLinkFs, to: string): void {
  try {
    Fs.lookupPath(to, { follow: false });
  } catch (err) {
    if ((err as { errno?: number }).errno !== wasiErrno('ENOENT')) throw err;
    return;
  }
  throw new Fs.ErrnoError(wasiErrno('EEXIST'));
}

function crossMountLink(Fs: LiveLinkFs, parent: LiveFsNode, to: string): never {
  vacant(Fs, to);
  if (parent.live && liveBridge(parent).stat(liveNodePath(parent)).readonly)
    throw new Fs.ErrnoError(wasiErrno('EROFS'));
  throw new Fs.ErrnoError(wasiErrno('EXDEV'));
}

export function linkLive(
  Fs: LiveLinkFs,
  from: string,
  targetOf: string | (() => string),
  follow: boolean
): boolean {
  const src = parentOperand(Fs, from);
  const source = Fs.lookupPath(src.path, { follow }).node as LiveFsNode;
  const dst = parentOperand(Fs, typeof targetOf === 'function' ? targetOf() : targetOf);
  const to = dst.path;
  const target = to.replace(/\/+$/, '');
  const slash = target.lastIndexOf('/');
  const name = target.slice(slash + 1);
  if (name === '.' || name === '..') {
    Fs.lookupPath(to, { follow: true });
    throw new Fs.ErrnoError(wasiErrno('EEXIST'));
  }
  if (trailing(to)) {
    Fs.lookupPath(target, { follow: false });
    throw new Fs.ErrnoError(wasiErrno('EEXIST'));
  }
  const parent = destinationParent(Fs, to);
  if (overName(name)) throw new Fs.ErrnoError(wasiErrno('ENAMETOOLONG'));
  if (!source.live || !parent.live) {
    if (!source.live && !parent.live) {
      vacant(Fs, to);
      return false;
    }
    return crossMountLink(Fs, parent, to);
  }
  flushOne(Fs, source);
  const base = liveNodePath(parent);
  const path = liveNodePath(source);
  const destination = base === '/' ? '/' + name : base + '/' + name;
  let bridge = liveBridge(source);
  try {
    bridge = pairBridge(source, parent, path, destination, src.route, dst.route);
    bridge.link(path, destination);
  } catch (err) {
    const refused = toErrno(Fs, err) as Error & { errno: number };
    if (refused.errno !== wasiErrno('EPERM') || linkable(bridge, path)) throw refused;
    if (Fs.isDir(source.mode)) throw refused;
    throw new Fs.ErrnoError(wasiErrno('EMLINK'));
  }
  source.live.stat = undefined;
  parent.live.listed = undefined;
  return true;
}

export interface LiveReadlinkFs extends LiveFsApi {
  lookupPath(path: string, opts?: { follow?: boolean }): { node: object };
  readlink?(path: string): string;
}

export function readingLinks(Fs: LiveReadlinkFs): void {
  const readlink = Fs.readlink?.bind(Fs);
  if (!readlink) return;
  Fs.readlink = (path) => {
    const was = Fs.sliccReading;
    Fs.sliccReading = Fs.lookupPath(path).node as LiveFsNode;
    try {
      return readlink(path);
    } finally {
      Fs.sliccReading = was;
    }
  };
}

const FINAL_DOT = /(?:^|\/)(\.\.?)\/*$/;

const O_CREAT_FLAG = 0o100;

type LookupOpts = {
  follow?: boolean;
  parent?: boolean;
  noent_okay?: boolean;
  follow_mount?: boolean;
  search?: boolean;
};

type LookupNode = NonNullable<LiveFsApi['lookupNode']>;

export interface LiveDotsFs extends LiveFsApi {
  sliccOperandLengths?: boolean;
  sliccOperandSize?(path: string): void;
  cwd?(): string;
  sliccCwdGone?(): boolean;
  sliccCwdParent?(): { root: string; id: string };
  rmdir?(path: string): void;
  unlink?(path: string): void;
  rename?(from: string, to: string): void;
  symlink?(target: string, path: string): unknown;
  mknod?(path: string, mode: number, dev?: number): unknown;
  open?(...args: unknown[]): unknown;
  sliccDots?: true;
}

export function trailing(path: string): boolean {
  return /[^/]\/+$/.test(path) && !FINAL_DOT.test(path);
}

function stripped(path: string): string {
  return path.replace(/\/+$/, '') || '/';
}

function walkParts(Fs: LiveDotsFs, path: string, parent?: boolean): string[] {
  const base = path.startsWith('/') ? '' : (Fs.cwd?.() ?? '/');
  const parts = (base + '/' + path).split('/').filter(Boolean).reverse();
  if (parent) parts.shift();
  return parts;
}

function childIn(
  lookup: LookupNode,
  parent: LiveFsNode,
  name: string,
  opts: LookupOpts,
  last: boolean
): LiveFsNode | undefined {
  try {
    const node = lookup(parent, name);
    if (node.mounted && (!last || opts.follow_mount !== false))
      return (node.mounted as LiveFsMount).root;
    return node;
  } catch (err) {
    if (last && opts.noent_okay && (err as { errno?: number }).errno === wasiErrno('ENOENT'))
      return undefined;
    throw err;
  }
}

function position(root: LiveFsNode, start?: DirectoryAlias) {
  const nodes = [start?.node ?? root];
  const names: string[] = [];
  let base = start?.spelling ?? '';
  return {
    node: () => nodes[nodes.length - 1] as LiveFsNode,
    path: (physical = false) =>
      [physical && base && start ? start.current.replace(/\/$/, '') : base, ...names].join('/') ||
      '/',
    child(name: string, node: LiveFsNode) {
      names.push(name);
      nodes.push(node);
    },
    up(name: string, parts: string[]) {
      if (name !== '..') return;
      if (!names.length) {
        if (base && start) this.target(parentOf(leaseOf(start.node)!.current()), parts);
      } else {
        names.pop();
        nodes.pop();
      }
    },
    target(path: string, parts: string[]) {
      if (path.startsWith('/')) {
        names.length = 0;
        nodes.length = 1;
        nodes[0] = root;
        base = '';
      }
      parts.push(...path.split('/').filter(Boolean).reverse());
    },
  };
}

function directoryStart(Fs: LiveDotsFs, path: string, opts: LookupOpts) {
  const alias = Fs.sliccDirectoryAlias?.(
    path,
    path.startsWith('/') ? '/' : (Fs.cwd?.() ?? '/'),
    opts.follow && !opts.parent
  );
  return alias && (!opts.parent || alias.suffix.split('/').some(Boolean)) ? alias : undefined;
}

function startWalk(Fs: LiveDotsFs, root: () => LiveFsNode, path: string, opts: LookupOpts) {
  path = parentOperand(Fs, path).path;
  const start = directoryStart(Fs, path, opts);
  return {
    parts: walkParts(Fs, start ? start.suffix || '/' : path, opts.parent),
    at: position(root(), start),
  };
}

function dotChecks(Fs: LiveDotsFs, root: () => LiveFsNode, lookupNode: LookupNode) {
  const fail = (code: string): never => {
    throw new Fs.ErrnoError(wasiErrno(code));
  };
  const searched = (node: LiveFsNode): void => {
    if (!Fs.isDir(node.mode)) fail('ENOTDIR');
    const bridge = node.live ? liveBridge(node) : undefined;
    if (!bridge?.owners) return;
    try {
      bridge.access?.(liveNodePath(node), X_OK, Fs.sliccSearch ?? 'eaccess');
    } catch (err) {
      throw toErrno(Fs, err);
    }
  };
  const resolved = (node: LiveFsNode, path: string, opts: LookupOpts, slash: boolean) => {
    if (opts.parent && (opts.search || FINAL_DOT.test(path))) searched(node);
    if (slash && !Fs.isDir(node.mode)) fail('ENOTDIR');
    return node;
  };
  function checkLength(path: string): void {
    if (!path) fail('ENOENT');
    if (!Fs.sliccOperandLengths) Fs.sliccOperandSize!(path);
    const prefix = longParent(path);
    if (prefix !== undefined) {
      searched(looked(prefix || '.', { follow: true }).node);
      fail('ENAMETOOLONG');
    }
  }
  const child = (parent: LiveFsNode, name: string, opts: LookupOpts, last: boolean) => {
    const long = overName(name);
    if (long || opts.search) searched(parent);
    if (long) fail('ENAMETOOLONG');
    return childIn(lookupNode, parent, name, opts, last);
  };
  const countRefresh = () => root().mount?.opts?.bridge?.changes?.recordCreateParentRefresh();
  let creating: string | undefined;
  function withCreatePath<T>(path: string, op: () => T): T {
    const was = creating;
    creating = path;
    try {
      return op();
    } finally {
      creating = was;
    }
  }
  function looked(
    path: string,
    opts?: LookupOpts & { noent_okay?: false }
  ): { node: LiveFsNode; path: string };
  function looked(path: string, opts: LookupOpts = {}): { node?: LiveFsNode; path: string } {
    if (creating === path && (opts.parent || opts.noent_okay)) {
      return retryMissingLookup(Fs, () => walk(path, opts), countRefresh);
    }
    return walk(path, opts);
  }
  function walk(path: string, opts: LookupOpts): { node?: LiveFsNode; path: string } {
    checkLength(path);
    const { parts, at } = startWalk(Fs, root, path, opts);
    const slash = !opts.parent && trailing(path);
    const options = slash ? { ...opts, noent_okay: false, follow: true } : opts;
    let links = 0;
    while (parts.length) {
      const name = parts.pop() as string;
      const parent = at.node();
      if (name === '.' || name === '..') {
        searched(parent);
        at.up(name, parts);
        continue;
      }
      const last = !parts.length && !opts.parent;
      const node = child(parent, name, options, last);
      if (!node) return { path: at.path().replace(/\/$/, '') + '/' + name };
      if (Fs.isLink(node.mode) && (!last || options.follow)) {
        if (++links > 40) return fail('ELOOP');
        at.target(node.sliccFollowLink?.() ?? node.node_ops.readlink(node), parts);
      } else at.child(name, node);
    }
    return { path: at.path(true), node: resolved(at.node(), path, opts, slash) };
  }
  const dot = (path: string): string | undefined => {
    const found = FINAL_DOT.exec(path);
    if (found) looked(path, { follow: true });
    return found?.[1];
  };
  const parent = (path: string): void => {
    if (dot(path) === undefined) searched(looked(path, { parent: true }).node as LiveFsNode);
  };
  const taken = (path: string): never => {
    checkLength(path);
    looked(stripped(path), { follow: false });
    return fail('EEXIST');
  };
  return { fail, dot, looked, parent, searched, taken, checkLength, withCreatePath };
}

export function finalDots(Fs: LiveDotsFs): void {
  const lookupPath = Fs.lookupPath?.bind(Fs);
  if (!lookupPath || !Fs.lookupNode || Fs.sliccDots) return;
  Fs.sliccDots = true;
  Fs.sliccOperandSize = (path) => {
    if (overPath(path)) throw new Fs.ErrnoError(wasiErrno('ENAMETOOLONG'));
  };
  const { fail, dot, looked, parent, searched, taken, checkLength, withCreatePath } = dotChecks(
    Fs,
    () => lookupPath('/').node as LiveFsNode,
    (parent, name) => (Fs.lookupNode as LookupNode)(parent, name)
  );
  Fs.lookupPath = looked;
  Fs.sliccSearchedPath = (path, opts) => {
    const previous = Fs.sliccSearch;
    Fs.sliccSearch = 'eaccess';
    try {
      return looked(path, { ...opts, search: true }).node;
    } finally {
      Fs.sliccSearch = previous;
    }
  };
  const { rmdir, unlink, rename, symlink, mknod, open } = Fs;
  if (rmdir) {
    Fs.rmdir = (path) => {
      const last = dot(path);
      if (last === undefined) return rmdir.call(Fs, path);
      fail(last === '.' ? 'EINVAL' : 'ENOTEMPTY');
    };
  }
  if (unlink) {
    Fs.unlink = (path) => {
      if (dot(path) !== undefined) return fail('EISDIR');
      if (!trailing(path)) return unlink.call(Fs, path);
      checkLength(path);
      const node = looked(stripped(path), { follow: false }).node as LiveFsNode;
      return fail(Fs.isDir(node.mode) ? 'EISDIR' : 'ENOTDIR');
    };
  }
  if (rename) {
    Fs.rename = (from, to) => {
      if (FINAL_DOT.test(from) || FINAL_DOT.test(to)) {
        parent(from);
        parent(to);
        return fail('EBUSY');
      }
      if (!trailing(from) && !trailing(to)) return rename.call(Fs, from, to);
      checkLength(from);
      retryMissingLookup(Fs, () => parent(to));
      const node = looked(stripped(from), { follow: false }).node as LiveFsNode;
      if (!Fs.isDir(node.mode)) fail('ENOTDIR');
      const was = Fs.sliccRenameDirectory;
      Fs.sliccRenameDirectory = true;
      try {
        rename.call(Fs, stripped(from), stripped(to));
      } finally {
        Fs.sliccRenameDirectory = was;
      }
    };
  }
  if (symlink) {
    Fs.symlink = (target, path) => {
      if (overPath(target)) fail('ENAMETOOLONG');
      const dotted = FINAL_DOT.test(path);
      if (!dotted && !trailing(path))
        return withCreatePath(path, () => symlink.call(Fs, target, path));
      if (target === '') fail('ENOENT');
      if (!dotted) return taken(path);
      dot(path);
      return fail('EEXIST');
    };
  }
  if (mknod) {
    Fs.mknod = (path, mode, dev) =>
      trailing(path) && !Fs.isDir(mode)
        ? taken(path)
        : withCreatePath(path, () => mknod.call(Fs, path, mode, dev));
  }
  if (open) {
    Fs.open = (...args: unknown[]) => {
      const [path, flags] = args;
      if (typeof path !== 'string' || !(Number(flags) & O_CREAT_FLAG)) return open.apply(Fs, args);
      if (!trailing(path)) return withCreatePath(path, () => open.apply(Fs, args));
      checkLength(path);
      const to = stripped(path);
      withCreatePath(to, () => searched(looked(to, { parent: true }).node));
      return fail('EISDIR');
    };
  }
}
