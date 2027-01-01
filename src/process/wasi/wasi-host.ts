import { sticky, W_OK } from '../../fs/access.ts';
import { detachedLinks } from '../../fs/detached-inode.ts';
import { heldDirectoryPath, inDevTree } from '../../fs/dev-removal.ts';
import { longParent, PATH_MAX } from '../../fs/limits.ts';
import { encodeName, nameSize } from '../../fs/name-bytes.ts';
import { physicalLeaf, physicalPath } from '../../fs/physical-path.ts';
import { parentOf } from '../../fs/walk.ts';
import { localCpuNanos } from '../../kernel/cpu-clock.ts';
import { type Cred, type CredChange, MAX_GROUPS } from '../../kernel/cred.ts';
import type { DeviceMetaChange } from '../../kernel/devices.ts';
import type { DeviceMeta, KernelFdKind } from '../../kernel/fd-table.ts';
import { followingCwd, type HeldCwd } from '../../kernel/held-cwd.ts';
import type { ProcOwner } from '../../kernel/proc-info.ts';
import type { FdInfo } from '../../kernel/process.ts';
import { prlimitAt, type Rlimit } from '../../kernel/rlimits.ts';
import { KERNEL_SIGINFO, kernelSignalWord, SIG, type SigInfo } from '../../kernel/signals.ts';
import type {
  SpawnAttributes,
  SpawnDirectory,
  SpawnOperand,
  SpawnPurpose,
} from '../../kernel/spawn-setup.ts';
import { parentStep } from '../../realm/emscripten-held-cwd.ts';
import {
  DEPARTED_PARENT,
  type DirectoryRoute,
  type SyncFsBridgeStat,
  type SyncFsPosixBridge,
} from '../../realm/sync-fs-wire.ts';
import { devFdStat, devMeta, devOpenFlags, devStat, devSync, inDev } from '../js/js-dev.ts';
import type { LockHeld } from '../process-locks.ts';
import { type LockedFile, type LockHost, lockImports } from './slicc-lock.ts';
import { semImports } from './slicc-sem.ts';
import {
  CLOCK,
  E,
  FDFLAGS,
  FILETYPE,
  FSTFLAGS,
  LOOKUP_SYMLINK_FOLLOW,
  OFLAGS,
  PREOPENTYPE_DIR,
  RIFLAGS,
  RIGHTS,
  SDFLAGS,
  SIZE,
  WASI_SIGNAL_TO_POSIX,
  WHENCE,
  wasiErrnoOf,
} from './wasi-abi.ts';
import { CredCache, UmaskCache, UNGATED } from './wasi-cred.ts';
import {
  CLIPBOARD_PATH,
  deviceOf,
  EMBEDDER_PATH,
  O_APPEND,
  O_NONBLOCK,
  SEALED_PATH,
  WasiFds,
  type WasiForkFd,
  type WasiKernel,
} from './wasi-fds.ts';
import {
  type DirListing,
  dirOf,
  dotted,
  finalOf,
  type LocalFile,
  normalize,
  pathInode,
  physical,
  physicalFrom,
  resolveUnder,
  type SearchKind,
  slashed,
  type WasiEntry,
  WasiError,
  X_OK,
} from './wasi-files.ts';
import { atomicFutexes, type Futexes } from './wasi-futex.ts';
import { WasiMemory } from './wasi-memory.ts';
import { pollOneoff } from './wasi-poll.ts';
import { libcBits, SIG_SETMASK, SIG_UNBLOCK, type WasiSigmask } from './wasi-sigmask.ts';
import type { WasiSignals } from './wasi-signals.ts';
import { sliccTty } from './wasi-termios.ts';
import { wasixEpollImports } from './wasix-epoll.ts';
import type { ThreadEntry } from './wasix-fork.ts';
import { datagramCalls } from './wasix-sockets.ts';

export class WasiExit extends Error {
  readonly code: number;
  constructor(code: number) {
    super(`exit ${code}`);
    this.code = code;
  }
}

export interface WasiHostOptions {
  rootWalk?: import('../proc-root-walk.ts').ProcRootWalk | undefined;
  checkedLibraries?: boolean | 'secure' | undefined;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
  cwd: string;
  pid: number;

  ppid?: number;
  parent?: () => number;
  kernel: WasiKernel;

  fs: SyncFsPosixBridge & { invalidate?(): void; touched?(path?: string, ino?: number): void };

  inherited?: ReadonlyArray<{
    fd: number;
    kind?: KernelFdKind;
    dir?: string;
    flags?: number;
    device?: DeviceMeta;
  }>;

  shared?: Int32Array;

  credGen?: Int32Array;

  forked?: { fds: readonly WasiForkFd[]; cloexec: readonly number[] };

  preopenRoot?: boolean;

  bare?: boolean;

  held?: HeldCwd;
}

export type WasiFunction = (...args: never[]) => number | undefined;

type EpollWait = (
  epfd: number,
  events: number,
  max: number,
  timeout: bigint,
  nevents: number
) => number | undefined;

const IDS = ['ruid', 'euid', 'suid', 'rgid', 'egid', 'sgid'] as const;
const NS_PER_MS = 1_000_000n;
const AT_SYMLINK_NOFOLLOW = 1;
const AT_FDCWD = -2;
const COPY_EXCL = 1;
const COPY_MODE = 2;
const AT_EACCESS = 2;
const OWN_CWD = '/proc/self/cwd';

const ROOT_IDS = Object.freeze({ uid: 0, gid: 0 });
const TIMES = FSTFLAGS.ATIM | FSTFLAGS.ATIM_NOW | FSTFLAGS.MTIM | FSTFLAGS.MTIM_NOW;
const GONE: ReadonlySet<string> = new Set(['ENOENT', 'ENOTDIR']);

interface TimesChange {
  atimeMs: number | null;
  mtimeMs: number | null;
  now: boolean;
}

function timesChange(atim: bigint, mtim: bigint, flags: number): TimesChange {
  const now = Date.now();
  const pick = (set: number, setNow: number, value: bigint): number | null =>
    flags & setNow ? now : flags & set ? Number(value / NS_PER_MS) : null;
  return {
    atimeMs: pick(FSTFLAGS.ATIM, FSTFLAGS.ATIM_NOW, atim),
    mtimeMs: pick(FSTFLAGS.MTIM, FSTFLAGS.MTIM_NOW, mtim),
    now: (flags & (FSTFLAGS.ATIM | FSTFLAGS.MTIM)) === 0,
  };
}

function idOf(value: number): number | undefined {
  return value >>> 0 === 0xffffffff ? undefined : value >>> 0;
}
const S_IFIFO = 0o010000;
const S_IFLNK = 0o120000;
const DEFAULT_UMASK = 0o022;

function followsOpen(follow: boolean, flags: number): boolean {
  return follow && !(flags & OFLAGS.CREAT && flags & OFLAGS.EXCL);
}

const MONOTONIC_BASE = BigInt(Math.round(performance.timeOrigin)) * NS_PER_MS;

const MAX_READ = 1024 * 1024;
const SIGINFO_BYTES = 24;

const FD_ALIAS =
  /^\/(?:dev\/(stdin|stdout|stderr)|dev\/fd\/(\d+)|proc\/(self|[1-9]\d*)\/fd\/(\d+))$/;
const METADATA_PATHS = {
  path_chown: 1,
  path_filestat_owner: 2,
  path_owner: 1,
  path_mode: 1,
  path_access: 1,
  path_chmod: 1,
  path_mkfifo: 1,
  path_copy_file: [
    [0, 1],
    [3, 4],
  ],
} as const;

const PREVIEW_PATHS = {
  path_open: 2,
  path_filestat_get: 2,
  path_filestat_set_times: 2,
  path_create_directory: 1,
  path_remove_directory: 1,
  path_unlink_file: 1,
  path_readlink: 1,
  path_symlink: [[2, 3]],
  path_link: [
    [0, 2],
    [4, 5],
  ],
  path_rename: [
    [0, 1],
    [3, 4],
  ],
} as const;

type PathSlots = number | readonly (readonly [number, number])[];
interface RouteOperand {
  dir: number;
  raw: string;
  p?: number;
  l?: number;
}
const STDIO_FDS: Readonly<Record<string, number>> = { stdin: 0, stdout: 1, stderr: 2 };

interface FdRef {
  fd: number;
  entry: WasiEntry;
  kind?: KernelFdKind | undefined;
  vfs?:
    | {
        path?: string;
        size: number;
        orphan?: true;
        times?: Pick<SyncFsBridgeStat, 'atimeMs' | 'mtimeMs' | 'ctimeMs'>;
        stat?: SyncFsBridgeStat;
      }
    | undefined;
}

interface FdAlias {
  fd: number;
  stdio: boolean;
}
const SIGPIPE_EXIT = 128 + SIG.PIPE;

const SIG_IGN = 1;

interface Positional {
  pread(max: number, at: number): Uint8Array;
  pwrite(bytes: Uint8Array, at: number): number;
  size(): number;
  truncate(size: number, grow?: true): void;
}

interface Filestat {
  dev?: number;
  filetype: number;
  id?: string;
  inode?: string;
  size: bigint;
  ino: bigint;
  nlink?: bigint;
  atimeNs?: bigint;
  mtimeNs: bigint;
  ctimeNs?: bigint;
}

function linkedOf(st: SyncFsBridgeStat): SyncFsBridgeStat | undefined {
  return (st.nlink ?? 1) > 1 ? st : undefined;
}

function linkedElsewhere(
  fs: Pick<SyncFsPosixBridge, 'lstat'>,
  path: string
): SyncFsBridgeStat | undefined {
  try {
    return linkedOf(fs.lstat(path));
  } catch {
    return undefined;
  }
}

function filetypeOf(s: SyncFsBridgeStat | null | undefined): number {
  if (!s) return FILETYPE.UNKNOWN;
  if (s.isSymbolicLink) return FILETYPE.SYMBOLIC_LINK;
  if (s.isDirectory) return FILETYPE.DIRECTORY;
  if (s.isSocket) return FILETYPE.SOCKET_STREAM;
  if (((s.mode ?? 0) & 0o170000) === 0o020000) return FILETYPE.CHARACTER_DEVICE;
  return s.isFile ? FILETYPE.REGULAR_FILE : FILETYPE.UNKNOWN;
}

function filestatOf(path: string, s: SyncFsBridgeStat): Filestat {
  return {
    dev: s.dev,
    filetype: filetypeOf(s),
    ...(s.isDirectory && s.ino !== undefined ? { id: `${s.dev ?? 0}:${s.ino}` } : {}),
    ...(s.ino && !s.pathIno ? { inode: `${s.dev ?? 0}:${s.ino}` } : {}),
    size: BigInt(s.size),
    ino: s.ino !== undefined ? BigInt(s.ino) : pathInode(path),
    ...(s.nlink !== undefined ? { nlink: BigInt(s.nlink) } : {}),
    atimeNs: BigInt(Math.round(s.atimeMs ?? s.mtimeMs ?? 0)) * NS_PER_MS,
    mtimeNs: BigInt(Math.round(s.mtimeMs ?? 0)) * NS_PER_MS,
    ctimeNs: BigInt(Math.round(s.ctimeMs ?? s.mtimeMs ?? 0)) * NS_PER_MS,
  };
}

const SEALED_MODE = 0o20666;
const DEVICE_MODE = 0o20666;

function kernelDev(path: string): boolean {
  return inDev(path) && path !== SEALED_PATH && path !== CLIPBOARD_PATH;
}

function kernelFiletype(kind: string): { filetype: number; seeks: boolean } {
  switch (kind) {
    case 'tty':
    case 'sealed':
    case 'clipboard':
    case 'embedder':
      return { filetype: FILETYPE.CHARACTER_DEVICE, seeks: false };
    case 'device':
      return { filetype: FILETYPE.CHARACTER_DEVICE, seeks: true };
    case 'socket':
      return { filetype: FILETYPE.SOCKET_STREAM, seeks: false };
    case 'dgram':
      return { filetype: FILETYPE.SOCKET_DGRAM, seeks: false };
    case 'file':
      return { filetype: FILETYPE.REGULAR_FILE, seeks: true };
    default:
      return { filetype: FILETYPE.UNKNOWN, seeks: false };
  }
}

export class WasiHost {
  readonly mem = new WasiMemory();
  readonly fds: WasiFds;
  private readonly creds: CredCache;
  private readonly umasks: UmaskCache;
  private making: { at: number; of: number | string } | undefined;
  private readonly turn = new Turn();
  settle: ((id: string, how: Settled) => void) | undefined;
  private readonly started = performance.now();
  clockRead: number = CLOCK.MONOTONIC;
  private cache: Record<string, WasiFunction> | undefined;

  private readonly startCwd: string;

  interruptWakes = false;

  strictEpoll = false;

  cwdFd = false;

  entered = false;

  enteredSignals = 0;

  raisedOnEntry: (() => number) | undefined;

  onRaise: ((sig: number) => boolean) | undefined;

  muted: ((fd: number, data: Uint8Array) => boolean) | undefined;

  signals: WasiSignals | undefined;

  sigmask: WasiSigmask | undefined;

  tid = 1;

  spawnOperand?: (path: string, purpose: SpawnPurpose) => SpawnOperand;
  spawnSelect?: () => void;
  spawnSetup?: (
    attrs: SpawnAttributes,
    cwd: string
  ) => { host: WasiHost; directory(next?: SpawnDirectory, live?: boolean): string; close(): void };

  linkedTls: (() => Array<[number, number]>) | undefined;

  threadEntry: ThreadEntry | undefined;

  linkedModules: (() => Record<string, WebAssembly.Module>) | undefined;

  interrupted: ((own?: boolean) => boolean) | undefined;
  dispositions: (() => void) | undefined;

  quietly: <T>(fn: () => T) => T = UNGATED.quiet;

  deliverDue: () => void = UNGATED.deliver;

  futexes: Futexes = atomicFutexes;

  private listening: number[] = [];

  pwd: string | undefined;

  readonly o: WasiHostOptions;
  constructor(o: WasiHostOptions) {
    const { kernel } = o;
    const call: WasiKernel['call'] = (req) => {
      if (req.op !== 'fd-promote' && req.op !== 'fd-detached-group') this.fds.flushEarly();
      return kernel.call(req);
    };
    const sys = new Proxy(kernel.sys, {
      get: (target, name) => {
        const member = Reflect.get(target, name);
        if (typeof member !== 'function') return member;
        return (...args: unknown[]) => {
          this.fds.flushEarly();
          return member.apply(target, args);
        };
      },
    });
    this.o = { ...o, kernel: { sys, call } };
    this.startCwd = o.cwd;
    this.fds = new WasiFds(this.o.kernel, o.fs);
    const ownCwd = (p: string) => p === '/proc/self/cwd' || p === `/proc/${this.o.pid}/cwd`;
    this.fds.ownCwd = ownCwd;
    this.fds.routedCwd = (p) => {
      const e = this.routedEntries?.get(AT_FDCWD);
      return e?.type === 'dir' && ownCwd(p) ? e.path : undefined;
    };
    this.fds.descendAlias = (path, suffix, kind, follow) =>
      this.descendAlias(path, suffix, kind, follow);
    this.fds.magic = (rest) => this.magicPath(rest);
    if (o.held) this.fds.held = o.held;
    this.creds = new CredCache(
      () => this.o.kernel.call({ op: 'proc-cred' }) as Cred,
      o.credGen ?? o.shared
    );
    this.umasks = new UmaskCache(
      (mask) =>
        this.o.kernel.call(
          mask === undefined ? { op: 'proc-umask' } : { op: 'proc-umask', mask }
        ) as number,
      o.credGen ?? o.shared,
      { quiet: (fn) => this.quietly(fn), deliver: () => this.deliverDue() }
    );
  }

  attach(): this {
    const o = this.o;
    if (o.shared) this.fds.share(o.shared, true);
    else if (o.forked) this.fds.restore(o.forked.fds, o.forked.cloexec);
    else if (!o.bare) this.fds.setup(o.cwd, o.inherited ?? [], o.preopenRoot === true);
    this.listening = o.shared ? [] : this.fds.sockets();
    return this;
  }

  private captured(ptr: number, len: number): string {
    return this.spellings.find((s) => s.p === ptr && s.l === len)?.raw ?? this.mem.path(ptr, len);
  }

  private readPath(dirfd: number, ptr: number, len: number, kind?: SearchKind): string {
    return this.checkedPath(dirfd, this.captured(ptr, len), kind);
  }

  private checkedPath(dirfd: number, path: string, kind?: SearchKind): string {
    const prefix = longParent(path);
    if (prefix === undefined) return path;
    const before = prefix + '.';
    const parent =
      dirfd === AT_FDCWD && !before.startsWith('/')
        ? this.fromCwd(before, true)
        : this.fds.resolve(dirfd, before, kind, true);
    this.looked(parent, before, kind);
    throw new WasiError('ENAMETOOLONG');
  }

  private fromCwd(raw: string, follow = false): string {
    return this.fds.cwd() === undefined
      ? this.fds.resolve(3, `${this.workingDir()}/${raw}`, undefined, follow)
      : this.fds.resolve(3, raw, undefined, follow);
  }

  private accessFrom(
    dirfd: number,
    raw: string,
    amode: number,
    effective: boolean,
    nofollow: boolean
  ): boolean | string {
    if (!this.o.fs.owners || !this.o.fs.checkPath) return false;
    if (raw.startsWith('/')) return this.checkAccess(raw, '/', amode, effective, nofollow);
    const dir = this.fds.dir(dirfd);
    return !this.fds.goneCwd(dir) && this.checkAccess(raw, dir.path, amode, effective, nofollow);
  }

  checkAccess(
    raw: string,
    dir: string,
    amode: number,
    effective: boolean,
    nofollow: boolean
  ): boolean | string {
    const fs = this.o.fs;
    if (!fs.owners || !fs.checkPath || this.routedEntries?.size) return false;
    return fs.checkPath(raw, dir, amode, effective, nofollow);
  }

  lookup(dirfd: number, raw: string, kind?: SearchKind, follow = true): string {
    const written = this.fds.written(dirfd, raw);
    return this.looked(
      this.fds.resolve(dirfd, written, kind, follow || slashed(raw)),
      written,
      kind
    );
  }

  looked(path: string, raw: string, kind?: SearchKind): string {
    const node = this.lookupNode(path, raw, kind);
    return typeof node === 'string' ? node : physical(this.o.fs, this.refPath(node), true, kind);
  }

  private nodeAt(dirfd: number, raw: string, follow: boolean): string | FdRef {
    const written = this.fds.written(dirfd, raw);
    if (written === '.' && dirfd !== AT_FDCWD) {
      const dir = this.fds.dir(dirfd);
      if (dir.detached) return this.ref(dirfd, dir);
    }
    return this.lookupNode(
      this.fds.resolve(dirfd, written, undefined, follow || slashed(raw)),
      written
    );
  }

  private lookupNode(path: string, raw: string, kind?: SearchKind): string | FdRef {
    const dot = finalOf(raw) === '.';
    if (!dot && !slashed(raw)) return path;
    const alias = this.fdAlias(path);
    if (alias) {
      const ref = this.aliasDir(alias.fd);
      if (dot && this.o.fs.owners) {
        if (ref.entry.type === 'dir' && ref.entry.held)
          this.o.kernel.call({ op: 'fd-search-dir', fd: ref.fd });
        else this.o.fs.access?.(this.refPath(ref), X_OK, kind ?? 'eaccess');
      }
      return ref;
    }
    if (this.pathFilestat(path, LOOKUP_SYMLINK_FOLLOW).filetype !== FILETYPE.DIRECTORY) {
      throw new WasiError('ENOTDIR');
    }
    const real = this.lstatOrNull(path)?.isSymbolicLink
      ? physical(this.o.fs, path, true, kind)
      : path;
    if (dot && this.o.fs.owners) this.o.fs.access?.(real, X_OK, kind ?? 'eaccess');
    return real;
  }

  private routedEntries?: Map<number, WasiEntry>;
  private spellings: readonly RouteOperand[] = [];

  private operandRoute(
    op: RouteOperand,
    entries: Map<number, WasiEntry>
  ): DirectoryRoute | undefined {
    const { dir, raw } = op;
    const at = raw.startsWith('/')
      ? raw
      : `${dir === AT_FDCWD ? this.workingDir() : this.fds.dir(dir).path}/${raw}`;
    const child = this.fds.aliasChild(at);
    const alias = this.fdAlias(child?.path ?? normalize(at));
    if (!alias) return this.directRoute(dir, raw, at, entries);
    let e = entries.get(alias.fd);
    if (!e) {
      try {
        e = this.fds.get(alias.fd);
      } catch {
        return undefined;
      }
      entries.set(alias.fd, e);
    }
    if (e.type !== 'dir' || e.preopen !== undefined) return undefined;
    if (e.detached) {
      if (child) throw new WasiError('ENOENT');
      return undefined;
    }
    const held = e.heldId
      ? { id: e.heldId, root: e.path }
      : (this.o.kernel.call({ op: 'fd-directory-route', fd: alias.fd }) as {
          id: string;
          root: string;
        } | null);
    if (!held) return undefined;
    entries.set(alias.fd, { ...e, path: held.root });
    return {
      fd: alias.fd,
      ...held,
      path: child ? normalize(held.root + '/' + child.suffix) : held.root,
    };
  }

  private directRoute(
    fd: number,
    raw: string,
    at: string,
    entries: Map<number, WasiEntry>
  ): DirectoryRoute | undefined {
    const cwd = /^\/proc\/(self|[1-9]\d*)\/cwd(?:\/(.*))?$/.exec(at.replace(/\/{2,}/g, '/'));
    if (cwd && (cwd[1] === 'self' || Number(cwd[1]) === this.o.pid)) {
      const held = this.o.kernel.call({ op: 'cwd-route' }) as { root: string; id: string } | null;
      if (!held) return undefined;
      entries.set(AT_FDCWD, { type: 'dir', path: held.root });
      return { fd: AT_FDCWD, ...held, path: normalize(held.root + '/' + (cwd[2] ?? '')) };
    }
    if (raw.startsWith('/') || fd === AT_FDCWD) return undefined;
    const e = this.fds.dir(fd);
    if (!e.heldId || e.detached) return undefined;
    return { fd, id: e.heldId, root: e.path, path: normalize(e.path + '/' + raw) };
  }

  withDirectoryAliases<T>(paths: readonly string[], run: () => T): T {
    return this.withRoutes(
      paths.map((raw) => ({ dir: AT_FDCWD, raw })),
      run,
      true
    );
  }

  private withRoutes<T>(operands: readonly RouteOperand[], run: () => T, aliases = false): T {
    const fs = this.o.fs;
    if (!fs.fromDirectory || (!fs.owners && !aliases)) return run();
    const entries = new Map<number, WasiEntry>();
    const routes: Array<DirectoryRoute | undefined> = [];
    for (const op of operands) routes.push(this.operandRoute(op, entries));
    const [from, to] = routes;
    const prev = this.spellings;
    const saved = this.routedEntries;
    this.spellings = operands;
    this.routedEntries = entries;
    try {
      if (!from && !to) return run();
      const relative = fs.fromDirectory(from, to);
      this.o.fs = relative;
      return this.fds.withDirectory(relative, run, from);
    } finally {
      this.o.fs = fs;
      this.routedEntries = saved;
      this.spellings = prev;
    }
  }

  private routedImports(
    table: Record<string, WasiFunction>,
    paths: Record<string, PathSlots>
  ): Record<string, WasiFunction> {
    for (const [name, spec] of Object.entries(paths)) {
      const fn = table[name] as WasiFunction;
      const slots: readonly (readonly [number, number])[] =
        typeof spec === 'number' ? [[0, spec]] : spec;
      table[name] = (...args: never[]) => {
        if (
          !this.o.fs.owners ||
          !this.o.fs.fromDirectory ||
          (name === 'path_filestat_set_times' && (Number(args[6]) & TIMES) === 0)
        )
          return fn(...args);
        const operands = slots.map(([dir, ptr]) => {
          const p = args[ptr] as number,
            l = args[ptr + 1] as number;
          return { dir: args[dir] as number, p, l, raw: this.mem.path(p, l) };
        });
        return this.withRoutes(operands, () => fn(...args));
      };
    }
    return table;
  }

  followed(
    table: Record<string, WasiFunction>,
    paths: Record<string, PathSlots>
  ): Record<string, WasiFunction> {
    for (const [name, spec] of Object.entries(paths)) {
      const fn = table[name] as (...args: never[]) => number;
      const dirs = typeof spec === 'number' ? [0] : spec.map(([dir]) => dir);
      table[name] = (...args: never[]) => {
        const at = () => {
          const from = [this.fds.cwd() ?? ''];
          for (const dir of dirs) from.push(this.fds.directoryAt(args[dir] as number));
          return from.join('\0');
        };
        return followingCwd(at, E.NOENT, () => fn(...args));
      };
    }
    return table;
  }

  execFromDescriptor(fd: number, tail: string): string {
    return this.refPath(this.aliasDir(fd)).replace(/\/$/, '') + tail;
  }

  private descendAlias(
    path: string,
    suffix: string,
    kind?: SearchKind,
    follow = false
  ): string | undefined {
    const alias = this.fdAlias(path);
    if (!alias) return undefined;
    const captured = this.routedEntries?.get(alias.fd);
    const dir = captured?.type === 'dir' ? captured.path : this.refPath(this.aliasDir(alias.fd));
    const joined = `${dir}/${suffix}`;
    return suffix.split('/').includes('..')
      ? physicalFrom(
          this.o.fs,
          dir.split('/').filter(Boolean),
          suffix,
          true,
          kind,
          this.fds.magic,
          follow ? 'create' : 'entry'
        )
      : normalize(joined);
  }

  private entryAlias(path: string, raw: string, errno: string): void {
    const alias = slashed(raw) && !dotted(raw) && this.fdAlias(path);
    if (!alias) return;
    if (errno !== 'EXDEV') {
      try {
        this.openFd(alias.fd);
      } catch {
        throw new WasiError(errno === 'EEXIST' ? 'EPERM' : 'ENOENT');
      }
    }
    throw new WasiError(errno);
  }

  private ref(fd: number, captured?: WasiEntry): FdRef {
    const entry = captured ?? this.fds.get(fd);
    const kind = entry.type === 'kernel' ? this.fds.kind(fd, entry) : undefined;
    return { fd, entry, kind };
  }

  private refVfs(ref: FdRef): FdRef['vfs'] {
    return ref.kind === 'file' ? (ref.vfs ??= this.kernelStat(ref.fd)) : undefined;
  }

  private refPath(ref: FdRef): string {
    if (ref.entry.type === 'dir') {
      if (ref.entry.detached) throw new WasiError('ENOENT');
      return ref.entry.path;
    }
    if (ref.entry.type === 'file') return ref.entry.file.path;
    const path = this.refVfs(ref)?.path;
    if (path === undefined) throw new WasiError('EBADF');
    return path;
  }

  private aliasDir(fd: number): FdRef {
    let e: WasiEntry;
    try {
      e = this.routedEntries?.get(fd) ?? this.fds.get(fd);
    } catch {
      throw new WasiError('ENOENT');
    }
    const ref = this.ref(fd, e);
    if (
      (e.type !== 'dir' && ref.kind !== 'file') ||
      this.refStat(ref).filetype !== FILETYPE.DIRECTORY
    )
      throw new WasiError('ENOTDIR');
    return ref;
  }

  chdir(raw: string): void {
    if (parentStep(raw) && this.fds.removedCwd()) {
      this.fds.chdir('..', DEPARTED_PARENT);
      return;
    }
    this.withRoutes([{ dir: 3, raw }], () => {
      const path = this.fds.resolve(3, this.checkedPath(3, raw), undefined, true);
      const alias = this.fdAlias(path);
      if (alias) {
        const dir = this.enterAlias(alias.fd);
        try {
          this.fds.chdir(dir.path, dir.fd);
        } finally {
          if (dir.fd !== undefined) this.o.kernel.sys.close(dir.fd);
        }
      } else {
        if (this.pathFilestat(path, LOOKUP_SYMLINK_FOLLOW).filetype !== FILETYPE.DIRECTORY)
          throw new WasiError('ENOTDIR');
        if (this.o.fs.owners) this.o.fs.access?.(path, X_OK, 'eaccess');
        const physical = this.o.fs.stat(path);
        this.fds.chdir(physical.plainDir ? path : physicalPath(this.o.fs, path));
      }
    });
  }

  enterPath(cwd: string, raw: string): SpawnDirectory {
    if (!raw) throw new WasiError('ENOENT');
    const joined = raw.startsWith('/') ? raw : `${cwd}/${raw}`;
    const path = this.actionPath(joined);
    const alias = this.fdAlias(path);
    return alias ? this.enterAlias(alias.fd) : this.searchDirectory(this.looked(path, raw));
  }

  private enterAlias(fd: number): SpawnDirectory {
    try {
      return this.enterFd(fd);
    } catch (err) {
      if ((err as { code?: string }).code === 'EBADF') throw new WasiError('ENOENT');
      throw err;
    }
  }

  enterFd(fd: number): SpawnDirectory {
    const e = this.fds.get(fd);
    if (e.type === 'dir') {
      const dir = this.o.kernel.call({
        op: 'fd-search-dir',
        fd,
        hold: true,
      }) as SpawnDirectory | null;
      if (dir !== null) return dir;
      return this.searchDirectory(e.path);
    }
    const path = e.type === 'kernel' && this.fds.kind(fd, e) === 'file' && this.kernelStat(fd).path;
    if (!path) throw new WasiError('ENOTDIR');
    return this.searchDirectory(path);
  }

  private magicPath(rest: string): boolean {
    return (
      this.fdAlias(rest) !== undefined ||
      this.synthetic(rest) ||
      (kernelDev(rest) && this.devChar(rest, true))
    );
  }

  private actionPath(joined: string, create = false, exclusive = false): string {
    if (!joined.split('/').includes('..')) return this.fds.resolve(3, joined);
    return physical(
      this.o.fs,
      joined,
      true,
      'eaccess',
      (rest) => this.magicPath(rest),
      exclusive ? 'entry' : create ? 'create' : 'follow'
    );
  }

  spawnOpenPath(raw: string, oflags: number, write: boolean): { path: string; device?: string } {
    const create = (oflags & OFLAGS.CREAT) !== 0;
    const exclusive = create && (oflags & OFLAGS.EXCL) !== 0;
    const directory = (oflags & OFLAGS.DIRECTORY) !== 0;
    if (create && directory) throw new WasiError('EINVAL');
    if (create && (dotted(raw) || slashed(raw))) {
      const dir = dirOf(raw);
      return this.createsIn(this.looked(this.actionPath(dir), dir), exclusive && dotted(raw));
    }
    const path = this.looked(this.actionPath(raw, create, exclusive), raw);
    let kind: number;
    try {
      kind = this.pathFilestat(path, exclusive ? 0 : LOOKUP_SYMLINK_FOLLOW).filetype;
    } catch (e) {
      if (!create || (e as { code?: string }).code !== 'ENOENT') throw e;
      return { path };
    }
    if (exclusive) throw new WasiError('EEXIST');
    if (directory && kind !== FILETYPE.DIRECTORY) throw new WasiError('ENOTDIR');
    if (kind === FILETYPE.DIRECTORY && (create || write || oflags & OFLAGS.TRUNC))
      throw new WasiError('EISDIR');
    const alias = this.fdAlias(path);
    if (alias) return { path, device: '/dev/fd/' + alias.fd };
    if (kind === FILETYPE.CHARACTER_DEVICE) {
      const device = inDev(path) ? path : this.linkedDev(path, true);
      if (device !== undefined) return { path, device };
    }
    return { path };
  }

  spawnDevice(target: string, flags: number, truncate: boolean): number {
    const json = (req: Parameters<typeof this.o.kernel.call>[0]) => this.o.kernel.call(req);
    if (target === '/dev/ptmx') return json({ op: 'pty-open', flags }) as number;
    const alias = this.fdAlias(target);
    const entry = alias && this.fds.get(alias.fd);
    if (entry && entry.type === 'device') target = '/dev/' + entry.device;
    return devSync({ json }, devOpenFlags(target, flags, truncate)).fd;
  }

  private searchDirectory(path: string): SpawnDirectory {
    const st = this.pathFilestat(path, LOOKUP_SYMLINK_FOLLOW);
    if (st.filetype !== FILETYPE.DIRECTORY) throw new WasiError('ENOTDIR');
    if (this.o.fs.owners) this.o.fs.access?.(path, X_OK, 'eaccess');
    const real = physicalPath(this.o.fs, path);
    const fd =
      st.id === undefined
        ? null
        : (this.o.kernel.call({ op: 'fd-hold-dir', path: real, id: st.id }) as number | null);
    return fd === null ? { path: real } : { path: real, fd };
  }

  private undotted(path: string, raw: string, dot: string, dotdot = dot): string {
    const last = finalOf(raw);
    if (last !== '.' && last !== '..') return path;
    this.looked(path, raw);
    throw new WasiError(last === '.' ? dot : dotdot);
  }

  creating(dirfd: number, raw: string, exclusive = false): never {
    const alias = this.fdAlias(this.fds.resolve(dirfd, raw));
    if (alias && !dotted(raw)) {
      throw new WasiError('EISDIR');
    }
    return this.createsIn(this.lookup(dirfd, dirOf(raw)), exclusive && dotted(raw));
  }

  private writableParent(path: string, entry: SyncFsBridgeStat | null): void {
    const fs = this.o.fs;
    const parent = parentOf(path);
    const dir = fs.stat(parent);
    if (!dir.isDirectory) throw new WasiError('ENOTDIR');
    if (!fs.owners) return;
    fs.access?.(parent, W_OK | X_OK, 'eaccess');
    if (
      entry &&
      !sticky(
        this.creds.get(),
        { uid: dir.uid ?? 0, gid: dir.gid ?? 0, mode: dir.mode ?? 0 },
        { uid: entry.uid ?? 0, gid: entry.gid ?? 0 }
      )
    )
      throw new WasiError('EPERM');
  }

  private removeDirectory(path: string): void {
    const fs = this.o.fs;
    const alias = this.fdAlias(path);
    if (alias && !alias.stdio) {
      this.openFd(alias.fd);
      throw new WasiError('ENOTDIR');
    }
    if (path === '/proc') {
      this.writableParent(path, null);
      throw new WasiError('EBUSY');
    }
    if (!inDevTree(path)) {
      const entry = fs.lstat(path);
      if (this.fds.preopened(path, entry)) {
        this.writableParent(path, entry);
        throw new WasiError('EBUSY');
      }
    }
    fs.rmdir(path);
  }

  private createsIn(dir: string, there = false): never {
    if (this.o.fs.owners) this.o.fs.access?.(dir, X_OK, 'eaccess');
    throw new WasiError(there ? 'EEXIST' : 'EISDIR');
  }

  private parentsOf(dirfd: number, path: string, raw: string): void {
    if (dotted(raw)) this.looked(path, raw);
    else this.lookup(dirfd, `${dirOf(raw)}.`);
  }

  private slashedName(path: string): never {
    this.o.fs.lstat(path);
    throw new WasiError('EEXIST');
  }

  workingDir(): string {
    return this.fds.cwd() ?? this.startCwd;
  }

  startPwd(asks: boolean): string | undefined {
    const given = this.o.env.PWD;
    if (asks && given !== undefined) return given;
    try {
      if (!asks && this.fds.removedCwd()) return OWN_CWD;
      const here = this.workingDir();
      return given === undefined || given === here || !this.leadsTo(given, here) ? here : given;
    } catch {
      return asks ? undefined : OWN_CWD;
    }
  }

  private leadsTo(path: string, here: string): boolean {
    if (!path.startsWith('/') || nameSize(path) >= PATH_MAX) return false;
    if (path.split('/').some((part) => part === '.' || part === '..')) return false;
    try {
      const at = this.fds.resolve(3, this.checkedPath(3, path), undefined, true);
      const found = this.pathFilestat(at, LOOKUP_SYMLINK_FOLLOW);
      if (found.filetype !== FILETYPE.DIRECTORY) return false;
      const { inode } = this.pathFilestat(here, LOOKUP_SYMLINK_FOLLOW);
      if (inode !== undefined && inode === found.inode) return true;
      return physical(this.o.fs, at, true, undefined, this.fds.magic) === here;
    } catch {
      return false;
    }
  }

  umask(mask?: number): number {
    return mask === undefined ? this.umasks.get() : this.umasks.set(mask);
  }

  procFdOwner(): ProcOwner {
    return this.o.kernel.call({ op: 'proc-fd-owner' }) as ProcOwner;
  }

  prlimit(pid: number, resource: number, next: number, old: number): void {
    prlimitAt(
      () => this.mem.view(),
      (req) => this.o.kernel.call(req) as Rlimit,
      { pid, resource, next, old }
    );
  }

  prctl(option: number, arg: number, out: number): void {
    this.mem.bytes(out, 4);
    const result = this.o.kernel.call({ op: 'proc-prctl', option, arg }) as number;
    this.mem.view().setInt32(out, result, true);
  }

  private copyImport(): WasiFunction {
    const { fds } = this;
    const place = (dirfd: number, raw: string, follow = true): string => {
      if (raw.startsWith('/')) return fds.resolve(3, raw, undefined, follow);
      return dirfd === AT_FDCWD
        ? this.fromCwd(raw, follow)
        : fds.resolve(dirfd, raw, undefined, follow);
    };
    const named = (dirfd: number, p: number, l: number, follow: boolean): [string, string] => {
      const raw = fds.written(dirfd, this.readPath(dirfd, p, l));
      if (raw === '') throw new WasiError('ENOENT');
      return [place(dirfd, raw, follow), raw];
    };
    return (...args: number[]) => {
      const [srcDirfd, sp, sl, dstDirfd, dp, dl, mode, flags] = args as [
        number,
        number,
        number,
        number,
        number,
        number,
        number,
        number,
      ];
      if (!this.o.fs.copy) return E.NOSYS;
      if ((flags & ~(COPY_EXCL | COPY_MODE)) !== 0) throw new WasiError('EINVAL');
      const from = this.looked(...named(srcDirfd, sp, sl, true));
      const [to, raw] = named(dstDirfd, dp, dl, !(flags & COPY_EXCL));
      const dir = slashed(raw) || dotted(raw) ? dirOf(raw) : undefined;
      const there = (flags & COPY_EXCL) !== 0 && dotted(raw);
      if (dir !== undefined) this.createsIn(this.looked(place(dstDirfd, dir), dir), there);
      const keeps = (flags & COPY_MODE) !== 0;
      const bits = keeps ? (this.o.fs.stat(from).mode ?? 0) : mode;
      this.copyFile(from, to, bits, (flags & COPY_EXCL) !== 0, keeps);
      return E.SUCCESS;
    };
  }

  copyFile(from: string, to: string, mode: number, exclusive: boolean, keepsMode = false): void {
    const { copy } = this.o.fs;
    if (!copy) throw new WasiError('ENOSYS');
    this.fds.flushPath(from);
    copy.call(this.o.fs, from, to, mode & 0o7777 & ~this.umasks.get(), exclusive, keepsMode);
  }

  wrap(table: Record<string, WasiFunction>): Record<string, WasiFunction> {
    return wrap(table, this.turn);
  }

  private created(path: string, mode: number, of: number | string): void {
    const umask = this.umasks.get();
    if (umask !== DEFAULT_UMASK) this.o.fs.chmod(path, mode & ~umask, true);
    this.making = { at: this.turn.imported, of };
  }

  private makes(of: number | string, mode: number): boolean {
    const { making } = this;
    if (making?.of !== of || making.at + 1 !== this.turn.imported) return false;
    this.turn.asks();
    return !(mode & this.umasks.get());
  }

  private unasked<T>(make: (id: string | undefined) => T): T {
    const { settle } = this;
    if (!settle || !this.o.fs.owners) return make(undefined);
    const id = `${Math.random()}:${this.turn.imported}`;
    this.turn.makes((how) => settle(id, how));
    return make(id);
  }

  sliccTtyImports(): Record<string, WasiFunction> {
    return this.wrap(sliccTty(this.mem, this.fds, this.o.kernel, () => this.interrupted?.()));
  }

  private pathAccess(
    dirfd: number,
    p: number,
    l: number,
    amode: number,
    flags: number,
    pathOwned: (path: string, follow: boolean) => unknown
  ): void {
    if (amode & ~7) throw new WasiError('EINVAL');
    const kind = flags & AT_EACCESS ? 'eaccess' : 'access';
    const raw = this.fds.written(dirfd, this.captured(p, l));
    const nofollow = (flags & AT_SYMLINK_NOFOLLOW) !== 0;
    const checked = this.accessFrom(dirfd, raw, amode, kind === 'eaccess', nofollow);
    if (checked === true) return;
    const operand = typeof checked === 'string' ? checked : raw;
    const path = this.lookup(dirfd, this.checkedPath(dirfd, operand, kind), kind, !nofollow);
    if (this.synthetic(path)) {
      if (this.o.fs.owners && amode & 1) throw new WasiError('EACCES');
      return;
    }
    const st = pathOwned(path, !nofollow);
    if (amode & 2 && (st as { readonly?: boolean }).readonly) throw new WasiError('EROFS');
    if (!this.o.fs.owners) return;
    this.o.fs.access?.(path, amode & 7, kind, nofollow);
  }

  sliccFsImports(): Record<string, WasiFunction> {
    const { mem, fds } = this;
    const at = (dirfd: number, p: number, l: number, follow: boolean) =>
      this.nodeAt(dirfd, this.readPath(dirfd, p, l), follow);
    const target = (path: string, flags: number): string => {
      if (flags & AT_SYMLINK_NOFOLLOW && this.o.fs.lstat(path).isSymbolicLink) {
        throw new WasiError('ENOTSUP');
      }
      return path;
    };
    const modeOf = (st: { mode?: number }) => (st.mode ?? 0) & 0o7777;
    const caller = (): [number, number] => {
      const cred = this.creds.get();
      return [cred.euid, cred.egid];
    };
    const owner = (st: { uid?: number; gid?: number } | undefined, out: number): void => {
      const [uid, gid] = st?.uid === undefined ? caller() : [st.uid, st.gid as number];
      const view = mem.view();
      view.getUint32(out + 4, true);
      view.setUint32(out, uid, true);
      view.setUint32(out + 4, gid, true);
    };
    const dev = {
      json: (req: Parameters<WasiHost['o']['kernel']['call']>[0]) => this.o.kernel.call(req),
    };
    const fdOwned = (ref: FdRef) => this.fdOwner(ref);
    const fdMode = (ref: FdRef): number => {
      const { fd, kind } = ref;
      if (ref.entry.type === 'device') return DEVICE_MODE;
      if (ref.entry.type === 'dir' && ref.entry.detached) return modeOf(ref.entry.detached);
      if (kind === 'stream')
        return (
          S_IFIFO | ((this.o.kernel.call({ op: 'fd-info', fd }) as FdInfo).fifoStat?.mode ?? 0o600)
        );
      if (kind === 'sealed' || kind === 'clipboard') return SEALED_MODE;
      if (kind !== undefined && kind !== 'file')
        return devSync(dev, devFdStat(fd)).mode ?? DEVICE_MODE;
      return modeOf(this.fileMetadata(ref) ?? {});
    };
    const pathOwned = (
      path: string | FdRef,
      follow: boolean
    ): { uid?: number; gid?: number } | undefined => {
      if (typeof path !== 'string') return fdOwned(path);
      const alias = this.fdAlias(path);
      if (alias) {
        if (!follow && alias.stdio) return ROOT_IDS;
        this.openFd(alias.fd);
        return follow ? fdOwned(this.ref(alias.fd)) : this.procFdOwner();
      }
      if (this.synthetic(path)) return ROOT_IDS;
      if (kernelDev(path)) return devSync(dev, devStat(path, follow));
      return this.viaDev(path, follow, () => this.statOf(path, follow), pathOwned);
    };
    const pathMode = (path: string | FdRef, follow: boolean): number => {
      if (typeof path !== 'string') return fdMode(path);
      const alias = this.fdAlias(path);
      if (alias && !follow) {
        this.fdTarget(alias);
        return S_IFLNK | (alias.stdio ? 0o777 : 0o700);
      }
      if (alias) {
        this.openFd(alias.fd);
        return fdMode(this.ref(alias.fd));
      }
      if (this.synthetic(path) && deviceOf(path) === undefined) return SEALED_MODE;
      if (kernelDev(path)) return devSync(dev, devStat(path, follow)).mode ?? DEVICE_MODE;
      const fileMode = (st: SyncFsBridgeStat) => (st.isFifo ? S_IFIFO : 0) | modeOf(st);
      return this.viaDev(path, follow, () => fileMode(this.statOf(path, follow)), pathMode);
    };
    const table: Record<string, WasiFunction> = {
      fd_chown: (fd: number, uid: number, gid: number) => void this.fdChown(this.ref(fd), uid, gid),
      path_chown: (
        dirfd: number,
        p: number,
        l: number,
        uid: number,
        gid: number,
        flags: number
      ) => {
        const node = at(dirfd, p, l, !(flags & AT_SYMLINK_NOFOLLOW));
        if (typeof node !== 'string') return void this.fdChown(node, uid, gid);
        this.pathChown(node, uid, gid, (flags & AT_SYMLINK_NOFOLLOW) === 0);
      },
      fd_owner: (fd: number, out: number) => {
        if (!this.o.fs.owners) throw new WasiError('ENOTSUP');
        owner(fdOwned(this.statRef(fd)), out);
      },
      fd_filestat_owner: (fd: number, statOut: number, out: number) => {
        if (!this.o.fs.owners) throw new WasiError('ENOTSUP');
        const ref = this.statRef(fd);
        this.writeFilestat(statOut, this.refStat(ref));
        owner(fdOwned(ref), out);
      },
      path_filestat_owner: (
        dirfd: number,
        lookup: number,
        p: number,
        l: number,
        statOut: number,
        out: number
      ) => {
        const path = at(dirfd, p, l, !!(lookup & LOOKUP_SYMLINK_FOLLOW));
        if (!this.o.fs.owners) throw new WasiError('ENOTSUP');
        this.writeFilestat(statOut, this.pathFilestat(path, lookup));
        owner(pathOwned(path, (lookup & LOOKUP_SYMLINK_FOLLOW) !== 0), out);
      },
      path_owner: (dirfd: number, p: number, l: number, flags: number, out: number) => {
        const path = at(dirfd, p, l, !(flags & AT_SYMLINK_NOFOLLOW));
        if (!this.o.fs.owners) throw new WasiError('ENOTSUP');
        owner(pathOwned(path, (flags & AT_SYMLINK_NOFOLLOW) === 0), out);
      },
      path_access: (dirfd: number, p: number, l: number, amode: number, flags: number) =>
        void this.pathAccess(dirfd, p, l, amode, flags, pathOwned),
      fd_chmod: (fd: number, mode: number) => void this.fdChmod(this.ref(fd), mode),
      path_chmod: (dirfd: number, p: number, l: number, mode: number, flags: number) => {
        const node = at(dirfd, p, l, !(flags & AT_SYMLINK_NOFOLLOW));
        if (typeof node !== 'string') return void this.fdChmod(node, mode);
        const path = target(node, flags);
        const alias = !(flags & AT_SYMLINK_NOFOLLOW) && this.fdAlias(path);
        if (alias) {
          const ref = this.ref(alias.fd);
          if (ref.entry.type === 'file' || ref.kind === 'file')
            return void this.fdChmod(ref, mode, true);
        }
        const bits = mode & 0o7777;
        const made = this.makes(`${dirfd}:${this.readPath(dirfd, p, l)}`, bits);
        this.devChange(path, true, { mode: bits }, () => this.o.fs.chmod(path, bits, made));
      },
      path_mkfifo: (dirfd: number, p: number, l: number, mode: number) => {
        const { mkfifo } = this.o.fs;
        if (!mkfifo) return E.NOSYS;
        const raw = fds.written(dirfd, this.readPath(dirfd, p, l));
        if (raw === '') throw new WasiError('ENOENT');
        const path = this.undotted(
          dirfd === AT_FDCWD && !raw.startsWith('/') ? this.fromCwd(raw) : fds.resolve(dirfd, raw),
          raw,
          'EEXIST'
        );
        if (slashed(raw)) this.slashedName(path);
        const umask = this.umasks.get();
        const want = mode & 0o7777 & ~umask;
        mkfifo.call(this.o.fs, path, want);
        const made = (this.o.fs.lstat(path).mode ?? 0) & 0o7777;
        if ((made & ~want) !== 0) this.o.fs.chmod(path, made & want);
        return E.SUCCESS;
      },
      path_copy_file: this.copyImport(),
      umask: (mask: number, out: number) => {
        const old = this.umasks.set(mask);
        mem.view().setUint32(out, old, true);
      },
      fd_mode: (fd: number, out: number) =>
        void mem.view().setUint32(out, fdMode(this.ref(fd)), true),
      path_mode: (dirfd: number, p: number, l: number, flags: number, out: number) => {
        const path = at(dirfd, p, l, !(flags & AT_SYMLINK_NOFOLLOW));
        const mode = pathMode(path, (flags & AT_SYMLINK_NOFOLLOW) === 0);
        mem.view().setUint32(out, mode, true);
      },
    };
    return this.followed(this.wrap(this.routedImports(table, METADATA_PATHS)), METADATA_PATHS);
  }

  private kernelMetaFd(ref: FdRef): boolean {
    return (
      (ref.entry.type === 'dir' && ref.entry.held === true) ||
      ref.kind === 'file' ||
      ref.kind === 'tty' ||
      ref.entry.type === 'device'
    );
  }

  private fileMetadata(ref: FdRef): SyncFsBridgeStat | undefined {
    if (ref.kind === 'file')
      return (
        this.o.kernel.call({ op: 'fd-vfs-stat', fd: ref.fd, full: true }) as {
          stat?: SyncFsBridgeStat;
        }
      ).stat;
    if (ref.entry.type === 'dir') return this.fds.directoryStat(ref.fd);
    if (ref.entry.type === 'file' && ref.entry.file.buffer.isOrphan())
      return ref.entry.file.buffer.bound;
    return this.o.fs.stat(this.refPath(ref));
  }

  private fdOwner(ref: FdRef): { uid?: number; gid?: number } | undefined {
    const { entry, fd } = ref;
    if (entry.type === 'dir' && entry.detached) return entry.detached;
    const kind = ref.kind ?? 'file';
    if (entry.type === 'device' || kind === 'sealed' || kind === 'clipboard') return ROOT_IDS;
    const json = (req: Parameters<WasiHost['o']['kernel']['call']>[0]) => this.o.kernel.call(req);
    if (kind === 'stream') return (json({ op: 'fd-info', fd }) as FdInfo).fifoStat;
    if (kind === 'tty') return devSync({ json }, devFdStat(fd));
    if (kind !== 'file') return undefined;
    try {
      return this.fileMetadata(ref);
    } catch (err) {
      if (!GONE.has((err as { code?: unknown })?.code as string)) throw err;
      return undefined;
    }
  }

  private fdChown(ref: FdRef, uid: number, gid: number): void {
    if (this.kernelMetaFd(ref)) {
      if (!this.o.kernel.sys.fdChown) throw new WasiError('ENOSYS');
      return void this.o.kernel.sys.fdChown(ref.fd, idOf(uid), idOf(gid));
    }
    const handle =
      ref.entry.type === 'file'
        ? (ref.entry.file.readHold ?? ref.entry.file.buffer.handle)
        : undefined;
    this.chownPath(this.refPath(ref), uid, gid, true, handle);
  }

  private fdChmod(ref: FdRef, mode: number, viaAlias?: true): void {
    const made = this.makes(ref.fd, mode & 0o7777);
    if (ref.entry.type === 'file') {
      this.fds.promote(ref.fd, true);
      ref = this.ref(ref.fd);
    }
    if (this.kernelMetaFd(ref) || this.kernelDirectory(ref)) {
      if (!this.o.kernel.sys.fdChmod) throw new WasiError('ENOSYS');
      return void this.o.kernel.sys.fdChmod(ref.fd, mode & 0o7777, viaAlias, made);
    }
    this.o.fs.chmod(this.refPath(ref), mode & 0o7777, made);
  }

  chmodDirectory(fd: number, mode: number): void {
    this.fdChmod(this.ref(fd), mode);
  }

  private kernelDirectory(ref: FdRef): boolean {
    return ref.entry.type === 'dir' && heldDirectoryPath(ref.entry.path);
  }

  private pathChown(path: string, uid: number, gid: number, follow: boolean): void {
    const ids = { uid: idOf(uid), gid: idOf(gid) };
    this.devChange(path, follow, ids, () => this.chownPath(path, uid, gid, follow));
  }

  private chownPath(path: string, uid: number, gid: number, follow: boolean, handle?: number) {
    const { chown: own } = this.o.fs;
    if (!own) throw new WasiError('ENOSYS');
    own.call(this.o.fs, path, idOf(uid), idOf(gid), follow, handle);
  }

  private lockHost(mem: WasiMemory): LockHost {
    return {
      mem,
      file: (fd) => this.lockedFile(fd),
      flush: (file) => {
        if (file.path !== undefined) this.fds.flushPath(file.path);
        else if (file.target.fd !== undefined) this.o.kernel.sys.flush(file.target.fd);
      },
      locked: () => this.fds.holdLocks(),
      promote: (fd, moved) => this.fds.promote(fd, moved),
      reread: (fd) => this.fds.reread(fd),
      calls: {
        flock: (fd, kind, wait) =>
          this.fds.restarting(() =>
            this.o.kernel.call({ op: 'flock', fd, kind, ...(wait ? { wait } : {}) })
          ),
        set: (target, kind, start, len, wait) =>
          this.fds.restarting(() =>
            this.o.kernel.call({
              op: 'lk-set',
              ...target,
              kind,
              start,
              len,
              ...(wait ? { wait } : {}),
            })
          ),
        get: (target, kind, start, len) =>
          this.o.kernel.call({ op: 'lk-get', ...target, kind, start, len }) as LockHeld | null,
      },
    };
  }

  sliccImports(): Record<string, WasiFunction> {
    const { mem } = this;
    const path = (p: number, l: number) => {
      const text = this.readPath(AT_FDCWD, p, l);
      if (text === '' || text.startsWith('/')) return text;
      if (this.fds.removedCwd()) throw new WasiError('ENOENT');
      return normalize(`${this.workingDir()}/${text}`);
    };
    return this.wrap({
      mount: (
        sp: number,
        sl: number,
        tp: number,
        tl: number,
        fp: number,
        fl: number,
        flags: number,
        dp: number,
        dl: number
      ) =>
        void this.o.kernel.call({
          op: 'mount',
          source: mem.string(sp, sl),
          target: path(tp, tl),
          type: mem.string(fp, fl),
          flags,
          data: mem.string(dp, dl),
        }),
      umount2: (tp: number, tl: number, flags: number) =>
        void this.o.kernel.call({ op: 'umount', target: path(tp, tl), flags }),
      prctl: (option: number, arg: number, out: number) => void this.prctl(option, arg, out),
      prlimit: (pid: number, resource: number, next: number, old: number) =>
        void this.prlimit(pid, resource, next, old),
      cred_get: (out: number) => {
        const cred = this.creds.get();
        const view = mem.view();
        view.getUint32(out + 20, true);
        IDS.forEach((key, i) => void view.setUint32(out + i * 4, cred[key], true));
      },
      cred_set: (...ids: number[]) => {
        const change: CredChange = {};
        IDS.forEach((key, i) => {
          if (ids[i] !== -1) change[key] = (ids[i] as number) >>> 0;
        });
        void this.creds.change(() => this.o.kernel.call({ op: 'proc-setcred', change }) as Cred);
      },
      ...semImports(this),
      ...lockImports(this.lockHost(mem)),
      groups_get: (buf: number, cap: number, count: number) => {
        const { groups } = this.creds.get();
        if (cap !== 0 && cap < groups.length) throw new WasiError('EINVAL');
        const shown = cap === 0 ? [] : groups;
        const view = mem.view();
        view.getUint32(count, true);
        if (shown.length > 0) view.getUint32(buf + (shown.length - 1) * 4, true);
        shown.forEach((g, i) => void view.setUint32(buf + i * 4, g, true));
        view.setUint32(count, groups.length, true);
      },
      groups_set: (buf: number, n: number) => {
        if (n < 0 || n > MAX_GROUPS) throw new WasiError('EINVAL');
        const view = mem.view();
        const groups = Array.from({ length: n }, (_, i) => view.getUint32(buf + i * 4, true));
        void this.creds.change(
          () => this.o.kernel.call({ op: 'proc-setcred', change: { groups } }) as Cred
        );
      },
      sigaction_set: (sig: number, disposition: number, flags: number) => {
        if (!this.signals) return E.NOSYS;
        const errno = this.signals.disposition(sig, disposition, flags);
        if (errno === E.SUCCESS && disposition === SIG_IGN) this.sigmask?.discard(sig);
        if (errno === E.SUCCESS) this.dispositions?.();
        return errno;
      },
      sigmask_set: (how: number, lo: number, hi: number, old: number) => {
        if (!this.sigmask) return E.NOSYS;
        if (how === SIG_UNBLOCK || how === SIG_SETMASK) {
          const bits = kernelSignalWord(lo);
          this.signals?.unblocking(how === SIG_UNBLOCK ? bits : ~bits);
        }
        return this.sigmask.set(how, lo, hi, (oldLo, oldHi) => {
          if (old === 0) return;
          const view = mem.view();
          view.setUint32(old, oldLo, true);
          view.setUint32(old + 4, oldHi, true);
        });
      },
      sigmask_poll: (
        lo: number,
        hi: number,
        inPtr: number,
        outPtr: number,
        n: number,
        nevents: number
      ) =>
        this.sigmask
          ? this.maskedPoll(this.sigmask, [lo, hi], [inPtr, outPtr, n, nevents])
          : E.NOSYS,
      sigmask_epoll_wait: (
        lo: number,
        hi: number,
        epfd: number,
        events: number,
        max: number,
        timeout: bigint,
        nevents: number
      ) =>
        this.sigmask
          ? this.maskedEpoll(this.sigmask, [lo, hi], nevents, (epoll) =>
              epoll(epfd, events, max, timeout, nevents)
            )
          : E.NOSYS,
      sigwait: (lo: number, _hi: number, timeout: bigint, out: number) => {
        const mask = this.sigmask;
        if (!mask) return E.NOSYS;
        mem.view().setUint32(out, 0, true);
        return mask.sigwait(
          lo,
          timeout,
          (set) => void this.o.kernel.call({ op: 'sig-waiting', tid: mask.tid, set }),
          (sig) => void mem.view().setUint32(out, sig, true),
          this.entered
        );
      },
      sigwait_info: (lo: number, _hi: number, timeout: bigint, info: number) => {
        const mask = this.sigmask;
        if (!mask) return E.NOSYS;
        let took = 0;
        const r = mask.sigwait(
          lo,
          timeout,
          (set) => void this.o.kernel.call({ op: 'sig-waiting', tid: mask.tid, set }),
          (sig) => {
            took = sig;
          },
          this.entered
        );
        if (r === E.SUCCESS) this.writeSiginfo(info, took, mask.tid);
        return r;
      },
      siginfo_take: (sig: number, info: number) =>
        this.writeSiginfo(info, sig, this.sigmask?.tid ?? this.tid, false) ? E.SUCCESS : E.NOENT,
      sigaction_inherited: (out: number) => {
        const bits = this.o.kernel.call({ op: 'sig-inherited' }) as number;
        mem.view().setBigUint64(out, BigInt(libcBits(bits) >>> 0), true);
        return E.SUCCESS;
      },
      sigpending_get: (out: number) => {
        if (!this.sigmask) return E.NOSYS;
        mem.view().setBigUint64(out, BigInt(this.sigmask.pending()), true);
        return E.SUCCESS;
      },
    });
  }

  ignoredAtStart(): number[] {
    const bits = libcBits(this.o.kernel.call({ op: 'sig-inherited' }) as number);
    return Array.from({ length: 31 }, (_, i) => i + 1).filter((sig) => bits & (1 << (sig - 1)));
  }

  private poll(inPtr: number, outPtr: number, n: number, nevents: number, resume = true): number {
    const ran = this.signals?.ran ?? 0;
    try {
      return pollOneoff(
        {
          mem: this.mem,
          fds: this.fds,
          kernel: this.o.kernel,
          now: (id) => this.now(id),
          interruptWakes: this.interruptWakes,
          entered: this.entered,
          ...(resume ? { resumes: () => this.resumesPoll(ran) } : {}),
        },
        inPtr,
        outPtr,
        n,
        nevents
      );
    } finally {
      this.o.fs.invalidate?.();
    }
  }

  private resumesPoll(ran: number): boolean {
    this.interrupted?.();
    return (this.signals?.ran ?? 0) === ran;
  }

  private maskedPoll(
    mask: WasiSigmask,
    set: [number, number],
    [inPtr, outPtr, n, nevents]: number[]
  ): number {
    const old = mask.swap(set[0], set[1]);
    try {
      this.mem.view().setUint32(nevents, 0, true);
      if (mask.deliverUnblocked()) return E.INTR;
      this.settleEntry(mask);
      if (n > 0) return this.poll(inPtr, outPtr, n, nevents, false);
      return this.entered ? E.INTR : this.suspend();
    } finally {
      mask.deliverUnblocked();
      mask.restore(old);
    }
  }

  private epollWait: EpollWait | undefined;

  private settleEntry(mask: WasiSigmask): void {
    if (this.entered && (this.enteredSignals & ~mask.blockedBits()) === 0) this.entered = false;
  }

  private maskedEpoll(
    mask: WasiSigmask,
    set: [number, number],
    nevents: number,
    wait: (epoll: EpollWait) => number | undefined
  ): number {
    const old = mask.swap(set[0], set[1]);
    try {
      this.mem.view().setUint32(nevents, 0, true);
      if (mask.deliverUnblocked()) return E.INTR;
      this.settleEntry(mask);
      this.epollWait ??= wasixEpollImports(this).epoll_wait as unknown as EpollWait;
      return wait(this.epollWait) ?? E.SUCCESS;
    } finally {
      mask.deliverUnblocked();
      mask.restore(old);
    }
  }

  private suspend(): number {
    for (;;) {
      try {
        this.o.kernel.call({ op: 'fd-select', read: [], write: [], timeoutMs: -1 });
      } catch (e) {
        if ((e as { code?: unknown }).code === 'EINTR') return E.INTR;
        throw e;
      }
    }
  }

  imports(): Record<string, WasiFunction> {
    const table = () => ({
      ...this.processImports(),
      ...this.ioImports(),
      ...this.statImports(),
      ...this.routedImports(this.pathImports(), PREVIEW_PATHS),
      ...this.socketImports(),
      poll_oneoff: (inPtr: number, outPtr: number, n: number, nevents: number) =>
        this.poll(inPtr, outPtr, n, nevents),
    });
    this.cache ??= this.followed(this.wrap(table()), PREVIEW_PATHS);
    return this.cache;
  }

  now(id: number): bigint {
    if (id === CLOCK.REALTIME) return BigInt(Date.now()) * NS_PER_MS;

    if (id === CLOCK.MONOTONIC) {
      return MONOTONIC_BASE + BigInt(Math.round(performance.now() * 1e6));
    }
    return (localCpuNanos() ?? BigInt(Math.round((performance.now() - this.started) * 1e6))) + 1n;
  }

  private environ(): string[] {
    if (this.o.bare) return Object.entries(this.o.env).map(([k, v]) => `${k}=${v}`);
    const listen = this.listening.length > 0 ? { SLICC_LISTEN_FDS: this.listening.join(' ') } : {};
    this.pwd ??= this.o.env.PWD ?? this.workingDir();
    const env = { PWD: this.pwd, ...this.o.env, ...listen };
    env.PWD = this.pwd;
    return Object.entries(env).map(([k, v]) => `${k}=${v}`);
  }

  private processImports(): Record<string, WasiFunction> {
    const { mem } = this;
    return {
      args_get: (argv: number, buf: number) => void mem.putStrings(this.o.args, argv, buf),
      args_sizes_get: (n: number, size: number) => void mem.putSizes(this.o.args, n, size),
      environ_get: (envp: number, buf: number) => void mem.putStrings(this.environ(), envp, buf),
      environ_sizes_get: (n: number, size: number) => void mem.putSizes(this.environ(), n, size),
      clock_res_get: (_id: number, out: number) => void mem.view().setBigUint64(out, 1000n, true),
      clock_time_get: (id: number, _precision: bigint, out: number) => {
        this.clockRead = id;
        mem.view().setBigUint64(out, this.now(id), true);
      },
      random_get: (buf: number, len: number) => {
        for (let at = 0; at < len; at += 65536) {
          const chunk = new Uint8Array(Math.min(65536, len - at));
          crypto.getRandomValues(chunk);
          mem.bytes(buf + at, chunk.length).set(chunk);
        }
      },
      sched_yield: () => {
        this.futexes.pause();
        return E.SUCCESS;
      },
      proc_exit: (code: number) => {
        throw new WasiExit(code);
      },
      proc_raise: (sig: number) => {
        const posix = WASI_SIGNAL_TO_POSIX[sig];
        if (posix === undefined) throw new WasiError('EINVAL');
        if (this.onRaise?.(posix)) return;
        this.o.kernel.call({ op: 'proc-kill', pid: this.o.pid, sig: posix });
      },
    };
  }

  private ioImports(): Record<string, WasiFunction> {
    const { mem, fds } = this;
    return {
      fd_write: (fd: number, iovs: number, n: number, out: number) =>
        void mem.view().setUint32(out, this.write(fd, mem.gather(iovs, n)), true),
      fd_read: (fd: number, iovs: number, n: number, out: number) => {
        const data = this.read(fd, mem.capacity(iovs, n));
        mem.view().setUint32(out, mem.scatter(iovs, n, data), true);
      },
      fd_pread: (fd: number, iovs: number, n: number, at: bigint, out: number) => {
        const data = this.positional(fd, 'read').pread(mem.capacity(iovs, n), Number(at));
        mem.view().setUint32(out, mem.scatter(iovs, n, data), true);
      },
      fd_pwrite: (fd: number, iovs: number, n: number, at: bigint, out: number) =>
        void mem
          .view()
          .setUint32(
            out,
            this.positional(fd, 'write').pwrite(mem.gather(iovs, n), Number(at)),
            true
          ),
      fd_seek: (fd: number, offset: bigint, whence: number, out: number) =>
        void mem.view().setBigUint64(out, BigInt(this.seek(fd, Number(offset), whence)), true),
      fd_tell: (fd: number, out: number) =>
        void mem.view().setBigUint64(out, BigInt(this.seek(fd, 0, WHENCE.CUR)), true),
      fd_close: (fd: number) => void fds.close(fd),
      fd_renumber: (from: number, to: number) => void fds.renumber(from, to),
      fd_sync: (fd: number) => void this.sync(fd),
      fd_datasync: (fd: number) => void this.sync(fd),
      fd_advise: (fd: number) => void fds.get(fd),
      fd_allocate: (fd: number, offset: bigint, len: bigint) => {
        const file = this.positional(fd, 'write');
        const end = Number(offset + len);
        file.truncate(end, true);
      },
    };
  }

  private statImports(): Record<string, WasiFunction> {
    const { mem, fds } = this;
    return {
      fd_fdstat_get: (fd: number, out: number) => void this.fdstat(fd, out),
      fd_fdstat_set_flags: (fd: number, flags: number) =>
        void fds.setFlags(fd, (flags & FDFLAGS.NONBLOCK) !== 0, (flags & FDFLAGS.APPEND) !== 0),
      fd_fdstat_set_rights: (fd: number) => void fds.get(fd),
      fd_filestat_get: (fd: number, out: number) =>
        void this.writeFilestat(out, this.fdFilestat(fd)),
      fd_filestat_set_size: (fd: number, size: bigint) =>
        void this.positional(fd, 'write').truncate(Number(size)),
      fd_filestat_set_times: (fd: number, atim: bigint, mtim: bigint, flags: number) => {
        if (flags & TIMES) this.fdTimes(this.ref(fd), atim, mtim, flags);
      },
      fd_prestat_get: (fd: number, out: number) => {
        const name = encodeName(fds.preopen(fd).preopen);
        mem.view().setUint8(out, PREOPENTYPE_DIR);
        mem.view().setUint32(out + 4, name.length, true);
      },
      fd_prestat_dir_name: (fd: number, buf: number, len: number) => {
        const name = encodeName(fds.preopen(fd).preopen);
        mem.bytes(buf, Math.min(len, name.length)).set(name.subarray(0, len));
      },
      fd_readdir: (fd: number, buf: number, len: number, cookie: bigint, used: number) =>
        void this.readdir(fd, buf, len, Number(cookie), used),
    };
  }

  private madeName(dirfd: number, raw: string, source?: () => unknown): string {
    const path = this.fds.resolve(dirfd, raw, undefined, dotted(raw));
    if (!dotted(raw) && !slashed(raw)) return path;
    source?.();
    return this.slashedName(this.undotted(path, raw, 'EEXIST'));
  }

  private statAt(dirfd: number, lookup: number, p: number, l: number, out: number): void {
    const raw = this.readPath(dirfd, p, l);
    try {
      this.writeFilestat(
        out,
        this.pathFilestat(this.nodeAt(dirfd, raw, !!(lookup & LOOKUP_SYMLINK_FOLLOW)), lookup)
      );
    } catch (err) {
      if ((err as { code?: string }).code !== 'ENOENT') throw err;
      const joined = raw.startsWith('/') ? raw : `${this.fds.dir(dirfd).path}/${raw}`;
      const resolved = this.resolveForDev(joined, (lookup & LOOKUP_SYMLINK_FOLLOW) !== 0);
      if (!resolved) throw err;
      this.writeFilestat(out, this.pathFilestat(resolved, lookup));
    }
  }

  private pathImports(): Record<string, WasiFunction> {
    const { mem, fds, o } = this;
    const str = (dirfd: number, p: number, l: number) =>
      fds.written(dirfd, this.readPath(dirfd, p, l));
    const named = (
      dirfd: number,
      p: number,
      l: number,
      ...dots: string[]
    ): [string, boolean, string] => {
      const raw = str(dirfd, p, l);
      const path = fds.resolve(dirfd, raw, undefined, dotted(raw));
      const [dot, dotdot] = dots;
      return [dot === undefined ? path : this.undotted(path, raw, dot, dotdot), slashed(raw), raw];
    };
    return {
      path_open: (
        dirfd: number,
        lookup: number,
        p: number,
        l: number,
        oflags: number,
        rights: bigint,
        _inheriting: bigint,
        fdflags: number,
        out: number
      ) => {
        const follow = (lookup & LOOKUP_SYMLINK_FOLLOW) !== 0;
        const raw = str(dirfd, p, l);
        if (oflags & OFLAGS.CREAT && (slashed(raw) || dotted(raw))) {
          this.creating(dirfd, raw, (oflags & OFLAGS.EXCL) !== 0);
        }
        const open = (asked: string) => {
          const alias = this.fdAlias(asked);
          if (alias && !alias.stdio) this.openFd(alias.fd);
          const path = alias && !alias.stdio ? `/dev/fd/${alias.fd}` : asked;
          if (deviceOf(path)) this.interrupted?.();
          const make = (id: string | undefined) => {
            fds.settles = id;
            try {
              return fds.open(path, oflags, rights, fdflags, undefined, !follow);
            } finally {
              fds.settles = undefined;
            }
          };
          const fd = oflags & OFLAGS.CREAT ? this.unasked(make) : make(undefined);
          mem.view().setUint32(out, fd, true);
          if (fds.created) this.created(path, 0o666, fd);
          else this.turn.madeNothing();
        };
        try {
          open(this.lookup(dirfd, raw, undefined, followsOpen(follow, oflags)));
        } catch (err) {
          if ((err as { code?: string }).code !== 'ENOENT') throw err;
          const joined = raw.startsWith('/') ? raw : `${fds.dir(dirfd).path}/${raw}`;
          const resolved = this.openTarget(joined, follow);
          if (!resolved) throw err;
          open(resolved);
        }
      },
      path_filestat_get: (dirfd: number, lookup: number, p: number, l: number, out: number) =>
        void this.statAt(dirfd, lookup, p, l, out),
      path_filestat_set_times: (
        dirfd: number,
        lookup: number,
        p: number,
        l: number,
        atim: bigint,
        mtim: bigint,
        flags: number
      ) => {
        if ((flags & TIMES) === 0) return;
        const path = this.nodeAt(
          dirfd,
          this.readPath(dirfd, p, l),
          !!(lookup & LOOKUP_SYMLINK_FOLLOW)
        );
        if (typeof path !== 'string') return void this.fdTimes(path, atim, mtim, flags);
        this.pathTimes(path, atim, mtim, flags, (lookup & LOOKUP_SYMLINK_FOLLOW) !== 0);
      },
      path_create_directory: (dirfd: number, p: number, l: number) => {
        const [path, , raw] = named(dirfd, p, l, 'EEXIST');
        this.entryAlias(path, raw, 'EEXIST');
        if (o.fs.exists(path)) throw new WasiError('EEXIST');
        this.unasked((id) => o.fs.mkdir(path, undefined, id));
        this.created(path, 0o777, `${dirfd}:${this.readPath(dirfd, p, l)}`);
      },
      path_remove_directory: (dirfd: number, p: number, l: number) => {
        const [path, , raw] = named(dirfd, p, l, 'EINVAL', 'ENOTEMPTY');
        this.entryAlias(path, raw, 'ENOTDIR');
        this.removeDirectory(path);
      },
      path_unlink_file: (dirfd: number, p: number, l: number) => {
        const [path, dir, raw] = named(dirfd, p, l, 'EISDIR');
        this.entryAlias(path, raw, 'ENOTDIR');
        if (inDevTree(path)) return void o.fs.unlink(path);
        const st = o.fs.lstat(path);
        if (st.isDirectory) throw new WasiError('EISDIR');
        if (dir) throw new WasiError('ENOTDIR');
        const linked = linkedOf(st);
        fds.unlinking(path, st);
        o.fs.unlink(path);
        fds.unlinked(path, linked);
      },
      path_rename: (fd: number, p: number, l: number, fd2: number, p2: number, l2: number) => {
        const [from, fromDir, fromRaw] = named(fd, p, l);
        const [to, toDir, toRaw] = named(fd2, p2, l2);
        if (!to.startsWith('/proc/')) this.entryAlias(from, fromRaw, 'EXDEV');
        if (!from.startsWith('/proc/')) this.entryAlias(to, toRaw, 'EXDEV');
        if (dotted(fromRaw) || dotted(toRaw)) {
          this.parentsOf(fd, from, fromRaw);
          this.parentsOf(fd2, to, toRaw);
          throw new WasiError('EBUSY');
        }
        if ((fromDir || toDir) && !o.fs.lstat(from).isDirectory) throw new WasiError('ENOTDIR');
        fds.flushPath(from);
        const replaced = fds.holdsUnder(to) ? linkedElsewhere(o.fs, to) : undefined;
        if (replaced === undefined) fds.replacing(to);
        const seq = o.fs.rename(from, to);
        fds.renamed(from, to, replaced);
        fds.ownRename(typeof seq === 'number' ? seq : undefined);
      },
      path_symlink: (tp: number, tl: number, dirfd: number, p: number, l: number) => {
        if (tl === 0) throw new WasiError('ENOENT');
        const target = mem.path(tp, tl);
        const path = this.madeName(dirfd, str(dirfd, p, l));
        o.fs.symlink(target, path);
      },
      path_readlink: (
        dirfd: number,
        p: number,
        l: number,
        buf: number,
        len: number,
        used: number
      ) => {
        const path = this.nodeAt(dirfd, this.readPath(dirfd, p, l), false);
        if (typeof path !== 'string') throw new WasiError('EINVAL');
        const alias = this.fdAlias(path);
        const target = encodeName(alias ? this.fdTarget(alias) : o.fs.readlink(path));
        const n = Math.min(len, target.length);
        mem.bytes(buf, n).set(target.subarray(0, n));
        mem.view().setUint32(used, n, true);
      },

      path_link: (
        fd: number,
        lookup: number,
        p: number,
        l: number,
        fd2: number,
        p2: number,
        l2: number
      ) => {
        const follow = (lookup & LOOKUP_SYMLINK_FOLLOW) !== 0;
        const from = this.lookup(fd, this.readPath(fd, p, l), undefined, follow);
        const to = this.madeName(fd2, str(fd2, p2, l2), () =>
          follow ? o.fs.stat(from) : o.fs.lstat(from)
        );
        const source = follow ? physicalPath(o.fs, from) : from;
        fds.flushPath(from);
        if (source !== from) fds.flushPath(source);
        o.fs.link(from, to, follow);
        fds.linked(from, to);
        if (source !== from) fds.linked(source, to);
      },
    };
  }

  private socket(fd: number): Extract<WasiEntry, { type: 'kernel' }> {
    const e = this.fds.get(fd);
    if (e.type !== 'kernel' || this.fds.kind(fd, e) !== 'socket') throw new WasiError('ENOTSOCK');
    return e;
  }

  private socketImports(): Record<string, WasiFunction> {
    const { mem, fds, o } = this;
    return {
      sock_accept: (fd: number, flags: number, out: number) => {
        this.socket(fd);
        const r = o.kernel.call({ op: 'sock-accept', fd, nonblock: false }) as {
          fd: number;
        };
        fds.adopt(r.fd, 'socket', (flags & FDFLAGS.NONBLOCK) !== 0);
        mem.view().setUint32(out, r.fd, true);
      },
      sock_recv: (
        fd: number,
        iovs: number,
        n: number,
        riflags: number,
        outLen: number,
        outFlags: number
      ) => {
        const e = this.socket(fd);
        if (this.fds.datagram(fd, e)) {
          return datagramCalls(this).recvFrom(fd, false, iovs, n, riflags, outLen, outFlags, 0);
        }
        const peek = (riflags & RIFLAGS.PEEK) !== 0;
        const want = mem.capacity(iovs, n);
        const data =
          want > 0 && (riflags & RIFLAGS.WAITALL) !== 0 && !peek
            ? this.recvAll(fd, want)
            : o.kernel.sys.read(fd, Math.min(want, MAX_READ), { peek });
        mem.view().setUint32(outLen, mem.scatter(iovs, n, data), true);
        mem.view().setUint16(outFlags, 0, true);
      },

      sock_send: (fd: number, iovs: number, n: number, _flags: number, out: number) => {
        this.socket(fd);
        const sent = o.kernel.sys.write(fd, mem.gather(iovs, n));
        mem.view().setUint32(out, sent, true);
      },
      sock_shutdown: (fd: number, how: number) => {
        this.socket(fd);
        const both = SDFLAGS.RD | SDFLAGS.WR;
        if (how === 0 || (how & ~both) !== 0) throw new WasiError('EINVAL');

        o.kernel.call({
          op: 'sock-shutdown',
          fd,
          how: how === both ? 2 : how === SDFLAGS.WR ? 1 : 0,
        });
      },
    };
  }

  private recvAll(fd: number, want: number): Uint8Array {
    const chunks: Uint8Array[] = [];
    let got = 0;
    while (got < want) {
      let chunk: Uint8Array;
      try {
        chunk = this.o.kernel.sys.read(fd, Math.min(want - got, MAX_READ));
      } catch (err) {
        if (got === 0) throw err;
        break;
      }
      if (chunk.length === 0) break;
      chunks.push(chunk);
      got += chunk.length;
    }
    const out = new Uint8Array(got);
    let at = 0;
    for (const chunk of chunks) {
      out.set(chunk, at);
      at += chunk.length;
    }
    return out;
  }

  private file(fd: number, access?: 'read' | 'write') {
    const e = this.fds.get(fd);
    if (e.type !== 'file') {
      throw new WasiError(e.type === 'dir' ? 'EISDIR' : e.type === 'kernel' ? 'ESPIPE' : 'EINVAL');
    }
    if ((access === 'read' && !e.file.readable) || (access === 'write' && !e.file.writable)) {
      throw new WasiError('EBADF');
    }
    return e.file;
  }

  private positional(fd: number, access?: 'read' | 'write'): Positional {
    const e = this.fds.get(fd);
    const kind = e.type === 'kernel' ? this.fds.kind(fd, e) : e.type;
    if (kind === 'device') this.interrupted?.();
    if (kind !== 'file' || e.type !== 'kernel') return this.file(fd, access);
    const kernel = this.o.kernel;
    return {
      pread: (max, at) => {
        if (!kernel.sys.pread) throw new WasiError('ESPIPE');
        return kernel.sys.pread(fd, Math.min(max, MAX_READ), at);
      },
      pwrite: (body, at) =>
        this.changed(fd, e, kernel.call({ op: 'fd-pwrite', fd, offset: at, body }) as number),
      size: () => this.kernelStat(fd).size,
      truncate: (size, grow) => {
        const req = { op: 'fd-resize' as const, fd, size, ...(grow && { grow }) };
        this.changed(fd, e, void kernel.call(req));
      },
    };
  }

  private readonly unnamed = new WeakSet<object>();

  private changed<T>(fd: number, e: { path?: string; ino?: number }, result: T): T {
    if (e.path === undefined && !this.unnamed.has(e)) this.learnPath(fd, e);
    this.o.fs.touched?.(e.path, e.ino);
    return result;
  }

  private learnPath(fd: number, e: { path?: string; ino?: number }): void {
    this.unnamed.add(e);
    let path: string | undefined;
    try {
      const st = this.o.kernel.call({ op: 'fd-vfs-stat', fd, identity: true }) as {
        path?: string;
        orphan?: true;
        ino?: number;
      };
      path = st.orphan ? undefined : st.path;
      if (path !== undefined) e.ino = st.ino ?? this.o.fs.stat(path).ino;
    } catch {
      return;
    }
    e.path = path;
  }

  private lockedFile(fd: number): LockedFile {
    const e = this.fds.get(fd);
    if (e.type === 'file') {
      const { file } = e;
      return {
        target: { path: file.path },
        path: file.path,
        readable: file.readable,
        writable: file.writable,
        offset: () => file.offset,
        size: () => file.size(),
      };
    }
    if (e.type !== 'kernel') throw new WasiError('EBADF');
    if (this.fds.kind(fd, e) !== 'file') return { target: { fd }, offset: () => 0, size: () => 0 };
    return {
      target: { fd },
      offset: () => this.o.kernel.sys.seek(fd, 0, WHENCE.CUR),
      size: () => this.kernelStat(fd).size,
    };
  }

  private kernelStat(fd: number, full = false): NonNullable<FdRef['vfs']> {
    const req = { op: 'fd-vfs-stat' as const, fd, ...(full && { full }) };
    return this.o.kernel.call(req) as NonNullable<FdRef['vfs']>;
  }

  private write(fd: number, data: Uint8Array): number {
    if (this.muted?.(fd, data)) return data.length;
    const e = this.fds.get(fd);
    if (e.type === 'kernel') {
      try {
        const n = this.o.kernel.sys.write(fd, data);
        return this.fds.kind(fd, e) === 'file' ? this.changed(fd, e, n) : n;
      } catch (err) {
        const broken = (err as { code?: string }).code === 'EPIPE';
        if (broken && this.fds.kind(fd, e) !== 'socket') this.brokenPipe();
        throw err;
      }
    }
    if (e.type === 'device') {
      this.interrupted?.();
      if (e.access === 'read') throw new WasiError('EBADF');
      if (e.device === 'full' && data.length > 0) throw new WasiError('ENOSPC');
      return data.length;
    }
    return this.file(fd, 'write').write(data);
  }

  private brokenPipe(): void {
    let action: unknown;
    try {
      action = this.o.kernel.call({ op: 'proc-kill-self', sig: SIG.PIPE, dry: true });
    } catch {
      action = 'terminate';
    }
    if (action === 'ignore') return;
    if (action === 'terminate' && !this.sigmask?.blocks(SIG.PIPE)) throw new WasiExit(SIGPIPE_EXIT);
    this.o.kernel.call({ op: 'thread-kill', tid: this.tid, sig: SIG.PIPE });
  }

  private read(fd: number, max: number): Uint8Array {
    const e = this.fds.get(fd);
    if (e.type === 'kernel') {
      return this.o.kernel.sys.read(fd, Math.min(max, MAX_READ));
    }
    if (e.type === 'device') {
      this.interrupted?.();
      if (e.access === 'write') throw new WasiError('EBADF');
      if (e.device === 'null') return new Uint8Array(0);
      const out = new Uint8Array(Math.min(max, 65536));
      return e.device === 'urandom' || e.device === 'random' ? crypto.getRandomValues(out) : out;
    }
    return this.file(fd, 'read').read(max);
  }

  private local<T>(answer: T): T {
    this.interrupted?.();
    return answer;
  }

  private seek(fd: number, offset: number, whence: number): number {
    const e = this.fds.get(fd);
    if (e.type === 'kernel') {
      const kind = this.fds.kind(fd, e);
      if (kind === 'device') return this.local(0);
      if (kind !== 'file') throw new WasiError('ESPIPE');
      return this.o.kernel.sys.seek(fd, offset, whence);
    }
    if (e.type === 'device') return this.local(0);
    const file = this.file(fd);
    const base = whence === WHENCE.SET ? 0 : whence === WHENCE.CUR ? file.offset : file.size();
    if (whence > WHENCE.END || base + offset < 0) throw new WasiError('EINVAL');
    file.offset = base + offset;
    return file.offset;
  }

  private sync(fd: number): void {
    const e = this.fds.get(fd);
    if (e.type === 'file') this.fds.synced(e.file);
    else if (e.type === 'device') this.interrupted?.();
    else if (e.type === 'kernel') {
      const kind = this.fds.kind(fd, e);
      if (kind === 'file') this.o.kernel.sys.flush(fd);
      else if (kind === 'device') this.interrupted?.();
    }
  }

  private fdstat(fd: number, out: number): void {
    const e = this.fds.get(fd);
    if (e.type === 'device') this.interrupted?.();
    let filetype: number = FILETYPE.CHARACTER_DEVICE;
    let seeks = true;
    let flags = 0;
    let access = e.type === 'device' ? e.access : undefined;
    if (e.type === 'kernel') {
      const kind = this.fds.kind(fd, e);
      if (kind === 'device') this.interrupted?.();
      ({ filetype, seeks } = kernelFiletype(this.fds.datagram(fd, e) ? 'dgram' : kind));
    }
    if (e.type === 'kernel' || e.type === 'device') {
      const status = this.fds.status(fd);
      if (status.flags & O_NONBLOCK) flags |= FDFLAGS.NONBLOCK;
      if (status.flags & O_APPEND) flags |= FDFLAGS.APPEND;
      if (e.type === 'kernel' && status.access !== 'path') access = status.access;
    } else if (e.type === 'file') {
      filetype = FILETYPE.REGULAR_FILE;
      if (e.file.nonblock) flags |= FDFLAGS.NONBLOCK;
      if (e.file.append) flags |= FDFLAGS.APPEND;
    } else if (e.type === 'dir') filetype = FILETYPE.DIRECTORY;
    const v = this.mem.view();
    v.setUint8(out, filetype);
    v.setUint16(out + 2, flags, true);

    let rights = seeks ? RIGHTS.ALL : RIGHTS.ALL & ~(RIGHTS.FD_SEEK | RIGHTS.FD_TELL);
    if (access === 'read') rights &= ~RIGHTS.FD_WRITE;
    else if (access === 'write') rights &= ~RIGHTS.FD_READ;
    v.setBigUint64(out + 8, rights, true);
    v.setBigUint64(out + 16, RIGHTS.ALL, true);
  }

  private writeFilestat(ptr: number, f: Filestat): void {
    const v = this.mem.view();
    v.setBigUint64(ptr, BigInt(f.dev ?? 1), true);
    v.setBigUint64(ptr + 8, f.ino, true);
    v.setUint8(ptr + 16, f.filetype);
    v.setBigUint64(ptr + 24, f.nlink ?? 1n, true);
    v.setBigUint64(ptr + 32, f.size, true);
    v.setBigUint64(ptr + 40, f.atimeNs ?? f.mtimeNs, true);
    v.setBigUint64(ptr + 48, f.mtimeNs, true);
    v.setBigUint64(ptr + 56, f.ctimeNs ?? f.mtimeNs, true);
  }

  private statRef(fd: number): FdRef {
    const entry = this.fds.find(fd);
    return entry?.type === 'dir' ? { fd, entry, kind: undefined } : this.ref(fd);
  }

  private fdFilestat(fd: number): Filestat {
    return this.refStat(this.statRef(fd));
  }

  private refStat(ref: FdRef): Filestat {
    const { entry: e, fd, kind } = ref;
    const vfs = kind === 'file' ? (ref.vfs = this.kernelStat(fd, true)) : undefined;
    if (e.type === 'dir') return filestatOf(e.path, this.fds.directoryStat(fd));
    if (e.type === 'file') return this.localFilestat(e.file);
    if (vfs?.times)
      return filestatOf(vfs.path ?? '', {
        ...vfs.stat,
        ...vfs.times,
        isDirectory: false,
        isFile: true,
        size: vfs.size,
        ...(vfs.orphan && detachedLinks(vfs)),
      });
    if (vfs?.stat) return this.sized(vfs.path ?? '', vfs.stat, vfs.size);
    if (vfs?.path) return this.statOrphanable(vfs.path, vfs.size, vfs.orphan, vfs.orphan);
    if (kind === 'stream') {
      const { fifoStat, name, terminal, times } = this.o.kernel.call({
        op: 'fd-info',
        fd,
      }) as FdInfo;
      if (fifoStat) return filestatOf('fifo', fifoStat);
      if (times)
        return filestatOf('pipe', {
          ...times,
          isFile: false,
          isDirectory: false,
          size: 0,
          ino: fd + 1,
        });
      if (terminal || name === '/dev/ptmx') {
        const target = name ?? terminal!;
        const json = (req: Parameters<WasiHost['o']['kernel']['call']>[0]) =>
          this.o.kernel.call(req);
        return filestatOf(target, devSync({ json }, devStat(target, true)));
      }
    }
    if (e.type === 'device' || kind === 'device' || kind === 'tty') {
      const dev = {
        json: (req: Parameters<WasiHost['o']['kernel']['call']>[0]) => this.o.kernel.call(req),
      };
      const name = e.type === 'device' ? `/dev/${e.device}` : this.charName(fd);
      return filestatOf(name, devSync(dev, devFdStat(fd)));
    }
    const filetype = kind ? kernelFiletype(kind).filetype : FILETYPE.CHARACTER_DEVICE;
    return this.local({ filetype, size: 0n, ino: BigInt(fd + 1), mtimeNs: 0n });
  }

  private localFilestat(file: LocalFile): Filestat {
    const { buffer } = file;
    if (buffer.isOrphan()) {
      const bound = buffer.bound;
      if (!bound) return this.statOrphanable(file.path, file.size(), false, true);
      return { ...this.sized(file.path, bound, file.size()), nlink: 0n };
    }
    try {
      buffer.flush();
    } catch {}
    let s: SyncFsBridgeStat | undefined;
    try {
      s = this.o.fs.stat(file.path);
    } catch {
      s = this.keptStat(buffer.handle);
    }
    const bound = buffer.bound;
    if (s && bound?.ino !== undefined && s.ino !== bound.ino) {
      s = this.keptStat(buffer.handle) ?? bound;
    }
    return this.sized(file.path, s, file.size());
  }

  private keptStat(handle: number | undefined): SyncFsBridgeStat | undefined {
    if (handle === undefined) return undefined;
    try {
      return this.o.fs.keptStat?.(handle);
    } catch {
      return undefined;
    }
  }

  private sized(path: string, s: SyncFsBridgeStat | undefined, size: number): Filestat {
    return {
      ...filestatOf(path, s ?? { isFile: true, isDirectory: false, size: 0 }),
      size: BigInt(size),
    };
  }

  private statOrphanable(path: string, size: number, orphan = false, gone = false): Filestat {
    let s: SyncFsBridgeStat | undefined;

    if (!orphan) {
      try {
        s = this.o.fs.stat(path);
      } catch {}
    }
    const out = this.sized(path, s, size);
    return gone ? { ...out, nlink: 0n } : out;
  }

  private synthetic(path: string): boolean {
    return (
      deviceOf(path) !== undefined ||
      (path === SEALED_PATH && !!this.o.kernel.sys.openSealed) ||
      (path === CLIPBOARD_PATH && !!this.o.kernel.sys.openClipboard) ||
      (path === EMBEDDER_PATH && !!this.o.kernel.sys.openEmbedder)
    );
  }

  devChange(path: string, follow: boolean, change: DeviceMetaChange, plain: () => void): void {
    const dev = {
      json: (req: Parameters<WasiHost['o']['kernel']['call']>[0]) => this.o.kernel.call(req),
    };
    if (devSync(dev, devMeta(path, follow, change))) return;
    try {
      plain();
    } catch (err) {
      const gone = (err as { code?: string }).code === 'ENOENT';
      const linked = gone ? this.linkedDev(path, follow) : undefined;
      if (linked === undefined || !devSync(dev, devMeta(linked, true, change))) throw err;
    }
  }

  private linkedDev(path: string, follow: boolean): string | undefined {
    if (!follow) return undefined;
    const real = physicalLeaf(this.o.fs, path);
    return real !== undefined && real !== path && kernelDev(real) ? real : undefined;
  }

  private statOf(path: string, follow: boolean): SyncFsBridgeStat {
    return follow ? this.o.fs.stat(path) : this.o.fs.lstat(path);
  }

  private viaDev<T>(
    path: string,
    follow: boolean,
    stat: () => T,
    device: (path: string, follow: boolean) => T
  ): T {
    try {
      return stat();
    } catch (err) {
      const linked = (err as { code?: string }).code === 'ENOENT' && this.linkedDev(path, follow);
      if (!linked) throw err;
      return device(linked, true);
    }
  }

  private devChar(path: string, follow: boolean): boolean {
    try {
      const json = (req: Parameters<WasiHost['o']['kernel']['call']>[0]) => this.o.kernel.call(req);
      const st = devSync({ json }, devStat(path, follow));
      return ((st.mode ?? 0) & 0o170000) === 0o020000;
    } catch {
      return false;
    }
  }

  private resolveForDev(path: string, follow = true): string | undefined {
    try {
      if (!follow) {
        const slash = path.lastIndexOf('/');
        if (slash <= 0) return undefined;
        const parent = physicalLeaf(this.o.fs, path.slice(0, slash));
        const resolved = parent === undefined ? undefined : `${parent}/${path.slice(slash + 1)}`;
        return resolved !== undefined && resolved !== path && this.synthetic(resolved)
          ? resolved
          : undefined;
      }
      const resolved = physicalLeaf(this.o.fs, path);
      return resolved !== undefined && resolved !== path && this.synthetic(resolved)
        ? resolved
        : undefined;
    } catch {
      return undefined;
    }
  }

  private openTarget(path: string, follow: boolean): string | undefined {
    if (!follow) return this.resolveForDev(path, false);
    const real = physicalLeaf(this.o.fs, path);
    if (real === undefined || real === path) return undefined;
    return inDev(real) || this.fdAlias(real) ? real : undefined;
  }

  private writeSiginfo(at: number, sig: number, tid: number, waited = true): boolean {
    const taken = this.o.kernel.call({ op: 'sig-info', sig, tid }) as SigInfo | null;
    if (!taken && !waited) return false;
    const info = taken ?? KERNEL_SIGINFO;
    const view = this.mem.view();
    const size = Math.min(view.getUint32(at, true), SIGINFO_BYTES);
    const fields = [sig, info.code, info.pid, info.uid, info.status];
    let filled = 4;
    for (const [i, value] of fields.entries()) {
      if (4 + (i + 1) * 4 > size) break;
      view.setInt32(4 + at + i * 4, value, true);
      filled = 4 + (i + 1) * 4;
    }
    view.setUint32(at, filled, true);
    return true;
  }

  private fdAlias(path: string): FdAlias | undefined {
    const m = FD_ALIAS.exec(path);
    if (!m) return undefined;
    if (m[1]) return { fd: STDIO_FDS[m[1]] as number, stdio: true };
    if (m[3] !== undefined && m[3] !== 'self' && Number(m[3]) !== this.o.pid) return undefined;
    return { fd: Number(m[2] ?? m[4]), stdio: false };
  }

  private openFd(fd: number): void {
    try {
      this.fds.get(fd);
    } catch {
      throw new WasiError('ENOENT');
    }
  }

  private charName(fd: number): string {
    const { name, terminal, meta } = this.o.kernel.call({ op: 'fd-info', fd }) as FdInfo;
    if (meta && 'device' in meta) return `/dev/${meta.device}`;
    return name === '/dev/ptmx' ? name : (terminal ?? '/dev/tty');
  }

  private fdTarget(alias: FdAlias): string {
    if (alias.stdio) return `/proc/self/fd/${alias.fd}`;
    this.openFd(alias.fd);
    const e = this.fds.get(alias.fd);
    if (e.type === 'file') return e.file.path;
    if (e.type === 'dir') return e.detached ? `${e.path} (deleted)` : e.path;
    if (e.type === 'device') return `/dev/${e.device}`;
    const kind = e.type === 'kernel' ? this.fds.kind(alias.fd, e) : undefined;
    if (kind === 'file') {
      const vfs = this.kernelStat(alias.fd);
      if (vfs.path) return vfs.path;
    }
    if (kind === 'tty' || kind === 'device') return this.charName(alias.fd);
    if (kind === 'stream') {
      const { fifo } = this.o.kernel.call({ op: 'fd-info', fd: alias.fd }) as FdInfo;
      if (fifo !== undefined) return fifo;
    }
    const ino = this.fdFilestat(alias.fd).ino;
    if (kind === 'stream') return `pipe:[${ino}]`;
    if (kind === 'socket') return `socket:[${ino}]`;
    return `anon_inode:[${kind ?? 'fd'}]`;
  }

  private aliasFilestat(path: string, alias: FdAlias, lookup: number): Filestat {
    if ((lookup & LOOKUP_SYMLINK_FOLLOW) === 0) {
      const target = this.fdTarget(alias);
      return this.local({
        filetype: FILETYPE.SYMBOLIC_LINK,
        size: BigInt(nameSize(target)),
        ino: pathInode(path),
        mtimeNs: 0n,
      });
    }
    this.openFd(alias.fd);
    return this.fdFilestat(alias.fd);
  }

  private pathFilestat(path: string | FdRef, lookup: number): Filestat {
    if (typeof path !== 'string') return this.refStat(path);
    const alias = this.fdAlias(path);
    if (alias) return this.aliasFilestat(path, alias, lookup);
    if (deviceOf(path) || path === '/dev/ptmx') {
      const json = (req: Parameters<WasiHost['o']['kernel']['call']>[0]) => this.o.kernel.call(req);
      return filestatOf(path, devSync({ json }, devStat(path, true)));
    }
    if (this.synthetic(path)) {
      return this.local({
        filetype: FILETYPE.CHARACTER_DEVICE,
        size: 0n,
        ino: pathInode(path),
        mtimeNs: 0n,
      });
    }
    this.fds.flushPath(path);
    const follow = (lookup & LOOKUP_SYMLINK_FOLLOW) !== 0;
    try {
      return filestatOf(path, follow ? this.o.fs.stat(path) : this.o.fs.lstat(path));
    } catch (err) {
      if ((err as { code?: string }).code !== 'ENOENT') throw err;
      const device = kernelDev(path) ? path : this.linkedDev(path, follow);
      const alias = device && device !== path ? this.fdAlias(device) : undefined;
      if (device && alias) return this.aliasFilestat(device, alias, lookup);
      if (device && this.devChar(device, true)) {
        return this.local({
          filetype: FILETYPE.CHARACTER_DEVICE,
          size: 0n,
          ino: pathInode(device),
          mtimeNs: 0n,
        });
      }
      const resolved = this.resolveForDev(path, follow);
      if (!resolved) throw err;
      return this.local({
        filetype: FILETYPE.CHARACTER_DEVICE,
        size: 0n,
        ino: pathInode(resolved),
        mtimeNs: 0n,
      });
    }
  }

  private fdTimes(ref: FdRef, atim: bigint, mtim: bigint, flags: number): void {
    const e = ref.entry;
    if (e.type === 'file') e.file.flush();
    if (e.type === 'file' || (e.type === 'dir' && !e.held))
      this.setTimes(this.refPath(ref), atim, mtim, flags);
    else if (
      e.type === 'dir' ||
      e.type === 'device' ||
      ref.kind === 'file' ||
      ref.kind === 'tty' ||
      ref.kind === 'device' ||
      ref.kind === 'stream'
    ) {
      const { sys } = this.o.kernel;
      if (!sys.fdUtimes) throw new WasiError('ENOSYS');
      const { atimeMs, mtimeMs, now } = timesChange(atim, mtim, flags);
      sys.fdUtimes(ref.fd, atimeMs, mtimeMs, now && atimeMs !== null && mtimeMs !== null);
    }
  }

  private pathTimes(path: string, atim: bigint, mtim: bigint, flags: number, follow: boolean) {
    const alias = follow ? this.fdAlias(path) : undefined;
    if (!alias) {
      this.fds.flushPath(path);
      return this.setTimes(path, atim, mtim, flags, follow);
    }
    this.openFd(alias.fd);
    this.fdTimes(this.ref(alias.fd), atim, mtim, flags);
  }

  private setTimes(path: string, atim: bigint, mtim: bigint, flags: number, follow = true): void {
    this.devChange(path, follow, timesChange(atim, mtim, flags), () =>
      this.fileTimes(path, atim, mtim, flags, follow)
    );
  }

  private fileTimes(
    path: string,
    atim: bigint,
    mtim: bigint,
    flags: number,
    follow: boolean
  ): void {
    const now = Date.now();
    let current: SyncFsBridgeStat | undefined;
    const statOf = follow ? this.o.fs.stat.bind(this.o.fs) : this.o.fs.lstat.bind(this.o.fs);
    const kept = (field: 'atimeMs' | 'mtimeMs'): number => {
      current ??= statOf(path);
      return current[field] ?? current.mtimeMs ?? now;
    };
    const pick = (
      set: number,
      setNow: number,
      value: bigint,
      field: 'atimeMs' | 'mtimeMs'
    ): number => (flags & setNow ? now : flags & set ? Number(value / NS_PER_MS) : kept(field));
    (follow ? this.o.fs.utimes : this.o.fs.lutimes).call(
      this.o.fs,
      path,
      pick(FSTFLAGS.ATIM, FSTFLAGS.ATIM_NOW, atim, 'atimeMs'),
      pick(FSTFLAGS.MTIM, FSTFLAGS.MTIM_NOW, mtim, 'mtimeMs'),
      (flags & (FSTFLAGS.ATIM | FSTFLAGS.MTIM)) === 0
    );
  }

  private readdir(fd: number, buf: number, len: number, cookie: number, usedPtr: number): void {
    const dir = this.fds.dir(fd);
    if (dir.detached) throw new WasiError('ENOENT');
    if (cookie === 0 || !dir.listing) {
      dir.listing = this.fds.goneCwd(dir)
        ? { names: [], stats: new Map() }
        : this.list(dir.path, fd, dir.heldId);
    }
    const { names, stats } = dir.listing;
    let at = 0;
    for (let i = cookie; i < names.length && at < len; i++) {
      const name = names[i];
      const full =
        name === '.'
          ? dir.path
          : name === '..'
            ? normalize(`${dir.path}/..`)
            : resolveUnder(dir.path, name);
      if (!stats.has(name)) stats.set(name, this.lstatOrNull(full));
      const st = stats.get(name) ?? null;
      const record = direntRecord(
        i + 1,
        st?.ino !== undefined ? BigInt(st.ino) : pathInode(full),
        name,
        filetypeOf(st)
      );
      const n = Math.min(record.length, len - at);
      this.mem.bytes(buf + at, n).set(record.subarray(0, n));
      at += n;
    }
    this.mem.view().setUint32(usedPtr, at, true);
  }

  private list(path: string, fd: number, id?: string): DirListing {
    const { fs } = this.o;
    const view =
      id !== undefined && fs.fromDirectory ? fs.fromDirectory({ fd, id, root: path, path }) : fs;
    const listed = view.readdirStat(path);
    return { names: ['.', '..', ...listed.map(([name]) => name)], stats: new Map(listed) };
  }

  private lstatOrNull(path: string): SyncFsBridgeStat | null {
    try {
      return this.o.fs.lstat(path);
    } catch {
      return null;
    }
  }

  flushAll(): void {
    this.fds.flushAll();
  }
}

function direntRecord(next: number, ino: bigint, name: string, filetype: number): Uint8Array {
  const nameBytes = encodeName(name);
  const record = new Uint8Array(SIZE.DIRENT + nameBytes.length);
  const v = new DataView(record.buffer);
  v.setBigUint64(0, BigInt(next), true);
  v.setBigUint64(8, ino, true);
  v.setUint32(16, nameBytes.length, true);
  v.setUint8(20, filetype);
  record.set(nameBytes, SIZE.DIRENT);
  return record;
}

const ASKS = new Set(['fd_chmod', 'path_chmod']);

export type Settled = 'asks' | 'asked' | 'default';
type Settles = (how: Settled) => void;

class Turn {
  imported = 0;
  private due: { asked: boolean; settle: Settles } | undefined;

  makes(settle: Settles): void {
    this.due = { asked: false, settle };
  }

  madeNothing(): void {
    this.due = undefined;
  }

  asks(): void {
    if (!this.due) return;
    this.due.asked = true;
    this.due.settle('asks');
  }

  private settled(asked: boolean): void {
    const { due } = this;
    this.due = undefined;
    due?.settle(asked && due.asked ? 'asked' : 'default');
  }

  take(name: string, call: () => number): number {
    if (name === 'umask') return call();
    this.imported++;
    const asks = this.due !== undefined && ASKS.has(name);
    if (!asks) this.settled(false);
    const said = call();
    if (asks) this.settled(said === E.SUCCESS);
    return said;
  }
}

function wrap(table: Record<string, WasiFunction>, turn: Turn): Record<string, WasiFunction> {
  const out: Record<string, WasiFunction> = {};
  for (const [name, fn] of Object.entries(table)) {
    out[name] = (...args: never[]) => {
      try {
        return turn.take(name, () => fn(...args) ?? E.SUCCESS);
      } catch (e) {
        if (e instanceof WasiExit) throw e;
        if (e instanceof WasiError) return wasiErrnoOf(e.code);
        const code = (e as { code?: unknown } | null)?.code;
        if (typeof code === 'string') return wasiErrnoOf(code);
        if (e instanceof RangeError) return E.FAULT;
        throw e;
      }
    };
  }
  return out;
}
