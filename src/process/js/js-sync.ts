import { physicalPath } from '../../fs/physical-path.ts';
import type { JsLane } from '../../kernel/protocol.ts';
import { SIG } from '../../kernel/signals.ts';
import {
  parseSyncFsStat,
  SYNC_FS_READ_ONLY,
  SYNC_FS_REQUEST_TIMEOUT_MS,
  type SyncFsBridgeStat,
  type SyncFsResult,
} from '../../realm/sync-fs-wire.ts';
import { createSyncSabTransport, type SyncSabTransport } from '../../realm/sync-sab-bridge.ts';
import type { SyncSabRequestBody } from '../../realm/sync-sab-wire.ts';
import type { JsChild, JsSpawnOptions } from './js-children.ts';
import {
  devChangeSync,
  devExists,
  devOpen,
  devReaddir,
  devReadlink,
  devResolveTarget,
  devStat,
  devSync,
  inDev,
  ioctlRequest,
  readWholeSync,
  streamSyncFile,
} from './js-dev.ts';
import { nodeOpen, type PipeSyncIo, pipeSyncFile, waitingSync } from './js-fifo.ts';
import {
  absent,
  brokenPipe,
  CHUNK,
  checkOpen,
  type FdInfo,
  fileWrite,
  index,
  intoTarget,
  isExclusive,
  type JsOpenOptions,
  type JsStatFs,
  type JsWriteOptions,
  joined,
  MAX_IO,
  MAX_PREAD,
  readDevice,
  statFsOf,
  writeDevice,
  written,
} from './js-io.ts';
import {
  callError,
  devOf,
  idsOf,
  JsCallError,
  type JsKernel,
  type JsResource,
  type JsRlimit,
  modeOf,
  timesOf,
} from './js-kernel.ts';
import type { JsSyncNet } from './js-net.ts';
import { procFsSync, procOpenSync } from './js-proc.ts';
import {
  decodeReceived,
  type JsReceived,
  type JsRecvmsgOptions,
  type JsSendmsgOptions,
  recvmsgRequest,
  sendmsgRequest,
} from './js-rights.ts';
import type { JsRunOptions, JsRunResult } from './js-run.ts';
import type { JsSyncTty } from './js-tty.ts';
import type { JsWasi, JsWasiOptions } from './js-wasi.ts';
import type { JsWatcher, JsWatchListener, JsWatchOptions } from './js-watch.ts';

export type SyncCall = (req: SyncSabRequestBody, sink?: Uint8Array) => SyncFsResult;

export interface JsSyncFile {
  readonly fd: number;
  readonly path: string;
  size(): number;
  read(position: number, length: number): Uint8Array;
  readInto(position: number, into: Uint8Array, offset?: number, length?: number): number;
  write(position: number, data: Uint8Array): number;
  truncate(size: number): void;
  sync(): void;
  close(): void;
}

export interface JsCred {
  ruid: number;
  euid: number;
  suid: number;
  rgid: number;
  egid: number;
  sgid: number;
  groups: number[];
}

export type JsStackFormatterFn = (
  error: unknown,
  callSites: readonly object[],
  own?: (error: unknown, callSites: object[]) => unknown
) => unknown;

export interface JsSyncContext {
  readonly kernel: { readonly version: string };
  tty: JsSyncTty;
  run(options: JsRunOptions): JsRunResult;
  spawn(options: JsSpawnOptions): JsChild;
  exit(status?: number): never;
  kill(pid: number, signal?: number | `SIG${string}`): void;
  cred(): JsCred;
  prctl(option: number, arg?: number): number;
  prlimit(pid: number, resource: JsResource, limits?: JsRlimit): JsRlimit;
  umask(mask?: number): number;
  setcred(change: Partial<JsCred>): JsCred;
  runScript(
    source: string,
    options?: { filename?: string }
  ): { value: unknown; completion: boolean } | undefined;
  promiseState(
    promise: unknown
  ): { state: 'pending' | 'fulfilled' | 'rejected'; value: unknown } | undefined;
  setStackFormatter?(
    fn: JsStackFormatterFn | null,
    options?: { own?: boolean }
  ): JsStackFormatterFn | null;
  errorSource?(
    error: unknown
  ): { sourceLine: string; lineNumber: number; startColumn: number } | undefined;
  read(fd: number, max?: number): Uint8Array;
  write(fd: number, data: Uint8Array | string, options?: JsWriteOptions): number;
  close(fd: number): void;
  socketpair(): [number, number];
  sendmsg(fd: number, data: Uint8Array | string, options?: JsSendmsgOptions): number;
  recvmsg(fd: number, max?: number, options?: JsRecvmsgOptions): JsReceived;
  pipe(): [number, number];
  open(path: string, options?: JsOpenOptions): JsSyncFile;
  wasi: { create(options?: JsWasiOptions): JsWasi };
  net: JsSyncNet;
  fs: {
    stat(path: string): SyncFsBridgeStat;
    lstat(path: string): SyncFsBridgeStat;
    exists(path: string): boolean;
    readdir(path: string): string[];
    mkdir(path: string, options?: { recursive?: boolean; mode?: number }): void;
    rm(path: string): void;
    unlink(path: string): void;
    rename(from: string, to: string): void;
    chmod(path: string, mode: number): void;
    chown(path: string, uid: number, gid: number): void;
    utimes(path: string, atimeMs: number, mtimeMs: number): void;
    link(from: string, to: string): void;
    symlink(target: string, path: string): void;
    readlink(path: string): string;
    statfs(path: string): JsStatFs;
    readFile(path: string): Uint8Array;
    writeFile(path: string, data: Uint8Array | string, options?: { mode?: number }): void;
    watch(
      path: string,
      options: JsWatchOptions | JsWatchListener,
      listener?: JsWatchListener
    ): JsWatcher;
  };
}

export interface SyncShared {
  pid: number;
  resolve(path: string): string;
  random(bytes: Uint8Array): void;
  infos: Map<number, FdInfo>;
  handles: Map<number, () => void>;
  closing?(fd: number): void;
  clean?: () => boolean;
}

const encoder = new TextEncoder();

const typed = Object.getPrototypeOf(Uint8Array.prototype) as object;
const getter = (name: string) =>
  Object.getOwnPropertyDescriptor(typed, name)?.get as (this: Uint8Array) => unknown;
const bufferOf = getter('buffer') as (this: Uint8Array) => ArrayBufferLike;
const offsetOf = getter('byteOffset') as (this: Uint8Array) => number;
const setInto = Uint8Array.prototype.set;

function viewOf(into: Uint8Array, at: number, length: number): Uint8Array {
  return new Uint8Array(bufferOf.call(into), offsetOf.call(into) + at, length);
}

export const noLane: SyncCall = () => ({ ok: false, errno: 'ENOSYS', message: 'no sync lane' });

const READ_ONLY: ReadonlySet<string> = new Set([...SYNC_FS_READ_ONLY, 'fd-path-flush']);

export function laneOf(
  lane: JsLane | undefined,
  silence = SYNC_FS_REQUEST_TIMEOUT_MS,
  open: (sab: SharedArrayBuffer, port: JsLane['port']) => SyncSabTransport = createSyncSabTransport
): SyncCall {
  if (!lane) return noLane;
  const transport = open(lane.sab, lane.port);
  return (req, sink) => {
    if (!READ_ONLY.has(req.op))
      return transport.call(req, Number.POSITIVE_INFINITY, req.op, undefined, sink);
    try {
      return transport.call(req, silence, req.op, undefined, sink);
    } catch (err) {
      const errno = (err as { code?: unknown } | null)?.code;
      return {
        ok: false,
        errno: typeof errno === 'string' ? errno : 'EIO',
        message: err instanceof Error ? err.message : String(err),
      };
    }
  };
}

export class JsSyncKernel {
  private readonly lane: SyncCall;
  private readonly kernel: Pick<JsKernel, 'deliver'>;
  private readonly unwind: () => void;

  constructor(lane: SyncCall, kernel: Pick<JsKernel, 'deliver'>, unwind: () => void = () => {}) {
    this.lane = lane;
    this.kernel = kernel;
    this.unwind = unwind;
  }

  raw(req: SyncSabRequestBody, sink?: Uint8Array): SyncFsResult {
    this.unwind();
    const result = this.lane(req, sink);
    this.kernel.deliver();
    this.unwind();
    return result;
  }

  call(req: SyncSabRequestBody): SyncFsResult {
    const result = this.raw(req);
    if (!result.ok) throw callError(result, req.op);
    return result;
  }

  json(req: SyncSabRequestBody): unknown {
    const result = this.call(req);
    return result.ok && result.kind === 'json' ? result.json : undefined;
  }

  bytes(req: SyncSabRequestBody): Uint8Array {
    const result = this.call(req);
    return result.ok && result.kind === 'bytes' ? result.bytes : new Uint8Array(0);
  }

  bytesInto(req: SyncSabRequestBody, sink: Uint8Array): number {
    const result = this.raw(req, sink);
    if (!result.ok) throw callError(result, req.op);
    if (result.kind !== 'bytes') return 0;
    const { bytes } = result;
    if (
      bufferOf.call(bytes) !== bufferOf.call(sink) ||
      offsetOf.call(bytes) !== offsetOf.call(sink)
    )
      setInto.call(sink, bytes);
    return bytes.length;
  }

  blocking(req: SyncSabRequestBody): SyncFsResult {
    for (;;) {
      const result = this.raw(req);
      if (result.ok) return result;
      if (result.errno !== 'EINTR') throw callError(result, req.op);
    }
  }
}

export function syncOps(
  kernel: JsSyncKernel,
  shared: SyncShared
): Omit<
  JsSyncContext,
  | 'run'
  | 'spawn'
  | 'exit'
  | 'kill'
  | 'cred'
  | 'setcred'
  | 'prctl'
  | 'prlimit'
  | 'kernel'
  | 'umask'
  | 'fs'
  | 'tty'
  | 'wasi'
  | 'net'
  | 'runScript'
  | 'promiseState'
  | 'setStackFormatter'
  | 'errorSource'
> & { fs: Omit<JsSyncContext['fs'], 'watch'> } {
  const { infos, handles, resolve } = shared;
  const clean = () => shared.clean?.() === true;

  const tryDevSync = (abs: string): string | undefined => {
    try {
      const resolved = physicalPath(
        {
          lstat(p) {
            return parseSyncFsStat(kernel.json({ op: 'lstat', path: p })) ?? {};
          },
          readlink(p) {
            return String(kernel.json({ op: 'readlink', path: p }));
          },
        },
        abs
      );
      return resolved !== abs && inDev(resolved) ? resolved : undefined;
    } catch {
      return undefined;
    }
  };

  const info = (fd: number): FdInfo => {
    const known = infos.get(fd);
    if (known) return known;
    const got = kernel.json({ op: 'fd-info', fd }) as FdInfo;
    infos.set(fd, got);
    return got;
  };

  const read = (fd: number, max = CHUNK): Uint8Array => {
    index(max, 'read');
    const emulated = readDevice(info(fd), max, shared.random);
    if (emulated) return emulated;
    const r = kernel.blocking({ op: 'fd-read', fd, max: Math.min(max, MAX_IO) });
    return r.ok && r.kind === 'bytes' ? r.bytes : new Uint8Array(0);
  };

  const write = (fd: number, data: Uint8Array | string, options?: JsWriteOptions): number => {
    const bytes = typeof data === 'string' ? encoder.encode(data) : data;
    const i = info(fd);
    if (writeDevice(i)) return bytes.length;
    const nonblock = options?.nonblock === true;
    let at = 0;
    while (at < bytes.length) {
      const body = bytes.subarray(at, at + MAX_IO);
      try {
        const req = { op: 'fd-write' as const, fd, body, ...(nonblock ? { nonblock } : {}) };
        at += written(kernel.blocking(req), body.length);
      } catch (err) {
        if (brokenPipe(err, i)) kernel.call({ op: 'proc-kill', pid: shared.pid, sig: SIG.PIPE });
        throw err;
      }
      if (nonblock) break;
    }
    return at;
  };

  const statOf = (op: 'stat' | 'lstat', path: string): SyncFsBridgeStat => {
    const abs = resolve(path);
    if (inDev(abs)) return devSync(kernel, devStat(abs, op === 'stat'));
    try {
      if (!clean()) kernel.call({ op: 'fd-path-flush', path: abs });
      const s = parseSyncFsStat(kernel.json({ op, path: abs, devs: true, trees: true }));
      if (!s) throw new JsCallError('EIO', op);
      return s;
    } catch (err) {
      if (!(err instanceof JsCallError) || err.code !== 'ENOENT') throw err;
      const devPath = err.dev;
      if (!devPath) throw err;
      return devSync(kernel, devStat(devPath, op === 'stat'));
    }
  };

  const openDev = (abs: string, options: JsOpenOptions): JsSyncFile => {
    const { fd, file, ...access } = devSync(waitingSync(kernel), devOpen(abs, options));
    const forget = () => {
      infos.delete(fd);
      handles.delete(fd);
    };
    if (file) infos.set(fd, { kind: 'file' });
    const close = (n: number) => {
      forget();
      kernel.call({ op: 'fd-close', fd: n });
    };
    const handle = file
      ? syncFile(kernel, fd, abs, options.append === true, forget)
      : streamSyncFile(
          fd,
          abs,
          {
            read: (n, max) => read(n, max),
            write,
            close,
            ioctl: (n, request, arg) => kernel.json(ioctlRequest(n, request, arg)),
          },
          access
        );
    handles.set(fd, handle.invalidate);
    return handle.file;
  };

  const pipeIo = (nonblock: boolean): PipeSyncIo => ({
    read: (fd, max) =>
      nonblock
        ? kernel.bytes({ op: 'fd-read', fd, max: Math.min(max, MAX_IO), nonblock })
        : read(fd, max),
    write: (fd, data) => write(fd, data, { nonblock }),
    close(fd) {
      infos.delete(fd);
      handles.delete(fd);
      kernel.call({ op: 'fd-close', fd });
    },
  });

  const open = (path: string, options: JsOpenOptions = {}): JsSyncFile => {
    const abs = resolve(path);
    if (inDev(abs)) return openDev(abs, options);
    try {
      let existing: SyncFsBridgeStat | undefined;
      try {
        existing = statOf(isExclusive(options) ? 'lstat' : 'stat', abs);
      } catch (err) {
        existing = absent(err);
      }
      checkOpen(abs, options, existing);
      const { fd, pipe } = devSync(waitingSync(kernel), nodeOpen(abs, options, existing));
      if (pipe) {
        infos.set(fd, { kind: 'stream' });
        const { file, invalidate } = pipeSyncFile(fd, abs, pipeIo(options.nonblock === true));
        handles.set(fd, invalidate);
        return file;
      }
      try {
        kernel.call({ op: 'fd-vfs-stat', fd });
      } catch (err) {
        kernel.raw({ op: 'fd-close', fd });
        throw err;
      }
      infos.set(fd, { kind: 'file' });
      const handle = syncFile(kernel, fd, abs, options.append === true, () => {
        infos.delete(fd);
        handles.delete(fd);
      });
      handles.set(fd, handle.invalidate);
      return handle.file;
    } catch (err) {
      if (!(err instanceof JsCallError) || err.code !== 'ENOENT') throw err;
      const devPath = tryDevSync(abs);
      if (!devPath) throw err;
      return openDev(devPath, options);
    }
  };

  return {
    read,
    write,
    close(fd) {
      handles.get(fd)?.();
      handles.delete(fd);
      infos.delete(fd);
      shared.closing?.(fd);
      kernel.call({ op: 'fd-close', fd });
    },
    socketpair: () =>
      kernel.json({ op: 'sock-pair', domain: 'unix', type: 'stream' }) as [number, number],
    sendmsg: (fd, data, options) => kernel.json(sendmsgRequest(fd, data, options)) as number,
    recvmsg(fd, max, options) {
      const got = decodeReceived(kernel.bytes(recvmsgRequest(fd, max, options)));
      for (const n of got.fds) infos.delete(n);
      return got;
    },
    pipe: () => kernel.json({ op: 'fd-pipe' }) as [number, number],
    open: procOpenSync(open, kernel, { resolve, pid: shared.pid }),
    fs: procFsSync(syncPathOps(kernel, resolve, statOf, open, clean), kernel, {
      resolve,
      pid: shared.pid,
    }),
  };
}

function syncFile(
  kernel: JsSyncKernel,
  fd: number,
  path: string,
  append: boolean,
  forget: () => void
): { file: JsSyncFile; invalidate: () => void } {
  let open = true;
  const live = (): void => {
    if (!open) throw new JsCallError('EBADF', path);
  };
  const pread = (
    position: number,
    length: number,
    target?: { into: Uint8Array; at: number }
  ): Uint8Array | number => {
    index(position, 'read');
    index(length, 'read');
    const parts: Uint8Array[] = [];
    let got = 0;
    do {
      live();
      const max = Math.min(length - got, MAX_PREAD);
      if (max <= 0) break;
      const req = { op: 'fd-pread' as const, fd, offset: position + got, max };
      if (target) {
        const at = target.at + got;
        const n = kernel.bytesInto(req, viewOf(target.into, at, max));
        if (n === 0) break;
        got += n;
        continue;
      }
      const chunk = kernel.bytes(req);
      if (chunk.length === 0) break;
      parts.push(chunk);
      got += chunk.length;
    } while (got < length);
    return target ? got : joined(parts, got);
  };
  const file: JsSyncFile = {
    fd,
    path,
    size() {
      live();
      return (kernel.json({ op: 'fd-vfs-stat', fd }) as { size: number }).size;
    },
    readInto(position: number, into: Uint8Array, offset = 0, length = into.length - offset) {
      return pread(position, length, intoTarget(into, offset, length)) as number;
    },
    read(position: number, length: number) {
      return pread(position, length) as Uint8Array;
    },
    write(position, data) {
      index(position, 'write');
      let at = 0;
      do {
        live();
        if (at >= data.length) break;
        const body = data.subarray(at, at + MAX_IO);
        const n = kernel.json(fileWrite(fd, append, position + at, body)) as number;
        if (!(n > 0)) throw new JsCallError('EIO', 'write');
        at += n;
      } while (at < data.length);
      return at;
    },
    truncate(size) {
      live();
      index(size, 'truncate');
      kernel.call({ op: 'fd-resize', fd, size });
    },
    sync() {
      live();
      kernel.call({ op: 'fd-flush', fd });
    },
    close() {
      live();
      open = false;
      forget();
      kernel.call({ op: 'fd-close', fd });
    },
  };
  return {
    file,
    invalidate: () => {
      open = false;
    },
  };
}

function syncPathOps(
  kernel: JsSyncKernel,
  resolve: (path: string) => string,
  statOf: (op: 'stat' | 'lstat', path: string) => SyncFsBridgeStat,
  open: (path: string, options?: JsOpenOptions) => JsSyncFile,
  clean: () => boolean
): Omit<JsSyncContext['fs'], 'watch'> {
  return {
    stat: (path) => statOf('stat', path),
    lstat: (path) => statOf('lstat', path),
    exists(path) {
      const abs = resolve(path);
      if (inDev(abs)) return devSync(kernel, devExists(abs));
      const found = kernel.json({ op: 'exists', path: abs, devs: true });
      if (found === true) return true;
      const devPath = devOf(found);
      return devPath ? devSync(kernel, devExists(devPath)) : false;
    },
    readdir(path) {
      const abs = resolve(path);
      if (inDev(abs)) return devSync(kernel, devReaddir(abs));
      return kernel.json({ op: 'readdir', path: abs, trees: true }) as string[];
    },
    mkdir: (path, options) =>
      void kernel.call({
        op: 'mkdir',
        path: resolve(path),
        ...(options?.recursive === false ? { exclusive: true } : {}),
        mode: options?.mode === undefined ? 0o777 : modeOf(options.mode),
        trees: true,
      }),
    rm: (path) => void kernel.call({ op: 'rm', path: resolve(path), trees: true }),
    unlink: (path) => void kernel.call({ op: 'unlink', path: resolve(path), trees: true }),
    rename: (from, to) =>
      void kernel.call({ op: 'rename', path: resolve(from), arg2: resolve(to), trees: true }),
    chmod(path, mode) {
      const abs = resolve(path);
      const bits = modeOf(mode);
      devChangeSync(kernel, abs, { mode: bits }, () =>
        kernel.call({ op: 'chmod', path: abs, mode: bits, devs: true, trees: true })
      );
    },
    chown(path, uid, gid) {
      const abs = resolve(path);
      const ids = idsOf(uid, gid);
      devChangeSync(kernel, abs, ids, () =>
        kernel.call({ op: 'chown', path: abs, ...ids, devs: true, trees: true })
      );
    },
    utimes(path, atimeMs, mtimeMs) {
      const abs = resolve(path);
      const times = timesOf(atimeMs, mtimeMs);
      devChangeSync(kernel, abs, times, () =>
        kernel.call({ op: 'utimes', path: abs, ...times, devs: true, trees: true })
      );
    },
    link: (from, to) =>
      void kernel.call({ op: 'link', path: resolve(from), arg2: resolve(to), trees: true }),
    symlink: (target, path) =>
      void kernel.call({ op: 'symlink', path: resolve(path), arg2: target, trees: true }),
    readlink(path) {
      const abs = resolve(path);
      if (inDev(abs)) return devSync(kernel, devReadlink(abs));
      return String(kernel.json({ op: 'readlink', path: abs, trees: true }));
    },
    statfs(path) {
      let abs = resolve(path);
      if (inDev(abs)) {
        try {
          const target = devSync(kernel, devResolveTarget(abs)) as string | undefined;
          if (target?.startsWith('/')) abs = target;
        } catch {}
      }
      statOf('stat', abs);
      return statFsOf(kernel.json({ op: 'statfs', path: abs }));
    },
    readFile(path) {
      const abs = resolve(path);
      if (inDev(abs)) return readWholeSync(open(abs));
      try {
        if (!clean()) kernel.call({ op: 'fd-path-flush', path: abs });
        return kernel.bytes({ op: 'read', path: abs, devs: true, trees: true });
      } catch (err) {
        if (!(err instanceof JsCallError)) throw err;
        const other = err.code === 'ENXIO' ? abs : err.code === 'ENOENT' && err.dev;
        if (!other) throw err;
        return readWholeSync(open(other));
      }
    },
    writeFile(path, data, options) {
      const mode = options?.mode;
      const file = open(path, {
        write: true,
        create: true,
        truncate: true,
        ...(mode !== undefined ? { mode } : {}),
      });
      try {
        file.write(0, typeof data === 'string' ? encoder.encode(data) : data);
      } finally {
        file.close();
      }
    },
  };
}
