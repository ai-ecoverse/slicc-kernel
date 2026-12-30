import { devCreation, devRemoval } from '../fs/dev-removal.ts';
import { decodeName, decodeNameAt, encodeName, invalidNameAt } from '../fs/name-bytes.ts';
import { inodeOf } from '../fs/types.ts';
import { STATUS_FLAGS } from '../kernel/fd-table.ts';
import { followingCwd } from '../kernel/held-cwd.ts';
import { hostnameOf, hostsFile } from '../kernel/net/loopback-names.ts';
import { type MountLine, PROC_FD_DIR_MODE, type ProcOwner } from '../kernel/proc-info.ts';
import { type PrlimitRequest, prlimitAt, type Rlimit } from '../kernel/rlimits.ts';
import { directoryView, leaseOf, liveBridge } from '../realm/live-directory.ts';
import {
  checkLiveInode,
  type LiveFsNode,
  type LiveLinkFs,
  linkLive,
  liveNodePath,
  modeFromStat,
  removedDirectory,
} from '../realm/live-vfs-fs.ts';
import { withWriteHold } from '../realm/sync-fs-wire.ts';
import { OS_RELEASE } from '../version.ts';
import { SUN_PATH, socketBytes } from './abstract-name.ts';
import { pair64, signed64 } from './emscripten/i64.ts';
import { descriptorPath } from './fd-path.ts';
import {
  O_NONBLOCK,
  type ProcessFs,
  type ProcessPipeFs,
  type ProcessStream,
  type ProcessSys,
} from './kernel-streams.ts';
import { type LockDeps, recordLock } from './process-locks.ts';
import { type PtyKernel, ptyIoctl } from './process-pty.ts';
import { wasiErrno } from './wasi-errno.ts';

export const O_CLOEXEC = 0o2000000;

const FD_CLOEXEC = 1;
const F_DUPFD = 0;
const F_GETFD = 1;
const F_SETFD = 2;
const F_GETFL = 3;
const F_SETFL = 4;
const F_DUPFD_CLOEXEC = 1030;

type CloexecStream = Pick<ProcessStream, 'sliccCloexec'>;

export function closesOnExec(stream: CloexecStream): boolean {
  return stream.sliccCloexec === true;
}

export function setCloseOnExec(stream: CloexecStream, on: boolean): void {
  if (on) stream.sliccCloexec = true;
  else delete stream.sliccCloexec;
}

const tracked = new WeakSet<ProcessFs>();

export function trackCloseOnExec(Fs: ProcessFs): void {
  if (tracked.has(Fs)) return;
  tracked.add(Fs);
  if (typeof Fs.dupStream === 'function') {
    const dupStream = Fs.dupStream.bind(Fs);
    Fs.dupStream = (stream, fd) => {
      const copy = dupStream(stream, fd);
      setCloseOnExec(copy, false);
      return copy;
    };
  }
  if (typeof Fs.open === 'function') {
    const open = Fs.open.bind(Fs);
    Fs.open = (path, flags, mode) => {
      const cloexec = typeof flags === 'number' && (flags & O_CLOEXEC) !== 0;
      const stream = open(path, cloexec ? flags & ~O_CLOEXEC : flags, mode);
      setCloseOnExec(stream, cloexec);
      return stream;
    };
  }
}

export type GlueSyscall = (...args: number[]) => number;

export interface GlueSyscalls {
  fcntl?: GlueSyscall;
  pipe2?: GlueSyscall;
  dup3?: GlueSyscall;
  socket?: GlueSyscall;
  accept4?: GlueSyscall;

  ioctl?: GlueSyscall;
  fdatasync?: GlueSyscall;
  getdents?: GlueSyscall;
  poll?: GlueSyscall;
  blockingPoll?: GlueSyscall;
  finishPoll?: GlueSyscall;

  setitimer?: GlueSyscall;
}

export interface CloexecDeps {
  fs(): ProcessFs | undefined;

  heap(): Int32Array | undefined;

  status?: Pick<ProcessSys, 'statusFlags' | 'setStatusFlags'>;
  pty?: PtyKernel;
  finishPoll?: GlueSyscall;

  nofile?: () => number;

  timer?: { arm(ms: number): void };

  locks?: Omit<LockDeps, 'fs'>;
}

function marker(deps: CloexecDeps): (fd: number, on: boolean) => void {
  return (fd, on) => {
    const stream = deps.fs()?.getStream(fd);
    if (stream) setCloseOnExec(stream, on);
  };
}

const S_IFREG = 0o100000;

const PATH_FCNTL: ReadonlySet<number> = new Set([
  F_DUPFD,
  F_DUPFD_CLOEXEC,
  F_GETFD,
  F_SETFD,
  F_GETFL,
]);

function pathOnly(deps: CloexecDeps, fd: number): boolean {
  return ((deps.fs()?.getStream(fd)?.flags ?? 0) & O_PATH) !== 0;
}

function pathless(syscall: GlueSyscall, deps: CloexecDeps): GlueSyscall {
  return (fd = -1, ...rest) => (pathOnly(deps, fd) ? -EBADF : syscall(fd, ...rest));
}

function pathFcntl(fcntl: GlueSyscall, deps: CloexecDeps): GlueSyscall {
  return (fd = -1, cmd = -1, ...rest) =>
    !PATH_FCNTL.has(cmd) && pathOnly(deps, fd) ? -EBADF : fcntl(fd, cmd, ...rest);
}

function statusFcntl(
  fcntl: GlueSyscall,
  deps: CloexecDeps,
  fd: number,
  cmd: number,
  varargs: number
): number {
  const stream = deps.fs()?.getStream(fd);
  const kfd = stream?.sliccKernelFd;
  try {
    if (cmd === F_SETFL) {
      const arg = deps.heap()?.[varargs >> 2];
      if (!stream) return -EBADF;
      if (arg === undefined) return -wasiErrno('EINVAL');
      if (kfd !== undefined) deps.status?.setStatusFlags?.(kfd, arg & STATUS_FLAGS);
      stream.flags = (stream.flags & ~STATUS_FLAGS) | (arg & STATUS_FLAGS);
      return 0;
    }
    if (stream && kfd !== undefined && deps.status?.statusFlags)
      return (
        (stream.flags & ~(STATUS_FLAGS | O_CLOEXEC)) | (deps.status.statusFlags(kfd) & STATUS_FLAGS)
      );
    const result = fcntl(fd, cmd, varargs);
    return cmd === F_GETFL && result >= 0 ? result & ~O_CLOEXEC : result;
  } catch (e) {
    return -errnoOf(e);
  }
}

function cloexecFcntl(fcntl: GlueSyscall, deps: CloexecDeps): GlueSyscall {
  const mark = marker(deps);
  return (fd, cmd, varargs) => {
    if (cmd === F_DUPFD_CLOEXEC) {
      const copy = fcntl(fd, F_DUPFD, varargs);
      if (copy >= 0) mark(copy, true);
      return copy;
    }
    if (cmd === F_GETFL || cmd === F_SETFL) return statusFcntl(fcntl, deps, fd, cmd, varargs);
    if (cmd !== F_GETFD && cmd !== F_SETFD) return fcntl(fd, cmd, varargs);
    const stream = deps.fs()?.getStream(fd);
    if (!stream) return -wasiErrno('EBADF');
    if (cmd === F_GETFD) return closesOnExec(stream) ? FD_CLOEXEC : 0;
    const arg = deps.heap()?.[varargs >> 2];
    if (arg === undefined) return -wasiErrno('EINVAL');
    setCloseOnExec(stream, (arg & FD_CLOEXEC) !== 0);
    return 0;
  };
}

function cloexecPipe2(pipe2: GlueSyscall, deps: CloexecDeps): GlueSyscall {
  const mark = marker(deps);
  return (fdPtr, flags) => {
    const r = pipe2(fdPtr, flags & ~O_CLOEXEC);
    const heap = deps.heap();
    if (r === 0 && heap) {
      for (const fd of [heap[fdPtr >> 2], heap[(fdPtr >> 2) + 1]]) {
        if (flags & O_CLOEXEC) mark(fd, true);
        if (flags & O_NONBLOCK) {
          const kfd = deps.fs()?.getStream(fd)?.sliccKernelFd;
          if (kfd !== undefined) deps.status?.setStatusFlags?.(kfd, O_NONBLOCK);
        }
      }
    }
    return r;
  };
}

function limitedFcntl(fcntl: GlueSyscall, deps: CloexecDeps): GlueSyscall {
  return (fd = -1, cmd = -1, varargs = 0, ...rest) => {
    const Fs = deps.fs();
    const top = deps.nofile?.() ?? Infinity;
    const min = deps.heap()?.[varargs >> 2];
    const dup = cmd === F_DUPFD || cmd === F_DUPFD_CLOEXEC;
    if (!dup || !Fs?.getStream(fd) || min === undefined || min < 0 || top === Infinity)
      return fcntl(fd, cmd, varargs, ...rest);
    if (min >= top) return -wasiErrno('EINVAL');
    let at = min;
    while (at < top && Fs.getStream(at)) at++;
    return at < top ? fcntl(fd, cmd, varargs, ...rest) : -wasiErrno('EMFILE');
  };
}

function limitedTarget(dup3: GlueSyscall, deps: CloexecDeps): GlueSyscall {
  return (fd = -1, newfd = -1, ...rest) =>
    fd !== newfd && newfd >= (deps.nofile?.() ?? Infinity) ? -EBADF : dup3(fd, newfd, ...rest);
}

function quietTarget(dup3: GlueSyscall, deps: CloexecDeps): GlueSyscall {
  return (fd = -1, newfd = -1, flags = 0, ...rest) => {
    const Fs = deps.fs();
    const target = fd === newfd || flags !== 0 ? undefined : Fs?.getStream(newfd);
    if (target && Fs?.getStream(fd)) {
      Fs.sliccQuietClose = true;
      try {
        Fs.close?.(target);
      } catch {
      } finally {
        Fs.sliccQuietClose = false;
      }
    }
    return dup3(fd, newfd, flags, ...rest);
  };
}

function cloexecByFlag(syscall: GlueSyscall, flagArg: number, deps: CloexecDeps): GlueSyscall {
  const mark = marker(deps);
  return (...args) => {
    const cloexec = ((args[flagArg] ?? 0) & O_CLOEXEC) !== 0;
    if (cloexec) args[flagArg] = (args[flagArg] as number) & ~O_CLOEXEC;
    const fd = syscall(...args);
    if (fd >= 0) mark(fd, cloexec);
    return fd;
  };
}

type SyscallName = Exclude<keyof GlueSyscalls, 'finishPoll'>;

const IMPORT_NAMES: Readonly<Record<SyscallName, string>> = {
  fcntl: '__syscall_fcntl64',
  pipe2: '__syscall_pipe2',
  dup3: '__syscall_dup3',
  socket: '__syscall_socket',
  accept4: '__syscall_accept4',
  ioctl: '__syscall_ioctl',
  fdatasync: '__syscall_fdatasync',
  getdents: '__syscall_getdents64',
  poll: '_poll_js',
  blockingPoll: 'slicc_poll_js',
  setitimer: '_setitimer_js',
};

function wrapperFactories(
  deps: CloexecDeps
): Partial<Record<SyscallName, (syscall: GlueSyscall) => GlueSyscall>> {
  const { pty, timer } = deps;
  return {
    ...(timer ? { setitimer: (f: GlueSyscall) => kernelTimer(f, timer) } : {}),
    fcntl: (f) =>
      pathFcntl(
        limitedFcntl(
          cloexecFcntl(deps.locks ? recordLock(f, { ...deps.locks, fs: deps.fs }) : f, deps),
          deps
        ),
        deps
      ),
    pipe2: (f) => cloexecPipe2(f, deps),

    dup3: (f) => cloexecByFlag(limitedTarget(quietTarget(f, deps), deps), 2, deps),
    socket: (f) => cloexecByFlag(f, 1, deps),
    accept4: (f) => cloexecByFlag(f, 3, deps),
    fdatasync: (f) =>
      pathless((fd, ...args) => {
        const done = f(fd, ...args);
        const stream = deps.fs()?.getStream(fd);
        if (done !== 0 || !stream) return done;
        try {
          stream.stream_ops.fsync?.(stream);
          return 0;
        } catch (err) {
          return -errnoOf(err);
        }
      }, deps),
    getdents: (f) =>
      pathless((fd, ...args) => {
        const Fs = deps.fs();
        const stream = Fs?.getStream(fd);
        if (!Fs || !stream) return f(fd, ...args);
        const list = () => keepingNames(Fs, stream, () => f(fd, ...args));
        const lease = stream.sliccDirectory;
        if (!lease) return list();
        const { path, node } = stream;
        try {
          stream.node = lease.view(
            node as unknown as LiveFsNode,
            lease.current()
          ) as unknown as ProcessStream['node'];
          stream.path = '/proc/self/fd/' + fd + '/';
          return list();
        } catch (err) {
          return -errnoOf(err);
        } finally {
          stream.node = node;
          if (path === undefined) delete stream.path;
          else stream.path = path;
        }
      }, deps),
    poll: (f) => checkedPoll(f, deps),
    blockingPoll: (f) => checkedPoll(f, deps),
    ioctl: (f) =>
      pathless(pty ? ptyIoctl(f, { fs: deps.fs, heap: deps.heap, kernel: pty }) : f, deps),
  };
}

function keepingNames(Fs: ProcessFs, stream: ProcessStream, list: () => number): number {
  const { lookupNode } = Fs;
  if (!lookupNode) return list();
  const forListing: typeof lookupNode = (parent, name) => {
    const listed = (parent as object) === stream.node;
    const typed = listed ? (parent as unknown as LiveFsNode).live?.types?.get(name) : undefined;
    if (typed)
      return {
        id: typed.ino ?? inodeOf(`${stream.path}/${name}`),
        mode: modeFromStat(typed),
      } as unknown as LiveFsNode;
    Fs.lookupNode = lookupNode;
    try {
      return lookupNode.call(Fs, parent, name);
    } catch (err) {
      if (!listed || errnoOf(err) !== wasiErrno('ENOENT')) throw err;
      const gone = { id: inodeOf(`${stream.path}/${name}`), mode: S_IFREG };
      return gone as unknown as LiveFsNode;
    } finally {
      Fs.lookupNode = forListing;
    }
  };
  Fs.lookupNode = forListing;
  try {
    return list();
  } finally {
    Fs.lookupNode = lookupNode;
  }
}

function checkedPoll(original: GlueSyscall, deps: CloexecDeps): GlueSyscall {
  return (ptr, n, timeout, ...rest) => {
    const heap = deps.heap();
    const fs = deps.fs();
    if (!fs || !heap || (rest[0] && !deps.finishPoll)) return original(ptr, n, timeout, ...rest);
    const view = new DataView(heap.buffer);
    const invalid: number[] = [];
    for (let i = 0; i < n; i++) {
      const at = ptr + 8 * i;
      const fd = view.getInt32(at, true);
      if (fd < 0) continue;
      const stream = fs.getStream(fd);
      if (!stream || stream.flags & O_PATH) invalid.push(i);
    }
    if (!invalid.length) return original(ptr, n, timeout, ...rest);
    const saved = invalid.map((i) => view.getInt32(ptr + i * 8, true));
    for (const i of invalid) view.setInt32(ptr + i * 8, -1, true);
    try {
      const ready = original(ptr, n, 0, 0, 0);
      if (ready < 0) return ready;
      for (const i of invalid) view.setInt16(ptr + i * 8 + 6, 0x20, true);
      const count = ready + invalid.length;
      if (!rest[0]) return count;
      deps.finishPoll!(rest[0], rest[1], count);
      return 0;
    } finally {
      invalid.forEach((i, k) => {
        view.setInt32(ptr + i * 8, saved[k] as number, true);
      });
    }
  };
}

function kernelTimer(setitimer: GlueSyscall, timer: { arm(ms: number): void }): GlueSyscall {
  return (which, ms) => {
    if (which !== 0) return setitimer(which, ms);
    timer.arm(ms ?? 0);
    return 0;
  };
}

function syscallOf(glue: GlueSyscalls, name: string, value: unknown): SyscallName | undefined {
  const names = Object.keys(IMPORT_NAMES) as SyscallName[];
  const own = names.find((key) => glue[key] !== undefined && glue[key] === value);
  if (own) return own;

  return typeof value === 'function'
    ? names.find((key) => glue[key] !== undefined && IMPORT_NAMES[key] === name)
    : undefined;
}

export function wrapCloexecSyscalls(
  imports: WebAssembly.Imports,
  glue: GlueSyscalls | undefined,
  deps: CloexecDeps
): void {
  if (!glue) return;
  const factories = wrapperFactories(
    glue.finishPoll ? { ...deps, finishPoll: glue.finishPoll } : deps
  );
  const seen = new Set<object>();
  for (const namespace of Object.values(imports)) {
    if (!namespace || typeof namespace !== 'object' || seen.has(namespace)) continue;
    seen.add(namespace);
    for (const [name, value] of Object.entries(namespace)) {
      const key = syscallOf(glue, name, value);
      const wrap = key && factories[key];
      if (wrap) namespace[name] = wrap(value as GlueSyscall);
    }
  }
}

const EBADF = 8;
const AT_SYMLINK_NOFOLLOW = 0x100;
const EMSCRIPTEN_EPERM = 63;

interface UtimeNode {
  node_ops: {
    setattr?(node: UtimeNode, attr: { atime: number | null; mtime: number | null }): void;
  };
}

interface UtimeFs {
  utime?(path: string, atime: number | null, mtime: number | null): void;
  lookupPath?(path: string, opts: { follow: boolean }): { node: UtimeNode };
  ErrnoError?: new (errno: number) => Error;
}

export const O_PATH = 0o10000000;

type StreamCall = (stream: ProcessStream, ...rest: unknown[]) => unknown;
type FdCall = (fd: number, ...rest: unknown[]) => unknown;

interface PathOnlyFs {
  getStream(fd: number): ProcessStream | null;
  ErrnoError: new (errno: number) => Error;
  read?: StreamCall;
  write?: StreamCall;
  llseek?: StreamCall;
  mmap?: StreamCall;
  ftruncate?: FdCall;
  fchmod?: FdCall;
  fchown?: FdCall;
}

const STREAM_CALLS = ['read', 'write', 'llseek'] as const;
const FD_CALLS = ['ftruncate', 'fchmod', 'fchown'] as const;

export function refusePathOnly(Fs: ProcessFs): void {
  const fs = Fs as unknown as PathOnlyFs;
  const refuse = (flags: number | undefined) => {
    if ((flags ?? 0) & O_PATH) throw new fs.ErrnoError(EBADF);
  };
  for (const name of STREAM_CALLS) {
    const own = fs[name];
    if (typeof own !== 'function') continue;
    fs[name] = (stream, ...rest) => {
      refuse(stream?.flags);
      return own.call(fs, stream, ...rest);
    };
  }
  for (const name of FD_CALLS) {
    const own = fs[name];
    if (typeof own !== 'function') continue;
    fs[name] = (fd, ...rest) => {
      refuse(fs.getStream(fd)?.flags);
      return own.call(fs, fd, ...rest);
    };
  }
}

interface MayOpenFs {
  mayOpen?(node: { mode: number }, flags: number): number;
  isLink?(mode: number): boolean;
}

export function pathOpensLinks(Fs: ProcessFs): void {
  const fs = Fs as unknown as MayOpenFs;
  const { mayOpen, isLink } = fs;
  if (!mayOpen || !isLink) return;
  fs.mayOpen = (node, flags) => (flags & O_PATH ? 0 : mayOpen.call(fs, node, flags));
}

type Syscall = (...args: number[]) => number;

export interface KernelImports {
  openat?: unknown;
  chdir?: unknown;
  chmod?: unknown;
  stat64?: unknown;
  lstat64?: unknown;
  statfs64?: unknown;
  rmdir?: unknown;
  open?: unknown;
  rename?: unknown;
  renameat?: unknown;
  renameat2?: unknown;
  mkdir?: unknown;
  mknod?: unknown;
  symlink?: unknown;
  link?: unknown;
  mkdirat?: unknown;
  mknodat?: unknown;
  umask?: unknown;
  prlimit64?: unknown;
  fchdir?: unknown;
  fchmodat?: unknown;
  fchmodat2?: unknown;
  fchownat?: unknown;
  unlinkat?: unknown;
  newfstatat?: unknown;
  readlinkat?: unknown;
  faccessat?: unknown;
  linkat?: unknown;
  truncate64?: unknown;
  fallocate?: unknown;
  symlinkat?: unknown;
  uname?: unknown;
  utimensat?: unknown;
  getppid?: unknown;
  resizeHeap?: unknown;
  fdWrite?: unknown;
  fdRead?: unknown;
  sleepMs?: unknown;
  flock?: unknown;
  getcwd?: unknown;
  spawnCapture?: unknown;
  execve?: unknown;
  bind?: unknown;
  mount?: unknown;
  umount2?: unknown;
  addrCall?: unknown;
}

export const LITERALS: Readonly<Record<keyof KernelImports, string>> = {
  openat: '__syscall_openat',
  chdir: '__syscall_chdir',
  chmod: '__syscall_chmod',
  stat64: '__syscall_stat64',
  lstat64: '__syscall_lstat64',
  statfs64: '__syscall_statfs64',
  rmdir: '__syscall_rmdir',
  open: '__syscall_open',
  rename: '__syscall_rename',
  renameat: '__syscall_renameat',
  renameat2: '__syscall_renameat2',
  mkdir: '__syscall_mkdir',
  mknod: '__syscall_mknod',
  symlink: '__syscall_symlink',
  link: '__syscall_link',
  mkdirat: '__syscall_mkdirat',
  mknodat: '__syscall_mknodat',
  umask: '__syscall_umask',
  prlimit64: '__syscall_prlimit64',
  fchdir: '__syscall_fchdir',
  fchmodat: '__syscall_fchmodat',
  fchmodat2: '__syscall_fchmodat2',
  fchownat: '__syscall_fchownat',
  unlinkat: '__syscall_unlinkat',
  newfstatat: '__syscall_newfstatat',
  readlinkat: '__syscall_readlinkat',
  faccessat: '__syscall_faccessat',
  linkat: '__syscall_linkat',
  truncate64: '__syscall_truncate64',
  fallocate: '__syscall_fallocate',
  symlinkat: '__syscall_symlinkat',
  uname: '__syscall_uname',
  utimensat: '__syscall_utimensat',
  getppid: 'slicc_getppid_js',
  resizeHeap: 'emscripten_resize_heap',
  fdWrite: 'fd_write',
  fdRead: 'fd_read',
  sleepMs: 'slicc_sleep_ms',
  flock: '__syscall_flock',
  getcwd: '__syscall_getcwd',
  spawnCapture: 'slicc_spawn_capture_js',
  execve: 'slicc_execve_js',
  bind: 'slicc_bind_js',
  mount: 'slicc_mount_js',
  umount2: 'slicc_umount2_js',
  addrCall: 'slicc_addr_call_js',
};

const originals = new WeakMap<Syscall, Syscall>();

function sameImport(value: unknown, expected: unknown): boolean {
  return (
    value === expected ||
    (typeof value === 'function' && originals.get(value as Syscall) === expected)
  );
}

function literalImport(key: string, literal: string): boolean {
  return (
    key === literal ||
    (literal.startsWith('__syscall_') &&
      /^_{1,3}syscall_/.test(key) &&
      key.replace(/^_+/, '') === literal.slice(2))
  );
}

function importKeys(
  namespace: WebAssembly.ModuleImports,
  name: keyof KernelImports,
  glue: KernelImports | undefined
): string[] {
  const own = glue?.[name];
  const literal = LITERALS[name];
  return Object.keys(namespace).filter(
    (key) =>
      typeof namespace[key] === 'function' &&
      (literalImport(key, literal) ||
        (typeof own === 'function' && sameImport(namespace[key], own)))
  );
}

export function wrapImport(
  imports: WebAssembly.Imports,
  name: keyof KernelImports,
  glue: KernelImports | undefined,
  wrap: (original: Syscall) => Syscall,
  optional = false
): void {
  let wrapped = false;
  for (const ns of namespaces(imports)) {
    for (const key of importKeys(ns, name, glue)) {
      const current = ns[key] as Syscall;
      const next = wrap(current);
      originals.set(next, originals.get(current) ?? current);
      ns[key] = next;
      wrapped = true;
    }
  }
  if (!wrapped && !optional && typeof glue?.[name] === 'function') {
    throw new Error(`slicc-kernel cannot find the glue's ${LITERALS[name]} among its imports`);
  }
}

const AF_UNIX = 1;

const NAMED: ReadonlyArray<[keyof KernelImports, (args: number[]) => Array<number | undefined>]> = [
  ['spawnCapture', ([file, , , cwd]) => [file, cwd]],
  ['execve', ([file]) => [file]],
  ['bind', ([, family, , , path]) => [family === AF_UNIX ? path : 0]],
  ['mount', ([source, target]) => [source, target]],
  ['umount2', ([target]) => [target]],
];

export function refuseInvalidNames(
  imports: WebAssembly.Imports,
  memory: () => WebAssembly.Memory | undefined,
  glue?: KernelImports
): void {
  for (const [name, named] of NAMED)
    wrapImport(
      imports,
      name,
      glue,
      (own) =>
        (...args) => {
          for (const ptr of named(args)) {
            const heap = memory();
            if (ptr && heap && invalidNameAt(new Uint8Array(heap.buffer), ptr))
              return -wasiErrno('EILSEQ');
          }
          return own(...args);
        },
      true
    );
}

const SUN_AT = 12;

export interface SocketNames {
  given?: string | undefined;
  seen?: string | undefined;
}

export function rawSocketPaths(
  imports: WebAssembly.Imports,
  memory: () => WebAssembly.Memory | undefined,
  names: () => SocketNames | undefined,
  glue?: KernelImports
): void {
  const heapOf = () => {
    const heap = memory();
    return heap && new Uint8Array(heap.buffer);
  };
  wrapImport(
    imports,
    'bind',
    glue,
    (own) =>
      (...args) => {
        const [, family, , length = 0, ptr = 0] = args;
        const [heap, named] = [heapOf(), names()];
        const at = ptr >>> 0;
        const abstract = family === AF_UNIX && length > 0 && length <= SUN_PATH && heap?.[at] === 0;
        if (!abstract || !named) return own(...args);
        named.given = decodeName(heap.subarray(at, at + length));
        try {
          return own(...args);
        } finally {
          named.given = undefined;
        }
      },
    true
  );
  wrapImport(
    imports,
    'addrCall',
    glue,
    (own) => (op, fd, arg, out) => {
      const result = own(op, fd, arg, out);
      const seen = result < 0 ? undefined : names()?.seen;
      if (seen !== undefined) heapOf()?.set(socketBytes(seen), (out >>> 0) + SUN_AT);
      return result;
    },
    true
  );
}

export interface UmaskDeps {
  initial: number;
  memory(): WebAssembly.Memory | undefined;
  set(mask: number): void;
  glue?: KernelImports | undefined;
}

export function kernelUmask(imports: WebAssembly.Imports, deps: UmaskDeps): void {
  let umask = deps.initial & 0o777;
  const { glue } = deps;
  wrapImport(imports, 'openat', glue, (openat) => (dirfd, path, flags, varargs) => {
    const memory = deps.memory();
    if (flags & O_PATH) flags &= O_PATH | O_CLOEXEC | 0o200000 | 0o400000;
    if (flags & O_CREAT && varargs && memory) new Int32Array(memory.buffer)[varargs >> 2] &= ~umask;
    return openat(dirfd, path, flags, varargs);
  });
  wrapImport(
    imports,
    'mkdirat',
    glue,
    (mkdirat) => (dirfd, path, mode) => mkdirat(dirfd, path, mode & ~umask)
  );
  wrapImport(
    imports,
    'mknodat',
    glue,
    (mknodat) => (dirfd, path, mode, dev) => mknodat(dirfd, path, mode & ~umask, dev)
  );
  wrapImport(imports, 'open', glue, (own) => (path, flags, mode) => {
    const memory = deps.memory();
    if (flags & O_CREAT && mode && memory) new Int32Array(memory.buffer)[mode >> 2] &= ~umask;
    return own(path, flags, mode);
  });
  wrapImport(imports, 'mkdir', glue, (own) => (path, mode) => own(path, mode & ~umask));
  wrapImport(imports, 'mknod', glue, (own) => (path, mode, dev) => own(path, mode & ~umask, dev));
  wrapImport(imports, 'umask', glue, (own) => {
    own(umask);
    return (mask) => {
      const old = umask;
      umask = mask & 0o777;
      own(umask);
      deps.set(umask);
      return old;
    };
  });
}

export function kernelPrlimit(
  imports: WebAssembly.Imports,
  glue: KernelImports | undefined,
  deps: { memory(): WebAssembly.Memory | undefined; call(req: PrlimitRequest): Rlimit }
): void {
  const prlimit: Syscall = (pid = 0, resource = -1, next = 0, old = 0) => {
    const memory = deps.memory();
    if (!memory) return -wasiErrno('EFAULT');
    try {
      prlimitAt(() => new DataView(memory.buffer), deps.call, { pid, resource, next, old });
      return 0;
    } catch (err) {
      return err instanceof RangeError ? -wasiErrno('EFAULT') : -errnoOf(err);
    }
  };
  wrapImport(imports, 'prlimit64', glue, () => prlimit, true);
}

function lowestFree(Fs: ProcessFs, top: number, count: number): number | undefined {
  let found = 0;
  for (let fd = 0; fd < top; fd++) if (!Fs.getStream(fd) && ++found === count) return fd;
  return undefined;
}

export function limitStreams(Fs: ProcessFs, nofile: () => number, pipes?: ProcessPipeFs): void {
  const full = () => new Fs.ErrnoError(wasiErrno('EMFILE'));
  const create = Fs.createStream.bind(Fs);
  Fs.createStream = (stream, fd) => {
    const top = nofile();
    if ((fd !== undefined && fd !== -1) || top === Infinity) return create(stream, fd);
    const at = lowestFree(Fs, top, 1);
    if (at === undefined) throw full();
    return create(stream, at);
  };
  if (!pipes) return;
  const createPipe = pipes.createPipe.bind(pipes);
  pipes.createPipe = () => {
    const top = nofile();
    if (top !== Infinity && lowestFree(Fs, top, 2) === undefined) throw full();
    return createPipe();
  };
}

const UTIME_NOW = 0x3fffffff;
const UTIME_OMIT = 0x3ffffffe;

function touching(times: number, memory: WebAssembly.Memory | undefined): boolean {
  if (times === 0) return true;
  if (!memory) return false;
  const heap = new Int32Array(memory.buffer);
  const nsec = [heap[(times + 8) >> 2], heap[(times + 24) >> 2]];
  return nsec.every((n) => n === UTIME_NOW || n === UTIME_OMIT);
}

function touch<T>(Fs: TouchFs | undefined, on: boolean, run: () => T): T {
  if (!Fs || !on) return run();
  Fs.sliccTouch = true;
  try {
    return run();
  } finally {
    Fs.sliccTouch = undefined;
  }
}

interface TouchFs {
  sliccTouch?: boolean;
}

export function noFollowUtimes(
  imports: WebAssembly.Imports,
  fs: () => ProcessFs | undefined,
  glue?: unknown,
  memory: () => WebAssembly.Memory | undefined = () => undefined
): void {
  wrapImport(
    imports,
    'utimensat',
    { utimensat: glue },
    (utimensat) => (dirfd, path, times, flags) => {
      const api = fs();
      if (!path && (api?.getStream(dirfd)?.flags ?? 0) & O_PATH) return -EBADF;
      const Fs = api as (UtimeFs & TouchFs) | undefined;
      const on = touching(times, memory());
      const { utime, lookupPath, ErrnoError } = Fs ?? {};
      if (!Fs || !(flags & AT_SYMLINK_NOFOLLOW) || !utime || !lookupPath || !ErrnoError) {
        return touch(Fs, on, () => utimensat(dirfd, path, times, flags));
      }
      Fs.utime = (at, atime, mtime) => {
        const { node } = lookupPath.call(Fs, at, { follow: false });
        if (!node.node_ops.setattr) throw new ErrnoError(EMSCRIPTEN_EPERM);
        node.node_ops.setattr(node, { atime, mtime });
      };
      try {
        return touch(Fs, on, () => utimensat(dirfd, path, times, flags));
      } finally {
        Fs.utime = utime;
      }
    }
  );
}

type AsyncImport = ((...args: number[]) => unknown) & { isAsync?: boolean };

function errnoOf(err: unknown): number {
  const { errno, code } = (err ?? {}) as { errno?: unknown; code?: unknown };
  if (typeof errno === 'number') return errno;
  if (typeof code === 'string') return wasiErrno(code);
  throw err;
}

function persistsItself(stream: ProcessStream): boolean {
  const type = stream.node.mount?.type as { syncfs?: unknown } | undefined;
  return typeof type?.syncfs === 'function';
}

export interface FdImports {
  fd_sync?: unknown;
  fd_pread?: unknown;
  fd_pwrite?: unknown;
}

function namespaces(imports: WebAssembly.Imports): WebAssembly.ModuleImports[] {
  const seen = new Set<WebAssembly.ModuleImports>();
  for (const namespace of Object.values(imports)) {
    if (namespace && typeof namespace === 'object') seen.add(namespace);
  }
  return [...seen];
}

function keyOf(
  namespace: WebAssembly.ModuleImports,
  name: keyof FdImports,
  glue: FdImports | undefined
): string | undefined {
  const own = glue?.[name];
  const found =
    typeof own === 'function'
      ? Object.keys(namespace).find((k) => namespace[k] === own)
      : undefined;
  return found ?? (typeof namespace[name] === 'function' ? name : undefined);
}

export function syncFsync(
  imports: WebAssembly.Imports,
  fs: () => ProcessFs | undefined,
  glue?: FdImports
): void {
  for (const namespace of namespaces(imports)) {
    const key = keyOf(namespace, 'fd_sync', glue);
    const original = key === undefined ? undefined : (namespace[key] as AsyncImport);
    if (key === undefined || !original?.isAsync) continue;
    namespace[key] = (fd: number) => {
      const stream = fs()?.getStream(fd);
      if (!stream || stream.flags & O_PATH) return EBADF;
      if (persistsItself(stream)) return original(fd);
      try {
        const result = stream.stream_ops.fsync?.(stream);
        return typeof result === 'number' ? result : 0;
      } catch (err) {
        return errnoOf(err);
      }
    };
  }
}

type Positional = (...args: (number | bigint)[]) => number;

interface PositionalDeps {
  glue?: FdImports | undefined;
  fs: () => ProcessFs | undefined;
  sys: Pick<ProcessSys, 'pread' | 'pwrite'>;
  memory: () => WebAssembly.Memory | undefined;
}

function offsetOf(rest: (number | bigint)[]): number | undefined {
  const at =
    rest.length >= 3
      ? Number(rest[1]) * 2 ** 32 + (Number(rest[0]) >>> 0)
      : Number(BigInt.asIntN(64, BigInt(rest[0])));
  return at >= 0 && Number.isSafeInteger(at) ? at : undefined;
}

function readInto(sys: PositionalDeps['sys'], kfd: number, target: Uint8Array, at: number): number {
  let done = 0;
  while (done < target.length) {
    const got = sys.pread?.(kfd, target.length - done, at + done) ?? new Uint8Array(0);
    if (got.length === 0) break;
    target.set(got, done);
    done += got.length;
  }
  return done;
}

function positioned(original: Positional, write: boolean, deps: PositionalDeps): Positional {
  return (fd, iov, iovcnt, ...rest) => {
    const stream = deps.fs()?.getStream(Number(fd));
    if (stream && stream.flags & O_PATH) return EBADF;
    const memory = deps.memory();
    const kfd =
      stream?.sliccKernelFile || stream?.sliccKernelData ? stream.sliccKernelFd : undefined;
    if (kfd === undefined || !memory || !(write ? deps.sys.pwrite : deps.sys.pread)) {
      return original(fd, iov, iovcnt, ...rest);
    }
    const at = offsetOf(rest);
    if (at === undefined) return wasiErrno('EINVAL');
    const view = new DataView(memory.buffer);
    let done = 0;
    try {
      for (let i = 0; i < Number(iovcnt); i++) {
        const ptr = view.getUint32(Number(iov) + i * 8, true);
        const len = view.getUint32(Number(iov) + i * 8 + 4, true);
        const part = new Uint8Array(memory.buffer, ptr, len);
        const moved = write
          ? (deps.sys.pwrite?.(kfd, part.slice(), at + done) ?? 0)
          : readInto(deps.sys, kfd, part, at + done);
        done += moved;
        if (moved < len) break;
      }
    } catch (err) {
      return errnoOf(err);
    }
    view.setUint32(Number(rest[rest.length - 1]), done, true);
    return 0;
  };
}

export function positionalIo(imports: WebAssembly.Imports, deps: PositionalDeps): void {
  for (const namespace of namespaces(imports)) {
    for (const [name, write] of [
      ['fd_pread', false],
      ['fd_pwrite', true],
    ] as const) {
      const key = keyOf(namespace, name, deps.glue);
      if (key !== undefined) {
        namespace[key] = positioned(namespace[key] as Positional, write, deps);
      }
    }
  }
}

const PROT_WRITE = 2;
const MAP_PRIVATE = 2;
const MAP_TYPE = 0xf;
const O_WRONLY = 1;
const MAP_ALIGN = 65536;

type Mmap = (
  stream: ProcessStream,
  length: number,
  position: number,
  prot: number,
  flags: number
) => { ptr: number; allocated: boolean };

export type Memalign = (alignment: number, size: number) => number;

export interface MmapDeps {
  sys: Pick<ProcessSys, 'pread'>;
  memory: () => WebAssembly.Memory | undefined;
  memalign: () => Memalign | undefined;
}

function staging(Fs: ProcessFs, length: number): Uint8Array {
  try {
    return new Uint8Array(length);
  } catch {
    throw new Fs.ErrnoError(wasiErrno('ENOMEM'));
  }
}

export function useFileMmap(Fs: ProcessFs, deps: MmapDeps): void {
  const fs = Fs as ProcessFs & { mmap?: Mmap };
  refusePathOnly(Fs);
  const mmap = fs.mmap;
  if (typeof mmap !== 'function') return;
  fs.mmap = (stream, length, position, prot, flags) => {
    if (stream.flags & O_PATH) throw new Fs.ErrnoError(EBADF);
    const memalign = deps.memalign();
    const memory = deps.memory();
    const shared = (flags & MAP_TYPE) !== MAP_PRIVATE && (prot & PROT_WRITE) !== 0;
    const kfd = stream.sliccKernelFile ? stream.sliccKernelFd : undefined;
    if (shared && kfd !== undefined) throw new Fs.ErrnoError(wasiErrno('ENODEV'));
    if (
      (stream.stream_ops.mmap && kfd === undefined) ||
      !memalign ||
      !memory ||
      length <= 0 ||
      shared ||
      (stream.flags & O_ACCMODE) === O_WRONLY ||
      !Fs.isFile(stream.node.mode)
    ) {
      return mmap.call(fs, stream, length, position, prot, flags);
    }
    const data = staging(Fs, length);
    let done = 0;
    try {
      if (kfd !== undefined) done = readInto(deps.sys, kfd, data, position);
      else {
        for (let got = 1; done < length && got > 0; done += got) {
          got = Fs.read(stream, data, done, length - done, position + done);
        }
      }
    } catch (err) {
      throw new Fs.ErrnoError(errnoOf(err));
    }
    const size = Math.ceil(length / MAP_ALIGN) * MAP_ALIGN;
    const ptr = memalign(MAP_ALIGN, size);
    if (!ptr) throw new Fs.ErrnoError(wasiErrno('ENOMEM'));
    const target = new Uint8Array(memory.buffer, ptr, size);
    target.fill(0);
    target.set(data.subarray(0, done));
    return { ptr, allocated: true };
  };
}

export function wasmMemory(
  instance: WebAssembly.Instance,
  imports: WebAssembly.Imports
): WebAssembly.Memory | undefined {
  const isMemory = (v: unknown): v is WebAssembly.Memory => v instanceof WebAssembly.Memory;
  const exported = Object.values(instance.exports).find(isMemory);
  if (exported) return exported;
  for (const namespace of Object.values(imports)) {
    const found = Object.values(namespace ?? {}).find(isMemory);
    if (found) return found;
  }
  return undefined;
}

function absoluteOf(path: string, cwd: string): string {
  const parts: string[] = [];
  for (const part of `${path.startsWith('/') ? '' : cwd}/${path}`.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return `/${parts.join('/')}`;
}

export function fdOfPath(
  Fs: ProcessFs,
  path: string,
  cwd?: string,
  create?: 'entry' | 'open'
): number | undefined {
  if (cwd === undefined) path = Fs.sliccCwdOperand?.(path) ?? path;
  const alias = descriptorPath(path, cwd ?? (path.startsWith('/') ? '/' : Fs.cwd()), Fs.sliccPid);
  if (!alias?.tail) return alias?.fd;
  if (create && /^\/+$/.test(alias.tail)) {
    if (create === 'open') throw new Fs.ErrnoError(wasiErrno('EISDIR'));
    if (Fs.getStream(alias.fd)) throw new Fs.ErrnoError(wasiErrno('EEXIST'));
    return undefined;
  }
  const stream = Fs.getStream(alias.fd);
  if (!stream) throw new Fs.ErrnoError(wasiErrno('ENOENT'));
  if (stream.sliccDirectory) return undefined;
  const mode = (Fs.fstat?.(alias.fd) as { mode?: number } | undefined)?.mode ?? stream.node.mode;
  if (!Fs.isDir(mode)) throw new Fs.ErrnoError(wasiErrno('ENOTDIR'));
  return /^(?:\/|\/\.)+$/.test(alias.tail) ? alias.fd : undefined;
}

const LINK_MODE = 0o120700;

function syntheticAttr(mode: number, ino: number, owner?: ProcOwner): object {
  const now = new Date();
  return {
    dev: 1,
    ino,
    mode,
    nlink: 1,
    uid: owner?.uid ?? 0,
    gid: owner?.gid ?? 0,
    rdev: 0,
    size: 0,
    atime: now,
    mtime: now,
    ctime: now,
    blksize: 4096,
    blocks: 0,
  };
}

interface FdDirNode {
  id?: number;
  mode?: number;
  sliccFd?: number;
  stream_ops?: object;
  node_ops?: {
    lookup?: (parent: FdDirNode, name: string) => FdDirNode;
    readlink?: () => string;
    getattr?: (node: FdDirNode) => object;
  };
}

function describeFdDir(Fs: ProcessFs, owner?: () => ProcOwner): void {
  let dir: FdDirNode | undefined;
  try {
    dir = Fs.lookupPath?.('/proc/self/fd', { follow: true })?.node as FdDirNode | undefined;
  } catch {
    return;
  }
  const ops = dir?.node_ops;
  const lookup = ops?.lookup;
  if (!dir || !lookup || ops.getattr) return;
  dir.node_ops = {
    ...ops,
    getattr: () => syntheticAttr(PROC_FD_DIR_MODE, 1, owner?.()),
    lookup: (parent, name) => {
      const entry = lookup(parent, name);
      const stream = Fs.getStream(Number(name));
      const lease = stream?.sliccDirectory;
      const scoped = stream?.node as LiveFsNode | undefined;
      const link = stream?.sliccLink;
      entry.node_ops = {
        ...entry.node_ops,
        ...(lease
          ? { readlink: () => lease.name() }
          : scoped?.live && leaseOf(scoped)
            ? { readlink: () => liveNodePath(scoped) }
            : link
              ? { readlink: () => link(stream) }
              : {}),
        getattr: () => syntheticAttr(LINK_MODE, entry.id ?? 0, owner?.()),
      };
      return Object.assign(entry, { mode: CHAR_DEVICE, sliccFd: Number(name), stream_ops: {} });
    },
  };
}

interface DeviceFs {
  analyzePath?: (path: string) => { exists: boolean };
  registerDevice?: (dev: number, ops: object) => void;
  mkdev?: (path: string, mode: number, dev: number) => unknown;
  makedev?: (major: number, minor: number) => number;
}

const CHAR_DEVICE = 0o20666;

export function useZeroDevices(Fs: ProcessFs): void {
  const { analyzePath, registerDevice, mkdev, makedev } = Fs as unknown as DeviceFs;
  if (!analyzePath || !registerDevice || !mkdev || !makedev) return;
  const zeros = (_s: unknown, buffer: Uint8Array, offset: number, length: number) => {
    buffer.fill(0, offset, offset + length);
    return length;
  };
  const devices = [
    ['/dev/zero', 5, (_s: unknown, _b: Uint8Array, _o: number, length: number) => length],
    [
      '/dev/full',
      7,
      (_s: unknown, _b: Uint8Array, _o: number, length: number) => {
        if (length > 0) throw new Fs.ErrnoError(wasiErrno('ENOSPC'));
        return 0;
      },
    ],
  ] as const;
  for (const [path, minor, write] of devices) {
    if (analyzePath.call(Fs, path).exists) continue;
    const dev = makedev.call(Fs, 1, minor);
    registerDevice.call(Fs, dev, { read: zeros, write, llseek: () => 0 });
    mkdev.call(Fs, path, CHAR_DEVICE, dev);
  }
}

interface RemovalFs {
  unlink?(path: string): void;
  rmdir?(path: string): void;
  sliccCred?: { euid: number };
}

interface FifoOpenFs {
  sliccOpenFifo?: (stream: ProcessStream, path: string) => void;
  open?: (path: unknown, flags: unknown, ...rest: unknown[]) => unknown;
  lookupPath?: (path: string, opts?: { follow?: boolean }) => { node: { mode: number } };
}

const O_TRUNC = 0o1000;
const S_IFMT_BITS = 0o170000;
const S_IFIFO_BITS = 0o010000;

function namesFifo(fs: FifoOpenFs, path: string, flags: number): boolean {
  try {
    const { node } = fs.lookupPath?.(path, { follow: true }) ?? { node: { mode: 0 } };
    return (node.mode & S_IFMT_BITS) === S_IFIFO_BITS;
  } catch (err) {
    const { errno, code } = (err ?? {}) as { errno?: unknown; code?: unknown };
    const errnum = typeof errno === 'number' ? errno : wasiErrno(String(code));
    if (REFUSED.has(errnum) && (flags & OWN_ERRORS) === 0) throw err;
    return false;
  }
}

const REFUSED: ReadonlySet<number> = new Set([wasiErrno('EACCES'), wasiErrno('EPERM')]);
const OWN_ERRORS = 0o200 | 0o400000;

export function useFifoOpens(
  Fs: ProcessFs,
  attach?: (stream: ProcessStream, path: string) => void
): void {
  const fs = Fs as unknown as FifoOpenFs;
  if (attach) fs.sliccOpenFifo = attach;
  const open = fs.open;
  if (typeof open !== 'function' || typeof fs.lookupPath !== 'function') return;
  fs.open = (path, flags, ...rest) => {
    const truncates = typeof path === 'string' && typeof flags === 'number' && flags & O_TRUNC;
    const kept =
      truncates && namesFifo(fs, path as string, flags as number)
        ? (flags as number) & ~O_TRUNC
        : flags;
    return open.call(Fs, path, kept, ...rest);
  };
}

export function useDevRemoval(Fs: ProcessFs): void {
  useGeneratedNames(Fs);
  const fs = Fs as unknown as RemovalFs;
  for (const name of ['unlink', 'rmdir'] as const) {
    const remove = fs[name];
    if (typeof remove !== 'function') continue;
    fs[name] = (path: string) => {
      path = Fs.sliccCwdOperand?.(path) ?? path;
      const cwd = path.startsWith('/') ? '/' : Fs.cwd();
      fdOfPath(Fs, path, cwd);
      const dir = Fs.sliccDirectoryAlias?.(path, cwd);
      const refused = devRemoval(
        absoluteOf(dir ? dir.current + dir.suffix : path, cwd),
        fs.sliccCred
      );
      if (refused) throw new Fs.ErrnoError(wasiErrno(refused));
      remove.call(Fs, path);
    };
  }
}

function linkStdio(Fs: ProcessFs): void {
  const { unlink, symlink } = Fs as { unlink?: (path: string) => void } & ProcessFs;
  if (!unlink || !symlink) return;
  for (const [fd, name] of ['stdin', 'stdout', 'stderr'].entries()) {
    try {
      unlink.call(Fs, `/dev/${name}`);
    } catch {}
    try {
      symlink.call(Fs, `/proc/self/fd/${fd}`, `/dev/${name}`);
    } catch {}
  }
}

function separateCopy(fs: ProcessFs, original: ProcessStream, flags: number): ProcessStream {
  const copy = fs.dupStream(original, -1);
  copy.shared = { ...original.shared };
  copy.flags = flags;
  copy.position = 0;
  copy.ungotten = [];
  copy.error = false;
  return copy;
}

function reopenDetached(fs: ProcessFs, original: ProcessStream, flags: number): ProcessStream {
  if (flags & 0o200000) throw new fs.ErrnoError(wasiErrno('ENOTDIR'));
  if (!(flags & O_PATH)) {
    const node = original.node as unknown as LiveFsNode;
    checkLiveInode(fs, node, 'open', flags);
    if (flags & O_TRUNC) node.node_ops.truncateDetached(node);
  }
  const copy = separateCopy(
    fs,
    original,
    flags & O_PATH ? O_PATH : flags & (O_ACCMODE | STATUS_FLAGS)
  );
  setCloseOnExec(copy, !!(flags & O_CLOEXEC));
  return copy;
}

function removedStream(fs: ProcessFs, stream: ProcessStream, path: string) {
  const removed = removedDirectory(stream);
  if (!removed) return undefined;
  try {
    return fs.createStream({
      ...removed,
      path,
      flags: O_PATH,
      seekable: true,
      position: 0,
      ungotten: [],
      error: false,
    });
  } catch (err) {
    removed.sliccDirectory.release();
    throw err;
  }
}

function fdLink(
  fs: ProcessFs,
  lookup: NonNullable<ProcessFs['lookupPath']>,
  path: string
): ProcessStream {
  const node = lookup(path, { follow: false }).node as ProcessStream['node'];
  if ((node as FdDirNode).sliccFd !== undefined) node.mode = LINK_MODE;
  node.mode ??= LINK_MODE;
  return fs.createStream({
    node,
    path,
    flags: O_PATH,
    seekable: false,
    position: 0,
    stream_ops: {},
    ungotten: [],
    error: false,
  });
}

function reopenLive(
  Fs: ProcessFs,
  stream: ProcessStream,
  flags: number,
  mode: number | undefined,
  open: ProcessFs['open']
): ProcessStream | undefined {
  const node = stream.node as unknown as LiveFsNode;
  if (stream.sliccKernelFile || !node.live || !Fs.isFile(node.mode)) return undefined;
  if (flags & O_CREAT && flags & O_EXCL) throw new Fs.ErrnoError(wasiErrno('EEXIST'));
  if (flags & 0o400000) throw new Fs.ErrnoError(wasiErrno('ELOOP'));
  if (node.live.orphan) return reopenDetached(Fs, stream, flags);
  const scoped = directoryView(node);
  const at = liveNodePath(node);
  const alias = Fs.sliccDirectoryAlias;
  if (scoped && alias)
    Fs.sliccDirectoryAlias = (p, ...args) => (p === at ? scoped : alias(p, ...args));
  try {
    if (Fs.lookupPath?.(at, { follow: true }).node !== node)
      throw new Fs.ErrnoError(wasiErrno('ESTALE'));
    return open(at, flags & ~O_CREAT, mode);
  } finally {
    if (scoped && alias) Fs.sliccDirectoryAlias = alias;
  }
}

function refuseDirectoryWrite(Fs: ProcessFs, stream: ProcessStream, flags: number): void {
  if (!Fs.isDir(stream.node.mode) || !(flags & O_ACCMODE || flags & (O_CREAT | O_TRUNC))) return;
  if (flags & O_CREAT && flags & O_EXCL) throw new Fs.ErrnoError(wasiErrno('EEXIST'));
  if (flags & 0o400000) throw new Fs.ErrnoError(wasiErrno('ELOOP'));
  throw new Fs.ErrnoError(wasiErrno('EISDIR'));
}

export function useDevFd(
  Fs: ProcessFs,
  reopen?: (stream: ProcessStream, flags: number) => ProcessStream | undefined,
  owner?: () => ProcOwner
): void {
  if (typeof Fs.open !== 'function') return;
  try {
    Fs.symlink?.('/proc/self/fd', '/dev/fd');
  } catch {}
  linkStdio(Fs);
  describeFdDir(Fs, owner);
  const fdOf = (path: unknown): number | undefined =>
    typeof path === 'string' ? fdOfPath(Fs, path) : undefined;
  const lookup = Fs.lookupPath?.bind(Fs);
  if (lookup)
    Fs.lookupPath = (path, opts) => {
      fdOf(path);
      return lookup(path, opts);
    };
  const target = (fd: number): ProcessStream => {
    const stream = Fs.getStream(fd);
    if (!stream) throw new Fs.ErrnoError(wasiErrno('EBADF'));
    return stream;
  };
  const open = Fs.open.bind(Fs);
  const pathOnly = (stream: ProcessStream, path: string, flags: number, mode?: number) => {
    if (flags & 0o400000) return lookup ? fdLink(Fs, lookup, path) : open(path, flags, mode);
    if (stream.sliccDirectory) return removedStream(Fs, stream, path) ?? open(path, flags, mode);
    const fresh = reopenLive(Fs, stream, flags, mode, open) ?? reopen?.(stream, flags);
    if (fresh) return fresh;
    if (flags & 0o200000 && !Fs.isDir(stream.node.mode))
      throw new Fs.ErrnoError(wasiErrno('ENOTDIR'));
    return separateCopy(Fs, stream, O_PATH);
  };
  Fs.open = (path, flags, mode) => {
    const fd = fdOf(path);
    if (fd === undefined) {
      const opened = open(path, flags, mode);
      const linked = (opened.node as FdDirNode | undefined)?.sliccFd;
      if (linked === undefined) return opened;
      Fs.closeStream(opened.fd);
      return Fs.open(`/proc/self/fd/${linked}`, flags, mode);
    }
    const stream = target(fd);
    if (typeof flags === 'number' && flags & O_PATH) {
      const copy = pathOnly(stream, path, flags, mode);
      setCloseOnExec(copy, (flags & O_CLOEXEC) !== 0);
      return copy;
    }
    if (typeof flags === 'number') {
      refuseDirectoryWrite(Fs, stream, flags);
      const fresh = reopenLive(Fs, stream, flags, mode, open);
      if (fresh) return fresh;
    }
    if (stream.sliccKernelFile && typeof flags === 'number') {
      if (flags & O_CREAT && flags & O_EXCL) throw new Fs.ErrnoError(wasiErrno('EEXIST'));
      if (flags & 0o400000) throw new Fs.ErrnoError(wasiErrno('ELOOP'));
    }
    const copy = reopen?.(stream, flags) ?? Fs.dupStream(stream, -1);
    setCloseOnExec(copy, typeof flags === 'number' && (flags & O_CLOEXEC) !== 0);
    return copy;
  };
  const { stat, fstat } = Fs;
  if (typeof stat !== 'function' || typeof fstat !== 'function') return;
  Fs.stat = (path, dontFollow) => {
    const fd = fdOf(path);
    if (fd === undefined || dontFollow) return stat.call(Fs, path, dontFollow);
    return fstat.call(Fs, fd);
  };
}

const O_ACCMODE = 0o3;
const O_CREAT = 0o100;
const O_EXCL = 0o200;

const field = (text: string) =>
  (text || 'none').replace(
    /[ \t\n\\]/g,
    (c) => `\\${c.charCodeAt(0).toString(8).padStart(3, '0')}`
  );

let pinnedRoot: string | undefined;

const rootKind = (): string => (globalThis.navigator?.storage ? 'opfs' : 'memory');

export function pinRootKind(): void {
  pinnedRoot = rootKind();
}

export function mountTable(mounts: MountLine[] = []): string {
  const root = pinnedRoot ?? rootKind();
  const lines = [`${root} / ${root} rw 0 0`, 'devfs /dev devfs rw 0 0', 'proc /proc proc rw 0 0'];
  for (const m of mounts) {
    const options = Object.entries(m.options).map(([k, v]) => (v === '' ? k : `${k}=${v}`));
    if (m.state !== 'ok') options.push(m.state);
    const access = options.includes('ro') ? [] : ['rw'];
    lines.push(
      `${field(m.source)} ${field(m.target)} ${m.type} ${[...access, ...options].join(',')} 0 0`
    );
  }
  return `${lines.join('\n')}\n`;
}

const NAME = /^[a-z_][a-z0-9_-]*$/i;

export function accounts(env: Record<string, string> = {}): { passwd: string; group: string } {
  const user = env.USER ?? 'web_user';
  const name = NAME.test(user) && user !== 'root' ? user : 'user';
  const home = env.HOME || '/home';
  return {
    passwd: `root:x:0:0:root:/root:/bin/sh\n${name}:x:1000:1000:${name}:${home}:/bin/bash\n`,
    group: `root:x:0:\n${name}:x:1000:\n`,
  };
}

export function useMounts(Fs: ProcessFs, env: Record<string, string> = {}, live = false): void {
  const { writeFile, mkdirTree } = Fs;
  if (typeof Fs.open !== 'function' || typeof writeFile !== 'function') return;
  const { passwd, group } = accounts(env);
  const backing: Record<string, string> = { '/etc/mtab': '/proc/mounts' };
  const defaults: Record<string, string> = {};
  try {
    if (!live) writeFile.call(Fs, '/proc/mounts', mountTable());
  } catch {
    return;
  }
  try {
    mkdirTree.call(Fs, '/dev/.etc');
    const files = {
      passwd,
      group,
      hosts: hostsFile(hostnameOf(env)),
      hostname: `${hostnameOf(env)}\n`,
    };
    for (const [name, text] of Object.entries(files)) {
      writeFile.call(Fs, `/dev/.etc/${name}`, text);
      backing[`/etc/${name}`] = `/dev/.etc/${name}`;
      defaults[`/etc/${name}`] = text;
    }
  } catch {}
  const open = Fs.open.bind(Fs);
  const seed = (path: string, text: string): void => {
    let stream: ProcessStream;
    try {
      stream = open(path, O_WRONLY | O_CREAT | O_EXCL, 0o644);
    } catch {
      return;
    }
    try {
      const bytes = encodeName(text);
      Fs.write(stream, bytes, 0, bytes.length);
    } finally {
      Fs.closeStream(stream.fd);
    }
  };
  Fs.open = (path, flags, mode) => {
    const instead = backing[path];
    const text = defaults[path];
    if (text !== undefined && (flags & (O_ACCMODE | O_CREAT)) !== 0) seed(path, text);
    if (!instead || (flags & (O_ACCMODE | O_CREAT)) !== 0) return open(path, flags, mode);
    try {
      return open(path, flags, mode);
    } catch (e) {
      if ((e as { errno?: unknown })?.errno !== wasiErrno('ENOENT')) throw e;
      return open(instead, flags, mode);
    }
  };
}

const AT_FDCWD = -100;
const AT_EACCESS = 0x200;

interface AccessFs {
  sliccNameBytes?: boolean;
  sliccPathArg?(name: string): object;
  sliccOperandSize?(path: string): void;
  sliccCwdOperand?(path: string): string;
  sliccSearch?: 'access' | 'eaccess' | undefined;
  lookupPath?(path: string, opts: { follow: boolean }): { node: LiveFsNode };
  cwd?(): string;
  getStream?(fd: number): { path?: string } | null | undefined;
}

const PATH_MAX = 4096;

interface Snapshot {
  bytes: Uint8Array;
  name: string;
  original?: string;
}

function atOperand(fs: ProcessFs, fd: number, snap: Snapshot | null): Snapshot | null {
  if (
    !snap?.name ||
    snap.name.startsWith('/') ||
    fd === AT_FDCWD ||
    !fs.getStream?.(fd)?.sliccDirectory
  )
    return snap;
  const root = '/proc/self/fd/' + fd + '/';
  const bytes = new Uint8Array(root.length + snap.bytes.length);
  bytes.set(encodeName(root));
  bytes.set(snap.bytes, root.length);
  return { name: root + snap.name, bytes, original: snap.name };
}

type PathArg = number | object;

function forward(own: Syscall, ...args: PathArg[]): number {
  return Reflect.apply(own, undefined, args);
}

function capturePath(
  Fs: AccessFs,
  memory: WebAssembly.Memory,
  at: number
): Snapshot | number | null {
  if (at === 0) return null;
  const heap = new Uint8Array(memory.buffer);
  const bytes: number[] = [];
  let i = at >>> 0;
  while (bytes.length < PATH_MAX) {
    if (i >= heap.length) return -wasiErrno('EFAULT');
    const b = heap[i++] as number;
    if (b === 0) {
      const copy = new Uint8Array(bytes.length + 1);
      copy.set(bytes);
      if (!Fs.sliccNameBytes && invalidNameAt(copy, 0)) return -wasiErrno('EILSEQ');
      return { bytes: copy, name: decodeNameAt(copy, 0) };
    }
    bytes.push(b);
  }
  return -wasiErrno('ENAMETOOLONG');
}

export interface StackExports {
  _emscripten_stack_alloc?: unknown;
  _emscripten_stack_restore?: unknown;
  emscripten_stack_get_current?: unknown;
  emscripten_stack_get_free?: unknown;
  emscripten_stack_get_end?: unknown;
  __stack_low?: unknown;
}

export type Stack = () => StackExports | undefined;

function stackFloor(exports: StackExports, sp: number): number | undefined {
  if (typeof exports.emscripten_stack_get_free === 'function')
    return sp - (exports.emscripten_stack_get_free() >>> 0);
  if (typeof exports.emscripten_stack_get_end === 'function')
    return exports.emscripten_stack_get_end() >>> 0;
  if (exports.__stack_low instanceof WebAssembly.Global)
    return Number(exports.__stack_low.value) >>> 0;
  return undefined;
}

export function onStack(
  exports: StackExports | undefined,
  heap: WebAssembly.Memory,
  names: readonly (Snapshot | null)[],
  run: (ptrs: PathArg[]) => number
): number | undefined {
  const alloc = exports?._emscripten_stack_alloc;
  const restore = exports?._emscripten_stack_restore;
  const current = exports?.emscripten_stack_get_current;
  if (
    !exports ||
    typeof alloc !== 'function' ||
    typeof restore !== 'function' ||
    typeof current !== 'function'
  )
    return undefined;
  if (!(heap.buffer instanceof ArrayBuffer)) return undefined;
  const sp = current() >>> 0;
  const floor = stackFloor(exports, sp);
  if (floor === undefined) return undefined;
  const bottom = names.reduce(
    (at, name) => (name ? Math.floor((at - name.bytes.length) / 16) * 16 : at),
    sp
  );
  if (floor < 0 || bottom < floor || sp > heap.buffer.byteLength) return -wasiErrno('ENOMEM');
  try {
    const ptrs: number[] = [];
    let top = sp;
    for (const name of names) {
      const at = name ? alloc(name.bytes.length) >>> 0 : 0;
      if (name) {
        if (!at || at < floor || at + name.bytes.length > top) return -wasiErrno('ENOMEM');
        top = at;
      }
      ptrs.push(at);
    }
    names.forEach((name, i) => {
      if (name) new Uint8Array(heap.buffer).set(name.bytes, ptrs[i]);
    });
    return run(ptrs);
  } finally {
    restore(sp);
  }
}

function withOperandLengths(
  fs: AccessFs,
  names: readonly (Snapshot | null)[],
  run: () => number
): number {
  const size = fs.sliccOperandSize;
  if (!size || !names.some((n) => n?.original !== undefined)) return run();
  fs.sliccOperandSize = (p) =>
    size.call(fs, names.find((n) => n?.name === p && n.original !== undefined)?.original ?? p);
  try {
    return run();
  } finally {
    fs.sliccOperandSize = size;
  }
}

function once(
  Fs: AccessFs,
  stack: Stack,
  heap: WebAssembly.Memory,
  names: readonly (Snapshot | null)[],
  run: (ptrs: PathArg[]) => number
): number {
  const result = onStack(stack(), heap, names, run);
  if (result !== undefined) return result;
  const make = Fs.sliccPathArg;
  if (!make) return -wasiErrno('ENOTSUP');
  try {
    return run(names.map((name) => (name ? make(name.name) : 0)));
  } catch (err) {
    if (err instanceof TypeError) return -wasiErrno('ENOTSUP');
    throw err;
  }
}

function baseOf(Fs: AccessFs, dirfd: number): string {
  return dirfd === AT_FDCWD ? (Fs.cwd?.() ?? '/') : (Fs.getStream?.(dirfd)?.path ?? '/');
}

const W_ACCESS = 2;
const X_ACCESS = 1;

interface AccessCall {
  dirfd: number;
  name: string;
  amode: number;
  flags: number;
}

function readonlyRefusal(Fs: AccessFs, call: AccessCall): number {
  if (!(call.amode & W_ACCESS)) return 0;
  try {
    const abs = operandPath(Fs, call.dirfd, call.name);
    const follow = (call.flags & AT_SYMLINK_NOFOLLOW) === 0;
    const { node } = (Fs.lookupPath as NonNullable<AccessFs['lookupPath']>).call(Fs, abs, {
      follow,
    });
    const bridge = node.live ? liveBridge(node) : undefined;
    type Stat = (path: string) => { readonly?: boolean };
    const stats = bridge as { stat?: Stat; lstat?: Stat } | undefined;
    const stat = follow ? stats?.stat : stats?.lstat;
    return stat?.call(stats, liveNodePath(node)).readonly ? -wasiErrno('EROFS') : 0;
  } catch {
    return 0;
  }
}

function operandPath(Fs: AccessFs, dirfd: number, path: string): string {
  const name = dirfd === AT_FDCWD ? (Fs.sliccCwdOperand?.(path) ?? path) : path;
  return name.startsWith('/') ? name : `${baseOf(Fs, dirfd)}/${name}`;
}

function kernelChecks(Fs: AccessFs, call: AccessCall): number {
  const abs = operandPath(Fs, call.dirfd, call.name);
  const lookupPath = Fs.lookupPath as NonNullable<AccessFs['lookupPath']>;
  const { node } = lookupPath.call(Fs, abs, { follow: (call.flags & AT_SYMLINK_NOFOLLOW) === 0 });
  const bridge = node.live ? liveBridge(node) : undefined;
  if (!bridge?.owners || !bridge.access) return 0;
  const kind = call.flags & AT_EACCESS ? 'eaccess' : 'access';
  bridge.access(liveNodePath(node), call.amode, kind, (call.flags & AT_SYMLINK_NOFOLLOW) !== 0);
  return 0;
}

export function goneCwdGetcwd(
  imports: WebAssembly.Imports,
  fs: () => { sliccCwdGone?(): boolean } | undefined,
  glue?: KernelImports
): void {
  wrapImport(
    imports,
    'getcwd',
    glue,
    (own) =>
      (...args: number[]) =>
        fs()?.sliccCwdGone?.() === true ? -44 : own(...args),
    true
  );
}

const FROM_CWD = [
  'openat',
  'open',
  'chdir',
  'chmod',
  'stat64',
  'lstat64',
  'statfs64',
  'newfstatat',
  'faccessat',
  'readlinkat',
  'truncate64',
  'utimensat',
  'fchmodat',
  'fchmodat2',
  'fchownat',
  'mkdir',
  'mkdirat',
  'mknod',
  'mknodat',
  'symlink',
  'symlinkat',
  'link',
  'linkat',
  'rename',
  'renameat',
  'renameat2',
  'rmdir',
  'unlinkat',
] as const satisfies readonly (keyof KernelImports)[];

export function followCwd(
  imports: WebAssembly.Imports,
  fs: () => { sliccHeldCwd?(): string } | undefined,
  glue?: KernelImports
): void {
  const missing = -wasiErrno('ENOENT');
  for (const name of FROM_CWD)
    wrapImport(
      imports,
      name,
      glue,
      (own) =>
        (...args) => {
          const Fs = fs();
          if (!Fs?.sliccHeldCwd) return own(...args);
          return followingCwd(Fs.sliccHeldCwd, missing, () => own(...args));
        },
      true
    );
}

function checkedAccess(
  Fs: AccessFs,
  heap: WebAssembly.Memory | undefined,
  own: Syscall,
  stack: Stack,
  { dirfd, path, amode, flags }: { dirfd: number; path: number; amode: number; flags: number }
): number {
  if (!Fs.lookupPath || !heap) return own(dirfd, path, amode, flags);
  const snapshot = capturePath(Fs, heap, path);
  if (snapshot === null) return own(dirfd, 0, amode, flags);
  if (typeof snapshot === 'number') return snapshot;
  const target = atOperand(Fs as ProcessFs, dirfd, snapshot)!;
  return withOperandLengths(Fs, [target], () => {
    const call = { dirfd, name: target.name, amode: amode & 7, flags };
    const refused = readonlyRefusal(Fs, call);
    if (refused !== 0) return refused;
    const rc = once(Fs, stack, heap, [target], ([copy]) =>
      forward(own, dirfd, copy as PathArg, amode, flags)
    );
    if (rc !== 0) return rc;
    try {
      return kernelChecks(Fs, call);
    } catch (err) {
      return -errnoOf(err);
    }
  });
}

export function kernelAccess(
  imports: WebAssembly.Imports,
  fs: () => ProcessFs | undefined,
  memory: () => WebAssembly.Memory | undefined,
  glue?: KernelImports,
  stack: Stack = () => undefined
): void {
  wrapImport(imports, 'faccessat', glue, (own) => (dirfd, path, amode, flags) => {
    const Fs = fs() as AccessFs | undefined;
    if (!Fs) return own(dirfd, path, amode, flags);
    const was = Fs.sliccSearch;
    Fs.sliccSearch = flags & AT_EACCESS ? 'eaccess' : 'access';
    try {
      return checkedAccess(Fs, memory(), own, stack, { dirfd, path, amode, flags });
    } finally {
      Fs.sliccSearch = was;
    }
  });
}

const AT_SYMLINK_FOLLOW = 0x400;
const AT_EMPTY_PATH = 0x1000;

function linkOperand(Fs: ProcessFs, fd: number, name: string): string {
  if (fd === AT_FDCWD || name.startsWith('/')) return name;
  const stream = Fs.getStream(fd);
  if (!stream) throw new Fs.ErrnoError(wasiErrno('EBADF'));
  if (!Fs.isDir(stream.node.mode)) throw new Fs.ErrnoError(wasiErrno('ENOTDIR'));
  if (!stream.path) throw new Fs.ErrnoError(wasiErrno('ENOTSUP'));
  return `${stream.path}/${name}`;
}

interface PathPair {
  from: Snapshot | null;
  to: Snapshot | null;
}

type PairLookup = 'parent' | boolean;

function pairPath(fs: ProcessFs, name: string, fd: number): string | undefined {
  if (!name) throw new fs.ErrnoError(wasiErrno('ENOENT'));
  if (name.startsWith('/') || fd === AT_FDCWD) return name;
  const stream = fs.getStream(fd);
  if (!stream) throw new fs.ErrnoError(wasiErrno('EBADF'));
  if (!fs.isDir(stream.node.mode)) throw new fs.ErrnoError(wasiErrno('ENOTDIR'));
  return stream.path ? `${stream.path}/${name}` : undefined;
}

const PAIR_ERRORS = new Set(
  ['EACCES', 'EBADF', 'ELOOP', 'ENAMETOOLONG', 'ENOENT', 'ENOTDIR'].map(wasiErrno)
);

function devicePairError(
  fs: ProcessFs,
  source: { name: string; fd: number },
  target: { name: string; fd: number },
  lookup: PairLookup,
  refused: number
): number {
  if (!fs.sliccSearchedPath) return refused;
  try {
    const from = pairPath(fs, source.name, source.fd);
    if (!from) return refused;
    const found = fs.sliccSearchedPath(
      from,
      lookup === 'parent' ? { parent: true } : { follow: lookup }
    );
    if (refused === -wasiErrno('EROFS')) return refused;
    const to = pairPath(fs, target.name, target.fd);
    if (!to) return refused;
    const destination = fs.sliccSearchedPath(to, { parent: true });
    if (lookup !== 'parent' && to.endsWith('/')) {
      fs.sliccSearchedPath(to, { follow: true });
      return -wasiErrno('EEXIST');
    }
    if (
      destination.mount &&
      !destination.live &&
      found.mount &&
      (found.live || found.mount !== destination.mount)
    )
      return -wasiErrno('EXDEV');
    if (lookup === 'parent') fs.sliccSearchedPath(from, { follow: false });
  } catch (err) {
    const n = (err as { errno?: number } | null)?.errno;
    if (n !== undefined && PAIR_ERRORS.has(n)) return -n;
  }
  return refused;
}

function checkedPair(
  fs: ProcessFs & CreationFs,
  heap: WebAssembly.Memory,
  sourceFd: number,
  src: number,
  dirfd: number,
  dst: number,
  lookup: PairLookup,
  run: (pair: PathPair) => number,
  flags = 0
): number {
  const a = capturePath(fs, heap, src);
  if (typeof a === 'number') return a;
  if (lookup !== 'parent' && a?.name === '')
    return -wasiErrno(flags & AT_EMPTY_PATH ? 'ENOTSUP' : 'ENOENT');
  const b = capturePath(fs, heap, dst);
  if (typeof b === 'number') return b;
  const from = atOperand(fs, sourceFd, a),
    to = atOperand(fs, dirfd, b);
  return withOperandLengths(fs, [from, to], () => {
    const refused = to ? refusedCreation(fs, dirfd, to.name, 'entry') : 0;
    if (
      refused &&
      from &&
      to &&
      (refused === -wasiErrno('EPERM') ||
        refused === -wasiErrno('EACCES') ||
        refused === -wasiErrno('EROFS'))
    ) {
      return devicePairError(
        fs,
        { name: from.name, fd: sourceFd },
        { name: to.name, fd: dirfd },
        lookup,
        refused
      );
    }
    return refused || run({ from, to });
  });
}

export function kernelLink(
  imports: WebAssembly.Imports,
  fs: () => ProcessFs | undefined,
  memory: () => WebAssembly.Memory | undefined,
  glue?: KernelImports,
  stack: Stack = () => undefined
): void {
  const linkAt =
    (own: Syscall, legacy = false) =>
    (olddirfd: number, oldpath: number, newdirfd: number, newpath: number, flags: number) => {
      const Fs = fs() as (ProcessFs & CreationFs & Partial<LiveLinkFs>) | undefined;
      const heap = memory();
      if (!Fs) return own(olddirfd, oldpath, newdirfd, newpath, flags);
      if (flags & ~(AT_SYMLINK_FOLLOW | AT_EMPTY_PATH)) return -wasiErrno('EINVAL');
      if (!heap || (!Fs.lookupPath && !legacy)) return -wasiErrno('ENOTSUP');
      const follow = (flags & AT_SYMLINK_FOLLOW) !== 0;
      return checkedPair(
        Fs,
        heap,
        olddirfd,
        oldpath,
        newdirfd,
        newpath,
        follow,
        ({ from: a, to: b }) => {
          if (!a && !b) return own(olddirfd, 0, newdirfd, 0, flags);
          try {
            if (
              a &&
              b &&
              Fs.lookupPath &&
              linkLive(
                Fs as LiveLinkFs,
                linkOperand(Fs, olddirfd, a.name),
                () => linkOperand(Fs, newdirfd, b.name),
                follow
              )
            )
              return 0;
          } catch (err) {
            return -errnoOf(err);
          }
          return once(Fs, stack, heap, [a, b], ([x, y]) =>
            forward(own, olddirfd, x as PathArg, newdirfd, y as PathArg, flags)
          );
        },
        flags
      );
    };
  wrapImport(imports, 'linkat', glue, (own) => linkAt(own));
  wrapImport(imports, 'link', glue, (own) => {
    const link = linkAt((_oldfd, from, _newfd, to) => own(from, to), true);
    return (from, to) => link(AT_FDCWD, from, AT_FDCWD, to, 0);
  });
}

const MAX_LENGTH = BigInt(Number.MAX_SAFE_INTEGER);

interface TruncateFs extends AccessFs {
  isDir(mode: number): boolean;
  isFile(mode: number): boolean;
}

function tooLarge(Fs: TruncateFs, heap: WebAssembly.Memory, path: number): number {
  try {
    const captured = capturePath(Fs, heap, path);
    if (captured === null) return -wasiErrno('EFAULT');
    if (typeof captured === 'number') return captured;
    const { name } = captured;
    if (!name) return -wasiErrno('ENOENT');
    const abs = operandPath(Fs, AT_FDCWD, name);
    const { node } = (Fs.lookupPath as NonNullable<AccessFs['lookupPath']>).call(Fs, abs, {
      follow: true,
    });
    if (Fs.isDir(node.mode)) return -wasiErrno('EISDIR');
    if (!Fs.isFile(node.mode)) return -wasiErrno('EINVAL');
    const bridge = node.live ? liveBridge(node) : undefined;
    if (!bridge) return -wasiErrno('EFBIG');
    const real = liveNodePath(node);
    return withWriteHold(bridge, real, bridge.stat(real), () => -wasiErrno('EFBIG'));
  } catch (err) {
    return -errnoOf(err);
  }
}

function truncateAlias(
  Fs: ProcessFs,
  heap: WebAssembly.Memory,
  path: number,
  length: bigint,
  sys: Pick<ProcessSys, 'fdTruncate'>
): number {
  const refused = -wasiErrno('EINVAL');
  try {
    const captured = capturePath(Fs as unknown as AccessFs, heap, path);
    if (captured === null || typeof captured === 'number') return refused;
    const abs = operandPath(Fs as unknown as AccessFs, AT_FDCWD, captured.name);
    const node = Fs.lookupPath?.(abs, { follow: true }).node as FdDirNode | undefined;
    const stream = node?.sliccFd === undefined ? undefined : Fs.getStream(node.sliccFd);
    if (!stream || !Fs.isFile(stream.node.mode)) return refused;
    if (length > MAX_LENGTH) return -wasiErrno('EFBIG');
    const kernel = stream.sliccKernelFile ? stream.sliccKernelFd : undefined;
    if (kernel !== undefined && sys.fdTruncate) sys.fdTruncate(kernel, Number(length));
    else if (kernel === undefined && (stream.node as Partial<LiveFsNode>).live && Fs.sliccCut)
      Fs.sliccCut(stream.node, Number(length));
    else return refused;
    return 0;
  } catch (err) {
    return -errnoOf(err);
  }
}

export function kernelTruncate(
  imports: WebAssembly.Imports,
  fs: () => ProcessFs | undefined,
  sys: Pick<ProcessSys, 'fdTruncate'>,
  memory: () => WebAssembly.Memory | undefined,
  glue?: KernelImports
): void {
  wrapImport(
    imports,
    'truncate64',
    glue,
    (own) =>
      (path, ...words) => {
        const length = signed64(words[0] as number, words[1]);
        if (length < 0n) return -wasiErrno('EINVAL');
        const Fs = fs() as TruncateFs | undefined;
        const heap = memory();
        if (!Fs?.lookupPath || !heap) return own(path, ...words);
        const result = length > MAX_LENGTH ? tooLarge(Fs, heap, path) : own(path, ...words);
        return result === -wasiErrno('EINVAL')
          ? truncateAlias(Fs as unknown as ProcessFs, heap, path, length, sys)
          : result;
      },
    true
  );
}

function refusedAllocation(
  Fs: ProcessFs,
  fd: number,
  mode: number,
  at: bigint,
  length: bigint
): string | undefined {
  const stream = Fs.getStream(fd);
  if (!stream || stream.flags & O_PATH) return 'EBADF';
  if (at < 0n || length <= 0n) return 'EINVAL';
  if (mode !== 0) return 'ENOTSUP';
  if (Fs.isDir(stream.node.mode) || !(stream.flags & O_ACCMODE)) return 'EBADF';
  const shown = (Fs.fstat?.(fd) as { mode?: number } | undefined)?.mode ?? stream.node.mode;
  if ((shown & S_IFMT_BITS) === S_IFIFO_BITS) return 'ESPIPE';
  if (!Fs.isFile(shown)) return 'ENODEV';
  return Number.isSafeInteger(Number(at + length)) ? undefined : 'EFBIG';
}

export function kernelAllocate(
  imports: WebAssembly.Imports,
  fs: () => ProcessFs | undefined,
  sys: Pick<ProcessSys, 'fdResize'>,
  glue?: KernelImports
): void {
  wrapImport(
    imports,
    'fallocate',
    glue,
    (own) =>
      (fd, mode, ...words) => {
        const Fs = fs();
        const stream = Fs?.getStream(fd);
        const [at, length] = pair64(words);
        const size = Number(at + length);
        if (!Fs) return own(fd, mode, ...words);
        const refused = refusedAllocation(Fs, fd, mode, at, length);
        if (refused || !stream) return -wasiErrno(refused ?? 'EBADF');
        const kernel = stream.sliccKernelFile ? stream.sliccKernelFd : undefined;
        const live = (stream.node as Partial<LiveFsNode>).live && Fs?.isFile(stream.node.mode);
        try {
          if (kernel !== undefined && sys.fdResize) sys.fdResize(kernel, size, true);
          else if (kernel === undefined && live && Fs?.sliccGrow) Fs.sliccGrow(stream, size);
          else return own(fd, mode, ...words);
          return 0;
        } catch (err) {
          return -errnoOf(err);
        }
      },
    true
  );
}

interface CreationFs extends AccessFs {
  sliccCred?: { euid: number };
}

function refusedCreation(
  Fs: ProcessFs & CreationFs,
  dirfd: number,
  name: string,
  create: 'entry' | 'open' | undefined
) {
  if (!name) return -wasiErrno('ENOENT');
  if (!create) return 0;
  let path: string;
  try {
    const operand = operandPath(Fs, dirfd, name);
    fdOfPath(Fs, operand, '/', create);
    const dir = Fs.sliccDirectoryAlias?.(operand, '/');
    path = absoluteOf(dir ? dir.current + dir.suffix : operand, '/');
  } catch (err) {
    return -errnoOf(err);
  }
  const refused = devCreation(path, Fs.sliccCred);
  if (!refused) return 0;
  if (!Fs.lookupPath) return -wasiErrno(refused);
  try {
    Fs.lookupPath(path, { follow: false });
    return 0;
  } catch {
    return -wasiErrno(refused);
  }
}

interface CreatingFs {
  sliccCreating?: boolean;
  sliccCred?: { euid: number };
  mayCreate?(dir: object, name: string): number;
  getPath?(node: object): string;
}

function useGeneratedNames(Fs: ProcessFs): void {
  const fs = Fs as CreatingFs;
  const { mayCreate, getPath } = fs;
  if (!mayCreate || !getPath) return;
  fs.mayCreate = (dir, name) => {
    const code = mayCreate.call(fs, dir, name);
    if (code || !fs.sliccCreating) return code;
    const refused = devCreation(absoluteOf(name, getPath.call(fs, dir)), fs.sliccCred);
    return refused ? wasiErrno(refused) : 0;
  };
}

function creatingIn(Fs: ProcessFs, create: () => number): number {
  Fs.sliccCreating = true;
  try {
    return create();
  } finally {
    Fs.sliccCreating = false;
  }
}

function renameCreations(
  imports: WebAssembly.Imports,
  fs: () => ProcessFs | undefined,
  memory: () => WebAssembly.Memory | undefined,
  glue: KernelImports | undefined,
  stack: Stack
): void {
  const install = (name: 'rename' | 'renameat' | 'renameat2', source: number, dest: number) => {
    wrapImport(imports, name, glue, (own) => (...args) => {
      const Fs = fs() as (ProcessFs & CreationFs) | undefined;
      const heap = memory();
      if (!Fs) return own(...args);
      if (!heap) return -wasiErrno('ENOTSUP');
      const fd = dest === 1 ? AT_FDCWD : (args[dest - 1] as number);
      const sourceFd = source === 0 ? AT_FDCWD : (args[source - 1] as number);
      return checkedPair(
        Fs,
        heap,
        sourceFd,
        args[source] as number,
        fd,
        args[dest] as number,
        'parent',
        (pair) =>
          once(Fs, stack, heap, [pair.from, pair.to], (copies) => {
            const sent: PathArg[] = [...args];
            sent[source] = copies[0] as PathArg;
            sent[dest] = copies[1] as PathArg;
            return creatingIn(Fs, () => forward(own, ...sent));
          })
      );
    });
  };
  install('renameat', 1, 3);
  install('renameat2', 1, 3);
  install('rename', 0, 1);
}

function heldSelf(
  Fs: ProcessFs,
  name: keyof KernelImports,
  fd: number,
  ptr: number,
  snap: Snapshot | null,
  rest: number[],
  heap: WebAssembly.Memory,
  lease: import('../realm/live-directory.ts').DirectoryLease
): number | undefined {
  const empty = snap?.name === '' && ((rest[1] ?? 0) & AT_EMPTY_PATH) !== 0;
  if (name === 'utimensat' && (!ptr || empty)) {
    if (!ptr && Fs.getStream(fd)!.flags & O_PATH) return -EBADF;
    return heldTimes(heap, rest[0]!, lease);
  }
  if (name !== 'newfstatat' || !empty || !Fs.sliccWriteStat || !Fs.fstat) return undefined;
  try {
    return Fs.sliccWriteStat(rest[0]!, Fs.fstat(fd));
  } catch (err) {
    return -errnoOf(err);
  }
}

function heldTimes(
  memory: WebAssembly.Memory,
  ptr: number,
  dir: import('../realm/live-directory.ts').DirectoryLease
): number {
  const date = Date.now();
  const view = new DataView(memory.buffer);
  const stamp = (p: number) => {
    if (!ptr) return date;
    const ns = view.getInt32(p + 8, true);
    if (ns === UTIME_OMIT) return null;
    if (ns === UTIME_NOW) return date;
    if (ns < 0 || ns >= 1e9)
      throw Object.assign(new Error('invalid nanoseconds'), { code: 'EINVAL' });
    return Number(view.getBigInt64(p, true)) * 1000 + ns / 1e6;
  };
  try {
    if (ptr && (ptr >>> 0) + 32 > view.byteLength) return -wasiErrno('EFAULT');
    const a = stamp(ptr >>> 0),
      m = stamp((ptr >>> 0) + 16);
    if (a !== null || m !== null) dir.retime(a, m, touching(ptr, memory));
    return 0;
  } catch (err) {
    return -errnoOf(err);
  }
}

export function devCreations(
  imports: WebAssembly.Imports,
  fs: () => ProcessFs | undefined,
  memory: () => WebAssembly.Memory | undefined,
  glue?: KernelImports,
  stack: Stack = () => undefined
): void {
  const creating = (
    dirfd: number,
    ptr: number,
    made: (ptr: PathArg) => number,
    create: 'entry' | 'open' | undefined,
    directoryOperand = dirfd !== AT_FDCWD
  ): number => {
    const Fs = fs() as (ProcessFs & CreationFs) | undefined;
    const heap = memory();
    if (!Fs) return made(ptr);
    if (!heap) return -wasiErrno('ENOTSUP');
    const snapshot = capturePath(Fs, heap, ptr);
    if (snapshot === null) return made(0);
    if (typeof snapshot === 'number') return snapshot;
    const target = directoryOperand ? atOperand(Fs, dirfd, snapshot)! : snapshot;
    return withOperandLengths(Fs, [target], () => {
      const refused = refusedCreation(Fs, dirfd, target.name, create);
      if (refused !== 0) return refused;
      const run = () => once(Fs, stack, heap, [target], ([copy]) => made(copy as PathArg));
      return create ? creatingIn(Fs, run) : run();
    });
  };
  for (const name of [
    'unlinkat',
    'readlinkat',
    'newfstatat',
    'utimensat',
    'fchmodat',
    'fchmodat2',
    'fchownat',
  ] as const)
    wrapImport(
      imports,
      name,
      glue,
      (own) =>
        (fd, path, ...rest) => {
          const Fs = fs() as (ProcessFs & AccessFs) | undefined;
          const lease = Fs?.getStream?.(fd)?.sliccDirectory;
          if (!Fs || !lease) return own(fd, path, ...rest);
          if (!path && name !== 'utimensat') return own(fd, path, ...rest);
          const heap = memory();
          if (!heap) return -wasiErrno('ENOTSUP');
          const snap = capturePath(Fs, heap, path);
          if (typeof snap === 'number') return snap;
          const result = heldSelf(Fs, name, fd, path, snap, rest, heap, lease);
          if (result !== undefined) return result;
          const target = atOperand(Fs, fd, snap);
          return withOperandLengths(Fs, [target], () =>
            once(Fs, stack, heap, [target], ([p]) => forward(own, fd, p as PathArg, ...rest))
          );
        },
      true
    );
  wrapImport(
    imports,
    'fchdir',
    glue,
    (own) => (fd) => {
      const Fs = fs();
      const lease = Fs?.getStream(fd)?.sliccDirectory;
      if (!lease || !Fs?.sliccFchdir) return own(fd);
      try {
        Fs.sliccFchdir(lease.fd);
        return 0;
      } catch (err) {
        return -errnoOf(err);
      }
    },
    true
  );
  renameCreations(imports, fs, memory, glue, stack);
  wrapImport(
    imports,
    'open',
    glue,
    (own) => (path, flags, mode) =>
      creating(
        AT_FDCWD,
        path,
        (p) => forward(own, p, flags, mode),
        flags & O_CREAT ? 'open' : undefined
      )
  );
  wrapImport(
    imports,
    'mkdir',
    glue,
    (own) => (path, mode) => creating(AT_FDCWD, path, (p) => forward(own, p, mode), 'entry')
  );
  wrapImport(
    imports,
    'mknod',
    glue,
    (own) => (path, mode, dev) =>
      creating(AT_FDCWD, path, (p) => forward(own, p, mode, dev), 'entry')
  );
  wrapImport(
    imports,
    'symlink',
    glue,
    (own) => (target, path) => creating(AT_FDCWD, path, (p) => forward(own, target, p), 'entry')
  );
  wrapImport(
    imports,
    'openat',
    glue,
    (own) => (dirfd, path, flags, varargs) =>
      creating(
        dirfd,
        path,
        (p) => forward(own, dirfd, p, flags, varargs),
        flags & O_CREAT ? 'open' : undefined
      )
  );
  wrapImport(
    imports,
    'mkdirat',
    glue,
    (own) => (dirfd, path, mode) =>
      creating(dirfd, path, (p) => forward(own, dirfd, p, mode), 'entry')
  );
  wrapImport(
    imports,
    'mknodat',
    glue,
    (own) => (dirfd, path, mode, dev) =>
      creating(dirfd, path, (p) => forward(own, dirfd, p, mode, dev), 'entry')
  );
  wrapImport(
    imports,
    'symlinkat',
    glue,
    (own) => (target, dirfd, path) =>
      creating(dirfd, path, (p) => forward(own, target, dirfd, p), 'entry', true)
  );
}

const UTS_FIELD = 65;

export function kernelUname(
  imports: WebAssembly.Imports,
  hostname: string,
  memory: () => WebAssembly.Memory | undefined,
  glue?: KernelImports
): void {
  const fields = ['Linux', hostname, OS_RELEASE, '#1 SMP PREEMPT_DYNAMIC', 'wasm32', '(none)'];
  const encoded = fields.map((f) => new TextEncoder().encode(f).subarray(0, UTS_FIELD - 1));
  wrapImport(
    imports,
    'uname',
    glue,
    (own) => (buf) => {
      const heap = memory();
      if (!buf || !heap) return own(buf);
      const bytes = new Uint8Array(heap.buffer, buf, UTS_FIELD * fields.length);
      bytes.fill(0);
      encoded.forEach((field, i) => {
        bytes.set(field, i * UTS_FIELD);
      });
      return 0;
    },
    true
  );
}

const CHAR_DEVICES = new Set([
  '/dev/null',
  '/dev/zero',
  '/dev/full',
  '/dev/random',
  '/dev/urandom',
  '/dev/tty',
]);

const DEVICE_MODES: ReadonlyArray<[string, number]> = [
  ['/', 0o755],
  ['/dev', 0o755],
  ['/dev/null', 0o666],
  ['/dev/zero', 0o666],
  ['/dev/full', 0o666],
  ['/dev/random', 0o666],
  ['/dev/urandom', 0o666],
  ['/dev/tty', 0o666],
  ['/dev/shm', 0o1777],
];

interface ChmodFs {
  chmod?(path: string, mode: number): void;
}

interface ChdirFs extends AccessFs {
  chdir?(path: string): void;
  sliccChdirAt?(path: string): void;
  isDir?(mode: number): boolean;
  ErrnoError?: new (errno: number) => Error;
}

function kernelChdir(Fs: ChdirFs): void {
  const { chdir, ErrnoError } = Fs;
  if (!chdir || !Fs.lookupPath || !ErrnoError) return;
  Fs.sliccChdirAt = chdir;
  Fs.chdir = (path: string) => {
    const { node } = Fs.lookupPath!(path, { follow: true });
    const directory = Fs.isDir?.(node.mode) === true;
    const bridge = node.live && directory ? liveBridge(node) : undefined;
    try {
      bridge?.access?.(liveNodePath(node), X_ACCESS, 'eaccess', false);
    } catch (err) {
      throw new ErrnoError(errnoOf(err));
    }
    chdir.call(Fs, path);
  };
}

export function linuxDevices(Fs: ProcessFs, owners = true): void {
  if (owners) {
    (Fs as { ignorePermissions?: boolean }).ignorePermissions = true;
    kernelChdir(Fs as unknown as ChdirFs);
  }
  const { chmod } = Fs as unknown as ChmodFs;
  if (!chmod) return;
  for (const [path, mode] of DEVICE_MODES) {
    if (!owners && !CHAR_DEVICES.has(path)) continue;
    try {
      chmod.call(Fs, path, mode);
    } catch {}
  }
}
