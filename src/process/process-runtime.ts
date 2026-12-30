import { detachedLinks } from '../fs/detached-inode.ts';
import { encodeName } from '../fs/name-bytes.ts';
import type { Cred } from '../kernel/cred.ts';
import type { DeviceNodeInfo } from '../kernel/devices.ts';
import type { DeviceMeta, HeldMeta, PollState } from '../kernel/fd-table.ts';
import { type CwdAnswer, HeldCwd, type HeldCwdReply } from '../kernel/held-cwd.ts';
import { initHostname } from '../kernel/net/loopback-names.ts';
import type { BinfmtLine, MountLine, ProcessListing, ProcOwner } from '../kernel/proc-info.ts';
import {
  type ForkState,
  type InheritedFd,
  WASM_PROCESS_READY,
  type WasmProcessInitMsg,
} from '../kernel/protocol.ts';
import type { Rlimit } from '../kernel/rlimits.ts';
import { SIG } from '../kernel/signals.ts';
import type { Termios } from '../kernel/tty.ts';
import { holdingCwd } from '../realm/emscripten-held-cwd.ts';
import { enterStartupCwd } from '../realm/emscripten-startup-cwd.ts';
import { mountVfsIntoEmscripten } from '../realm/emscripten-vfs-hook.ts';
import { directoryAliases } from '../realm/live-directory.ts';
import { type LiveFsNode, liveNodePath } from '../realm/live-vfs-fs.ts';
import { SYNC_FS_OPS, type SyncFsResult } from '../realm/sync-fs-wire.ts';
import {
  createSyncFsSabBridge,
  createSyncSabTransport,
  directoryBookkeeping,
  lookedOutside,
  type SabPostLike,
  type SyncSabTransport,
} from '../realm/sync-sab-bridge.ts';
import {
  loadNofile,
  publishMemory,
  SAB_HEADER_I32,
  SAB_I_KILLED,
  SAB_I_SIGNALS,
  SAB_I_STOP,
  SAB_I_TIMERS,
  type SyncSabRequestBody,
} from '../realm/sync-sab-wire.ts';
import { identifyPathImports } from './emscripten/import-names.ts';
import { type GlueNames, glueNames } from './glue-names.ts';
import {
  KernelStreams,
  type ProcessFs,
  type ProcessPipeFs,
  type ProcessStream,
  type ProcessSys,
  SyscallError,
  type TtyOwner,
} from './kernel-streams.ts';
import { ProcRootWalk } from './proc-root-walk.ts';
import { createProcessKernel, inheritedSignals, type ProcessKernel } from './process-children.ts';
import {
  devCreations,
  type FdImports,
  followCwd,
  type GlueSyscalls,
  goneCwdGetcwd,
  type KernelImports,
  kernelAccess,
  kernelAllocate,
  kernelLink,
  kernelPrlimit,
  kernelTruncate,
  kernelUmask,
  kernelUname,
  limitStreams,
  linuxDevices,
  type Memalign,
  noFollowUtimes,
  O_PATH,
  pathOpensLinks,
  positionalIo,
  rawSocketPaths,
  refuseInvalidNames,
  type Stack,
  syncFsync,
  trackCloseOnExec,
  useDevFd,
  useDevRemoval,
  useFifoOpens,
  useFileMmap,
  useMounts,
  useZeroDevices,
  wasmMemory,
  wrapCloexecSyscalls,
  wrapImport,
} from './process-fds.ts';
import {
  describeForFork,
  describeInherited,
  inheritDirectory,
  placeKernelStream,
  restoreForkedStreams,
  vfsPromoter,
} from './process-fork.ts';
import { createHttpKernel } from './process-http.ts';
import { closeDropsLocks, kernelFlock, type LockHeld, type LockKernel } from './process-locks.ts';
import type { PtyKernel } from './process-pty.ts';
import { SignalGate } from './process-signals.ts';
import { createSocketKernel } from './process-sockets.ts';
import { type ProcFs, useProcfs } from './procfs.ts';
import { credAbi, type Owner, ownByCaller } from './realm-user.ts';
import { type SysFs, useSysfs } from './sysfs.ts';
import { wasiErrno } from './wasi-errno.ts';

function ownBytes(bytes: Uint8Array): Uint8Array {
  if (bytes.constructor === Uint8Array) return bytes;
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength).slice();
}

function ownedBuffer(body: Uint8Array, given: Uint8Array): Transferable[] | undefined {
  return body === given ? undefined : [body.buffer as ArrayBuffer];
}

export {
  type ProcessFs,
  type ProcessStream,
  type ProcessSys,
  SyscallError,
} from './kernel-streams.ts';

const FS_OPS: ReadonlySet<string> = new Set(SYNC_FS_OPS);

const json = (r: SyncFsResult): unknown => (r.ok && r.kind === 'json' ? r.json : undefined);

interface FileName {
  path: string;
  orphan?: true;
}

function deviceSys(
  call: (req: SyncSabRequestBody, label: string) => SyncFsResult
): Pick<ProcessSys, 'devNodes' | 'openDev' | 'devIoctl' | 'devMeta' | 'fifoStat'> {
  return {
    fifoStat(fd) {
      return (
        json(call({ op: 'fd-info', fd }, `fd-info ${fd}`)) as import('../kernel/process.ts').FdInfo
      ).fifoStat;
    },
    devNodes() {
      return json(call({ op: 'fd-dev-nodes' }, 'fd-dev-nodes')) as DeviceNodeInfo[];
    },
    openDev(path, flags) {
      return json(call({ op: 'fd-open-dev', path, flags }, `fd-open-dev ${path}`)) as number;
    },
    devIoctl(fd, request, arg) {
      const req = {
        op: 'fd-dev-ioctl' as const,
        fd,
        request,
        ...(arg !== undefined ? { arg } : {}),
      };
      return json(call(req, `fd-dev-ioctl ${fd}`));
    },
    devMeta(path, change) {
      call({ op: 'fd-dev-meta', path, ...change }, `fd-dev-meta ${path}`);
    },
  };
}

interface FdAccess {
  access?: 'read' | 'write';
  pathOnly?: true;
}

function heldAttrs(value: unknown): object | undefined {
  const r = value as
    | {
        stat?: object;
        times?: { atimeMs: number; mtimeMs: number; ctimeMs: number };
        size: number;
        orphan?: true;
        shown?: unknown;
      }
    | undefined;
  if (!r?.times) return r?.stat;
  return { ...r.stat, ...r.times, size: r.size, ...(r.orphan && detachedLinks(r)) };
}

function statusSys(
  call: (req: SyncSabRequestBody, label: string) => SyncFsResult
): Pick<ProcessSys, 'statusFlags' | 'setStatusFlags'> {
  return {
    statusFlags: (fd) =>
      (json(call({ op: 'fd-info', fd }, 'fd-info')) as { flags?: number }).flags ?? 0,
    setStatusFlags: (fd, flags) => void call({ op: 'fd-setfl', fd, flags }, 'fd-setfl'),
  };
}

export function kernelSys(transport: SyncSabTransport): ProcessSys & PtyKernel & LockKernel {
  const call = (
    req: SyncSabRequestBody,
    label: string,
    transfer?: Transferable[]
  ): SyncFsResult => {
    const r = transport.call(req, Number.POSITIVE_INFINITY, label, transfer);
    if (!r.ok) throw new SyscallError(r.errno);
    return r;
  };
  return {
    ...deviceSys(call),
    read(fd, max, opts) {
      const flags = {
        ...(opts?.nonblock ? { nonblock: true } : {}),
        ...(opts?.peek ? { peek: true } : {}),
      };
      const r = call({ op: 'fd-read', fd, max, ...flags }, `fd-read ${fd}`);
      return r.ok && r.kind === 'bytes' ? r.bytes : new Uint8Array(0);
    },
    write(fd, bytes, opts) {
      const body = ownBytes(bytes);
      const req = {
        op: 'fd-write' as const,
        fd,
        body,
        ...(opts?.nonblock ? { nonblock: true } : {}),
      };
      const n = json(call(req, `fd-write ${fd}`, ownedBuffer(body, bytes)));
      return typeof n === 'number' ? n : bytes.length;
    },
    close(fd, quiet) {
      call({ op: 'fd-close', fd, ...(quiet && { quiet }) }, `fd-close ${fd}`);
    },
    pipe() {
      return json(call({ op: 'fd-pipe' }, 'fd-pipe')) as [number, number];
    },
    poll(fd) {
      return json(call({ op: 'fd-poll', fd }, `fd-poll ${fd}`)) as PollState;
    },
    promoteDetached(req) {
      return json(call(req, 'fd-detached-group')) as number[];
    },
    openVfs(path, flags, position, opts) {
      return json(
        call(
          {
            op: 'fd-open-vfs',
            path,
            flags,
            position,
            ...opts,
          },
          `fd-open-vfs ${path}`
        )
      ) as number;
    },
    reopen(fd, flags, fresh) {
      const req = { op: 'fd-reopen' as const, fd, flags, ifAvailable: true };
      return json(call({ ...req, ...(fresh && { fresh }) }, 'fd-reopen')) as number | null;
    },
    seek(fd, offset, whence) {
      return json(call({ op: 'fd-seek', fd, offset, whence }, `fd-seek ${fd}`)) as number;
    },
    flush(fd) {
      call({ op: 'fd-flush', fd }, `fd-flush ${fd}`);
    },
    pread(fd, max, at) {
      const r = call({ op: 'fd-pread', fd, max, offset: at }, `fd-pread ${fd}`);
      return r.ok && r.kind === 'bytes' ? r.bytes : new Uint8Array(0);
    },
    pwrite(fd, bytes, at) {
      const body = ownBytes(bytes);
      return json(
        call({ op: 'fd-pwrite', fd, offset: at, body }, `fd-pwrite ${fd}`, ownedBuffer(body, bytes))
      ) as number;
    },
    isatty(fd) {
      return (
        (json(call({ op: 'fd-info', fd }, `fd-info ${fd}`)) as { tty?: boolean })?.tty === true
      );
    },
    ttyName(fd) {
      return (json(call({ op: 'fd-info', fd }, `fd-info ${fd}`)) as { name?: string })?.name;
    },
    kind(fd) {
      return (json(call({ op: 'fd-info', fd }, `fd-info ${fd}`)) as { kind?: string })?.kind;
    },
    heldMeta(fd) {
      return (json(call({ op: 'fd-info', fd }, `fd-info ${fd}`)) as { meta?: HeldMeta }).meta;
    },
    ...statusSys(call),
    access(fd) {
      const info = json(call({ op: 'fd-info', fd }, `fd-info ${fd}`)) as FdAccess;
      return info.pathOnly ? 'path' : info.access;
    },
    fileName: (fd) => json(call({ op: 'fd-vfs-stat', fd }, 'reopen file')) as FileName,
    size(fd) {
      return (json(call({ op: 'fd-vfs-stat', fd }, `fd-vfs-stat ${fd}`)) as { size: number }).size;
    },
    fdStat(fd) {
      return heldAttrs(json(call({ op: 'fd-vfs-stat', fd, full: true }, `fd-vfs-stat ${fd}`)));
    },
    fdResize(fd, size, grow) {
      const req = { op: 'fd-resize' as const, fd, size, posix: true as const };
      call(grow ? { ...req, grow } : req, `fd-resize ${fd}`);
    },
    fdTruncate(fd, size) {
      call({ op: 'fd-truncate', fd, size }, `fd-truncate ${fd}`);
    },
    fdChmod(fd, mode, viaAlias, made) {
      const how = { ...(viaAlias && { viaAlias: true as const }), ...(made && { made }) };
      call({ op: 'fd-chmod', fd, mode, ...how }, `fd-chmod ${fd}`);
    },
    fdChown(fd, uid, gid) {
      const ids = { ...(uid !== undefined ? { uid } : {}), ...(gid !== undefined ? { gid } : {}) };
      call({ op: 'fd-chown', fd, ...ids }, `fd-chown ${fd}`);
    },
    fdUtimes(fd, atimeMs, mtimeMs, now) {
      call({ op: 'fd-utimes', fd, atimeMs, mtimeMs, now }, `fd-utimes ${fd}`);
    },
    ttyNames() {
      return json(call({ op: 'fd-tty-names' }, 'fd-tty-names')) as string[];
    },
    ttyOwner(name) {
      return json(call({ op: 'fd-tty-owner', name }, `fd-tty-owner ${name}`)) as TtyOwner | null;
    },
    openTty(name, flags = 2) {
      return json(call({ op: 'fd-open-tty', name, flags }, `fd-open-tty ${name ?? ''}`)) as number;
    },
    tcgets(fd) {
      return json(call({ op: 'tty-get', fd }, `tty-get ${fd}`)) as Termios;
    },
    tcsets(fd, termios, flush, drain) {
      const how = { ...(flush ? { flush } : {}), ...(drain ? { drain } : {}) };
      call({ op: 'tty-set', fd, termios, ...how }, `tty-set ${fd}`);
    },
    winsize(fd) {
      return json(call({ op: 'tty-winsz', fd }, `tty-winsz ${fd}`)) as [number, number];
    },
    openPty(flags = 2) {
      return json(call({ op: 'pty-open', flags }, 'pty-open')) as number;
    },
    openPts(n, noctty, flags = 2) {
      return json(
        call({ op: 'pty-slave-open', n, noctty, flags }, `pty-slave-open ${n}`)
      ) as number;
    },
    openSealed(flags) {
      return json(call({ op: 'fd-open-sealed', flags }, 'fd-open-sealed')) as number;
    },
    openClipboard(flags) {
      return json(call({ op: 'fd-open-clipboard', flags }, 'fd-open-clipboard')) as number;
    },
    clipboardAbort(fd) {
      call({ op: 'fd-clipboard-abort', fd }, 'fd-clipboard-abort');
    },
    openEmbedder(flags) {
      return json(call({ op: 'fd-open-embedder', flags }, 'fd-open-embedder')) as number;
    },
    ptyNumbers() {
      return json(call({ op: 'pty-list' }, 'pty-list')) as number[];
    },
    procFdOwner: () => json(call({ op: 'proc-fd-owner' }, 'proc-fd-owner')) as ProcOwner,
    procList(messages) {
      return json(
        call({ op: 'proc-list', ...(messages && { messages }) }, 'proc-list')
      ) as ProcessListing;
    },
    mountList() {
      return json(call({ op: 'mount-list' }, 'mount-list')) as MountLine[];
    },
    binfmtList() {
      return json(call({ op: 'binfmt-list' }, 'binfmt-list')) as BinfmtLine[];
    },
    setLock(target, kind, start, len, wait) {
      const req = { op: 'lk-set' as const, ...target, kind, start, len, ...(wait ? { wait } : {}) };
      call(req, 'lk-set');
    },
    getLock(target, kind, start, len) {
      return json(call({ op: 'lk-get', ...target, kind, start, len }, 'lk-get')) as LockHeld | null;
    },
    closeLocks(target) {
      call({ op: 'lk-close', ...target }, 'lk-close');
    },
    flock(fd, kind, wait) {
      call({ op: 'flock', fd, kind, ...(wait ? { wait } : {}) }, `flock ${fd}`);
    },
    ptyNumber(fd) {
      return json(call({ op: 'pty-number', fd }, `pty-number ${fd}`)) as number;
    },
    ptyLock(fd, lock) {
      call({ op: 'pty-lock', fd, lock }, `pty-lock ${fd}`);
    },
    setControllingTerminal(fd) {
      call({ op: 'pty-ctty', fd }, `pty-ctty ${fd}`);
    },
    setPacketMode(fd, on) {
      call({ op: 'pty-packet', fd, on }, `pty-packet ${fd}`);
    },
    setWinsize(fd, rows, cols) {
      call({ op: 'pty-winsz-set', fd, rows, cols }, `pty-winsz-set ${fd}`);
    },
  };
}

export function wireKernelFd(
  Fs: ProcessFs,
  streams: KernelStreams,
  entry: InheritedFd,
  transport: SyncSabTransport
): void {
  if (
    entry.dir !== undefined &&
    (inheritDirectory(Fs, transport, entry.fd) ||
      openAt(Fs, entry.fd, entry.dir, O_DIRECTORY | ((entry.flags ?? 0) & O_PATH)))
  )
    return;
  if (entry.device && openDevice(Fs, entry.fd, entry.device)) return;

  placeKernelStream(Fs, streams, {
    ...entry,
    kind: entry.device ? 'stream' : entry.kind,
    kernel: entry.fd,
  });
}

const O_RDONLY = 0;
const O_WRONLY = 1;
const O_RDWR = 2;
const O_ACCMODE = 3;

const O_DIRECTORY = 0o200000;

const accessMode = (access: ReturnType<NonNullable<ProcessSys['access']>>): number =>
  access === 'path'
    ? O_PATH
    : access === 'read'
      ? O_RDONLY
      : access === 'write'
        ? O_WRONLY
        : O_RDWR;

function openDevice(Fs: ProcessFs, fd: number, meta: DeviceMeta): boolean {
  return openAt(Fs, fd, `/dev/${meta.device}`, accessMode(meta.access));
}

function openHeld(Fs: ProcessFs, fd: number, meta: HeldMeta): boolean {
  return 'dir' in meta
    ? openAt(Fs, fd, meta.dir, (meta.pathOnly ? O_PATH : O_RDONLY) | O_DIRECTORY)
    : openDevice(Fs, fd, meta);
}

function openAt(Fs: ProcessFs, fd: number, path: string, flags: number): boolean {
  let stream: ProcessStream;
  try {
    stream = Fs.open(path, flags);
  } catch {
    return false;
  }
  if (stream.fd !== fd) {
    Fs.dupStream(stream, fd);
    Fs.closeStream(stream.fd);
  }
  return true;
}

const PLACED: ReadonlySet<string> = new Set([
  'stream',
  'file',
  'socket',
  'clipboard',
  'embedder',
  'sealed',
]);

function stdioKind(Fs: ProcessFs, fd: number, sys?: ProcessSys): string | null | undefined {
  try {
    return sys?.kind?.(fd);
  } catch (err) {
    if ((err as SyscallError).code !== 'EBADF') throw err;
    Fs.closeStream(fd);
    return null;
  }
}

export function wireKernelStdio(
  Fs: ProcessFs,
  streams: KernelStreams,
  sys: ProcessSys | undefined,
  transport: SyncSabTransport
): void {
  for (const fd of [0, 1, 2]) {
    const stream = Fs.getStream(fd);
    if (!stream) continue;
    const kind = stdioKind(Fs, fd, sys);
    if (kind === null) continue;
    const meta = kind === 'device' || kind === 'held' ? sys?.heldMeta?.(fd) : undefined;
    if (meta && 'dir' in meta && inheritDirectory(Fs, transport, fd)) continue;
    if (meta && openHeld(Fs, fd, meta)) continue;
    if (kind && PLACED.has(kind)) {
      const flags = sys?.access
        ? (stream.flags & ~O_ACCMODE) | accessMode(sys.access(fd))
        : stream.flags;
      Fs.closeStream(fd);
      const kernel = { fd, kernel: fd, kind: kind as InheritedFd['kind'], flags };
      placeKernelStream(Fs, streams, kernel).flags = flags;
      continue;
    }
    streams.attach(stream, fd);
    streams.nameTerminal(stream);
  }
}

interface RunningModule {
  FS: ProcessFs;
  callMain(args: string[]): number | undefined;
  sliccRunMain?: (args: string[]) => number | undefined;
  sliccForkChild?: (state: ForkState & { pid: number }) => number | undefined;
  PIPEFS?: ProcessPipeFs;

  sliccSigpipe?: () => number;

  sliccSigMask?: (which: number) => number;

  sliccRaise?: (sig: number) => void;

  sliccTimerFire?: (which: number) => boolean;

  sliccKernel?: ProcessKernel;

  sliccSyscalls?: GlueSyscalls;
}

export type GlueEvaluator = (glue: string, module: object) => void;

export function glueBody(glue: string): string {
  return glue.startsWith('#!') ? glue.slice(glue.indexOf('\n') + 1) : glue;
}

const GLUE_TRAILER = [
  "if (typeof ENV !== 'undefined') Object.assign(ENV, Module.sliccEnv);",
  "if (typeof thisProgram !== 'undefined' && Module.thisProgram === '') thisProgram = '';",
  'const __sliccTake = (name, value) => {',
  '  const own = Object.getOwnPropertyDescriptor(Module, name);',
  "  if (own && 'value' in own && own.value != null) return;",
  '  Object.defineProperty(Module, name, { value, writable: true, configurable: true, enumerable: true });',
  '};',
  "if (typeof FS !== 'undefined') __sliccTake('FS', FS);",
  "if (typeof UTF8ArrayToString === 'function' && typeof stringToUTF8Array === 'function' && typeof lengthBytesUTF8 === 'function') {",
  '  const { decode, encode, escapes, size } = Module.sliccNames;',
  '  const put = stringToUTF8Array;',
  '  const measure = lengthBytesUTF8;',
  '  UTF8ArrayToString = decode;',
  '  stringToUTF8Array = (text, heap, at, max) => (escapes(text) ? encode(text, heap, at, max) : put(text, heap, at, max));',
  '  lengthBytesUTF8 = text => (escapes(text) ? size(text) : measure(text));',
  '  Module.sliccNames.whole = true;',
  "  if (typeof FS !== 'undefined') FS.sliccNameBytes = true;",
  '}',
  "if (typeof FS !== 'undefined' && typeof SYSCALLS !== 'undefined' && typeof SYSCALLS.getStr === 'function') {",
  '  const names = new WeakMap();',
  '  const get = SYSCALLS.getStr.bind(SYSCALLS);',
  '  FS.sliccPathArg = name => { const arg = Object.freeze(Object.create(null)); names.set(arg, name); return arg; };',
  '  FS.sliccOperandLengths = true;',
  '  const read = (ptr, args) => {',
  '    if (FS.sliccNameBytes) return UTF8ToString(ptr);',
  '    if (Module.sliccNames.invalid(ptr)) throw new FS.ErrnoError(Module.sliccNames.errno);',
  '    return get(ptr, ...args);',
  '  };',
  '  SYSCALLS.getStr = (ptr, ...args) => { const path = names.has(ptr) ? names.get(ptr) : read(ptr, args); FS.sliccOperandSize?.(path); return path; };',
  '}',
  "if (typeof FS !== 'undefined' && typeof SYSCALLS !== 'undefined' && typeof SYSCALLS.calculateAt === 'function') {",
  "  if (typeof SYSCALLS.writeStat === 'function') FS.sliccWriteStat = (buf, stat) => SYSCALLS.writeStat(buf, stat);",
  '  const at = SYSCALLS.calculateAt.bind(SYSCALLS);',
  '  SYSCALLS.calculateAt = (fd, path, ...rest) => at(fd, fd === -100 && FS.sliccCwdOperand ? FS.sliccCwdOperand(path) : path, ...rest);',
  '}',
  "if (typeof SYSCALLS !== 'undefined' && 'currentUmask' in SYSCALLS) SYSCALLS.currentUmask = 0;",
  "if (typeof callMain === 'function') __sliccTake('callMain', callMain);",
  "if (typeof sliccRunMain === 'function') __sliccTake('sliccRunMain', sliccRunMain);",
  "if (typeof sliccForkChild === 'function') __sliccTake('sliccForkChild', sliccForkChild);",
  "if (typeof PIPEFS !== 'undefined') __sliccTake('PIPEFS', PIPEFS);",

  'Module.sliccSyscalls ??= {',
  "  fcntl: typeof ___syscall_fcntl64 === 'function' ? ___syscall_fcntl64 : undefined,",
  "  pipe2: typeof ___syscall_pipe2 === 'function' ? ___syscall_pipe2 : undefined,",
  "  dup3: typeof ___syscall_dup3 === 'function' ? ___syscall_dup3 : undefined,",
  "  socket: typeof ___syscall_socket === 'function' ? ___syscall_socket : undefined,",
  "  accept4: typeof ___syscall_accept4 === 'function' ? ___syscall_accept4 : undefined,",
  "  ioctl: typeof ___syscall_ioctl === 'function' ? ___syscall_ioctl : undefined,",
  "  fdatasync: typeof ___syscall_fdatasync === 'function' ? ___syscall_fdatasync : undefined,",
  "  getdents: typeof ___syscall_getdents64 === 'function' ? ___syscall_getdents64 : undefined,",
  "  poll: typeof __poll_js === 'function' ? __poll_js : undefined,",
  "  finishPoll: typeof __emscripten_proxy_poll_finish === 'function' ? __emscripten_proxy_poll_finish : undefined,",
  "  blockingPoll: typeof slicc_poll_js === 'function' ? slicc_poll_js : undefined,",
  "  setitimer: typeof __setitimer_js === 'function' ? __setitimer_js : undefined,",
  '};',
  'Module.sliccKernelImports ??= {',
  "  openat: typeof ___syscall_openat === 'function' ? ___syscall_openat : undefined,",
  "  chdir: typeof ___syscall_chdir === 'function' ? ___syscall_chdir : undefined,",
  "  chmod: typeof ___syscall_chmod === 'function' ? ___syscall_chmod : undefined,",
  "  stat64: typeof ___syscall_stat64 === 'function' ? ___syscall_stat64 : undefined,",
  "  lstat64: typeof ___syscall_lstat64 === 'function' ? ___syscall_lstat64 : undefined,",
  "  statfs64: typeof ___syscall_statfs64 === 'function' ? ___syscall_statfs64 : undefined,",
  "  rmdir: typeof ___syscall_rmdir === 'function' ? ___syscall_rmdir : undefined,",
  "  open: typeof ___syscall_open === 'function' ? ___syscall_open : undefined,",
  "  mkdir: typeof ___syscall_mkdir === 'function' ? ___syscall_mkdir : undefined,",
  "  mknod: typeof ___syscall_mknod === 'function' ? ___syscall_mknod : undefined,",
  "  symlink: typeof ___syscall_symlink === 'function' ? ___syscall_symlink : undefined,",
  "  link: typeof ___syscall_link === 'function' ? ___syscall_link : undefined,",
  "  rename: typeof ___syscall_rename === 'function' ? ___syscall_rename : undefined,",
  "  renameat: typeof ___syscall_renameat === 'function' ? ___syscall_renameat : undefined,",
  "  renameat2: typeof ___syscall_renameat2 === 'function' ? ___syscall_renameat2 : undefined,",
  "  mkdirat: typeof ___syscall_mkdirat === 'function' ? ___syscall_mkdirat : undefined,",
  "  mknodat: typeof ___syscall_mknodat === 'function' ? ___syscall_mknodat : undefined,",
  "  umask: typeof ___syscall_umask === 'function' ? ___syscall_umask : undefined,",
  "  prlimit64: typeof ___syscall_prlimit64 === 'function' ? ___syscall_prlimit64 : undefined,",
  "  fchmodat: typeof ___syscall_fchmodat === 'function' ? ___syscall_fchmodat : undefined,",
  "  fchmodat2: typeof ___syscall_fchmodat2 === 'function' ? ___syscall_fchmodat2 : undefined,",
  "  fchownat: typeof ___syscall_fchownat === 'function' ? ___syscall_fchownat : undefined,",
  "  fchdir: typeof ___syscall_fchdir === 'function' ? ___syscall_fchdir : undefined,",
  "  unlinkat: typeof ___syscall_unlinkat === 'function' ? ___syscall_unlinkat : undefined,",
  "  newfstatat: typeof ___syscall_newfstatat === 'function' ? ___syscall_newfstatat : undefined,",
  "  readlinkat: typeof ___syscall_readlinkat === 'function' ? ___syscall_readlinkat : undefined,",
  "  faccessat: typeof ___syscall_faccessat === 'function' ? ___syscall_faccessat : undefined,",
  "  linkat: typeof ___syscall_linkat === 'function' ? ___syscall_linkat : undefined,",
  "  truncate64: typeof ___syscall_truncate64 === 'function' ? ___syscall_truncate64 : undefined,",
  "  fallocate: typeof ___syscall_fallocate === 'function' ? ___syscall_fallocate : undefined,",
  "  symlinkat: typeof ___syscall_symlinkat === 'function' ? ___syscall_symlinkat : undefined,",
  "  uname: typeof ___syscall_uname === 'function' ? ___syscall_uname : undefined,",
  "  utimensat: typeof ___syscall_utimensat === 'function' ? ___syscall_utimensat : undefined,",
  "  getppid: typeof _slicc_getppid_js === 'function' ? _slicc_getppid_js : undefined,",
  "  resizeHeap: typeof _emscripten_resize_heap === 'function' ? _emscripten_resize_heap : undefined,",
  "  fdWrite: typeof _fd_write === 'function' ? _fd_write : undefined,",
  "  fdRead: typeof _fd_read === 'function' ? _fd_read : undefined,",
  "  sleepMs: typeof slicc_sleep_ms === 'function' ? slicc_sleep_ms : undefined,",
  "  flock: typeof __syscall_flock === 'function' ? __syscall_flock : undefined,",
  "  spawnCapture: typeof slicc_spawn_capture_js === 'function' ? slicc_spawn_capture_js : undefined,",
  "  execve: typeof slicc_execve_js === 'function' ? slicc_execve_js : undefined,",
  "  bind: typeof slicc_bind_js === 'function' ? slicc_bind_js : undefined,",
  "  mount: typeof slicc_mount_js === 'function' ? slicc_mount_js : undefined,",
  "  umount2: typeof slicc_umount2_js === 'function' ? slicc_umount2_js : undefined,",
  "  addrCall: typeof slicc_addr_call_js === 'function' ? slicc_addr_call_js : undefined,",
  '};',
  'Module.sliccFdImports ??= {',
  "  fd_sync: typeof _fd_sync === 'function' ? _fd_sync : undefined,",
  "  fd_pread: typeof _fd_pread === 'function' ? _fd_pread : undefined,",
  "  fd_pwrite: typeof _fd_pwrite === 'function' ? _fd_pwrite : undefined,",
  '};',

  'const __sliccUp = () =>',
  "  (typeof runtimeInitialized === 'undefined' || runtimeInitialized) &&",
  "  !(typeof runtimeExited !== 'undefined' && runtimeExited) &&",
  "  !(typeof ABORT !== 'undefined' && ABORT);",
  "Module.sliccSigpipe ??= () => (__sliccUp() && typeof _slicc_sigpipe === 'function' ? _slicc_sigpipe() : -1);",

  "Module.sliccSigMask ??= (w) => (__sliccUp() && typeof _slicc_sig_mask === 'function' ? _slicc_sig_mask(w) : -1);",
  "Module.sliccRaise ??= (sig) => { if (__sliccUp() && typeof _slicc_raise === 'function') _slicc_raise(sig); };",

  'Module.sliccTimerFire ??= (which) => {',
  "  if (!__sliccUp() || typeof __emscripten_timeout !== 'function') return false;",
  "  __emscripten_timeout(which, typeof _emscripten_get_now === 'function' ? _emscripten_get_now() : performance.now());",
  '  return true;',
  '};',

  "if (typeof SliccFork !== 'undefined' && !SliccFork.balancesKeepalive && typeof runtimeKeepalivePop === 'function') {",
  '  let __sliccForking = SliccFork.forking === true;',
  "  Object.defineProperty(SliccFork, 'forking', {",
  '    get: () => __sliccForking,',
  '    set: (on) => { if (__sliccForking && !on) runtimeKeepalivePop(); __sliccForking = on; },',
  '    configurable: true,',
  '  });',
  '}',
].join('\n');

export function ownValue<T>(module: object, name: string): T | undefined {
  const own = Object.getOwnPropertyDescriptor(module, name);
  return own && 'value' in own ? (own.value as T | undefined) : undefined;
}

export const evaluateGlue: GlueEvaluator = (glue, module) => {
  let run: (module: object) => void;
  try {
    run = new Function('Module', `${glueBody(glue)}\n;${GLUE_TRAILER}`) as (module: object) => void;
  } catch (e) {
    throw e instanceof EvalError ? new Error(EVAL_BLOCKED) : e;
  }
  run(module);
};

export const EVAL_BLOCKED =
  "the wasm realm evaluates the program's Emscripten glue, and this page's CSP forbids eval " +
  "(no 'unsafe-eval')";

export function identify(
  transport: SyncSabTransport,
  init: { pid: number; ppid?: number }
): { pid: number; ppid: number } {
  const r = transport.call({ op: 'proc-identity' }, Number.POSITIVE_INFINITY, 'proc-identity');
  const id = r.ok && r.kind === 'json' ? (r.json as { pid: number; ppid: number } | null) : null;
  return id ?? { pid: init.pid, ppid: init.ppid ?? 1 };
}

export function liveParent(
  imports: WebAssembly.Imports,
  parent: () => number,
  glue?: KernelImports
): void {
  wrapImport(imports, 'getppid', glue, () => parent);
}

function seedInherited(transport: SyncSabTransport, seeded: { bits: number }): number {
  const bits = inheritedSignals(transport);
  seeded.bits |= bits;
  return bits;
}

export function signalMasks(
  m: Pick<RunningModule, 'sliccSigMask'>,
  seeded: { bits: number } = { bits: 0 }
): { caught: number; ignored: number; restart: number; defaults?: number } | null {
  const mask = m.sliccSigMask;
  const caught = mask?.(0) ?? -1;
  if (!mask || caught === -1) return null;
  const ignored = mask(1);
  const defaults = seeded.bits & ~ignored & ~caught;
  seeded.bits &= ~defaults;
  return { caught, ignored, restart: mask(2), ...(defaults ? { defaults } : {}) };
}

export function reportGrowth(
  imports: WebAssembly.Imports,
  publish: () => void,
  glue?: KernelImports
): void {
  wrapImport(imports, 'resizeHeap', glue, (resize) => (...args) => {
    const grown = resize(...args);
    publish();
    return grown;
  });
}

export function holdWhileStopped(
  imports: WebAssembly.Imports,
  header: Int32Array,
  glue?: KernelImports,
  poll: () => void = () => undefined
): void {
  const hold = () => {
    while (Atomics.load(header, SAB_I_STOP) === 1) Atomics.wait(header, SAB_I_STOP, 1);
    const due =
      Atomics.load(header, SAB_I_SIGNALS) |
      Atomics.load(header, SAB_I_TIMERS) |
      Atomics.load(header, SAB_I_KILLED);
    if (due !== 0) poll();
  };
  for (const name of ['fdWrite', 'fdRead', 'sleepMs'] as const) {
    wrapImport(
      imports,
      name,
      glue,
      (original) =>
        (...args) => {
          while (Atomics.load(header, SAB_I_STOP) === 1) Atomics.wait(header, SAB_I_STOP, 1);
          const done = original(...args);
          hold();
          return done;
        },
      true
    );
  }
}

function callerOwner(Fs: ProcessFs, init: WasmProcessInitMsg): { owner?: Owner } {
  return init.owners ? {} : { owner: ownByCaller(Fs, init.cred, credAbi(init.program.glue)) };
}

function utimensatOf(module: object): unknown {
  return ownValue<{ utimensat?: unknown }>(module, 'sliccSyscalls')?.utimensat;
}

function checkedHandlers(
  module: object,
  program: WasmProcessInitMsg['program'],
  imports: WebAssembly.Imports
): KernelImports | undefined {
  const glue = ownValue<KernelImports>(module, 'sliccKernelImports');
  return ownValue(module, 'FS')
    ? identifyPathImports(program.module, imports, glue, program.pathImports)
    : glue;
}

function alarmTimer(transport: SyncSabTransport) {
  return {
    arm: (ms: number) => {
      transport.call(
        { op: 'proc-alarm', sig: SIG.ALRM, ms, repeat: false, timer: 0 },
        Number.POSITIVE_INFINITY,
        'alarm'
      );
    },
  };
}

interface WrapperDeps {
  kernelGlue?: KernelImports | undefined;
  init: WasmProcessInitMsg;
  transport: SyncSabTransport;
  sys: ProcessSys & LockKernel;
  memory: () => WebAssembly.Memory | undefined;
  stack: Stack;
  ppid: () => number;
  poll: () => void;
}

function kernelWrappers(imports: WebAssembly.Imports, module: object, deps: WrapperDeps): void {
  const { init, transport, sys, memory } = deps;
  const kernelGlue = deps.kernelGlue;
  liveParent(imports, deps.ppid, kernelGlue);
  kernelUmask(imports, {
    glue: kernelGlue,
    initial: init.umask ?? 0o022,
    memory,
    set: (mask) =>
      void transport.call({ op: 'proc-umask', mask }, Number.POSITIVE_INFINITY, 'umask'),
  });
  kernelPrlimit(imports, kernelGlue, {
    memory,
    call: (req) => {
      const r = transport.call(req, Number.POSITIVE_INFINITY, 'prlimit');
      if (!r.ok) throw new SyscallError(r.errno);
      return (r.kind === 'json' ? r.json : undefined) as Rlimit;
    },
  });
  const fsOf = () => ownValue<ProcessFs>(module, 'FS');
  noFollowUtimes(imports, fsOf, kernelGlue?.utimensat ?? utimensatOf(module), memory);
  kernelAccess(imports, fsOf, memory, kernelGlue, deps.stack);
  goneCwdGetcwd(imports, fsOf, kernelGlue);
  removedCwdStat(imports, module, deps);
  kernelLink(imports, fsOf, memory, kernelGlue, deps.stack);
  kernelTruncate(imports, fsOf, sys, memory, kernelGlue);
  kernelAllocate(imports, fsOf, sys, kernelGlue);
  devCreations(imports, fsOf, memory, kernelGlue, deps.stack);
  kernelUname(imports, initHostname(init), memory, kernelGlue);
  wrapImport(
    imports,
    'flock',
    kernelGlue,
    () => kernelFlock({ fs: fsOf, flock: (fd, kind, wait) => sys.flock?.(fd, kind, wait) }),
    true
  );
  if (!ownValue<GlueNames>(module, 'sliccNames')?.whole)
    refuseInvalidNames(imports, memory, kernelGlue);
  const kernel = () => ownValue<ProcessKernel>(module, 'sliccKernel');
  rawSocketPaths(imports, memory, () => kernel()?.net?.names, kernelGlue);
  const glue = ownValue<FdImports>(module, 'sliccFdImports');
  syncFsync(imports, fsOf, glue);
  positionalIo(imports, { glue, fs: fsOf, sys, memory });
  followCwd(imports, fsOf, kernelGlue);
  const grown = () => publishMemory(init.sab, memory()?.buffer.byteLength ?? 0);
  reportGrowth(imports, grown, kernelGlue);
  holdWhileStopped(imports, new Int32Array(init.sab, 0, SAB_HEADER_I32), kernelGlue, deps.poll);
}

function removedCwdStat(imports: WebAssembly.Imports, module: object, deps: WrapperDeps): void {
  wrapImport(
    imports,
    'newfstatat',
    deps.kernelGlue,
    (own) => (fd, path, buf, flags) => {
      if (fd !== -100 || !(flags & 0x1000)) return own(fd, path, buf, flags);
      const fs = ownValue<ProcessFs & { sliccWriteStat?(buf: number, st: object): number }>(
        module,
        'FS'
      );
      const memory = deps.memory();
      if (!memory || new Uint8Array(memory.buffer)[path] !== 0 || !fs?.sliccCwdGone?.())
        return own(fd, path, buf, flags);
      const reply = deps.transport.call({ op: 'cwd-check' }, Infinity, 'cwd-check');
      if (!reply.ok) return -wasiErrno(reply.errno);
      const st = reply.kind === 'json' && (reply.json as CwdAnswer).stat;
      if (!st || !fs.sliccWriteStat) return -wasiErrno('ENOENT');
      return fs.sliccWriteStat(buf, {
        ...st,
        dev: st.dev ?? 1,
        mode: 0o40000 | (st.mode ?? 0o755),
        size: 4096,
        blocks: 8,
        rdev: 0,
        atime: new Date(st.atimeMs ?? 0),
        mtime: new Date(st.mtimeMs ?? 0),
        ctime: new Date(st.ctimeMs ?? 0),
      });
    },
    true
  );
}

function askCwd(
  transport: SyncSabTransport,
  req: { op: 'cwd-check' } | { op: 'cwd-chdir'; path: string }
): unknown {
  const r = transport.call(req, Number.POSITIVE_INFINITY, req.op);
  return r.ok && r.kind === 'json' ? r.json : {};
}

function heldCwd(init: WasmProcessInitMsg, transport: SyncSabTransport): HeldCwd | undefined {
  const check = () => askCwd(transport, { op: 'cwd-check' }) as CwdAnswer;
  const state = init.held;
  return state && new HeldCwd(state.sab, state.slot, check, { ...state, path: init.cwd });
}

function mountProcessVfs(
  Fs: ProcessFs,
  init: WasmProcessInitMsg,
  transport: SyncSabTransport,
  held: HeldCwd | undefined,
  warn: (message: string) => void
) {
  const vfs = mountVfsIntoEmscripten(Fs, {
    bridge: createSyncFsSabBridge(transport, bridgeFlags(init)),
    cwd: init.cwd,
    held,
    warn,
    cred: init.owners ? init.cred : undefined,
  });
  if (!held) return vfs;
  Fs.sliccCwdParent = () => {
    const reply = transport.call({ op: 'cwd-parent' }, Number.POSITIVE_INFINITY, 'cwd-parent');
    if (!reply.ok || reply.kind !== 'json' || !reply.json)
      throw new Fs.ErrnoError(wasiErrno(reply.ok ? 'ENOENT' : reply.errno));
    return reply.json as { root: string; id: string };
  };
  holdingCwd(Fs, held, (path, fd) => {
    if (fd === undefined) return askCwd(transport, { op: 'cwd-chdir', path }) as HeldCwdReply;
    const label = fd < 0 ? 'cwd-chdir' : 'fchdir';
    const reply = transport.call({ op: 'cwd-chdir', fd, path }, Infinity, label);
    if (!reply.ok) throw new Fs.ErrnoError(wasiErrno(reply.errno));
    return reply.kind === 'json' ? (reply.json as HeldCwdReply) : {};
  });
  return vfs;
}

function bridgeFlags(init: WasmProcessInitMsg): {
  owners?: boolean;
  links?: boolean;
  changes?: SharedArrayBuffer;
} {
  return {
    ...(init.owners ? { owners: true } : {}),
    ...(init.links ? { links: true } : {}),
    ...(init.changes ? { changes: init.changes } : {}),
  };
}

function credSyncTransport(
  gated: SyncSabTransport,
  early: () => void,
  cred: Cred | undefined
): SyncSabTransport {
  return {
    call: (req, timeoutMs, label) => {
      if (!FS_OPS.has(req.op) && !directoryBookkeeping(req)) early();
      const r = gated.call(req, timeoutMs, label);
      if (cred && req.op === 'proc-setcred' && r.ok && r.kind === 'json')
        Object.assign(cred, r.json);
      return r;
    },
  };
}

function sigpipeSpared(transport: SyncSabTransport): boolean {
  const req = { op: 'proc-kill-self' as const, sig: SIG.PIPE, probe: true };
  const r = transport.call(req, Number.POSITIVE_INFINITY, 'proc-kill-self');
  return r.ok && !(r.kind === 'json' && r.json === 'terminate');
}

function ownDirs(
  Fs: ProcessFs,
  owners: boolean,
  sys: ProcessSys,
  transport: SyncSabTransport,
  pid: number,
  directorySlots?: SharedArrayBuffer
): void {
  directoryAliases(Fs, transport, pid, directorySlots);
  linuxDevices(Fs, owners);
  useSysfs(Fs as unknown as SysFs, sys);
}

function specialFiles(Fs: ProcessFs, streams: KernelStreams, sys: ProcessSys): void {
  useDevFd(Fs, (stream, flags) => streams.reopenFile(stream, flags), sys.procFdOwner);
  useDevRemoval(Fs);
  useFifoOpens(Fs, (stream, path) => streams.attachFifo(stream, path));
}

export async function runWasmProcess(
  init: WasmProcessInitMsg,
  port: SabPostLike,
  deps: { evaluate?: GlueEvaluator; warn?: (message: string) => void } = {}
): Promise<number> {
  const seeded = { bits: 0 };
  const header = new Int32Array(init.sab, 0, SAB_HEADER_I32);
  const signals = new SignalGate(
    createSyncSabTransport(init.sab, port, { memory: () => memory?.buffer.byteLength ?? 0 }),
    header,
    {
      masks: () => signalMasks(module as unknown as RunningModule, seeded),
      raise: (sig) => (module as unknown as RunningModule).sliccRaise?.(sig),
      timer: (which) => {
        const running = module as unknown as RunningModule;
        if (!running.sliccTimerFire?.(which)) running.sliccRaise?.(SIG.ALRM);
      },
    },
    init.fork !== undefined
  );
  const gated = signals.transport();
  let early = (): void => {};
  const rootWalk = new ProcRootWalk(credSyncTransport(gated, () => early(), init.cred));
  const transport = rootWalk.transport;
  const sys = kernelSys(transport);
  const say = (fd: number) => (text: string) => sys.write(fd, encodeName(`${text}\n`));
  let ready!: () => void;
  let failed!: (error: unknown) => void;
  let memory: WebAssembly.Memory | undefined;
  let exports: WebAssembly.Exports | undefined;
  let atExit: () => () => void = () => () => {};
  const initialized = new Promise<void>((resolve, reject) => {
    ready = resolve;
    failed = reject;
  });
  const id = identify(transport, init);
  const held = heldCwd(init, transport);
  let leaveStartupCwd = (): void => {};
  const module = {
    noInitialRun: true,
    thisProgram: init.argv0,
    sliccPid: id.pid,
    sliccPpid: id.ppid,
    sliccEnv: init.env,
    sliccNames: glueNames(() => memory),
    sliccKernel: { sigInherited: () => seedInherited(transport, seeded) },
    print: say(1),
    printErr: say(2),
    instantiateWasm(
      imports: WebAssembly.Imports,
      done: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void
    ): object {
      Promise.resolve()
        .then(() => {
          const kernelGlue = checkedHandlers(module, init.program, imports);
          wrapCloexecSyscalls(imports, ownValue<GlueSyscalls>(module, 'sliccSyscalls'), {
            fs: () => ownValue<ProcessFs>(module, 'FS'),
            heap: () => (memory ? new Int32Array(memory.buffer) : undefined),
            pty: sys,
            status: sys,
            locks: { kernel: sys, memory: () => memory?.buffer, flush: () => early() },
            timer: alarmTimer(transport),
            nofile: () => loadNofile(header),
          });
          kernelWrappers(imports, module, {
            kernelGlue,
            init,
            transport,
            sys,
            ...{ memory: () => memory, stack: () => exports },
            ppid: () => identify(transport, init).ppid,
            poll: () => void signals.interrupt(),
          });
          return WebAssembly.instantiate(init.program.module, watchedImports(imports, rootWalk));
        })
        .then((instance) => {
          memory = wasmMemory(instance, imports);
          port.postMessage({ type: WASM_PROCESS_READY });
          exports = instance.exports;
          publishMemory(init.sab, memory?.buffer.byteLength ?? 0);
          done(
            withExitHook(instance, () => atExit()),
            init.program.module
          );
        }, failed);
      return {};
    },

    preRun: [
      (m: object) => {
        if (!hasStreams(m)) return;
        const fs = (m as RunningModule).FS;

        trackCloseOnExec(fs);
        pathOpensLinks(fs);
        leaveStartupCwd = enterStartupCwd(fs, init.cwd, held);
      },
    ],
    onRuntimeInitialized: () => ready(),
  };
  (deps.evaluate ?? evaluateGlue)(init.program.glue, module);
  await initialized;
  const running = module as unknown as RunningModule;
  if (!hasStreams(running)) return runStdioOnly(running, init);
  leaveStartupCwd();
  ownDirs(running.FS, init.owners === true, sys, transport, id.pid, init.directorySlots);
  const vfs = mountProcessVfs(running.FS, init, transport, held, deps.warn ?? say(2));
  early = () => signals.quiet(() => vfs.flushDirty());
  closeDropsLocks(running.FS, sys);
  const sigpipe = (): boolean => running.sliccSigpipe?.() === 1 || sigpipeSpared(gated);
  const restartable = (): boolean => signals.restartable();
  const streams = new KernelStreams(running.FS, sys, {
    sigpipe,
    restartable,
    ...(init.owners ? { owners: true } : {}),
    program: init.argv0,
  });
  trackCloseOnExec(running.FS);
  quietQuit(running.FS as unknown as QuitFs, (on) => {
    streams.quitting = on;
  });
  atExit = () => streams.exiting();
  if (!init.noEtc) useMounts(running.FS, { ...init.env, HOSTNAME: initHostname(init) }, true);
  useZeroDevices(running.FS);
  useProcfs(running.FS as unknown as ProcFs, sys, id.pid, undefined, rootWalk);
  if (init.fork) restoreForkedStreams(running.FS, streams, init.fork.streams ?? [], transport);
  else {
    wireKernelStdio(running.FS, streams, sys, transport);
    for (const entry of init.fds ?? []) wireKernelFd(running.FS, streams, entry, transport);
  }
  const pipefs = ownValue<ProcessPipeFs>(running, 'PIPEFS');
  if (pipefs) streams.usePipes(pipefs);
  limitStreams(running.FS, () => loadNofile(header), pipefs);
  streams.useControllingTerminal();
  streams.useKernelFdMetadata();
  specialFiles(running.FS, streams, sys);
  vfs.enterCwd();
  useFileMmap(running.FS, {
    sys,
    memory: () => memory,
    memalign: () => exports?.emscripten_builtin_memalign as Memalign | undefined,
  });
  const livePath = (s: ProcessStream) => liveNodePath(s.node as unknown as LiveFsNode);
  running.sliccKernel = createProcessKernel({
    transport,
    Fs: running.FS,
    env: init.env,
    pid: init.pid,
    beforeSpawn: () => vfs.flush(),
    afterChild: () => vfs.invalidate(),
    raise: (sig) => running.sliccRaise?.(sig),
    restartable,
    memory: () => memory,
    deliveries: () => signals.deliveries(),
    dispositions: () => signals.reportDispositions(),
    describeFork: () => describeForFork(running.FS, sys, streams, livePath),
    inherit: (actions) => describeInherited(running.FS, sys, streams, livePath, actions),
    stdioPromoter: () => vfsPromoter(running.FS, sys, streams, livePath),
    ...callerOwner(running.FS, init),
  });
  running.sliccKernel.http = createHttpKernel(transport);
  running.sliccKernel.hostname = initHostname(init);
  running.sliccKernel.net = createSocketKernel({
    transport,
    Fs: running.FS,
    sys,
    streams,
    sigpipe,
    restartable,
  });
  return runWithFlush(running, init, streams, vfs, signals);
}

function runWithFlush(
  running: RunningModule,
  init: WasmProcessInitMsg,
  streams: KernelStreams,
  vfs: { flush(): void },
  signals: SignalGate
): number {
  signals.release();
  try {
    return streams.exitStatus(runMain(running, init));
  } finally {
    try {
      vfs.flush();
    } catch {}
  }
}

interface QuitFs {
  quit?: () => void;
  close: (stream: unknown) => void;
}

function withExitHook(
  instance: WebAssembly.Instance,
  begin: () => () => void
): WebAssembly.Instance {
  const funcs = instance.exports.__funcs_on_exit;
  if (typeof funcs !== 'function') return instance;
  const run = funcs as () => void;
  const exported = Object.assign(Object.create(null), instance.exports, {
    __funcs_on_exit: () => {
      const end = begin();
      try {
        run();
      } finally {
        end();
      }
    },
  });
  return { exports: exported } as WebAssembly.Instance;
}

export function quietQuit(Fs: QuitFs, quitting?: (on: boolean) => void): void {
  const { quit, close } = Fs;
  if (!quit) return;
  Fs.quit = () => {
    quitting?.(true);
    Fs.close = (stream) => {
      try {
        close.call(Fs, stream);
      } catch {}
    };
    try {
      quit.call(Fs);
    } finally {
      quitting?.(false);
      Fs.close = close;
    }
  };
}

function hasStreams(module: object): boolean {
  return typeof ownValue<Partial<ProcessFs>>(module, 'FS')?.getStream === 'function';
}

function runStdioOnly(running: RunningModule, init: WasmProcessInitMsg): number {
  if (init.fork) throw new Error(`${init.argv0} cannot resume a fork: it has no filesystem`);
  return runMain(running, init);
}

function runMain(running: RunningModule, init: WasmProcessInitMsg): number {
  try {
    if (init.fork) {
      if (!running.sliccForkChild) throw new Error(`${init.argv0} cannot resume a fork`);
      return running.sliccForkChild({ ...init.fork, pid: init.pid }) ?? 0;
    }

    return (running.sliccRunMain ?? running.callMain)(init.args) ?? 0;
  } catch (e) {
    const status = (e as { status?: unknown })?.status;
    if (typeof status !== 'number') throw e;
    return status;
  }
}

const OUTSIDE: ReadonlySet<string> = new Set([
  'clock_time_get',
  'emscripten_date_now',
  'emscripten_get_now',
  'random_get',
  'getentropy',
]);

function watchedImports(imports: WebAssembly.Imports, rootWalk: ProcRootWalk): WebAssembly.Imports {
  for (const [ns, space] of Object.entries(imports)) {
    for (const [name, value] of Object.entries(space)) {
      if (!OUTSIDE.has(name) || typeof value !== 'function') continue;
      const look = value as (...args: unknown[]) => unknown;
      space[name] = (...args: unknown[]) => {
        lookedOutside();
        return look(...args);
      };
    }
    imports[ns] = rootWalk.imports(space);
  }
  return imports;
}
