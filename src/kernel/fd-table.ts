import type { FsStat, Perm } from '../fs/types.ts';
import { lost } from '../mount/unsaved.ts';
import type { SyncFsBridgeStat } from '../realm/sync-fs-wire.ts';
import type { ClipboardChannel } from './clipboard.ts';
import type { DeviceChannel } from './devices.ts';
import type { EmbedderChannel } from './embedder.ts';
import { InodeTimes } from './inode-times.ts';
import { KernelPipe, type PipeError } from './pipe.ts';
import type { PtyPair } from './pty.ts';
import type { SealedCaller, SealedChannel } from './sealed.ts';
import type { KernelTty } from './tty.ts';

export type KernelErrno =
  | 'EBADF'
  | 'EPROTO'
  | 'EDEADLK'
  | 'ENOLCK'
  | 'EEXIST'
  | 'ELOOP'
  | 'EOVERFLOW'
  | 'ENAMETOOLONG'
  | 'EPIPE'
  | 'EMFILE'
  | 'EINVAL'
  | 'ENOENT'
  | 'ENOTDIR'
  | 'EISDIR'
  | 'ENOEXEC'
  | 'ECHILD'
  | 'ENOSYS'
  | 'ESPIPE'
  | 'ESTALE'
  | 'ENOSPC'
  | 'EINTR'
  | 'ESRCH'
  | 'ENOTTY'
  | 'ENXIO'
  | 'EPERM'
  | 'EIO'
  | 'EACCES'
  | 'EAGAIN'
  | 'ENOTSOCK'
  | 'EAFNOSUPPORT'
  | 'EPROTONOSUPPORT'
  | 'EPROTOTYPE'
  | 'EOPNOTSUPP'
  | 'EADDRINUSE'
  | 'EADDRNOTAVAIL'
  | 'ENETUNREACH'
  | 'ECONNREFUSED'
  | 'EINPROGRESS'
  | 'EISCONN'
  | 'ENOTCONN'
  | 'EROFS'
  | 'EFBIG'
  | 'EALREADY'
  | 'ETIMEDOUT'
  | 'ECONNABORTED'
  | 'EHOSTUNREACH'
  | 'ECONNRESET'
  | 'EMSGSIZE'
  | 'EDESTADDRREQ'
  | 'ENOPROTOOPT'
  | 'ENOTSUP'
  | 'EILSEQ'
  | 'EBUSY';

export class KernelError extends Error {
  readonly code: KernelErrno;

  readonly detail?: string;

  constructor(code: KernelErrno, detail?: string) {
    super(code);
    this.code = code;
    if (detail !== undefined) this.detail = detail;
  }
}

export interface PollState {
  readable: boolean;

  writable: boolean;

  hangup: boolean;

  nread?: number;

  rdhup?: boolean;

  error?: boolean;
}

export const PATH_ONLY = 0o10000000;
export const PIPEFS_DEV = 14;
export const STATUS_FLAGS = 0o2000 | 0o4000;

export type CallerOf = () => Promise<SealedCaller>;

export interface KernelFile {
  pathOnly?: true;
  metadataRef?(): OpenFile;
  reopen?(
    flags: number,
    open: ReopenFile,
    authorize: (owner: Perm, path: string) => void,
    named?: boolean
  ): OpenFile | undefined | Promise<OpenFile | undefined>;

  read?(max: number, signal?: AbortSignal): Promise<Uint8Array>;

  peek?(max: number, signal?: AbortSignal): Promise<Uint8Array>;

  write?(bytes: Uint8Array, signal?: AbortSignal, caller?: CallerOf): Promise<number>;

  close(): void | Promise<void>;

  poll?(): PollState;

  changed?(signal?: AbortSignal): Promise<void>;

  seek?(offset: number, whence: number): Promise<number>;

  flush?(): Promise<void>;

  sync?(): Promise<void>;

  reread?(): Promise<void>;

  pread?(max: number, at: number): Promise<Uint8Array>;
  pwrite?(bytes: Uint8Array, at: number): Promise<number>;

  resize?(size: number, grow?: boolean): Promise<void>;

  stat?(claimed?: boolean): Promise<{
    path: string;
    size: number;
    orphan?: true;
    kept?: true;
    times?: InodeTimes;
  }>;

  known?(): number | undefined;

  tty?: KernelTty;

  pty?: PtyPair;

  sealed?: SealedChannel;

  clipboard?: ClipboardChannel;
  embedder?: EmbedderChannel;

  device?: DeviceChannel;

  held?: true;

  heldMeta?: HeldMeta;

  identity?: object;

  fifo?: string;
  fifoId?: string;
  fifoStat?: FsStat;
  clock?: import('./inode-times.ts').InodeTimes;
  clockOwner?: { uid: number; gid: number; mode: number; readonly?: boolean };
}

export type HeldMeta =
  | {
      dir: string;
      preopen?: string;
      rootId?: string;
      rootKey?: string;
      twin?: number;
      pathOnly?: true;
    }
  | DeviceMeta;

export interface DeviceMeta {
  device: KernelDevice;
  access?: DeviceAccess;
}

export type DeviceAccess = 'read' | 'write';

export type OpenAccess = 'read' | 'write' | 'both';

export function openAccess(flags: number): OpenAccess {
  const mode = flags & 0o3;
  return mode === 0 ? 'read' : mode === 1 ? 'write' : 'both';
}

export type KernelDevice = 'null' | 'zero' | 'full' | 'random' | 'urandom';

const UNPOLLED: ReadonlySet<KernelFdKind> = new Set(['file', 'held', 'device']);

export function unpolled(file: KernelFile): boolean {
  return UNPOLLED.has(kernelFdKind(file));
}

export function pollFile(file: KernelFile): PollState {
  const state = file.poll?.();
  if (state) return state;
  const always = !file.pathOnly && unpolled(file);
  return { readable: always || !!file.read, writable: always || !!file.write, hangup: false };
}

export type ReopenFile = (source: OpenFile) => Promise<OpenFile | undefined>;

export class OpenFile {
  statusFlags?: number;
  private refs = 1;

  private closers: Set<() => void> | undefined;

  readonly file: KernelFile;

  constructor(file: KernelFile) {
    this.file = file;
  }

  withAccess(access: OpenAccess): OpenFile {
    const { file } = this;
    if ((access !== 'write' && !file.read) || (access !== 'read' && !file.write)) {
      void this.release();
      throw new KernelError('EACCES');
    }
    return new OpenFile({
      ...file,
      read: access === 'write' ? undefined : file.read,
      write: access === 'read' ? undefined : file.write,
      poll:
        file.poll &&
        (() => {
          const state = pollFile(file);
          return {
            ...state,
            readable: access !== 'write' && state.readable,
            writable: access !== 'read' && state.writable,
          };
        }),
      reopen: (_, open) => open(this),
      close: () => this.release(),
    });
  }

  retain(): this {
    this.refs += 1;
    return this;
  }

  onClose(fn: () => void): () => void {
    this.closers ??= new Set();
    this.closers.add(fn);
    return () => void this.closers?.delete(fn);
  }

  release(): void | Promise<void> {
    this.refs -= 1;
    if (this.refs !== 0) return;
    const closers = this.closers;
    this.closers = undefined;
    for (const fn of closers ?? []) fn();
    return this.file.close();
  }
}

export function openPipe(
  capacity?: number,
  clockOwner = { uid: 0, gid: 0, mode: 0o600 }
): { read: OpenFile; write: OpenFile } {
  const pipe = new KernelPipe(capacity);
  const shared = { identity: pipe, clock: new InodeTimes(), clockOwner };
  const fail = (err: PipeError): never => {
    throw new KernelError(err.code);
  };
  const end = (flags: number): OpenFile => {
    const access = openAccess(flags);
    const reads = access !== 'write';
    const writes = access !== 'read';
    if (reads) pipe.openRead();
    if (writes) pipe.openWrite();
    return new OpenFile({
      ...shared,
      reopen: end,
      read: reads ? (max, signal) => pipe.read(max, signal).catch(fail) : undefined,
      write: writes ? (bytes, signal) => pipe.write(bytes, signal).catch(fail) : undefined,
      close: () => {
        if (reads) pipe.closeRead();
        if (writes) pipe.closeWrite();
      },
      poll: () => ({
        readable: reads && pipe.readReady,
        writable: writes && pipe.writeReady,
        hangup: (reads && pipe.writersGone) || (writes && pipe.readersGone),
        ...(reads && { nread: pipe.buffered }),
      }),
      changed: (signal) => pipe.changed(signal),
    });
  };
  return { read: end(0), write: end(1) };
}

export function bytesSource(data: Uint8Array): OpenFile {
  let offset = 0;
  return new OpenFile({
    read: async (max) => {
      const out = data.subarray(offset, offset + max);
      offset += out.length;
      return out;
    },
    close: () => {},
  });
}

export function memoryFile(
  data: Uint8Array,
  path: string,
  position = 0,
  orphan = false,
  clock = new InodeTimes(),
  stat?: SyncFsBridgeStat
): OpenFile {
  let offset = position;
  return new OpenFile({
    ...(orphan
      ? {
          reopen(flags: number) {
            if (openAccess(flags) !== 'read' || flags & 0o1000) throw new KernelError('EACCES');
            return memoryFile(data, path, 0, true, clock);
          },
        }
      : {}),
    read: async (max) => {
      const out = data.subarray(offset, offset + max);
      offset += out.length;
      return out;
    },
    pread: async (max, at) => data.subarray(at, at + max),
    seek: async (by, whence) => {
      const at = (whence === 1 ? offset : whence === 2 ? data.length : 0) + by;
      if (at < 0) throw new KernelError('EINVAL');
      offset = at;
      return at;
    },
    pwrite: async () => {
      throw new KernelError('EBADF');
    },
    resize: async () => {
      throw new KernelError('EBADF');
    },
    stat: async () => ({
      path,
      size: data.length,
      times: clock,
      ...(orphan ? { orphan: true as const } : {}),
      ...(stat && { stat }),
    }),
    ...(stat && { known: () => stat.ino }),
    clock,
    clockOwner: { uid: 0, gid: 0, mode: 0o444 },
    close: () => {},
  });
}

export function capturedPipe(): Required<Pick<KernelFile, 'identity' | 'fifoStat'>> {
  const identity = {};
  const at = new Date();
  return {
    identity,
    fifoStat: {
      isFile: false,
      isDirectory: false,
      isSymbolicLink: false,
      isFifo: true,
      size: 0,
      mode: 0o010600,
      mtime: at,
      atime: at,
      ctime: at,
      dev: PIPEFS_DEV,
      ino: fileIdOf(identity),
      uid: 0,
      gid: 0,
    },
  };
}

export function sinkFile(onData: (bytes: Uint8Array) => void): OpenFile {
  return new OpenFile({
    ...capturedPipe(),
    write: async (bytes) => {
      onData(bytes.slice());
      return bytes.length;
    },
    close: () => {},
  });
}

export function nullFile(): OpenFile {
  return new OpenFile({
    read: async () => new Uint8Array(0),
    write: async (bytes) => bytes.length,
    close: () => {},
  });
}

function written(device: KernelDevice, bytes: Uint8Array): number {
  if (device === 'full' && bytes.length > 0) throw new KernelError('ENOSPC');
  return bytes.length;
}

const DEVICE_PATHS: ReadonlyMap<string, KernelDevice> = new Map([
  ['/dev/null', 'null'],
  ['/dev/zero', 'zero'],
  ['/dev/full', 'full'],
  ['/dev/urandom', 'urandom'],
  ['/dev/random', 'random'],
]);

export function deviceAt(path: string): KernelDevice | undefined {
  return DEVICE_PATHS.get(path);
}

export function deviceFile(device: KernelDevice, access?: DeviceAccess): OpenFile {
  const read = async (max: number): Promise<Uint8Array> => {
    if (device === 'null') return new Uint8Array(0);
    const out = new Uint8Array(max);
    if (device === 'urandom' || device === 'random') {
      for (let at = 0; at < max; at += 65536) {
        crypto.getRandomValues(out.subarray(at, Math.min(max, at + 65536)));
      }
    }
    return out;
  };
  return new OpenFile({
    ...(access !== 'write' ? { read } : {}),
    ...(access !== 'read' ? { write: async (bytes: Uint8Array) => written(device, bytes) } : {}),
    seek: async () => 0,
    heldMeta: { device, ...(access ? { access } : {}) },
    close: () => {},
  });
}

export function heldFile(meta?: HeldMeta): OpenFile {
  return new OpenFile({
    held: true,
    ...(meta ? { heldMeta: meta } : {}),
    ...(meta && 'dir' in meta && meta.pathOnly ? { pathOnly: true } : {}),
    close: () => {},
  });
}

export type KernelFdKind =
  'tty' | 'stream' | 'file' | 'socket' | 'held' | 'device' | 'sealed' | 'clipboard' | 'embedder';

export function kernelFdKind(file: KernelFile): Exclude<KernelFdKind, 'socket'> {
  if (file.held) return 'held';
  if (file.heldMeta && 'device' in file.heldMeta) return 'device';
  if (file.tty) return 'tty';
  if (file.sealed) return 'sealed';
  if (file.clipboard) return 'clipboard';
  if (file.embedder) return 'embedder';
  return file.seek || file.pathOnly ? 'file' : 'stream';
}

export interface ForkedHandles {
  fork(): ForkedHandles;
  clear(): void;
}

export interface FileRef {
  readonly fd: number;
  readonly fileId: number;
}

const fileIds = new WeakMap<object, number>();
let nextFileId = 1;

export function fileIdOf(file: object): number {
  let id = fileIds.get(file);
  if (id === undefined) {
    id = nextFileId++;
    fileIds.set(file, id);
  }
  return id;
}

export function fileRef(fd: number, file: KernelFile): FileRef {
  return { fd, fileId: fileIdOf(file) };
}

export const GLUE_FLOOR = 3;

export class FdTable {
  static readonly MAX_FDS = 1024;

  handles: ForkedHandles | undefined;
  floor = GLUE_FLOOR;
  limit: (() => number) | undefined;
  private fds = new Map<number, OpenFile>();
  private watching?: Map<number, Set<() => void>>;
  private readonly cloexec = new Set<number>();
  private readonly directoryReservations = new Set<() => boolean>();

  private directoryRoom(count = 1): boolean {
    const top = this.top();
    let available = top - this.fds.size;
    if (top < FdTable.MAX_FDS) for (const fd of this.fds.keys()) if (fd >= top) available++;
    for (let fd = 0; fd < Math.min(this.floor, top); fd++) if (!this.fds.has(fd)) available--;
    if (available < this.directoryReservations.size + count) {
      for (const live of this.directoryReservations)
        if (!live()) this.directoryReservations.delete(live);
    }
    return available >= this.directoryReservations.size + count;
  }

  reserveDirectoryCapacity(live: () => boolean): () => void {
    if (!this.directoryRoom()) throw new KernelError('EMFILE');
    this.directoryReservations.add(live);
    return () => {
      this.directoryReservations.delete(live);
    };
  }

  requireCapacity(count: number): void {
    if (count > 0 && this.directoryReservations.size && !this.directoryRoom(count))
      throw new KernelError('EMFILE');
  }

  private checkGrowth(fd: number, file: OpenFile): void {
    if (fd < this.floor || !this.directoryReservations.size || this.directoryRoom()) return;
    void Promise.resolve(file.release()).catch(() => undefined);
    throw new KernelError('EMFILE');
  }

  preopened(path: string, id: string): boolean {
    for (const open of this.fds.values()) {
      const m = open.file.heldMeta;
      if (!m || !('dir' in m) || !m.preopen || m.preopen === '.' || m.preopen === './') continue;
      if (m.rootId !== undefined ? m.rootId === id : m.dir === path) return true;
    }
    return false;
  }

  onRemove(fd: number, wake: () => void): () => void {
    this.watching ??= new Map();
    const waits = this.watching.get(fd) ?? new Set();
    this.watching.set(fd, waits.add(wake));
    return () => {
      waits.delete(wake);
      if (!waits.size && this.watching?.get(fd) === waits) this.watching.delete(fd);
    };
  }

  private removed(fd: number): void {
    const waits = this.watching?.get(fd);
    if (waits) for (const wake of waits) wake();
  }

  get(fd: number, fileId?: number): OpenFile {
    const file = this.fds.get(fd);
    if (!file || (fileId !== undefined && fileIds.get(file.file) !== fileId))
      throw new KernelError('EBADF');
    return file;
  }

  referenced({ fd, fileId }: FileRef): KernelFile | undefined {
    const file = this.fds.get(fd)?.file;
    return file && fileId !== undefined && fileIds.get(file) === fileId ? file : undefined;
  }

  stdioTerminal(): KernelTty | undefined {
    for (const fd of [0, 1, 2]) {
      const file = this.fds.get(fd)?.file;
      if (file?.tty && !file.device) return file.tty;
    }
    return undefined;
  }

  numbers(): number[] {
    return [...this.fds.keys()].sort((a, b) => a - b);
  }

  has(fd: number): boolean {
    return this.fds.has(fd);
  }

  setCloseOnExec(fd: number): void {
    this.get(fd);
    this.cloexec.add(fd);
  }

  clearCloseOnExec(fd: number): void {
    this.get(fd);
    this.cloexec.delete(fd);
  }

  closesOnExec(fd: number): boolean {
    return this.cloexec.has(fd);
  }

  setStatusFlags(fd: number, flags: number): void {
    const open = this.get(fd);
    open.statusFlags = ((open.statusFlags ?? 0) & ~STATUS_FLAGS) | (flags & STATUS_FLAGS);
  }

  statusFlags(fd: number): number | undefined {
    return this.get(fd).statusFlags;
  }

  installOpened(file: OpenFile, flags: number): number {
    const terminal = (file.file.tty || file.file.pty) && !file.file.device;
    const access = openAccess(flags);
    const fd = this.install(
      terminal && access !== 'both' ? file.withAccess(access) : file,
      this.floor
    );
    this.setStatusFlags(fd, flags);
    return fd;
  }

  top(): number {
    return Math.min(FdTable.MAX_FDS, this.limit?.() ?? FdTable.MAX_FDS);
  }

  lowest(file: OpenFile): number {
    return this.install(file, this.floor);
  }

  install(file: OpenFile, min = 0): number {
    const top = this.top();
    for (let fd = min; fd < top; fd++) {
      if (!this.fds.has(fd)) {
        this.checkGrowth(fd, file);
        this.fds.set(fd, file);
        return fd;
      }
    }
    void Promise.resolve(file.release()).catch(() => undefined);
    throw new KernelError('EMFILE');
  }

  installAt(fd: number, file: OpenFile): void {
    if (fd < 0 || fd >= FdTable.MAX_FDS) {
      void Promise.resolve(file.release()).catch(() => undefined);
      throw new KernelError('EBADF');
    }
    const previous = this.fds.get(fd);
    if (!previous) this.checkGrowth(fd, file);
    this.fds.set(fd, file);
    this.cloexec.delete(fd);
    if (previous && previous.file !== file.file) this.removed(fd);
    void Promise.resolve(previous?.release()).catch(lost);
  }

  async replaceAt(fd: number, file: OpenFile): Promise<unknown> {
    if (fd < 0 || fd >= FdTable.MAX_FDS) {
      void Promise.resolve(file.release()).catch(() => undefined);
      throw new KernelError('EBADF');
    }
    const previous = this.fds.get(fd);
    if (!previous) this.checkGrowth(fd, file);
    this.fds.set(fd, file);
    this.cloexec.delete(fd);
    if (previous && previous.file !== file.file) this.removed(fd);
    return Promise.resolve(previous?.release()).catch((err: unknown) => err);
  }

  async reopen(
    fd: number,
    flags: number,
    open: ReopenFile,
    ifAvailable = false
  ): Promise<number | null> {
    const source = this.get(fd).retain();
    try {
      const fresh = await open(source);
      if (!fresh) return ifAvailable ? null : this.lowest(source.retain());
      const at = this.lowest(fresh);
      this.setStatusFlags(at, flags & STATUS_FLAGS);
      return at;
    } finally {
      await source.release();
    }
  }

  dup(fd: number, min = 0): number {
    return this.install(this.get(fd).retain(), min);
  }

  beneath(fd: number, errno: KernelErrno): void {
    if (fd >= (this.limit?.() ?? Infinity)) throw new KernelError(errno);
  }

  dup2(oldFd: number, newFd: number): number {
    const file = this.get(oldFd);
    if (oldFd !== newFd) this.installAt(newFd, file.retain());
    return newFd;
  }

  async dup2Clipboard(oldFd: number, newFd: number): Promise<unknown> {
    const file = this.get(oldFd);
    return oldFd === newFd ? undefined : this.replaceAt(newFd, file.retain());
  }

  take(fd: number, fileId?: number): OpenFile {
    const file = this.get(fd, fileId);
    this.removed(fd);
    this.fds.delete(fd);
    this.cloexec.delete(fd);
    return file;
  }

  close(fd: number, fileId?: number): void | Promise<void> {
    return this.take(fd, fileId).release();
  }

  copyFiles(): FdTable {
    const child = new FdTable();
    child.floor = this.floor;
    for (const [fd, file] of this.fds) child.fds.set(fd, file.retain());
    for (const fd of this.cloexec) child.cloexec.add(fd);
    return child;
  }

  fork(): FdTable {
    const child = this.copyFiles();
    child.handles = this.handles?.fork();
    return child;
  }

  async storeOthers(kept: ReadonlySet<number>): Promise<void> {
    const files = new Set<KernelFile>();
    for (const [fd, { file }] of this.fds) if (!kept.has(fd)) files.add(file);
    for (const [fd, { file }] of this.fds) if (kept.has(fd)) files.delete(file);
    await Promise.all([...files].map((file) => (file.sync ?? file.flush)?.call(file)));
  }

  async closeAll(unheard: (err: unknown) => void = lost): Promise<void> {
    const files = [...this.fds.values()];
    if (this.watching) for (const fd of this.watching.keys()) this.removed(fd);
    this.fds.clear();
    this.cloexec.clear();
    this.handles?.clear();
    const closing = files.map((file) => Promise.resolve().then(() => file.release()));
    await Promise.all(closing.map((closed) => closed.catch(unheard)));
  }
}
