import { type DetachedInode, detachedInode } from '../fs/detached-inode.ts';
import { begunOn, type ReadRun } from '../fs/replaced.ts';
import type { InheritedSlot } from '../kernel/children.ts';
import {
  type DeviceAccess,
  type DeviceMeta,
  type KernelDevice,
  STATUS_FLAGS,
} from '../kernel/fd-table.ts';
import type {
  ForkDirectoryStream,
  ForkSnapshot,
  ForkSnapshotStream,
  ForkStream,
  KernelStreamEntry,
} from '../kernel/protocol.ts';
import type { DirectoryLease } from '../realm/live-directory.ts';
import { inheritedDirectory, type LiveFsNode } from '../realm/live-vfs-fs.ts';
import type { SyncFsBridgeStat } from '../realm/sync-fs-wire.ts';
import type { SyncSabTransport } from '../realm/sync-sab-bridge.ts';
import type { KernelStreams, ProcessFs, ProcessStream, ProcessSys } from './kernel-streams.ts';
import { closesOnExec, O_CLOEXEC, setCloseOnExec } from './process-fds.ts';
import { wasiErrno } from './wasi-errno.ts';

const O_RDWR = 0o2;
const O_ACCMODE = 0o3;
const O_CREAT = 0o100;
const O_EXCL = 0o200;
const O_TRUNC = 0o1000;
const O_PATH = 0o10000000;
const O_DIRECTORY = 0o200000;

interface LiveNodeBag {
  live?: {
    orphan?: boolean;
    data?: Uint8Array;
    len?: number;
    handle?: number;
    stat?: Partial<DetachedInode> & { ino?: number };
    ranged?: {
      pinnedVersion?: string;
      readonly opened: string | undefined;
      readonly replaced: number;
      size(): number;
      read(at: number, length: number): Uint8Array;
    };
  };
  mode: number;
}

function isVfsFile(Fs: ProcessFs, stream: ProcessStream): boolean {
  const node = stream.node as LiveNodeBag;
  return node.live !== undefined && Fs.isFile(node.mode);
}

function orphanContents(stream: ProcessStream): Uint8Array | undefined {
  const live = (stream.node as LiveNodeBag).live;
  if (!live?.orphan) return undefined;
  if (live.ranged) return live.ranged.read(0, live.ranged.size());
  return live.data?.slice(0, live.len ?? live.data.length) ?? new Uint8Array(0);
}

function heldOf(
  live: LiveNodeBag['live'],
  handle: number | undefined,
  run: ReadRun | undefined
): {
  begun?: string;
  pin?: { version: string; size: number };
  handle?: number;
  ino?: number;
} {
  const ranged = live?.ranged;
  const version = ranged?.pinnedVersion;
  const pin = ranged && version !== undefined ? { version, size: ranged.size() } : undefined;
  const ino = live?.stat?.ino;
  return {
    ...(pin ? { pin } : {}),
    ...begunOn(run, ranged),
    ...(handle !== undefined ? { handle } : {}),
    ...(handle !== undefined && ino !== undefined ? { ino } : {}),
  };
}

export function vfsPromoter(
  Fs: ProcessFs,
  sys: ProcessSys,
  streams: KernelStreams,
  livePath: (stream: ProcessStream) => string
): (stream: ProcessStream) => void {
  const groups = new Map<object, ProcessStream[]>();
  for (const s of Fs.streams) {
    if (!s || s.sliccKernelFd !== undefined || !isVfsFile(Fs, s)) continue;
    const state = (s.node as LiveNodeBag).live;
    const key = state?.orphan ? state : s.shared;
    const group = groups.get(key) ?? [];
    group.push(s);
    groups.set(key, group);
  }
  return (stream) => {
    if (stream.sliccKernelFd !== undefined) return;
    const state = (stream.node as LiveNodeBag).live;
    const members = groups.get(state?.orphan ? state : stream.shared);
    if (!members) return;
    const byDescription = new Map<object, ProcessStream[]>();
    for (const s of members) {
      const aliases = byDescription.get(s.shared) ?? [];
      aliases.push(s);
      byDescription.set(s.shared, aliases);
    }
    const aliases = [...byDescription.values()];
    const first = aliases.map((group) => group[0]!);
    const path = livePath(stream);
    const contents = orphanContents(stream);
    const opened =
      contents !== undefined
        ? sys.promoteDetached({
            op: 'fd-detached-group',
            path,
            contents,
            orphan: detachedInode({ ...state?.stat, mode: stream.node.mode }),
            descriptions: first.map((s) => ({ flags: s.flags, position: s.position })),
          })
        : first.map((s) => {
            if (!(s.flags & O_PATH))
              (s.stream_ops.sliccFlush ?? s.stream_ops.fsync)?.call(s.stream_ops, s);
            return sys.openVfs(
              path,
              s.flags,
              s.position,
              heldOf(state, s.sliccHold?.handle, (s.shared as { sliccRun?: ReadRun }).sliccRun)
            );
          });
    for (const [i, group] of aliases.entries())
      for (const s of group) {
        streams.attachFile(s, opened[i]!);
        streams.fstatFromKernel(s, opened[i]!);
      }
  };
}

const fixedRoots = new Set(['/', '/dev', '/proc', '/sys']);

function fixedDirectory(Fs: ProcessFs, stream: ProcessStream): boolean {
  const path = stream.path;
  return (
    !!path &&
    fixedRoots.has(path) &&
    (path === '/' ? Object.is(Fs.root, stream.node) : !('live' in stream.node)) &&
    Fs.lookupPath?.(path, { follow: false }).node === stream.node
  );
}

export function describeForFork(
  Fs: ProcessFs,
  sys: ProcessSys,
  streams: KernelStreams,
  livePath: (stream: ProcessStream) => string
): ForkStream[] {
  const promote = vfsPromoter(Fs, sys, streams, livePath);
  shareSnapshots(Fs, sys, streams);
  const out: ForkStream[] = [];
  const descriptions = new Map<object, number>();
  const described = (stream: ProcessStream) => {
    const description = descriptions.get(stream.shared) ?? stream.fd;
    descriptions.set(stream.shared, description);
    return description;
  };
  for (const stream of Fs.streams) {
    if (!stream) continue;
    if (stream.sliccDirectory) {
      out.push({
        fd: stream.fd,
        directory: stream.sliccDirectory.fd,
        description: described(stream),
        flags: stream.flags,
        position: stream.position,
        ...(closesOnExec(stream) && { cloexec: true }),
      });
      continue;
    }
    promote(stream);
    const snapshot = (stream.node as SnapshotNode).sliccSnapshot;
    if (stream.sliccKernelData && snapshot) {
      out.push(snapshotEntry(stream, snapshot, described(stream)));
    } else if (stream.sliccKernelFd !== undefined) {
      out.push(kernelEntry(stream, stream.sliccKernelFd));
    } else if (Fs.isDir(stream.node.mode) && !fixedDirectory(Fs, stream)) {
      throw new Fs.ErrnoError(wasiErrno('ENOTSUP'));
    } else if (stream.path) {
      const flags = stream.flags | (closesOnExec(stream) ? O_CLOEXEC : 0);
      out.push({ fd: stream.fd, path: stream.path, flags });
    }
  }
  return [...out, ...enclosingOnly(Fs)];
}

function enclosingOnly(Fs: ProcessFs): ForkStream[] {
  const visible = new Set<DirectoryLease>();
  const enclosing = new Set<DirectoryLease>();
  for (const stream of Fs.streams) {
    if (stream?.sliccDirectory) visible.add(stream.sliccDirectory);
    const outer = (stream as { sliccEnclosing?: DirectoryLease } | null | undefined)
      ?.sliccEnclosing;
    if (outer) enclosing.add(outer);
  }
  return [...enclosing]
    .filter((lease) => !visible.has(lease))
    .map((lease) => ({ released: lease.fd }));
}

interface SnapshotBag {
  sliccProc?: Uint8Array;
  sliccSys?: Uint8Array;
}

interface SnapshotNode {
  sliccSnapshot?: ForkSnapshot;
}

function snapshotOf(stream: ProcessStream): Uint8Array | undefined {
  const { sliccProc, sliccSys } = stream as ProcessStream & SnapshotBag;
  return stream.flags & O_PATH ? undefined : (sliccProc ?? sliccSys);
}

function shownPath(Fs: ProcessFs & { readlink?(path: string): string }, path: string): string {
  const self = /^\/proc\/self(?=\/|$)/;
  if (!self.test(path)) return path;
  const pid = Fs.readlink?.('/proc/self');
  return pid ? path.replace(self, `/proc/${pid}`) : path;
}

function snapshotMeta(Fs: ProcessFs, stream: ProcessStream): ForkSnapshot {
  const node = stream.node;
  const st = stream.stream_ops.getattr?.(stream) ?? node.node_ops?.getattr?.(node);
  const attrs: Record<string, number> = {};
  for (const [key, value] of Object.entries(st ?? {})) {
    if (typeof value === 'number') attrs[key] = value;
    else if (value instanceof Date) attrs[key] = value.getTime();
  }
  return {
    path: shownPath(Fs, stream.path as string),
    attrs: { ...attrs, mode: attrs.mode ?? node.mode },
    ...((stream as SnapshotBag).sliccSys && { readOnly: true as const }),
  };
}

function shareKernel(streams: KernelStreams, stream: ProcessStream, kfd: number): void {
  const { write, poll, fsync, getattr } = stream.stream_ops;
  streams.attachFile(stream, kfd);
  delete stream.sliccKernelFile;
  stream.stream_ops = { ...stream.stream_ops, write, poll, fsync, getattr };
  stream.sliccKernelData = true;
}

function shareSnapshots(
  Fs: ProcessFs,
  sys: ProcessSys,
  streams: KernelStreams,
  wanted?: ReadonlySet<object>
): void {
  const groups = new Map<object, ProcessStream[]>();
  for (const stream of Fs.streams) {
    if (!stream || stream.sliccKernelFd !== undefined || !snapshotOf(stream)) continue;
    if (wanted && !wanted.has(stream.shared)) continue;
    const group = groups.get(stream.shared) ?? [];
    group.push(stream);
    groups.set(stream.shared, group);
  }
  const shared: Array<[ProcessStream[], ForkSnapshot, number]> = [];
  try {
    for (const group of groups.values()) {
      const first = group[0]!;
      const snapshot = snapshotMeta(Fs, first);
      const { uid, gid, mode, nlink } = snapshot.attrs;
      const [kfd] = sys.promoteDetached({
        op: 'fd-detached-group',
        path: snapshot.path,
        contents: snapshotOf(first)!,
        orphan: detachedInode({ uid, gid, mode: (mode as number) & 0o7777, readonly: true }),
        shown: nlink === undefined ? {} : { nlink },
        descriptions: [{ flags: first.flags & O_ACCMODE, position: first.position }],
      });
      shared.push([group, snapshot, kfd!]);
      if (first.flags & STATUS_FLAGS) sys.setStatusFlags?.(kfd!, first.flags & STATUS_FLAGS);
    }
  } catch (err) {
    for (const [, , kfd] of shared) sys.close(kfd);
    throw err;
  }
  for (const [group, snapshot, kfd] of shared)
    for (const stream of group) {
      (stream.node as SnapshotNode).sliccSnapshot = snapshot;
      shareKernel(streams, stream, kfd);
    }
}

function snapshotEntry(
  stream: ProcessStream,
  snapshot: ForkSnapshot,
  description: number
): ForkSnapshotStream {
  return {
    fd: stream.fd,
    snapshot,
    kernel: stream.sliccKernelFd as number,
    description,
    flags: stream.flags,
    ...(closesOnExec(stream) && { cloexec: true as const }),
  };
}

const NAMED_DEVICES: Readonly<Record<string, 'sealed' | 'clipboard' | 'embedder'>> = {
  '/dev/sealed': 'sealed',
  '/dev/clipboard': 'clipboard',
  '/dev/embedder': 'embedder',
};

const DEVICE_KINDS: ReadonlySet<string> = new Set(['sealed', 'clipboard', 'embedder']);

function kernelEntry(stream: ProcessStream, kernel: number): ForkStream {
  const cloexec = closesOnExec(stream) ? { cloexec: true } : {};
  if (stream.sliccKernelSocket) {
    return { fd: stream.fd, kernel, kind: 'socket', flags: stream.flags, ...cloexec };
  }
  const device = stream.path === undefined ? undefined : NAMED_DEVICES[stream.path];
  const kind = stream.sliccKernelFile ? 'file' : stream.tty ? 'tty' : (device ?? 'stream');
  const access = kind === 'tty' ? O_RDWR : (stream.flags ?? O_RDWR) & (O_ACCMODE | O_PATH);
  const fifo = stream.sliccKernelFifo ? { fifo: stream.sliccKernelFifo } : {};
  return { fd: stream.fd, kernel, kind, flags: access, ...cloexec, ...fifo };
}

const ACCESS: Readonly<Record<number, DeviceAccess>> = { 0: 'read', 1: 'write' };

const DEVICES: Readonly<Record<string, KernelDevice>> = {
  '/dev/null': 'null',
  '/dev/zero': 'zero',
  '/dev/full': 'full',
  '/dev/urandom': 'urandom',
  '/dev/random': 'random',
};

export function describeInherited(
  Fs: ProcessFs,
  sys: ProcessSys,
  streams: KernelStreams,
  livePath: (stream: ProcessStream) => string,
  actions: ReadonlyArray<readonly [number, number]> = []
): InheritedSlot[] {
  const table = new Map<number, { stream: ProcessStream; cloexec: boolean }>();
  for (const stream of Fs.streams) {
    if (stream) table.set(stream.fd, { stream, cloexec: closesOnExec(stream) });
  }
  for (const [target, source] of actions) {
    if (target <= 2) continue;
    const from = source >= 0 ? table.get(source) : undefined;
    if (from) table.set(target, { stream: from.stream, cloexec: false });
    else table.delete(target);
  }
  const slots = new Map<number, ProcessStream>();
  for (const [fd, { stream, cloexec }] of table) {
    if (fd > 2 && !cloexec) slots.set(fd, stream);
  }
  shareSnapshots(Fs, sys, streams, new Set([...slots.values()].map((stream) => stream.shared)));
  const promote = vfsPromoter(Fs, sys, streams, livePath);
  const out: InheritedSlot[] = [];
  for (const [fd, stream] of slots) {
    promote(stream);
    const slot = inheritedSlot(Fs, fd, stream);
    if (slot) out.push(slot);
  }
  return out;
}

export function deviceOfStream(stream: ProcessStream): DeviceMeta | undefined {
  const device = stream.path === undefined ? undefined : DEVICES[stream.path];
  if (!device || stream.sliccKernelFd !== undefined) return undefined;
  const access = ACCESS[stream.flags & O_ACCMODE];
  return { device, ...(access ? { access } : {}) };
}

export function directorySlot(
  Fs: ProcessFs,
  stream: ProcessStream
): { fd: number } | { dir: string } | undefined {
  if (stream.sliccDirectory) return { fd: stream.sliccDirectory.fd };
  if (!Fs.isDir(stream.node?.mode ?? 0) || !stream.path) return undefined;
  return { dir: stream.path };
}

function inheritedSlot(
  Fs: ProcessFs,
  fd: number,
  stream: ProcessStream
): InheritedSlot | undefined {
  if (stream.sliccKernelFd !== undefined) return { fd, kernel: stream.sliccKernelFd };
  const dir = directorySlot(Fs, stream);
  if (dir) return 'fd' in dir ? { fd, kernel: dir.fd } : { fd, ...dir };
  const device = deviceOfStream(stream);
  return device ? { fd, ...device } : undefined;
}

function place(Fs: ProcessFs, stream: ProcessStream, fd: number): ProcessStream {
  if (stream.fd === fd) return stream;
  const moved = Fs.dupStream(stream, fd);
  Fs.closeStream(stream.fd);
  return moved;
}

function placeholder(
  Fs: ProcessFs,
  streams: KernelStreams,
  entry: { fd: number; kind: string; flags?: number }
): ProcessStream {
  const access = entry.flags ?? O_RDWR;
  if (entry.kind === 'socket') return streams.socketStream(access);
  if (entry.kind === 'tty') return Fs.open('/dev/tty', O_RDWR);
  if (entry.kind === 'stream' || DEVICE_KINDS.has(entry.kind)) return Fs.open('/dev/null', access);
  return streams.fileStream(entry.fd, access);
}

const FIFO_MODE = 0o010600;

let nextStreamIno = 0x40000000;

const streamInos = new WeakMap<KernelStreams, Map<string, number>>();

function asFifo(stream: ProcessStream, streams: KernelStreams, identity: string): void {
  const inos = streamInos.get(streams) ?? new Map<string, number>();
  streamInos.set(streams, inos);
  const fixed = inos.get(identity) ?? nextStreamIno++;
  inos.set(identity, fixed);
  const node = stream.node;
  streams.describe(stream, `pipe:[${fixed}]`, () => ({
    ...node.node_ops?.getattr?.(node),
    mode: FIFO_MODE,
    ino: fixed,
    size: 0,
  }));
  streams.sharePipeIdentity([stream.fd]);
}

export function placeKernelStream(
  Fs: ProcessFs,
  streams: KernelStreams,
  entry: KernelStreamEntry
): ProcessStream {
  const stream = place(Fs, placeholder(Fs, streams, entry), entry.fd);
  if (entry.kind === 'file') {
    streams.attachFile(stream, entry.kernel);
    streams.sizeFromKernel(stream, entry.kernel);
  } else if (entry.kind === 'socket') streams.attachSocket(stream, entry.kernel);
  else streams.attach(stream, entry.kernel, entry.kind === 'tty');
  if (entry.kind === 'clipboard' || entry.kind === 'embedder') streams.reportClose(entry.kernel);
  if (DEVICE_KINDS.has(entry.kind))
    streams.nameDevice(stream, entry.kind as 'sealed' | 'clipboard' | 'embedder');
  if (entry.kind === 'tty') streams.nameTerminal(stream);
  if (entry.kind === 'stream') {
    if (entry.fifo) streams.fifoAttrs(stream, entry.kernel, entry.fifo);
    else asFifo(stream, streams, entry.desc !== undefined ? `d${entry.desc}` : `k${entry.kernel}`);
  }
  setCloseOnExec(stream, entry.cloexec === true);
  return stream;
}

interface HeldState {
  path: string;
  stat: SyncFsBridgeStat;
  pathOnly?: true;
}

function heldState(Fs: ProcessFs, transport: SyncSabTransport, fd: number): HeldState | null {
  const result = transport.call(
    { op: 'fd-directory-state', fd, full: true, directoryLease: true },
    Infinity,
    'inherit directory'
  );
  if (!result.ok || result.kind !== 'json')
    throw new Fs.ErrnoError(wasiErrno(result.ok ? 'EBADF' : result.errno));
  return result.json as HeldState | null;
}

export function inheritDirectory(Fs: ProcessFs, transport: SyncSabTransport, fd: number): boolean {
  const state = heldState(Fs, transport, fd);
  if (!state) return false;
  if (Fs.getStream(fd)) Fs.closeStream(fd);
  const flags = O_DIRECTORY | (state.pathOnly ? O_PATH : 0);
  const entry = { fd, directory: fd, flags, position: 0 };
  heldStream(Fs, entry, state).path = `/proc/self/fd/${fd}`;
  return true;
}

function restoreDirectory(
  Fs: ProcessFs,
  transport: SyncSabTransport,
  entry: ForkDirectoryStream
): ProcessStream {
  const state = heldState(Fs, transport, entry.directory);
  if (!state || Boolean(entry.flags & O_PATH) !== Boolean(state.pathOnly))
    throw new Fs.ErrnoError(wasiErrno('EBADF'));
  return heldStream(Fs, entry, state);
}

function heldStream(
  Fs: ProcessFs,
  entry: Pick<ForkDirectoryStream, 'fd' | 'directory' | 'flags' | 'position'>,
  state: HeldState
): ProcessStream {
  return Fs.createStream(
    {
      ...inheritedDirectory(Fs, entry.directory, state.path, state.stat, !!state.pathOnly),
      seekable: true,
      flags: entry.flags,
      position: entry.position,
      ungotten: [],
      error: false,
    },
    entry.fd
  );
}

function placeDirectory(
  Fs: ProcessFs,
  transport: SyncSabTransport,
  entry: ForkDirectoryStream,
  directories: Map<number, ProcessStream>
): void {
  const previous = directories.get(entry.directory);
  const first = entry.description === entry.fd ? undefined : Fs.getStream(entry.description);
  if (previous && Boolean(entry.flags & O_PATH) !== previous.sliccDirectory?.pathOnly)
    throw new Fs.ErrnoError(wasiErrno('EBADF'));
  if (
    entry.description !== entry.fd &&
    (!first || !previous || first.sliccDirectory !== previous.sliccDirectory)
  )
    throw new Fs.ErrnoError(wasiErrno('EBADF'));
  const placed = previous
    ? Fs.dupStream(previous, entry.fd)
    : restoreDirectory(Fs, transport, entry);
  if (previous) placed.shared = first?.shared ?? { ...placed.shared };
  placed.path = `/proc/self/fd/${entry.fd}`;
  placed.flags = entry.flags;
  placed.position = entry.position;
  directories.set(entry.directory, placed);
  setCloseOnExec(placed, entry.cloexec === true);
}

const TIMES = ['atime', 'mtime', 'ctime'];

let snapshotNames = 0;

function snapshotStream(
  Fs: ProcessFs,
  streams: KernelStreams,
  entry: ForkSnapshotStream
): ProcessStream {
  const { snapshot } = entry;
  const dir = '/dev/slicc-fd';
  Fs.mkdirTree(dir);
  const parent = Fs.lookupPath?.(dir).node as LiveFsNode;
  const node = Fs.createNode(
    parent,
    `snapshot-${++snapshotNames}`,
    snapshot.attrs.mode as number,
    0
  );
  Fs.hashRemoveNode?.(node);
  const getattr = () => {
    const st: Record<string, unknown> = { ...snapshot.attrs };
    for (const key of TIMES) if (key in st) st[key] = new Date(st[key] as number);
    return st;
  };
  const readOnly = () => {
    throw new Fs.ErrnoError(wasiErrno('EROFS'));
  };
  const ops = snapshot.readOnly ? { write: readOnly } : {};
  const setattr = snapshot.readOnly ? readOnly : () => {};
  Object.assign(node, {
    sliccSnapshot: snapshot,
    node_ops: { getattr, setattr },
    stream_ops: ops,
  });
  const stream = Fs.createStream(
    {
      node,
      path: snapshot.path,
      stream_ops: ops,
      seekable: true,
      flags: entry.flags,
      position: 0,
      ungotten: [],
      error: false,
    },
    entry.fd
  );
  shareKernel(streams, stream, entry.kernel);
  return stream;
}

function placeSnapshot(Fs: ProcessFs, streams: KernelStreams, entry: ForkSnapshotStream): void {
  const first = entry.description === entry.fd ? undefined : Fs.getStream(entry.description);
  if (
    entry.description !== entry.fd &&
    (!(first?.node as SnapshotNode | undefined)?.sliccSnapshot ||
      first?.sliccKernelFd !== entry.kernel)
  )
    throw new Fs.ErrnoError(wasiErrno('EBADF'));
  const placed = first ? Fs.dupStream(first, entry.fd) : snapshotStream(Fs, streams, entry);
  placed.flags = entry.flags;
  setCloseOnExec(placed, entry.cloexec === true);
}

export function restoreForkedStreams(
  Fs: ProcessFs,
  streams: KernelStreams,
  table: readonly ForkStream[],
  transport: SyncSabTransport
): void {
  for (const stream of Fs.streams) if (stream) Fs.closeStream(stream.fd);
  const directories = new Map<number, ProcessStream>();
  for (const entry of table) {
    if ('released' in entry) {
      transport.call(
        { op: 'fd-close', fd: entry.released, directoryLease: true },
        Infinity,
        'release enclosing directory'
      );
      continue;
    }
    if ('directory' in entry) {
      placeDirectory(Fs, transport, entry, directories);
      continue;
    }
    if ('snapshot' in entry) {
      placeSnapshot(Fs, streams, entry);
      continue;
    }
    try {
      if ('kernel' in entry) {
        placeKernelStream(Fs, streams, entry);
      } else {
        const placed = place(
          Fs,
          Fs.open(entry.path, entry.flags & ~(O_CREAT | O_EXCL | O_TRUNC)),
          entry.fd
        );

        setCloseOnExec(placed, (entry.flags & O_CLOEXEC) !== 0);
      }
    } catch {}
  }
}
