import { type DetachedInode, detachedInode } from '../fs/detached-inode.ts';
import { type FixedDirectory, fixedDirectoryPath } from '../fs/dev-removal.ts';
import type { InheritedSlot } from '../kernel/children.ts';
import type { DeviceAccess, DeviceMeta, KernelDevice } from '../kernel/fd-table.ts';
import type { ForkDirectoryStream, ForkStream, KernelStreamEntry } from '../kernel/protocol.ts';
import { inheritedDirectory } from '../realm/live-vfs-fs.ts';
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

interface LiveNodeBag {
  live?: {
    orphan?: boolean;
    data?: Uint8Array;
    len?: number;
    handle?: number;
    stat?: Partial<DetachedInode> & { ino?: number };
    ranged?: {
      pinnedVersion?: string;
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
  handle: number | undefined
): {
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
            if (!(s.flags & O_PATH)) s.stream_ops.fsync?.(s);
            return sys.openVfs(path, s.flags, s.position, heldOf(state, s.sliccHold?.handle));
          });
    for (const [i, group] of aliases.entries())
      for (const s of group) {
        streams.attachFile(s, opened[i]!);
        streams.fstatFromKernel(s, opened[i]!);
      }
  };
}

function fixedDirectory(Fs: ProcessFs, stream: ProcessStream): FixedDirectory | undefined {
  const path = stream.path;
  if (
    fixedDirectoryPath(path) &&
    (path === '/' ? Object.is(Fs.root, stream.node) : !('live' in stream.node)) &&
    Fs.lookupPath?.(path, { follow: false }).node === stream.node
  )
    return path;
}

export function directorySlot(Fs: ProcessFs, stream: ProcessStream) {
  if (stream.sliccDirectory) return { fd: stream.sliccDirectory.fd };
  if (((stream.node?.mode ?? 0) & 0o170000) !== 0o040000) return;
  const dir = fixedDirectory(Fs, stream);
  if (!dir) throw new Fs.ErrnoError(wasiErrno('ENOTSUP'));
  return { dir, ...(stream.flags & O_PATH && { pathOnly: true as const }) };
}

export function describeForFork(
  Fs: ProcessFs,
  sys: ProcessSys,
  streams: KernelStreams,
  livePath: (stream: ProcessStream) => string
): ForkStream[] {
  const promote = vfsPromoter(Fs, sys, streams, livePath);
  const out: ForkStream[] = [];
  const descriptions = new Map<object, number>();
  for (const stream of Fs.streams) {
    if (!stream) continue;
    if (stream.sliccDirectory) {
      const description = descriptions.get(stream.shared) ?? stream.fd;
      descriptions.set(stream.shared, description);
      out.push({
        fd: stream.fd,
        directory: stream.sliccDirectory.fd,
        description,
        flags: stream.flags,
        position: stream.position,
        ...(closesOnExec(stream) && { cloexec: true }),
      });
      continue;
    }
    promote(stream);
    if (stream.sliccKernelFd !== undefined) {
      out.push(kernelEntry(stream, stream.sliccKernelFd));
    } else if (Fs.isDir(stream.node.mode) && !fixedDirectory(Fs, stream)) {
      throw new Fs.ErrnoError(wasiErrno('ENOTSUP'));
    } else if (stream.path) {
      const flags = stream.flags | (closesOnExec(stream) ? O_CLOEXEC : 0);
      out.push({ fd: stream.fd, path: stream.path, flags });
    }
  }
  return out;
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

function inheritedSlot(
  Fs: ProcessFs,
  fd: number,
  stream: ProcessStream
): InheritedSlot | undefined {
  if (stream.sliccKernelFd === undefined) {
    const dir = directorySlot(Fs, stream);
    if (dir) return dir.fd !== undefined ? { fd, kernel: dir.fd } : { fd, ...dir };
    const device = deviceOfStream(stream);
    return device ? { fd, ...device } : undefined;
  }
  return { fd, kernel: stream.sliccKernelFd };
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

export function restoreDirectory(
  Fs: ProcessFs,
  transport: SyncSabTransport,
  entry: Pick<ForkDirectoryStream, 'fd' | 'directory' | 'flags' | 'position'>,
  fixed?: string
): ProcessStream {
  const result = transport.call(
    { op: 'fd-directory-state', fd: entry.directory, full: true, directoryLease: true },
    Infinity,
    'inherit directory'
  );
  if (!result.ok || result.kind !== 'json')
    throw new Fs.ErrnoError(wasiErrno(result.ok ? 'EBADF' : result.errno));
  if (!result.json) {
    if (!fixedDirectoryPath(fixed)) throw new Fs.ErrnoError(wasiErrno('EBADF'));
    const stream = Fs.open(fixed, 0o200000 | (entry.flags & O_PATH));
    return place(Fs, stream, entry.fd);
  }
  const state = result.json as { path: string; stat: SyncFsBridgeStat; pathOnly?: true };
  if (Boolean(entry.flags & O_PATH) !== Boolean(state.pathOnly))
    throw new Fs.ErrnoError(wasiErrno('EBADF'));
  return Fs.createStream(
    {
      ...inheritedDirectory(Fs, entry.directory, state.path, state.stat, !!state.pathOnly),
      path: `/proc/self/fd/${entry.fd}`,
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

export function restoreForkedStreams(
  Fs: ProcessFs,
  streams: KernelStreams,
  table: readonly ForkStream[],
  transport: SyncSabTransport
): void {
  for (const stream of Fs.streams) if (stream) Fs.closeStream(stream.fd);
  const directories = new Map<number, ProcessStream>();
  for (const entry of table) {
    if ('directory' in entry) {
      placeDirectory(Fs, transport, entry, directories);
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
