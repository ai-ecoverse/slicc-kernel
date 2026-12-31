import { type CrontabCall, type CrontabResult, crontabCall } from '../cron/crontab.ts';
import { permits, permOf, R_OK, W_OK, walk, X_OK } from '../fs/access.ts';
import { acting, type Claims, looking, steady, type Targets } from '../fs/acting.ts';
import {
  type Created,
  type Dac,
  deny,
  exclusiveEntryTarget,
  type Guard,
  heldChmodMode,
  heldRetimable,
  type Openable,
  openable,
  operationGuard,
  reachLook,
  reachNew,
  reachSame,
  refuseFenced,
  reopenable,
  searchable,
  TTY_MODE,
  ttyOpenable,
} from '../fs/dac.ts';
import {
  type DetachedInode,
  type DetachedShown,
  detachedLinks,
  detachedShown,
  reopenAccess,
} from '../fs/detached-inode.ts';
import { heldDirectoryPath } from '../fs/dev-removal.ts';
import type { Confined } from '../fs/folders.ts';
import { storedSize } from '../fs/limits.ts';
import { Made } from '../fs/made.ts';
import { encodeName, namesItself, sameBytesArgs, sameBytesName } from '../fs/name-bytes.ts';
import { chownAs } from '../fs/owners.ts';
import {
  type CheckedParent,
  type CreateTarget,
  type FsStat,
  fileRef,
  type KernelFs,
  type NewOwner,
  normalizePath,
  outdated,
  type Perm,
  type Reach,
  type Reaching,
  reach,
} from '../fs/types.ts';
import type { Replacements } from '../fs/unlinked.ts';
import { joinName } from '../fs/walk.ts';
import type { AtRoot, MountedFileExtent } from '../mount/mount-fs.ts';
import type { MountCall } from '../mount/syscall.ts';
import { UnsavedError, whileAlive } from '../mount/unsaved.ts';
import { inBinfmtMisc, inProc, ProcTree, procAlias } from '../process/wasi/wasi-procfs.ts';
import { MAIN_TID } from '../process/wasi/wasi-threads.ts';
import type { LinkRecord } from '../process/wasi/wasix-linker.ts';
import { statJson, toErrno } from '../realm/sync-fs-dispatch.ts';
import type { SourceCheck } from '../realm/sync-fs-token-registry.ts';
import {
  DEPARTED_PARENT,
  type DirectoryBasis,
  HOLD_READ,
  HOLD_WRITE,
  type SyncFsBridgeStat,
  type SyncFsResult,
} from '../realm/sync-fs-wire.ts';
import type { BlockedMask } from '../realm/sync-sab-wire.ts';
import {
  changedText,
  type SudoCall,
  type SudoResult,
  type SudoStdin,
  type VisudoCall,
  type VisudoResult,
  visudoCall,
} from '../sudo.ts';
import { budgetAfterArgs, SUDO_VECTOR_MAX } from '../sudo-argv.ts';
import {
  ChangedError,
  type ChildEvent,
  type ChildForker,
  type ChildSpawner,
  type ChildStdio,
  ChildTable,
  type InheritedSlot,
  SpawnError,
} from './children.ts';
import type { ClipboardBroker, ClipboardChannel, ClipboardStamp } from './clipboard.ts';
import { type Cred, type CredChange, changeCred, copyCred, ROOT } from './cred.ts';
import {
  BUILTIN_PERM,
  changedPerm,
  type DeviceMetaChange,
  type DeviceNodes,
  type DeviceStamp,
  TERMINAL_PATH,
} from './devices.ts';
import type { DirectoryTickets } from './directory-tickets.ts';
import type { Dmi } from './dmi.ts';
import { EMBEDDER_PATH, type EmbedderBroker, type EmbedderCaller } from './embedder.ts';
import { EPOLL_OPS, type EpollSyscall, epollSyscall } from './epoll.ts';
import { EventFd } from './eventfd.ts';
import {
  type CallerOf,
  type DeviceAccess,
  deviceAt,
  deviceFile,
  type FdTable,
  fileIdOf,
  type HeldMeta,
  heldFile,
  KernelError,
  type KernelFdKind,
  type KernelFile,
  kernelFdKind,
  memoryFile,
  PATH_ONLY as O_PATH,
  OpenFile,
  openAccess,
  openPipe,
  PIPEFS_DEV,
  pollFile,
  type ReopenFile,
} from './fd-table.ts';
import type { FifoTable } from './fifo.ts';
import {
  type ChangeDirectory,
  type CwdAnswer,
  type CwdRoute,
  DIRECTORY_RETRIES,
  type HeldDirectory,
  type HeldOptions,
  type TrackDirectory,
} from './held-cwd.ts';
import { AsyncOps, HOST_OPS, type HostSyscall, hostSyscall, type LockTarget } from './host-ops.ts';
import { InodeTimes } from './inode-times.ts';
import type { JobTable, TerminalClaim } from './jobs.ts';
import type { KernelLocks } from './lock-service.ts';
import type { LockKind } from './locks.ts';
import { because } from './messages.ts';
import { HTTP_OPS, type HttpHandles, type HttpSyscall } from './net/http-syscalls.ts';
import { NO_TRANSPORT } from './net/network.ts';
import { Resolver } from './net/resolver.ts';
import { Routes } from './net/routes.ts';
import {
  changesDirectory,
  type DirectoryChange,
  type DirectoryLocation,
  OpenDirectory,
} from './open-directory.ts';
import {
  type BinfmtLine,
  type MountLine,
  PROC_FD_DIR_MODE,
  type ProcessListing,
  procOwner,
} from './proc-info.ts';
import type { DlState, ForkState } from './protocol.ts';
import { PTY_OPS, type PtySyscall, type PtyTable, ptsNumber, ptySyscall, sizeKey } from './pty.ts';
import {
  mayPrlimit,
  type PrlimitRequest,
  RLIMIT,
  type Rlimit,
  Rlimits,
  resourceOf,
} from './rlimits.ts';
import { type RunRequest, runChild } from './run-child.ts';
import { type SealedBroker, type SealedCaller, type SealedRequester, tagFields } from './sealed.ts';
import { selectFds } from './select.ts';
import { SEM_OPS, SemHandles, type SemSyscall, type SemTable, semSyscall } from './sem.ts';
import {
  CLD,
  type DefaultAction,
  defaultAction,
  isSignal,
  KERNEL_SIGINFO,
  SI,
  SIG,
  type SigInfo,
  sigbit,
  signalsIn,
} from './signals.ts';
import { KernelSocket, LoopbackNet } from './socket.ts';
import { socketNames } from './socket-nodes.ts';
import { SOCKET_OPS, type SocketSyscall, socketSyscall } from './socket-syscalls.ts';
import { SpawnCwd, type SpawnLookup } from './spawn-cwd.ts';
import {
  childGroup,
  type SpawnAttributes,
  type SpawnDirectory,
  type SpawnFrame,
} from './spawn-setup.ts';
import { inSys, SysTree } from './sysfs.ts';
import { testSyscallHook } from './test-hooks.ts';
import { repeating } from './timer.ts';
import type { KernelTty, Termios } from './tty.ts';
import { isDatagram } from './unix-dgram.ts';
import {
  detachedDescriptions,
  present,
  refuseReadonly,
  type VersionPin,
  type VfsFileFs,
  VfsNodes,
  vfsFile,
} from './vfs-file.ts';
import {
  isWatchSyscall,
  ProcessWatches,
  WATCH_OPS,
  type WatchSource,
  type WatchSyscall,
} from './watch-ops.ts';

function aborted(signal: AbortSignal): Promise<never> {
  return new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(new KernelError('EINTR')), { once: true });
  });
}

export interface DetachedGroup {
  op: 'fd-detached-group';
  path: string;
  orphan: DetachedInode;
  contents: Uint8Array;
  shown?: DetachedShown;
  descriptions: { flags: number; position: number; slots?: number[] }[];
}

export type WasmSyscall = { rootVersion?: number } & (
  | DetachedGroup
  | {
      op: 'fd-read';
      fd: number;
      fileId?: number;
      max: number;

      nonblock?: boolean;

      peek?: boolean;
    }
  | { op: 'fd-write'; fd: number; fileId?: number; body: Uint8Array; nonblock?: boolean }
  | { op: 'fd-close'; fd: number; fileId?: number; directoryLease?: true; quiet?: true }
  | { op: 'fd-pipe' }
  | { op: 'fd-poll'; fd: number }
  | {
      op: 'fd-open-vfs';
      spawnOperand?: string;
      path: string;
      flags: number;
      position: number;
      mode?: number;

      contents?: Uint8Array;

      orphan?: boolean | DetachedInode;

      truncate?: boolean;

      create?: boolean;

      exclusive?: boolean;
      directory?: boolean;

      created?: boolean;

      existing?: boolean;

      pin?: VersionPin;

      begun?: string;

      handle?: number;

      ino?: number;

      fifo?: boolean;

      nofollow?: boolean;
    }
  | { op: 'fd-pread'; fd: number; offset: number; max: number }
  | { op: 'fd-pwrite'; fd: number; offset: number; body: Uint8Array }
  | { op: 'fd-resize'; fd: number; size: number; posix?: true; grow?: true }
  | { op: 'fd-vfs-stat'; fd: number; identity?: boolean; full?: boolean }
  | { op: 'fd-chmod'; fd: number; mode: number; viaAlias?: true; made?: boolean }
  | { op: 'fd-chown'; fd: number; uid?: number; gid?: number }
  | { op: 'fd-utimes'; fd: number; atimeMs: number | null; mtimeMs: number | null; now?: boolean }
  | { op: 'fd-path-flush'; path: string; durable?: true }
  | { op: 'fd-path-unlinking'; path: string }
  | { op: 'fd-path-unlinked'; path: string }
  | { op: 'fd-path-renamed'; from: string; to: string }
  | { op: 'fd-seek'; fd: number; offset: number; whence: number }
  | { op: 'fd-select'; read: number[]; write: number[]; timeoutMs: number; fileId?: number }
  | { op: 'fd-open-ref'; path: string; stat: SyncFsBridgeStat }
  | { op: 'fd-info'; fd: number }
  | { op: 'fd-dup'; fd: number; min?: number; floor?: number }
  | { op: 'fd-reopen'; fd: number; flags: number; ifAvailable?: boolean; fresh?: true }
  | { op: 'fd-truncate'; fd: number; size: number }
  | {
      op: 'fd-reserve';
      fd?: number;
      min?: number;
      floor?: number;
      meta?: HeldMeta;
      directoryId?: string;
      directoryLease?: true;
      parent?: DirectoryBasis;
    }
  | {
      op: 'fd-directory-track';
      slot: number;
      path: string;
      id: string;
      pathOnly?: true;
      parent?: DirectoryBasis;
    }
  | { op: 'fd-directory-inspect'; slot: number; ticket: number; full?: true }
  | { op: 'fd-directory-promote'; slot: number; ticket: number }
  | { op: 'fd-directory-promote-route'; slot: number; ticket: number }
  | { op: 'fd-search-dir'; fd: number; hold?: true }
  | { op: 'fd-directory-route'; fd: number; directoryLease?: true }
  | { op: 'fd-directory-state'; fd: number; full?: true; directoryLease?: true }
  | { op: 'fd-directory-stat'; fd: number }
  | { op: 'fd-hold-dir'; path: string; id: string }
  | { op: 'fd-meta'; fd: number; meta: HeldMeta }
  | { op: 'fd-setfl'; fd: number; flags: number }
  | { op: 'fd-cloexec'; fd: number; on: boolean }
  | { op: 'fd-list' }
  | { op: 'dl-allowed'; asked: string; real: string; rootOnly?: true }
  | { op: 'dl-log'; append?: LinkRecord; from: number }
  | { op: 'dl-closure'; floor: number }
  | { op: 'dl-reserve'; floor: number; size: number }
  | { op: 'dl-load-reserve'; floor: number; size: number }
  | { op: 'dl-lock'; owner: number }
  | { op: 'dl-unlock'; owner: number }
  | { op: 'dl-closure-free'; index: number }
  | {
      op: 'proc-alarm';
      sig: number;
      ms: number;
      firstMs?: number;
      repeat: boolean;

      timer?: number;
    }
  | { op: 'fd-renumber'; from: number; to: number; keep?: boolean }
  | { op: 'proc-umask'; mask?: number }
  | PrlimitRequest
  | { op: 'proc-prctl'; option: number; arg?: number }
  | { op: 'proc-fd-owner' }
  | { op: 'cwd-check' }
  | { op: 'cwd-route' }
  | { op: 'cwd-parent' }
  | { op: 'cwd-chdir'; path: string; fd?: number }
  | { op: 'proc-cred' }
  | { op: 'proc-setcred'; change: CredChange }
  | {
      op: 'fd-promote';
      fd: number;
      share?: number;
      path?: string;
      flags?: number;
      position?: number;
      contents?: Uint8Array;
      orphan?: boolean | DetachedInode;

      dirty?: boolean;

      pin?: VersionPin;

      begun?: string;

      handle?: number;

      ino?: number;
    }
  | { op: 'fd-open-tty'; name?: string; flags?: number }
  | { op: 'fd-tty-names' }
  | { op: 'fd-tty-owner'; name: string }
  | { op: 'fd-dev-times'; path: string }
  | { op: 'fd-open-sealed'; flags: number }
  | { op: 'fd-open-clipboard'; flags: number }
  | { op: 'fd-clipboard-abort'; fd: number }
  | { op: 'fd-open-embedder'; flags: number }
  | { op: 'fd-dev-nodes' }
  | { op: 'fd-open-dev'; path: string; flags: number }
  | { op: 'fd-dev-ioctl'; fd: number; request: number; arg?: unknown }
  | ({ op: 'fd-dev-meta'; path: string } & DeviceMetaChange)
  | { op: 'tty-get'; fd: number }
  | { op: 'tty-set'; fd: number; termios: Termios; flush?: boolean; drain?: boolean }
  | { op: 'tty-winsz'; fd: number }
  | { op: 'fd-flush'; fd: number }
  | {
      op: 'proc-spawn';
      file: string;
      argv: string[];
      argv0?: string;
      env: Record<string, string>;
      cwd: string;
      chdir?: true;
      stdio: ChildStdio[];
      pgid?: number;
      session?: true;
      blocked?: BlockedMask;
      dispositions?: { defaults: number; ignored: number };
      deathSignal?: number;

      inherit?: InheritedSlot[];

      exec?: boolean;
      search?: false | string;

      restart?: true;
    }
  | {
      op: 'proc-wait';
      pid: number;
      nohang: boolean;

      untraced?: boolean;
      continued?: boolean;
    }
  | { op: 'proc-captured'; pid: number; slot: number }
  | SudoCall
  | VisudoCall
  | CrontabCall
  | RunRequest
  | { op: 'proc-exit'; status: number }
  | { op: 'proc-kill-self'; sig: number; target?: number; probe?: boolean; dry?: boolean }
  | { op: 'proc-fork'; state: ForkState; restart?: true }
  | { op: 'proc-kill'; pid: number; sig: number }
  | { op: 'thread-kill'; tid: number; sig: number }
  | { op: 'proc-list'; messages?: true }
  | { op: 'root-check' }
  | { op: 'mount-list' }
  | { op: 'binfmt-list' }
  | ({ op: 'mount' } & MountCall)
  | { op: 'umount'; target: string; flags: number }
  | { op: 'proc-exec'; pid: number; pending?: number; tid?: number; captured?: true }
  | { op: 'proc-identity' }
  | { op: 'proc-setpgid'; pid: number; pgid: number }
  | { op: 'proc-getpgid'; pid: number }
  | { op: 'proc-getsid'; pid: number }
  | { op: 'proc-setsid' }
  | { op: 'tty-pgrp-get'; fd: number }
  | { op: 'tty-pgrp-set'; fd: number; pgrp: number }
  | {
      op: 'sig-mask';
      caught: number;
      ignored: number;
      defaults?: number;
      nocldwait?: boolean;
      assumed?: boolean;
      seq?: number;
    }
  | { op: 'sig-inherited' }
  | { op: 'sig-waiting'; tid: number; set: number }
  | { op: 'sig-timeout'; timeoutMs: number }
  | { op: 'sig-info'; sig: number; tid?: number }
  | { op: 'sig-pause' }
  | SocketSyscall
  | EpollSyscall
  | SemSyscall
  | HttpSyscall
  | PtySyscall
  | HostSyscall
  | WatchSyscall
);

type FdSyscall = Extract<WasmSyscall, { op: `fd-${string}` }>;

type JobSyscall = Extract<
  WasmSyscall,
  { op: 'proc-setpgid' | 'proc-getpgid' | 'proc-getsid' | 'proc-setsid' }
>;

const PLAIN_FILE_MODE = 0o644;
const JOB_OPS: ReadonlySet<string> = new Set([
  'proc-setpgid',
  'proc-getpgid',
  'proc-getsid',
  'proc-setsid',
]);

function isJobSyscall(req: WasmSyscall): req is JobSyscall {
  return JOB_OPS.has(req.op);
}

function isHttpSyscall(req: WasmSyscall): req is HttpSyscall {
  return req.op.startsWith('net-');
}

function isSocketSyscall(req: WasmSyscall): req is SocketSyscall {
  return req.op.startsWith('sock-');
}

function isSemSyscall(req: WasmSyscall): req is SemSyscall {
  return req.op.startsWith('sem-');
}

function isEpollSyscall(req: WasmSyscall): req is EpollSyscall {
  return (EPOLL_OPS as readonly string[]).includes(req.op);
}

function isHostSyscall(req: { op: string }): req is HostSyscall {
  return (HOST_OPS as readonly string[]).includes(req.op);
}

function isPtySyscall(req: WasmSyscall): req is PtySyscall {
  return req.op.startsWith('pty-');
}

type VfsSyscall = Extract<
  FdSyscall,
  {
    op:
      | 'fd-pread'
      | 'fd-pwrite'
      | 'fd-resize'
      | 'fd-vfs-stat'
      | 'fd-chmod'
      | 'fd-chown'
      | 'fd-utimes'
      | 'fd-path-flush'
      | 'fd-path-unlinking'
      | 'fd-path-unlinked'
      | 'fd-path-renamed';
  }
>;

function isVfsSyscall(req: FdSyscall): req is VfsSyscall {
  return (
    req.op.startsWith('fd-path-') ||
    req.op === 'fd-pread' ||
    req.op === 'fd-pwrite' ||
    req.op === 'fd-resize' ||
    req.op === 'fd-vfs-stat' ||
    req.op === 'fd-chmod' ||
    req.op === 'fd-chown' ||
    req.op === 'fd-utimes'
  );
}

const PATH_FD_OPS: ReadonlySet<string> = new Set([
  'fd-reopen',
  'fd-truncate',
  'fd-info',
  'fd-vfs-stat',
  'fd-close',
  'fd-dup',
  'fd-cloexec',
  'fd-search-dir',
  'fd-directory-route',
  'fd-directory-state',
  'fd-directory-stat',
  'cwd-chdir',
]);

function resizeRights(file: KernelFile, posix?: boolean): void {
  if (!posix) return;
  if (!file.write) throw new KernelError('EINVAL');
}

function isFdSyscall(req: WasmSyscall): req is FdSyscall {
  return req.op.startsWith('fd-');
}

function isTtySyscall(req: WasmSyscall): req is TtySyscall {
  return req.op.startsWith('tty-');
}

export interface FdInfo {
  tty: boolean;
  kind: KernelFdKind;
  dgram?: true;
  meta?: HeldMeta;
  flags?: number;
  cloexec?: true;

  access?: DeviceAccess;

  pathOnly?: true;

  name?: string;
  terminal?: string;
  fifo?: string;
  fifoStat?: ReturnType<typeof statJson>;
  times?: Pick<import('./inode-times.ts').InodeTimes, 'atimeMs' | 'mtimeMs' | 'ctimeMs'>;
}

const SYSCALL_OPS: ReadonlySet<string> = new Set([
  'fd-read',
  'fd-write',
  'fd-close',
  'fd-pipe',
  'fd-poll',
  'fd-open-ref',
  'fd-open-vfs',
  'fd-seek',
  'fd-pread',
  'fd-pwrite',
  'fd-resize',
  'fd-vfs-stat',
  'fd-chmod',
  'fd-chown',
  'fd-utimes',
  'fd-path-flush',
  'fd-path-unlinking',
  'fd-path-unlinked',
  'fd-path-renamed',
  'fd-select',
  'fd-info',
  'fd-dup',
  'fd-reopen',
  'fd-truncate',
  'fd-reserve',
  'fd-directory-track',
  'fd-directory-inspect',
  'fd-directory-promote',
  'fd-directory-promote-route',
  'fd-search-dir',
  'fd-directory-route',
  'cwd-route',
  'cwd-parent',
  'fd-directory-state',
  'fd-directory-stat',
  'fd-hold-dir',
  'fd-meta',
  'fd-setfl',
  'fd-cloexec',
  'fd-list',
  'proc-alarm',
  'proc-umask',
  'proc-prlimit',
  'proc-prctl',
  'proc-fd-owner',
  'cwd-check',
  'cwd-chdir',
  'proc-cred',
  'proc-setcred',
  'dl-allowed',
  'dl-log',
  'dl-closure',
  'dl-closure-free',
  'dl-reserve',
  'dl-load-reserve',
  'dl-lock',
  'dl-unlock',
  'fd-renumber',
  'fd-promote',
  'fd-detached-group',
  'fd-open-tty',
  'fd-tty-names',
  'fd-tty-owner',
  'fd-dev-times',
  'fd-open-sealed',
  'fd-open-clipboard',
  'fd-clipboard-abort',
  'fd-open-embedder',
  'fd-dev-nodes',
  'fd-open-dev',
  'fd-dev-ioctl',
  'fd-dev-meta',
  'tty-get',
  'tty-set',
  'tty-winsz',
  'fd-flush',
  'proc-spawn',
  'proc-wait',
  'proc-captured',
  'proc-sudo',
  'proc-visudo',
  'proc-crontab',
  'proc-run',
  'proc-exit',
  'proc-kill-self',
  'proc-fork',
  'proc-kill',
  'thread-kill',
  'proc-list',
  'root-check',
  'mount-list',
  'binfmt-list',
  'mount',
  'umount',
  'proc-exec',
  'proc-identity',
  'proc-setpgid',
  'proc-getpgid',
  'proc-getsid',
  'proc-setsid',
  'tty-pgrp-get',
  'tty-pgrp-set',
  'sig-mask',
  'sig-inherited',
  'sig-waiting',
  'sig-timeout',
  'sig-info',
  'sig-pause',
  ...SOCKET_OPS,
  ...EPOLL_OPS,
  ...SEM_OPS,
  ...HTTP_OPS,
  ...PTY_OPS,
  ...HOST_OPS,
  ...WATCH_OPS,
]);

type TtySyscall = Extract<WasmSyscall, { op: `tty-${string}` }>;

export function isWasmSyscall(req: object): req is WasmSyscall {
  const op = (req as { op?: unknown }).op;
  return typeof op === 'string' && SYSCALL_OPS.has(op);
}

const MAX_READ = 1024 * 1024;
const MAX_PREAD = 16 * 1024 * 1024;
const O_NONBLOCK = 0o4000;
const WRITE_ACCESS = 0o3;
const WRITE_ONLY = 0o1;
const PATH_FLAGS = O_PATH | 0o200000 | 0o400000;
const SHARED_DEFAULT_MS = 100;

const KEYBOARD: ReadonlySet<number> = new Set([SIG.INT, SIG.QUIT, SIG.TSTP]);

const STUCK_ESCAPES: ReadonlySet<number> = new Set([SIG.INT, SIG.TERM, SIG.QUIT, SIG.HUP]);

export const DEFAULT_UMASK = 0o022;

interface Named {
  path?: unknown;
  file?: unknown;
  cwd?: unknown;
  target?: unknown;
  name?: unknown;
  addr?: { path?: unknown };
}

function refuseMadeUpNames(req: object): void {
  const { path, file, cwd, target, name, addr } = req as Named;
  for (const text of [path, file, cwd, target, name, addr?.path])
    if (typeof text === 'string' && !namesItself(text)) throw new KernelError('EILSEQ');
}

function sudoVariables(
  value: unknown,
  term: string | undefined,
  budget: number
): Record<string, string> | undefined {
  const input =
    typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  const env: Record<string, string> = Object.create(null);
  let count = 0;
  const fits = (name: string, text: string) => {
    if (++count > SUDO_VECTOR_MAX || name.length + text.length + 2 > budget) return false;
    budget -= storedSize(name) + storedSize(text) + 2;
    return budget >= 0;
  };
  for (const name in input) {
    if (!Object.hasOwn(input, name)) continue;
    const entry = input[name];
    if (!fits(name, typeof entry === 'string' ? entry : '')) return undefined;
    if (typeof entry === 'string' && /^[^=\0]+$/.test(name) && !entry.includes('\0'))
      env[sameBytesName(name)] = sameBytesName(entry);
  }
  if (term !== undefined && env.TERM !== term && !fits('TERM', term)) return undefined;
  return env;
}

const ESCAPES: Readonly<Record<string, string>> = { '\t': '\\t', '\n': '\\n', '\r': '\\r' };

function clipboardLine(text: string): string {
  let out = '';
  for (const c of text) {
    const code = c.charCodeAt(0);
    const control = code < 0x20 || code === 0x7f;
    out += control ? (ESCAPES[c] ?? `\\x${code.toString(16).padStart(2, '0')}`) : c;
  }
  return out.length > 200 ? `${out.slice(0, 200)}…` : out;
}

let nextOpenKey = 1;

const fileKeys = new WeakMap<object, string>();

const directories = new WeakMap<OpenFile, OpenDirectory>();

function identityKey(st: { ino?: number; dev?: number }, path: string): string {
  return st.ino === undefined ? path : `${st.dev ?? 0}:${st.ino}`;
}

function objectId(file: KernelFile): number {
  return fileIdOf(file.tty ?? file.identity ?? file.pty ?? file);
}

function objectKey(file: KernelFile): string {
  return `object:${objectId(file)}`;
}

const flockHooked = new WeakSet<OpenFile>();

const DYING: SyncFsResult = { ok: false, errno: 'EINTR', message: 'the process is being killed' };

const PR_GET_DUMPABLE = 3;
const PR_SET_DUMPABLE = 4;
const HOSTS_ONLY = new Resolver({ routes: new Routes() });

export interface LimitTarget {
  limits: Rlimits;
  cred: Readonly<Cred>;
  self: boolean;
}

export interface PlanningChild {
  pid: number;
  dumpable: boolean;
  moved: boolean;
  directory: HeldDirectory | undefined;
  attrs: Pick<SpawnAttributes, 'pgid' | 'session'>;
}

export interface Dispositions {
  caught: number;
  ignored: number;
  nocldwait: boolean;
  assumed: boolean;
}

export interface WasmProcessOptions {
  entering?: ((cred: Readonly<Cred>) => Promise<void> | undefined) | undefined;
  entered?: ((cred: Readonly<Cred>) => void) | undefined;
  boot?: number;
  dmi?: Dmi | undefined;
  atRoot?: AtRoot | undefined;
  dumpable?: boolean;
  perCallNonblock?: boolean;
  ignored?: number;
  dispositions?: Dispositions | undefined;

  cwdCheck?: () => Promise<CwdAnswer>;
  cwdParent?: HeldOptions['cwdParent'];
  cwdUp?: HeldOptions['cwdUp'];
  atDirectory?: HeldOptions['atDirectory'];
  directoryParent?: HeldOptions['directoryParent'];
  cwdRoute?: () => CwdRoute | null;
  trackDirectory?: TrackDirectory;
  directoryTickets?: DirectoryTickets;

  cwdChdir?: ChangeDirectory;

  source?: SourceCheck;

  umask?: number;

  limits?: Rlimits;

  prlimitTarget?: (pid: number) => LimitTarget | undefined;

  cred?: Cred;

  owners?: boolean;

  sealed?: SealedBroker;

  outputFilter?: (file: OpenFile) => OpenFile;

  clipboard?: ClipboardBroker;

  clipboardName?: string;

  embedder?: EmbedderBroker;

  embedderSession?: () => { client: number; uid: number };

  embedderName?: string;

  devices?: DeviceNodes;

  readonlyAt?: (path: string) => boolean;

  guard?: { dac: Dac; fs: KernelFs; created?: Created; links?: number };

  noLinks?: KernelFs;
  acts?: KernelFs | undefined;
  claims?: Claims | undefined;

  confined?: Confined | undefined;

  identity?: () => Promise<{ pid: number; ppid: number }>;

  onSyscall?: (req: WasmSyscall) => void;

  durable?: () => void | Promise<void>;

  synced?: ((path: string) => Promise<void> | undefined) | undefined;

  spawner?: ChildSpawner;

  forker?: ChildForker;

  fs: VfsFileFs;

  kill?: (pid: number, sig: number, info?: SigInfo) => boolean | Promise<boolean>;

  writesBack?: (pid: number) => boolean;

  replaced?: () => (status: number) => void;

  messages?: () => { messages: string } | undefined;
  unheard?: (err: unknown) => void;
  unsaved?: (err: UnsavedError) => void;

  processes?: (viewer: Cred, child?: PlanningChild) => ProcessListing;
  reservePid?: (() => number) | undefined;

  dlAllowed?:
    | ((asked: string, real: string, effective: number, rootOnly: boolean) => Promise<boolean>)
    | undefined;

  binfmts?: (viewer: Cred) => Promise<BinfmtLine[]>;

  sudo?: (
    call: SudoCall,
    signal: AbortSignal,
    stdin: SudoStdin,
    report: (line: string) => Promise<void>
  ) => Promise<SudoResult>;

  visudo?: (call: VisudoCall) => Promise<VisudoResult>;

  crontab?: (call: CrontabCall) => Promise<CrontabResult>;

  openFiles?: Set<VfsNodes>;

  nodes?: VfsNodes;

  mounts?: (viewer: Cred) => Promise<MountLine[]>;

  mount?: (call: MountCall, signal: AbortSignal) => Promise<unknown>;

  umount?: (target: string, flags: number) => Promise<void>;

  onPending?: (sig: number, first?: boolean) => void;

  onTimer?: (which: number) => void;

  onAsync?: () => void;

  hasPending?: () => boolean;

  threadKill?: (tid: number, sig: number) => boolean;

  threadAlive?: (tid: number) => Promise<boolean>;

  certainThread?: (sig: number, caught: boolean) => number | undefined;

  onShared?: (sig: number) => boolean;

  unshare?: (sig: number) => boolean;

  onSigwait?: (sigs: number) => void;

  settling?: () => boolean;

  pendingBits?: (first?: boolean) => number;

  blockedBits?: () => number;

  dl?: DlState;

  raise?: (sig: number, info?: SigInfo, first?: boolean) => void;

  exitNow?: (status: number) => void;
  watches?: WatchSource | undefined;

  exitSignal?: (sig: number) => void;

  onReap?: (pid: number) => void;

  jobs?: JobTable;

  ptys?: PtyTable;

  net?: LoopbackNet;

  http?: HttpHandles;

  locks?: KernelLocks;

  fifos?: FifoTable;

  sems?: SemTable;

  resolver?: Resolver;
}

function timeLeft(req: WasmSyscall, started: number): WasmSyscall {
  if (!('timeoutMs' in req) || typeof req.timeoutMs !== 'number' || req.timeoutMs < 0) return req;
  return { ...req, timeoutMs: Math.max(0, req.timeoutMs - (performance.now() - started)) };
}

export type StateListener = (state: 'stopped' | 'continued', sig: number) => void;

export type SignalOutcome = DefaultAction | 'deliver' | 'forward';

function kernelTree(path: string): boolean {
  return inProc(path) || inSys(path);
}

export class WasmProcess {
  private exited = false;
  private setupProcPid?: number;
  private setupCwd?: SpawnCwd;
  private readonly watches: ProcessWatches;
  private readonly children: ChildTable;

  private readonly deathSignals = new Map<number, number>();

  private caught = 0;
  private ignored = 0;
  private inherited = 0;

  private nocldwait = false;
  private assumed = false;

  private maskSeq = 0;

  private interrupt = new AbortController();

  private readonly gone = new AbortController();

  private dying = false;
  private setupChildren?: Set<WasmProcess>;

  umask = DEFAULT_UMASK;

  readonly made = new Made();

  readonly limits: Rlimits;

  cred: Cred;
  dumpable: boolean;

  private execChild: number | undefined;

  private killed = false;

  private calls = 0;

  private readonly pendingAt = new Map<number, number>();

  execTermsig: number | undefined;

  private stopped = 0;

  private stops = 0;
  private owed = false;
  private readonly waiting = new Set<AbortSignal>();
  private resumed: Promise<void> = Promise.resolve();
  private wake: (() => void) | undefined;
  private readonly stateListeners: StateListener[] = [];

  private net: LoopbackNet | undefined;

  private readonly nodes: VfsNodes;

  readonly pid: number;

  readonly fds: FdTable;
  get directorySlots(): SharedArrayBuffer | undefined {
    return this.options.directoryTickets?.slots.buffer;
  }

  private readonly options: WasmProcessOptions;

  constructor(
    pid: number,

    fds: FdTable,

    options: WasmProcessOptions
  ) {
    this.pid = pid;

    this.fds = fds;

    this.options = options;
    this.watches = new ProcessWatches(options.watches);
    this.inherited = options.ignored ?? 0;
    this.dispose(options.dispositions);
    this.umask = options.umask ?? DEFAULT_UMASK;
    this.limits = new Rlimits(options.limits);
    fds.limit = () => this.limits.soft(RLIMIT.NOFILE);
    this.cred = copyCred(options.cred ?? ROOT);
    this.dumpable = options.dumpable ?? true;
    this.children = new ChildTable(fds, options.spawner, options.forker);
    this.nodes = options.nodes ?? new VfsNodes(options.fs);
    if (!options.nodes) options.openFiles?.add(this.nodes);
    this.children.onChildState = (child) => this.signal(SIG.CHLD, child && this.childInfo(child));
    this.children.autoReap = () => this.reapsChildren();
    this.seedDl(options.dl);
    this.children.onReap = (pid) => {
      this.deathSignals.delete(pid);
      options.onReap?.(pid);
    };
  }

  private ignores(bit: number): boolean {
    return (this.signalMasks().ignored & bit) !== 0;
  }

  signalMasks(): { ignored: number; caught: number } {
    return { ignored: this.ignored | (this.inherited & ~this.caught), caught: this.caught };
  }

  inheritable(fork = false): number {
    const own = fork ? 0 : this.ignored;
    return this.assumed ? own | this.inherited : (own | this.inherited) & ~this.caught;
  }

  dispositions(): Dispositions {
    const { caught, ignored, nocldwait, assumed } = this;
    return { caught, ignored, nocldwait, assumed };
  }

  private dispose(given: Partial<Dispositions> = {}): void {
    this.caught = given.caught ?? 0;
    this.ignored = given.ignored ?? 0;
    this.nocldwait = given.nocldwait === true;
    this.assumed = given.assumed === true;
  }

  private readonly sigInfos = new Map<string, SigInfo>();

  signal(sig: number, info?: SigInfo, first = false): SignalOutcome {
    const pending = this.isPending(sig, first);
    const outcome = this.signalOutcome(sig, info, first);
    if (outcome !== 'deliver') return outcome;
    const key = `${first ? MAIN_TID : 0}:${sig}`;
    if (!pending || !this.sigInfos.has(key)) this.sigInfos.set(key, info ?? KERNEL_SIGINFO);
    if (!first && !this.isPending(sig, true)) this.sigInfos.delete(`${MAIN_TID}:${sig}`);
    return outcome;
  }

  private isPending(sig: number, first?: boolean): boolean {
    return ((this.options.pendingBits?.(first) ?? 0) & sigbit(sig)) !== 0;
  }

  private async threadKill(tid: number, sig: number): Promise<void> {
    const info = await this.threadSender(sig);
    if ((await this.options.threadAlive?.(tid)) === false) throw new KernelError('ESRCH');
    if (this.options.threadKill?.(tid, sig)) this.sigInfos.set(`${tid}:${sig}`, info);
    else this.options.raise?.(sig, info, tid === MAIN_TID && !!this.options.blockedBits);
  }

  private async threadSender(sig: number): Promise<SigInfo> {
    const pid = (await this.options.identity?.())?.pid ?? this.pid;
    const code = sig === SIG.PIPE ? SI.USER : SI.TKILL;
    return { code, pid, uid: this.cred.ruid, status: 0 };
  }

  private childInfo(child: ChildEvent): SigInfo {
    const code =
      child.state === 'stopped'
        ? CLD.STOPPED
        : child.state === 'continued'
          ? CLD.CONTINUED
          : child.termsig
            ? CLD.KILLED
            : CLD.EXITED;
    return { code, pid: child.pid, uid: child.uid ?? this.cred.ruid, status: child.status };
  }

  private takeSigInfo(sig: number, tid: number): SigInfo | null {
    for (const key of [`${tid}:${sig}`, `0:${sig}`]) {
      const info = this.sigInfos.get(key);
      if (info) {
        this.sigInfos.delete(key);
        return info;
      }
    }
    return null;
  }

  private signalOutcome(sig: number, info: SigInfo | undefined, first: boolean): SignalOutcome {
    if (this.execChild !== undefined) {
      if (sig === SIG.CONT) this.cont();
      void Promise.resolve(this.options.kill?.(this.execChild, sig, info)).catch(() => undefined);
      if (sig !== SIG.KILL) return 'forward';
      if (!this.options.writesBack?.(this.execChild)) return 'terminate';
      this.wake?.();
      return 'forward';
    }
    if (sig === SIG.KILL) {
      this.killed = true;
      return 'terminate';
    }

    if (sig === SIG.CONT) this.cont();
    if (sig === SIG.STOP) return this.stop(sig);
    const bit = sigbit(sig);
    if (this.ignores(bit)) return 'ignore';
    if (this.routeBlocked(sig, bit, first)) return 'deliver';
    if (!(this.caught & bit)) {
      const action = defaultAction(sig);
      return action === 'stop' ? this.stop(sig) : action;
    }
    if (this.isPending(sig)) {
      if (STUCK_ESCAPES.has(sig) && this.pendingAt.get(sig) === this.calls) return 'terminate';
    } else this.pendingAt.set(sig, this.calls);
    this.options.onPending?.(sig, first);
    if (this.owes(sig, bit)) this.owed = true;
    this.interruptCalls();
    return 'deliver';
  }

  private owes(sig: number, bit: number): boolean {
    if (this.assumed && (this.inherited & bit) !== 0) return false;
    return this.options.jobs?.keyboard === true && KEYBOARD.has(sig) && this.waiting.size === 0;
  }

  private interruptCalls(): void {
    const blocked = this.interrupt;
    this.interrupt = new AbortController();
    blocked.abort();
  }

  private routeBlocked(sig: number, bit: number, first: boolean): boolean {
    if (((this.options.blockedBits?.() ?? 0) & bit) === 0) return false;
    if (first) {
      this.options.onPending?.(sig, true);
      return true;
    }
    const caught = (this.caught & bit) !== 0;
    const awaited = (this.awaited & bit) !== 0;
    const tid = awaited ? undefined : this.options.certainThread?.(sig, caught);
    if (tid === undefined) {
      this.options.onPending?.(sig);
      if (this.options.onShared?.(sig) && !caught && !awaited)
        setTimeout(() => this.defaultShared(sig, bit), SHARED_DEFAULT_MS);
      return true;
    }
    if (caught) this.options.threadKill?.(tid, sig);
    return caught;
  }

  private defaultShared(sig: number, bit: number): void {
    const blocked = this.options.blockedBits?.() ?? 0;
    if (this.exited || (blocked & ~this.awaited & ~this.caught & bit) === 0) return;
    if (!this.options.unshare?.(sig)) return;
    const action = defaultAction(sig);
    if (action === 'stop') this.stop(sig);
    else if (action === 'terminate') this.options.exitSignal?.(sig);
  }

  private async spawn(
    req: Extract<WasmSyscall, { op: 'proc-spawn' }>,
    prepared?: WasmProcess,
    attrs?: SpawnAttributes,
    directory?: OpenDirectory,
    execDirectory?: OpenDirectory
  ): Promise<number> {
    const { file, argv, argv0, env, cwd, chdir, stdio, inherit, exec, deathSignal } = req;
    const { pgid, session, blocked } = attrs ?? req;
    if (deathSignal !== undefined && (exec || !isSignal(deathSignal))) {
      throw new KernelError('EINVAL');
    }
    const group = { ...(pgid !== undefined ? { pgid } : {}), ...(session ? { session } : {}) };
    const named = argv0 !== undefined ? { argv0 } : {};
    const moved = chdir ? { chdir } : {};
    const spawned = {
      file,
      argv,
      ...named,
      ...(req.rootVersion !== undefined && { rootVersion: req.rootVersion }),
      env,
      cwd,
      ...moved,
      ...group,
      ...(execDirectory && { execDirectory }),
      ...(prepared?.setupProcPid !== undefined && { childPid: prepared.setupProcPid }),
      ...(prepared?.setupTerminal?.claim && { terminalClaim: prepared.setupTerminal.claim }),
      ...(exec ? { exec } : {}),
      search: req.search,
      ...(blocked ? { blocked } : {}),
      ...(req.dispositions ? { dispositions: req.dispositions } : {}),
    };
    if (exec) await this.untilDead(this.fds.storeOthers(passed(stdio, inherit)));
    const pid = await this.children.spawn(
      directory ? { ...spawned, directory } : spawned,
      stdio,
      inherit,
      undefined,
      prepared
    );
    if (deathSignal !== undefined) this.onDeath(pgid === 0 || session ? -pid : pid, deathSignal);
    if (!exec) return pid;
    if (this.killed || this.dying || this.exited)
      void Promise.allSettled([this.options.kill?.(pid, SIG.KILL)]);
    else this.adoptExec(pid);
    return pid;
  }

  private async awaitExec(
    req: Extract<WasmSyscall, { op: 'proc-exec' }>
  ): Promise<[number, number]> {
    this.adoptExec(req.pid);
    this.passPending(req.pid, req.pending ?? 0, req.tid);
    this.options.jobs?.exec(this.pid, req.pid);
    this.options.directoryTickets?.close();
    this.execed?.();
    await this.fds.closeAll(this.options.unheard);
    const ends = req.captured ? undefined : this.options.replaced?.();
    try {
      const waited = await this.children.wait(req.pid, false);
      const termsig = waited[1] & 0x7f;
      if (termsig) this.execTermsig = termsig;
      ends?.(termsig ? 128 + termsig : (waited[1] >> 8) & 0xff);
      return waited;
    } finally {
      this.execChild = undefined;
    }
  }

  private passPending(pid: number, pending: number, tid = MAIN_TID): void {
    for (const sig of signalsIn(pending)) {
      const info = this.takeSigInfo(sig, tid) ?? undefined;
      void Promise.allSettled([this.options.kill?.(pid, sig, info)]);
    }
  }

  spawnFrame(attrs: SpawnAttributes, cwd: string): SpawnFrame {
    if (this.dying) throw new KernelError('EINTR');
    const group = childGroup(this.options.jobs, this.pid, attrs);
    if (typeof group === 'string') throw new SpawnError(group === 'ESRCH' ? 'EPERM' : group);
    const caller = this.cred;
    const cred = attrs.resetIds
      ? { ...caller, euid: caller.ruid, suid: caller.ruid, egid: caller.rgid, sgid: caller.rgid }
      : caller;
    if (!this.options.reservePid) throw new KernelError('ENOSYS');
    const pid = this.options.reservePid();
    const listing = this.options.processes;
    const dumpable = this.dumpable && cred.euid === caller.euid && cred.egid === caller.egid;
    const child: WasmProcess = new WasmProcess(this.pid, this.fds.copyFiles(), {
      ...this.options,
      directoryTickets: undefined,
      cred,
      dumpable,
      processes: (viewer) =>
        listing?.(viewer, {
          pid,
          dumpable,
          moved: state.moved,
          directory: state.held?.dir,
          attrs,
        }) ?? {
          boot: 0,
          processes: [],
        },
      umask: this.umask,
      limits: this.limits,
      nodes: this.nodes,
    });
    child.setupProcPid = pid;
    child.replacements = this.replacements;
    child.setupTerminal = { detached: attrs.session === true };
    const state: SpawnCwd = new SpawnCwd(
      cwd,
      (dir, signal) => child.spawnParent(dir, signal),
      async (dir) => child.searchParent(await dir.stat())
    );
    child.setupCwd = state;
    (this.setupChildren ??= new Set()).add(child);
    const directory = async (next?: SpawnDirectory, live?: boolean) => {
      if (next) {
        const dir = next.fd === undefined ? undefined : directories.get(child.fds.get(next.fd));
        if (next.fd !== undefined && !dir) throw new KernelError('ENOTDIR');
        await state.change(next.path, dir ? { dir, file: child.fds.take(next.fd!) } : undefined);
      }
      return live && state.held ? state.held.dir.current() : state.path;
    };
    return {
      pid,
      child,
      directory,
      operand: (raw, purpose, signal) => state.operand(raw, purpose, signal),
      selectOperand: () => state.select(),
      openOperand: (req, raw, signal) => child.syscall({ ...req, spawnOperand: raw }, signal),
      launch: (req, signal) =>
        this.syscall(req, signal, undefined, () =>
          this.spawn(
            { ...req, cwd: state.path, ...(state.moved ? { chdir: true } : {}) },
            child,
            attrs,
            state.held?.dir,
            state.executable(req.file)
          )
        ),
      close: async () => {
        this.setupChildren?.delete(child);
        child.setupTerminal?.claim?.release();
        await state.close();
        await child.fds.closeAll();
      },
    };
  }

  private async spawnParent(dir: OpenDirectory, signal?: AbortSignal) {
    const up = await this.options.directoryParent?.(
      dir,
      (st) => this.searchParent(st),
      () => this.blockingSignal(signal ?? this.gone.signal, false)
    );
    if (!up) throw new KernelError('ENOENT');
    const file = heldFile(up.meta);
    const parent = new OpenDirectory(up.meta, up.stat, (path) => this.heldStat({ path }));
    directories.set(file, parent);
    up.bind((st) => parent.remember(st));
    file.onClose(up.release);
    return { file, dir: parent };
  }

  private onDeath(target: number, sig: number): void {
    if (this.exited) this.sendDeath(target, sig);
    else this.deathSignals.set(target, sig);
  }

  private sendDeath(target: number, sig: number): void {
    void Promise.resolve(this.options.kill?.(target, sig)).catch(() => undefined);
  }

  private selfKill(req: Extract<WasmSyscall, { op: 'proc-kill-self' }>): Promise<SyncFsResult> {
    if (req.dry) return Promise.resolve(this.spares(req.sig));
    return this.killSelf(req.sig, req.target, req.probe);
  }

  private spares(sig: number): SyncFsResult {
    const { caught, ignored } = this.signalMasks();
    const bit = isSignal(sig) ? sigbit(sig) : 0;
    const answer = (ignored & bit) !== 0 ? 'ignore' : (caught & bit) !== 0 ? 'spare' : 'terminate';
    return { ok: true, kind: 'json', json: answer };
  }

  private async killSelf(sig: number, target?: number, probe?: boolean): Promise<SyncFsResult> {
    if (!this.options.exitSignal) throw new KernelError('ENOSYS');
    if (!isSignal(sig) || defaultAction(sig) !== 'terminate') throw new KernelError('EINVAL');
    const { caught, ignored } = this.signalMasks();
    const to = target === 0 ? -this.pgid() : (target ?? this.pid);
    if (sig !== SIG.KILL && (caught | ignored) & sigbit(sig)) {
      if (!(await this.options.kill?.(to, sig))) throw new KernelError('ESRCH');
      return { ok: true, kind: 'void' };
    }
    if (probe) return { ok: true, kind: 'json', json: 'terminate' };
    if (to !== this.pid) await this.options.kill?.(to, sig);
    this.options.exitSignal(sig);
    return DYING;
  }

  private run(req: RunRequest): Promise<Uint8Array> {
    return runChild(req, {
      children: this.children,
      kill: (pid, sig) => this.options.kill?.(pid, sig),
      interrupt: () => this.interrupt.signal,
      dying: () => this.dying,
    });
  }

  private adoptExec(pid: number): void {
    this.execChild = pid;
    this.children.keep(pid);
    this.children.watch(pid, (state, sig) => (state === 'stopped' ? this.stop(sig) : this.cont()));
  }

  onState(listener: StateListener): void {
    this.stateListeners.push(listener);
  }

  private stop(sig: number): 'stop' {
    if (this.stopped) return 'stop';
    this.stopped = sig;
    this.stops++;
    this.resumed = new Promise((resolve) => (this.wake = resolve));
    const halted = this.halt;
    this.halt = new AbortController();
    halted.abort();
    this.interruptCalls();
    for (const listener of this.stateListeners) listener('stopped', sig);
    return 'stop';
  }

  private cont(): void {
    if (!this.stopped) return;
    this.stopped = 0;
    this.wake?.();
    for (const listener of this.stateListeners) listener('continued', SIG.CONT);
  }

  private readonly blocks = new WeakMap<AbortSignal, () => void>();

  private readonly threadScopes = new WeakSet<AbortSignal>();

  execed: (() => void) | undefined;

  private halt = new AbortController();
  private readonly ended = new AbortController();

  private readonly sizesRead = new WeakMap<KernelTty, string>();

  private readonly sigwaiters = new Map<number, number>();

  private awaited = 0;

  private setSigwaiter(tid: number, set: number): void {
    if (set === 0) this.sigwaiters.delete(tid);
    else this.sigwaiters.set(tid, set);
    this.awaited = 0;
    for (const sigs of this.sigwaiters.values()) this.awaited |= sigs;
    this.options.onSigwait?.(this.awaited);
  }

  async syscall(
    req: WasmSyscall,
    cancelled?: AbortSignal,
    block?: () => void,
    preparedSpawn?: () => Promise<number>,
    inThread = false
  ): Promise<SyncFsResult> {
    const hook = testSyscallHook();
    if (hook) {
      const clockBlock = block;
      await hook({
        pid: this.pid,
        op: req.op,
        onBlock: (notify) => {
          block = () => {
            clockBlock?.();
            notify();
          };
        },
      });
    }
    this.options.onSyscall?.(req);
    this.calls += 1;
    const started = performance.now();
    let restarted = false;
    for (;;) {
      await this.resumed;
      if (this.dying) return DYING;
      const current = restarted ? timeLeft(req, started) : req;
      const stops = this.stops;
      const scope = new AbortController();
      const forward = () => scope.abort();
      if (cancelled?.aborted) scope.abort();
      cancelled?.addEventListener('abort', forward, { once: true });
      if (block) this.blocks.set(scope.signal, block);
      if (inThread) this.threadScopes.add(scope.signal);
      const result = await this.dispatchBound(current, scope.signal, preparedSpawn).finally(() => {
        cancelled?.removeEventListener('abort', forward);
        this.waiting.delete(scope.signal);
      });
      if (this.dying) return DYING;

      const restart = !result.ok && result.errno === 'EINTR' && this.stops !== stops;
      if (restart && !this.signalled(scope.signal) && req.op !== 'epoll-wait') {
        restarted = true;
        continue;
      }

      await this.resumed;
      return result;
    }
  }

  setUmask(mask?: number): number {
    const old = this.umask;
    if (mask !== undefined) this.umask = mask & 0o777;
    return old;
  }

  die(): void {
    if (this.dying) return;
    this.dying = true;
    void this.children.endStarts();
    this.ended.abort();
    for (const child of this.setupChildren ?? []) child.die();
    this.halt.abort();
    this.interrupt.abort();
    this.wake?.();
  }

  private dispatchBound(
    req: WasmSyscall,
    cancelled: AbortSignal,
    preparedSpawn?: () => Promise<number>
  ): Promise<SyncFsResult> {
    if (req.rootVersion === undefined) return this.dispatch(req, cancelled, preparedSpawn);
    const atRoot = this.options.atRoot;
    if (!atRoot) return Promise.resolve({ ok: false, errno: 'ENOENT', message: 'no proc root' });
    return atRoot(req.rootVersion, (release) => {
      const block = this.blocks.get(cancelled);
      this.blocks.set(cancelled, () => {
        release();
        block?.();
      });
      if (req.op === 'proc-spawn') release();
      return this.dispatch(req, cancelled, preparedSpawn);
    }).catch(toErrno);
  }

  private async dispatch(
    req: WasmSyscall,
    cancelled: AbortSignal,
    preparedSpawn?: () => Promise<number>
  ): Promise<SyncFsResult> {
    try {
      refuseMadeUpNames(req);
      if (
        'fd' in req &&
        typeof req.fd === 'number' &&
        !PATH_FD_OPS.has(req.op) &&
        !(req.op === 'fd-chmod' && req.viaAlias) &&
        this.fds.has(req.fd) &&
        this.fds.get(req.fd).file.pathOnly
      )
        throw new KernelError('EBADF');
      if (isFdSyscall(req)) return await this.fdSyscall(req, cancelled);
      if (isTtySyscall(req)) return await this.ttySyscall(req, cancelled);
      if (isJobSyscall(req)) return this.jobSyscall(req);
      if (isSocketSyscall(req)) return await this.socketSyscall(req, cancelled);
      if (isSemSyscall(req)) return await this.semSyscall(req, cancelled);
      if (isEpollSyscall(req)) {
        return await epollSyscall(req, {
          fds: this.fds,
          blocking: () => this.blockingSignal(cancelled),
          owed: () => this.owed,
        });
      }
      if (isHttpSyscall(req)) return await this.httpSyscall(req);
      if (isWatchSyscall(req)) return await this.watches.syscall(req, cancelled);
      if (isHostSyscall(req)) {
        return await hostSyscall(req, {
          pid: this.pid,
          owner: () => this.lockOwner(),
          fileKey: (target, kind, setting) => this.lockKey(target, kind, setting),
          flockOf: (fd) => this.flockOf(fd),
          settle: (fd, granted) => this.settle(fd, granted),
          locks: this.options.locks,
          ops: this.asyncOps,
          blocking: () => this.blockingSignal(cancelled),
          valid: (inner) => isWasmSyscall(inner) && !isHostSyscall(inner),
        });
      }
      if (isPtySyscall(req)) {
        const { ptys, jobs } = this.options;
        const owner = this.options.owners ? this.ttyOwner() : undefined;
        const guard = this.guarded();
        const { outputFilter } = this.options;
        const sizesRead = this.sizesRead;
        const ctx = {
          pid: this.pid,
          euid: this.cred.euid,
          fds: this.fds,
          ptys,
          jobs,
          acquireTerminal: (tty: KernelTty) => this.acquireTerminal(tty),
          guard,
          owner,
          outputFilter,
          sizesRead,
        };
        return ptySyscall(req, ctx);
      }
      return await this.procSyscall(req, cancelled, preparedSpawn);
    } catch (e) {
      if (e instanceof KernelError || e instanceof SpawnError) {
        return { ok: false, errno: e.code, message: e.detail ?? e.code };
      }
      const code = (e as { code?: unknown } | null)?.code;
      if (typeof code === 'string' && /^E[A-Z]+$/.test(code)) {
        return because({ ok: false, errno: code, message: code }, e);
      }
      throw e;
    }
  }

  private readonly lockOwners = new Set<number>();

  private readonly lockChecked = new Set<string>();

  private lockOwner(): number {
    const owner = this.options.jobs?.shown(this.pid) ?? this.pid;
    this.lockOwners.add(owner);
    return owner;
  }

  private readonly pathKeys = new Map<string, string>();
  private readonly lockHandles = new WeakMap<OpenFile, number>();

  private heldLockKey(handle: number, want: number): Promise<string> {
    return this.unmissed(
      async () => this.heldTarget(handle, want),
      (path) => this.heldStat({ path }),
      (st, path) => {
        const bound = this.handleIdentity?.(handle);
        if (
          st.ino === undefined ||
          (bound && st.ino !== bound.ino) ||
          this.heldTarget(handle, want) !== path
        )
          throw new KernelError('ESTALE');
        return identityKey(st, path);
      }
    );
  }

  private async lockPath(target: LockTarget, want: number): Promise<string> {
    if (target.fd !== undefined) {
      const st = await this.fds.get(target.fd).file.stat?.();
      if (!st) throw new KernelError('EBADF');
      return st.path;
    }
    if (target.path === undefined) throw new KernelError('EINVAL');
    if (!target.path.startsWith('/')) throw new KernelError('EINVAL');
    const path = target.path;
    const g = this.guarded();
    const checked = `${want}:${path}`;
    if (g && want !== 0 && !this.lockChecked.has(checked)) {
      await openable(g, 'lock', path, want, false);
      this.lockChecked.add(checked);
    }
    return path;
  }

  private async lockKey(
    target: LockTarget,
    kind: LockKind | 'unlock' | 'close',
    setting = false
  ): Promise<string> {
    const file = target.fd === undefined ? undefined : this.fds.get(target.fd);
    const holds = kind === 'write' ? HOLD_WRITE : kind === 'read' ? HOLD_READ : 0;
    const wantHandle = setting ? holds : 0;
    if (file) {
      const held = await this.openLockKey(file, wantHandle);
      if (held !== undefined) return held;
    } else if (target.handle !== undefined) return this.heldLockKey(target.handle, wantHandle);
    const known = file ? undefined : this.pathKeys.get(target.path ?? '');
    if (kind === 'close' && !file && target.path !== undefined) this.pathKeys.delete(target.path);
    const want = kind === 'read' ? R_OK : kind === 'write' ? W_OK : 0;
    if (!file && this.claims) return known ?? this.pathLockKey(target, want, this.claims);
    const path = await this.lockPath(target, want);
    return known ?? this.lockKeyAt(path, kind, file);
  }

  private async lockKeyAt(
    path: string,
    kind: LockKind | 'unlock' | 'close',
    file: OpenFile | undefined
  ): Promise<string> {
    const st = await this.openedFs(file !== undefined)
      .stat?.(path)
      .catch((err: unknown) => {
        if (!file) throw err;
        return undefined;
      });
    if (!st && !file) throw new KernelError('ENOENT');
    const key = st ? identityKey(st, path) : `open:${nextOpenKey++}`;
    if (kind === 'close') return key;
    if (file) fileKeys.set(file, key);
    else if (this.pathKeys.size < 4096) this.pathKeys.set(path, key);
    return key;
  }

  private async pathLockKey(target: LockTarget, want: number, claims: Claims): Promise<string> {
    const { path } = target;
    if (path === undefined || !path.startsWith('/')) throw new KernelError('EINVAL');
    const g = this.guarded() as Guard;
    const check = async () => ({
      files: [this.inFolders((await openable(g, 'lock', path, want, false)).path)],
    });
    const look = ({ files: [at] }: { files: string[] }) => this.heldStat({ path: at });
    return looking(claims, [path], check, look, (st, { files: [at] }) => {
      const key = identityKey(st, at as string);
      if (this.pathKeys.size < 4096) this.pathKeys.set(path, key);
      return key;
    });
  }

  private async openLockKey(file: OpenFile, want: number): Promise<string | undefined> {
    const access = file.file;
    if ((want === HOLD_READ && !access.read) || (want === HOLD_WRITE && !access.write))
      throw new KernelError('EBADF');
    if (!access.stat) return objectKey(access);
    const known = fileKeys.get(file);
    if (known !== undefined) return known;
    const handle = this.lockHandles.get(file);
    if (handle === undefined || !this.holdsHandle?.(handle)) return undefined;
    const key = await this.heldLockKey(handle, want);
    fileKeys.set(file, key);
    return key;
  }

  private async settle(fd: number, granted: boolean): Promise<void> {
    const file = this.fds.has(fd) ? this.fds.get(fd).file : undefined;
    if (granted) await file?.reread?.();
    else await file?.flush?.();
  }

  private async flockOf(fd: number): Promise<{ key: string; owner: OpenFile }> {
    const open = this.fds.get(fd);
    const { locks } = this.options;
    if (locks && !flockHooked.has(open)) {
      flockHooked.add(open);
      open.onClose(() => locks.flocks.drop(open));
    }
    return { key: await this.objectKeyOf(open), owner: open };
  }

  private async objectKeyOf(open: OpenFile): Promise<string> {
    const { file } = open;
    const meta = file.heldMeta;
    if (meta && 'device' in meta) return `device:${meta.device}`;
    if (meta && 'dir' in meta) {
      const st = await this.openedFs()
        .stat?.(meta.dir)
        .catch(() => undefined);
      return st ? identityKey(st, meta.dir) : objectKey(file);
    }
    const known = fileKeys.get(open);
    if (known !== undefined) return known;
    const vfs = await file.stat?.().catch(() => undefined);
    if (!vfs || vfs.orphan) return objectKey(file);
    const st = await this.openedFs()
      .stat?.(vfs.path)
      .catch(() => undefined);
    if (!st) return objectKey(file);
    const key = identityKey(st, vfs.path);
    fileKeys.set(open, key);
    return key;
  }

  private async dropRecordLocks(fd: number): Promise<void> {
    const { locks } = this.options;
    const owner = this.options.jobs?.shown(this.pid) ?? this.pid;
    if (!locks?.holds(owner) || !this.fds.has(fd)) return;
    const key = await this.lockKey({ fd }, 'close').catch(() => undefined);
    if (key !== undefined) locks.dropFile(key, owner);
  }

  private refuseIfPending(restart: true | undefined): void {
    if (restart && this.options.hasPending?.()) throw new KernelError('EINTR');
  }

  private async procWait(
    req: Extract<WasmSyscall, { op: 'proc-wait' }>,
    cancelled: AbortSignal
  ): Promise<[number, number]> {
    const flags = {
      untraced: req.untraced,
      continued: req.continued,
      inGroup: this.waitGroup(req.pid),
    };
    if (this.owed && !req.nohang) {
      const now = await this.children.wait(req.pid, true, this.interruption(cancelled), flags);
      if (now[0] !== 0) return now;
    }
    const signal = req.nohang ? this.interruption(cancelled) : this.blockingSignal(cancelled);
    const waited = await this.children.wait(req.pid, req.nohang, signal, flags);
    return waited;
  }

  private blockingSignal(cancelled: AbortSignal, owing = true): AbortSignal {
    if (owing && this.owed && !this.threadScopes.has(cancelled)) {
      this.owed = false;
      throw new KernelError('EINTR');
    }
    if (this.signalled(cancelled)) throw new KernelError('EINTR');
    if (owing) this.block(cancelled);
    return this.cancelSignal(cancelled);
  }

  private signalled(cancelled: AbortSignal): boolean {
    if (cancelled.aborted) return true;
    return !this.threadScopes.has(cancelled) && this.options.hasPending?.() === true;
  }

  private block(cancelled: AbortSignal): void {
    if (!this.threadScopes.has(cancelled)) this.waiting.add(cancelled);
    this.blocks.get(cancelled)?.();
  }

  private cancelSignal(cancelled: AbortSignal): AbortSignal {
    return AbortSignal.any([this.interruption(cancelled), cancelled]);
  }

  private interruption(cancelled: AbortSignal): AbortSignal {
    return (this.threadScopes.has(cancelled) ? this.halt : this.interrupt).signal;
  }

  private async read(
    req: Extract<WasmSyscall, { op: 'fd-read' }>,
    cancelled: AbortSignal
  ): Promise<Uint8Array> {
    const file = this.fds.get(req.fd, req.fileId).file;
    const read = req.peek ? file.peek : file.read;
    if (!read) throw new KernelError(req.peek && file.read ? 'EOPNOTSUPP' : 'EBADF');
    if (file.tty && !file.device) this.checkForeground(file.tty);
    if (file.clipboard) return this.readClipboard(file.clipboard, req, cancelled);
    if (file.embedder) return this.readEmbedder(file, req, cancelled);

    if (file instanceof EventFd && req.max < EventFd.SIZE) throw new KernelError('EINVAL');
    if (req.max <= 0) {
      if (file instanceof KernelSocket) file.requireData();
      return new Uint8Array(0);
    }
    if (file instanceof KernelSocket && file.unconnected) throw new KernelError('ENOTCONN');
    const ready = pollFile(file).readable;
    if (!ready && req.nonblock) throw new KernelError('EAGAIN');
    const signal = ready ? this.interruption(cancelled) : this.blockingSignal(cancelled);
    return read.call(file, Math.max(0, Math.min(req.max, MAX_READ)), signal);
  }

  private async readClipboard(
    channel: ClipboardChannel,
    req: Extract<WasmSyscall, { op: 'fd-read' }>,
    cancelled: AbortSignal
  ): Promise<Uint8Array> {
    if (channel.access === 'write') throw new KernelError('EBADF');
    if (req.max <= 0) return new Uint8Array(0);
    if (channel.unread) channel.stamp = await this.clipboardStamp();
    const signal = channel.settled ? this.interruption(cancelled) : this.blockingSignal(cancelled);
    try {
      return await channel.read(Math.min(req.max, MAX_READ), signal);
    } catch (err) {
      await this.clipboardComplaint(err);
      throw err;
    }
  }

  private async readEmbedder(
    file: KernelFile,
    req: Extract<WasmSyscall, { op: 'fd-read' }>,
    cancelled: AbortSignal
  ): Promise<Uint8Array> {
    const channel = file.embedder as NonNullable<KernelFile['embedder']>;
    if (req.max <= 0) return new Uint8Array(0);
    channel.caller = await this.embedderCaller();
    try {
      return await channel.read(Math.min(req.max, MAX_READ), this.blockingSignal(cancelled));
    } catch (err) {
      await this.deviceComplaint(EMBEDDER_PATH, err);
      throw err;
    }
  }

  private async writeEmbedder(
    file: KernelFile,
    body: Uint8Array,
    nonblock: boolean,
    cancelled: AbortSignal
  ): Promise<number> {
    const channel = file.embedder as NonNullable<KernelFile['embedder']>;
    channel.caller = await this.embedderCaller();
    const write = file.write as NonNullable<KernelFile['write']>;
    if (!pollFile(file).writable && nonblock) throw new KernelError('EAGAIN');
    try {
      return await write.call(file, body, this.blockingSignal(cancelled));
    } catch (err) {
      await this.deviceComplaint(EMBEDDER_PATH, err);
      throw err;
    }
  }

  untilDead<T>(saving: Promise<T>): Promise<T | undefined> {
    return whileAlive(this.ended.signal, saving);
  }

  private async replaced(quiet: boolean, closing: Promise<unknown>): Promise<void> {
    await closing.catch(async (err: unknown) => {
      if (!quiet) throw err;
      await this.unsaved(err);
    });
  }

  endsOn(sig: number): boolean {
    if (sig === SIG.KILL) return true;
    return defaultAction(sig) === 'terminate' && !this.ignores(sigbit(sig));
  }

  async unsaved(err: unknown): Promise<void> {
    if (!(err instanceof UnsavedError)) return;
    this.options.unsaved?.(err);
    await this.complainLine(`${this.options.clipboardName ?? 'kernel'}: ${err.text}`);
  }

  private async deviceComplaint(path: string, err: unknown): Promise<void> {
    const name = this.options.clipboardName;
    if (name === undefined || !(err instanceof KernelError) || err.detail === undefined) return;
    if (err.code === 'EINTR') return;
    await this.complainLine(`${name}: ${path}: ${clipboardLine(err.detail)}`);
  }

  private async complainLine(line: string): Promise<void> {
    const stderr = this.fds.has(2) ? this.fds.get(2).file : undefined;
    if (!stderr?.write || stderr.clipboard || stderr.embedder || stderr.sealed) return;
    const timeout = new Promise<0>((r) => setTimeout(() => r(0), 1000));
    await Promise.race([
      stderr.write(encodeName(`${line}\n`), AbortSignal.timeout(1000), this.caller).catch(() => 0),
      timeout,
    ]);
  }

  private async embedderCaller(): Promise<EmbedderCaller> {
    const shown = await this.options.identity?.();
    const session = this.options.embedderSession?.() ?? { client: 0, uid: 0 };
    const name = this.options.clipboardName ?? this.options.embedderName ?? 'program';
    return {
      pid: this.pid,
      shownPid: shown?.pid ?? this.pid,
      euid: this.cred.euid,
      egid: this.cred.egid,
      groups: [...this.cred.groups],
      sessionUid: session.uid,
      client: session.client,
      tags: this.options.embedder?.tagsOf(this.pid),
      name,
      progress: (line) => {
        if (!this.fds.has(2)) return false;
        void this.complainLine(line);
        return true;
      },
      closing: () => AbortSignal.any([this.interrupt.signal, this.gone.signal]),
    };
  }

  private async closeFd(fd: number, fileId?: number): Promise<void> {
    if (fileId !== undefined) this.fds.get(fd, fileId);
    this.options.locks?.closed(this.pid, fd);
    await this.dropRecordLocks(fd);
    const closing = this.fds.get(fd, fileId).file;
    const channel = closing.clipboard;
    if (channel) channel.stamp = await this.clipboardStamp();
    if (closing.embedder) closing.embedder.caller = await this.embedderCaller();
    await this.untilDead(Promise.resolve(this.fds.close(fd, fileId))).catch(
      async (err: unknown) => {
        if (channel) await this.clipboardComplaint(err);
        if (closing.embedder) await this.deviceComplaint(EMBEDDER_PATH, err);
        throw err;
      }
    );
  }

  private async openDev(path: string, flags: number, cancelled: AbortSignal): Promise<number> {
    const devices = this.options.devices;
    if (!devices) throw new KernelError('ENOENT');
    const shown = await this.options.identity?.();
    const tags = this.options.embedder?.tagsOf(this.pid);
    const stamp: DeviceStamp = {
      pid: shown?.pid ?? this.pid,
      uid: this.cred.euid,
      gid: this.cred.egid,
      groups: [...this.cred.groups],
      users: devices.users,
      ...(tags?.length ? { tag: tags[0] as string, tags: [...tags] } : {}),
    };
    const guard = this.guarded();
    const file = await devices.open(path, flags, {
      stamp,
      ...(guard ? { guard } : {}),
      signal: this.blockingSignal(cancelled),
    });
    return this.fds.installOpened(this.options.outputFilter?.(file) ?? file, flags);
  }

  private devTimes(path: string, change?: DeviceMetaChange): SyncFsResult {
    if (deviceAt(path) || path === '/dev/ptmx') {
      const devices = this.options.devices;
      if (!devices) throw new KernelError('ENOSYS');
      return { ok: true, kind: 'json', json: devices.builtinTimes(path, change, this.guarded()) };
    }
    const tty = this.terminalByName(path);
    if (change)
      tty.times.update(change, tty.owner ?? { uid: 0, gid: 0, mode: 0o666 }, path, this.guarded());
    return { ok: true, kind: 'json', json: tty.times };
  }

  private devMeta(path: string, change: DeviceMetaChange): SyncFsResult {
    const builtin = deviceAt(path) !== undefined || path === '/dev/ptmx' || path === '/dev/tty';
    if (builtin || TERMINAL_PATH.test(path)) {
      if ('mtimeMs' in change) return this.devTimes(path, change);
      if (builtin) changedPerm({ ...BUILTIN_PERM, path }, change, this.guarded());
      else this.terminalMeta(this.terminalByName(path), path, change);
      return { ok: true, kind: 'void' };
    }
    const devices = this.options.devices;
    if (!devices) throw new KernelError('ENOENT');
    devices.meta(path, change, this.guarded());
    return { ok: true, kind: 'void' };
  }

  private terminalMeta(tty: KernelTty, path: string, change: DeviceMetaChange): void {
    const mode = ptsNumber(path) === undefined ? BUILTIN_PERM.mode : 0o620;
    const now = tty.owner ?? { ...BUILTIN_PERM, mode };
    tty.owner = changedPerm({ ...now, path }, change, this.guarded());
  }

  private async devIoctl(
    req: Extract<FdSyscall, { op: 'fd-dev-ioctl' }>,
    cancelled: AbortSignal
  ): Promise<unknown> {
    const file = this.fds.get(req.fd).file;
    if (!file.device) {
      if (req.request >>> 0 === 0x541b) return pollFile(file).nread ?? 0;
      throw new KernelError('ENOTTY');
    }
    const result = await file.device.ioctl(
      req.request >>> 0,
      req.arg,
      this.blockingSignal(cancelled)
    );
    return result ?? null;
  }

  private async openEmbedder(flags: number): Promise<number> {
    const broker = this.options.embedder;
    if (!broker) throw new KernelError('ENOENT');
    const file = broker.channel(openAccess(flags), await this.embedderCaller());
    return this.fds.installOpened(this.options.outputFilter?.(file) ?? file, flags);
  }

  async complain(line: string): Promise<boolean> {
    const stderr = this.fds.has(2) ? this.fds.get(2).file : undefined;
    if (!stderr?.write || stderr.sealed || stderr.clipboard) return false;
    const bytes = encodeName(`${line}\n`);
    const timeout = new Promise<0>((r) => setTimeout(() => r(0), 1000));
    const sending = stderr.write(bytes, AbortSignal.timeout(1000), this.caller);
    const sent = await Promise.race([sending, timeout]).then(
      (n) => n,
      () => 0
    );
    return sent > 0;
  }

  private async clipboardComplaint(err: unknown): Promise<void> {
    const name = this.options.clipboardName;
    if (name === undefined || !(err instanceof KernelError) || err.detail === undefined) return;
    if (err.code !== 'EACCES' && err.code !== 'EIO') return;
    const stderr = this.fds.has(2) ? this.fds.get(2).file : undefined;
    if (!stderr?.write || stderr.clipboard) return;
    const line = `${name}: /dev/clipboard: ${clipboardLine(err.detail)}\n`;
    const timeout = new Promise<0>((r) => setTimeout(() => r(0), 1000));
    await Promise.race([
      stderr
        .write(new TextEncoder().encode(line), AbortSignal.timeout(1000), this.caller)
        .catch(() => 0),
      timeout,
    ]);
  }

  private async write(
    fd: number,
    body: Uint8Array,
    nonblock = false,
    cancelled: AbortSignal,
    fileId?: number
  ): Promise<number> {
    const file = this.fds.get(fd, fileId).file;
    if (fileId !== undefined && !body.length) return 0;
    if (file.sealed) {
      const caller = await this.sealedCaller();
      return file.sealed.send(body, caller, this.gone.signal, () => this.sealedRequester());
    }
    if (!file.write) throw new KernelError('EBADF');
    if (file.embedder) return this.writeEmbedder(file, body, nonblock, cancelled);
    if (!pollFile(file).writable) {
      if (nonblock) throw new KernelError('EAGAIN');
      return file.write(body, this.blockingSignal(cancelled), this.caller);
    }

    if (nonblock) return file.write(body, AbortSignal.abort(), this.caller);

    return file.write(
      body,
      this.signalled(cancelled) ? AbortSignal.abort() : this.cancelSignal(cancelled),
      this.caller
    );
  }

  private async openAlias(
    req: Extract<FdSyscall, { op: 'fd-open-vfs' }>,
    guard: Guard | undefined
  ): Promise<number | undefined> {
    const follow = !req.exclusive && !req.nofollow;
    if (guard) await searchable(guard, 'open', req.path, follow);
    const alias = await procAlias(this.options.fs, req.path, follow);
    if (typeof alias === 'object')
      throw Object.assign(new Error(alias.refused), { code: alias.refused });
    if (alias === undefined) return;
    return this.openProc(req, alias);
  }

  private async openVfs(asked: Extract<FdSyscall, { op: 'fd-open-vfs' }>, cancelled: AbortSignal) {
    let opened: number | (() => Promise<OpenFile>);
    if (asked.spawnOperand === undefined) opened = await this.openNamed(asked, cancelled);
    else {
      const { spawnOperand, ...rest } = asked;
      if (!this.setupCwd) throw new KernelError('EINVAL');
      opened = await this.spawnOpen(this.setupCwd.lookup('open', spawnOperand), rest, cancelled);
    }
    return typeof opened === 'number' ? opened : this.fds.lowest(await opened());
  }

  private async openNamed(
    asked: Extract<FdSyscall, { op: 'fd-open-vfs' }>,
    cancelled: AbortSignal,
    claimed = false
  ) {
    for (let i = 0; i < DIRECTORY_RETRIES; i++) {
      const opened = await this.openChecked(asked, cancelled, claimed);
      if (opened !== undefined) return opened;
    }
    throw new KernelError('EAGAIN');
  }

  private async openChecked(
    asked: Extract<FdSyscall, { op: 'fd-open-vfs' }>,
    cancelled: AbortSignal,
    claimed: boolean
  ) {
    const req = pathOpen(asked);
    if (req.handle !== undefined)
      req.path = this.heldTarget(req.handle, openWants(req.flags, req.truncate));
    if (req.orphan) return this.fds.lowest(this.openVfsFile(req));
    if (kernelTree(req.path)) return this.openProc(req, req.path);
    const device = deviceAt(req.path);
    if (device) return this.openDevice(req, device);
    const guard = operationGuard(req.handle === undefined ? this.guarded() : undefined);
    const alias =
      guard && this.claims
        ? await steady(this.claims, [req.path], () => this.openAlias(req, guard))
        : await this.openAlias(req, guard);
    if (alias !== undefined) return alias;
    if (guard && this.claims) return this.openClaimed(req, guard, this.claims, cancelled, claimed);
    return this.openPlain(req, guard, cancelled);
  }

  private async openPlain(
    req: Extract<FdSyscall, { op: 'fd-open-vfs' }>,
    guard: Guard | undefined,
    cancelled: AbortSignal
  ) {
    const there = await this.protectOpen(req);
    const checked = req.exclusive ? await this.mayOpen(req, guard) : undefined;
    if (!req.exclusive) await this.mayOpen(req, guard);
    if (req.fifo && !req.exclusive && !(req.flags & O_PATH)) {
      const opened = await this.bindNamedFifo(req, cancelled);
      if (opened !== undefined) return opened;
    }
    const marked = await this.markedPath(req, checked?.path);
    await this.sourceOpen(marked === undefined ? req : { ...req, path: marked });
    const fs = this.openedFs(true, marked === undefined ? undefined : this.options.noLinks);
    const fd = this.fds.lowest(heldFile());
    try {
      const nodes = this.nodes;
      const gen = this.replacements?.generation() ?? 0;
      const path = checked?.path ?? (await this.openPath(req, marked));
      await this.replacements?.settled(path);
      if (inProc(path)) {
        this.fds.installAt(fd, await this.procFile(req, path));
        return fd;
      }
      await this.refuseWrites(req, path);
      const open = { ...req, path };
      if (req.exclusive) await this.openExclusive(open, fd, fs, checked?.createIn);
      else if (req.create) {
        if (!(await nodes.onEntry(path, () => this.openOrCreate(open, fd, fs, there)))) {
          await Promise.resolve(this.fds.close(fd));
          return undefined;
        }
      } else {
        await this.openExisting(req, marked, fd, open, fs, { at: path, gen });
        if (req.truncate) await this.fds.get(fd).file.stat?.();
      }
      if (req.existing && !(await present(fs, path, true))) {
        throw new KernelError('ENOENT');
      }
    } catch (err) {
      await Promise.resolve(this.fds.close(fd));
      throw err;
    }
    return fd;
  }

  private get claims(): Claims | undefined {
    const { acts, claims, guard } = this.options;
    return acts && guard?.dac.enforcing ? claims : undefined;
  }

  private async openClaimed(
    req: Extract<FdSyscall, { op: 'fd-open-vfs' }>,
    guard: Guard,
    claims: Claims,
    cancelled: AbortSignal,
    claimed: boolean
  ) {
    const check = () => this.openTarget(req, guard);
    const act = (target: OpenTarget) => this.openAt(req, target, cancelled);
    if (!claimed) return acting(claims, [req.path], check, act);
    return check()
      .then(act)
      .catch((err: unknown) => {
        if ((err as { outdated?: unknown }).outdated !== true) throw err;
        return undefined;
      });
  }

  private inFolders(path: string, create = false): string {
    const folders = this.options.confined?.folders;
    if (folders && !folders.has(path))
      throw new KernelError(create && folders.shows(path) ? 'EACCES' : 'ENOENT');
    return path;
  }

  private async openTarget(
    req: Extract<FdSyscall, { op: 'fd-open-vfs' }>,
    guard: Guard
  ): Promise<OpenTarget> {
    await this.protectOpen(req);
    const checked = (await this.mayOpen(req, guard)) as OpenTarget;
    const { path: at, absent } = checked;
    const path = req.exclusive || req.create ? at : await this.keptOr(at);
    if (path === at) this.inFolders(path, req.create);
    if (this.writesAt(req)) refuseFenced(guard, 'open', path);
    await this.sourceOpen({ ...req, path });
    const make = req.exclusive === true || (req.create === true && absent === true);
    return { ...checked, path, ...(make ? { names: [path] } : { files: [path] }) };
  }

  private async openAt(
    req: Extract<FdSyscall, { op: 'fd-open-vfs' }>,
    { path, createIn, absent }: OpenTarget,
    cancelled: AbortSignal
  ) {
    if (req.fifo && !req.exclusive && !(req.flags & O_PATH) && !absent) {
      const opened = await this.bindFifoAt(path, req, cancelled);
      if (opened !== undefined) return opened;
    }
    const { nodes } = this;
    const fs = this.openedFs(true, this.options.noLinks);
    const fd = this.fds.lowest(heldFile());
    try {
      await this.replacements?.settled(path);
      if (inProc(path)) {
        this.fds.installAt(fd, await this.procFile(req, path));
        return fd;
      }
      await this.refuseWrites(req, path);
      const open = { ...req, path };
      if (req.exclusive) await this.openExclusive(open, fd, fs, createIn);
      else if (req.create) {
        const there = !absent;
        if (!(await nodes.onEntry(path, () => this.openOrCreate(open, fd, fs, there, true))))
          throw outdated(path);
      } else {
        if (unfollowed(req)) await notLink(fs, path);
        if (req.directory && !(await this.heldStat({ path }, fs as KernelFs)).isDirectory)
          throw new KernelError('ENOTDIR');
        const id = await nodes.identify(path);
        const bound = await this.openedRef(req, fs, path);
        const may = await this.opened(req, fs, path);
        this.fds.installAt(fd, this.openVfsFile(open, id, fs, bound, may));
        if (req.truncate) await this.fds.get(fd).file.stat?.(true);
      }
      if (req.existing && !(await present(fs, path, true))) throw new KernelError('ENOENT');
    } catch (err) {
      void Promise.resolve(this.fds.close(fd)).catch(() => undefined);
      throw err;
    }
    return fd;
  }

  private async openExclusive(
    req: Extract<FdSyscall, { op: 'fd-open-vfs' }>,
    fd: number,
    fs: KernelFs | VfsFileFs,
    into: CheckedParent | undefined
  ): Promise<void> {
    const { path } = req;
    const plain = this.plainMode(req.mode);
    const { plainCreate: _, ...owner } = this.creatorOf(req.mode);
    await this.nodes.createExclusive(path, owner, into);
    if (plain !== undefined) await fs.chmod?.(path, plain, true);
    const bound = await this.openedRef(req, fs, path);
    const may = await this.opened(req, fs, path, true);
    const open = { ...req, truncate: false };
    this.fds.installAt(fd, this.openVfsFile(open, undefined, fs, bound, may));
  }

  private async openOrCreate(
    req: Extract<FdSyscall, { op: 'fd-open-vfs' }>,
    fd: number,
    fs: KernelFs | VfsFileFs,
    checked: boolean | undefined,
    claimed = false
  ): Promise<boolean> {
    const { nodes } = this;
    const { path } = req;
    const there = await present(fs, path, true);
    if (checked !== undefined && there !== checked) return false;
    const owner = { ...this.creatorOf(req.mode), [reach]: reachNew(this.guarded()) };
    const make = () => (claimed ? nodes.createNew(path, owner) : this.createNew(path, owner));
    if (!there && !(await make())) return false;
    const bound = await this.openedRef(req, fs, path);
    const open = { ...req, created: !there || req.created === true };
    const may = await this.opened(req, fs, path, open.created);
    const id = await nodes.identify(path);
    this.fds.installAt(fd, this.openVfsFile(open, id, fs, bound, may));
    try {
      await this.fds.get(fd).file.stat?.(claimed);
    } catch (err) {
      if (await present(fs, path, true).catch(() => true)) throw err;
      return false;
    }
    return true;
  }

  private async createNew(path: string, owner: NewOwner): Promise<boolean> {
    const g = this.options.confined && this.guarded();
    if (!g) return this.nodes.createNew(path, owner);
    try {
      const target = await exclusiveEntryTarget(g, 'open', path);
      return await this.nodes.createNew(target.path, owner, target.createIn);
    } catch (err) {
      if ((err as { code?: unknown }).code !== 'EEXIST') throw err;
      return false;
    }
  }

  private async spawnOpen(
    lookup: SpawnLookup,
    req: Extract<FdSyscall, { op: 'fd-open-vfs' }>,
    cancelled: AbortSignal
  ) {
    const { dir, tail, base } = lookup;
    if (!tail) {
      if (req.directory && req.create) throw new KernelError('EINVAL');
      if (req.exclusive) throw new KernelError('EEXIST');
      if (req.flags & WRITE_ACCESS || req.create || req.truncate) throw new KernelError('EISDIR');
      const st = await dir.stat();
      const guard = this.guarded();
      if (guard && !permits(guard.cred, permOf(st), R_OK | X_OK)) deny(guard, 'open', base);
      const open = heldFile({
        get dir() {
          return dir.meta.dir;
        },
      });
      directories.set(open, dir);
      const held = lookup.file.retain();
      open.onClose(() => {
        void held.release();
      });
      return this.fds.lowest(open);
    }
    const prefix = base === '/' ? '/' : base + '/';
    const below = req.path.startsWith(prefix);
    for (let i = 0; i < DIRECTORY_RETRIES; i++) {
      const root = await dir.current();
      const path = below ? joinName(root, req.path.slice(prefix.length)) : req.path;
      const run = async () => {
        if ((await dir.current()) !== root || (!below && root !== base))
          throw new KernelError('ENOENT');
        this.searchParent(await dir.stat());
        return this.openNamed({ ...req, path, existing: !req.create }, cancelled, true);
      };
      const locked = async () => (root !== dir.meta.dir ? undefined : run());
      if (!this.options.atDirectory) throw new KernelError('ENOTSUP');
      const fd = await this.options.atDirectory(root, path, locked);
      if (fd !== undefined) return fd;
    }
    throw new KernelError('EAGAIN');
  }

  private async bindNamedFifo(
    req: Extract<FdSyscall, { op: 'fd-open-vfs' }>,
    cancelled: AbortSignal
  ) {
    const path =
      (await this.options.confined?.place(req.path, true)) ??
      (await this.nodes.targetKey(req.path));
    return this.bindFifoAt(path, req, cancelled);
  }

  private async bindFifoAt(
    path: string,
    req: Extract<FdSyscall, { op: 'fd-open-vfs' }>,
    cancelled: AbortSignal
  ) {
    let st: FsStat;
    try {
      st = await (this.heldFs() as KernelFs).stat(path);
    } catch (err) {
      if (req.create && (err as KernelError).code === 'ENOENT') return;
      throw err;
    }
    if (!st.isFifo) return;
    if (req.directory) throw new KernelError('ENOTDIR');
    return this.bindFifo(path, st, req.flags, cancelled);
  }

  private bindFifo(
    path: string,
    st: FsStat,
    flags: number,
    cancelled: AbortSignal
  ): () => Promise<OpenFile> {
    const fifos = this.options.fifos;
    if (!fifos) throw new KernelError('ENXIO');
    const access = openAccess(flags);
    const nonblock = (flags & O_NONBLOCK) !== 0;
    const blocks = !nonblock && access !== 'both';
    const signal = blocks ? this.blockingSignal(cancelled) : cancelled;
    return fifos.bind(path, st, access, nonblock, signal);
  }

  private openDevice(
    req: Extract<FdSyscall, { op: 'fd-open-vfs' }>,
    device: NonNullable<ReturnType<typeof deviceAt>>
  ): number {
    if (req.exclusive) throw Object.assign(new Error(req.path), { code: 'EEXIST' });
    if (req.flags & O_PATH)
      return this.fds.lowest(
        pathReference(req.path, { isFile: false, isDirectory: false, size: 0, mode: 0o20666 })
      );
    const access = req.flags & WRITE_ACCESS;
    return this.fds.lowest(
      deviceFile(device, access === 0 ? 'read' : access === 1 ? 'write' : undefined)
    );
  }

  private async identified(
    stat: (claimed?: boolean) => Promise<{ path: string; size: number; orphan?: true }>,
    known?: () => number | undefined
  ): Promise<{ path: string; size: number; orphan?: true; ino?: number }> {
    const first = await stat();
    if (first.orphan) return first;
    const ino = known?.();
    if (ino !== undefined) return { ...first, ino };
    const fs = this.openedFs();
    const look = async () => {
      const now = await stat(true);
      if (now.path !== first.path || now.orphan) return now;
      const st = await fs.stat?.(now.path).catch(() => undefined);
      return st?.ino === undefined ? now : { ...now, ino: st.ino };
    };
    const run = () => (fs.exclusive ? fs.exclusive(first.path, look) : look());
    return this.claims ? this.claims.claimed([], [first.path], run) : run();
  }

  private async refuseWrites(
    req: Extract<FdSyscall, { op: 'fd-open-vfs' }>,
    path: string
  ): Promise<void> {
    if (this.writesAt(req) && this.options.readonlyAt?.(path)) throw new KernelError('EROFS');
    if (writesData(req)) await this.options.fs.mayWrite?.(path);
  }

  private async protectOpen(
    req: Extract<FdSyscall, { op: 'fd-open-vfs' }>
  ): Promise<boolean | undefined> {
    const { fs } = this.options;
    if (req.flags & O_PATH) return undefined;
    if (req.exclusive && (await present(fs, req.path, false))) throw new KernelError('EEXIST');
    if (unfollowed(req)) await notLink(fs, req.path);
    if (this.writesAt(req)) await fs.mayChange?.(req.path, !req.exclusive && !req.nofollow);
    return refuseReadonly(fs, req.path, req.flags, req);
  }

  private writesAt(req: Extract<FdSyscall, { op: 'fd-open-vfs' }>): boolean {
    return (
      (req.flags & WRITE_ACCESS) !== 0 ||
      req.truncate === true ||
      req.create === true ||
      req.exclusive === true
    );
  }

  private async sourceOpen(req: Extract<FdSyscall, { op: 'fd-open-vfs' }>): Promise<void> {
    const { source } = this.options;
    const inherited =
      req.orphan || req.contents !== undefined || req.handle !== undefined || req.flags & O_PATH;
    if (!source || inherited || req.pin !== undefined || req.exclusive) return;
    await source.open(req.path);
  }

  private async markedPath(
    req: Extract<FdSyscall, { op: 'fd-open-vfs' }>,
    checked?: string
  ): Promise<string | undefined> {
    const { guard, noLinks } = this.options;
    const inherited = req.orphan || req.contents !== undefined || req.handle !== undefined;
    if (guard?.links === undefined || !noLinks || inherited || req.pin !== undefined)
      return undefined;
    const follow = !req.exclusive && req.nofollow !== true;
    return checked ?? (await walk(guard.fs, this.cred, req.path, follow, guard.links)).path;
  }

  private async openExisting(
    req: Extract<FdSyscall, { op: 'fd-open-vfs' }>,
    marked: string | undefined,
    fd: number,
    open: Extract<FdSyscall, { op: 'fd-open-vfs' }>,
    fs: KernelFs | VfsFileFs,
    first: { at: string; gen: number }
  ): Promise<void> {
    const nodes = this.nodes;
    const own = unfollowed(req);
    await this.unmissed(
      this.openPath.bind(this, req, marked),
      async (at) => {
        if (own) await notLink(this.options.fs, at);
        if (req.directory && !(await this.heldStat({ path: at })).isDirectory)
          throw new KernelError('ENOTDIR');
        await this.stillOpen(at, req.handle);
        return [await nodes.identify(at), await this.openedRef(req, fs, at)] as const;
      },
      ([id, bound], at) =>
        this.fds.installAt(fd, this.openVfsFile({ ...open, path: at }, id, fs, bound)),
      first
    );
  }

  private async openedRef(
    req: Extract<FdSyscall, { op: 'fd-open-vfs' }>,
    fs: KernelFs | VfsFileFs,
    path: string
  ): Promise<object | undefined> {
    if (req.handle !== undefined || !fs.bindsFiles) return undefined;
    const look = unfollowed(req) ? fs.lstat : fs.stat;
    const st = (await look?.call(fs, path).catch(() => undefined)) as FsStat | undefined;
    if (st?.isFifo && !(req.flags & O_PATH)) throw new KernelError('ENXIO');
    return st && !st.isDirectory ? st[fileRef] : undefined;
  }

  private sameFile(st: Pick<FsStat, 'ino' | 'dev' | 'keyed'>): Reach | undefined {
    const told = st.dev === undefined ? this.claims?.shared() : st.keyed;
    const known = told && reachLook(this.guarded());
    return known ? reachSame(st.ino) : undefined;
  }

  private sameAs(handle: number | undefined): Reach | undefined {
    const known = handle === undefined ? undefined : this.handleIdentity?.(handle);
    return known && !known.mounted && reachLook(this.guarded()) ? reachSame(known.ino) : undefined;
  }

  private async opened(
    req: Extract<FdSyscall, { op: 'fd-open-vfs' }>,
    fs: KernelFs | VfsFileFs,
    path: string,
    made = req.created === true
  ): Promise<Reach | undefined> {
    const g = req.handle === undefined ? this.guarded() : undefined;
    const look = reachLook(g);
    if (!g || !look || !this.claims?.shared(path)) return undefined;
    const st = (await fs.stat?.(path, { [reach]: look })) as FsStat | undefined;
    if (!st?.isFile || (st.dev !== undefined && !st.keyed)) return undefined;
    const want = accessBits(openWants(req.flags, req.truncate));
    const own = st.dev === undefined ? st.uid === g.cred.euid : st.justMade === true;
    if (made ? !own : !permits(g.cred, permOf(st), want, false)) throw outdated(path);
    return reachSame(st.ino);
  }

  private async openPath(
    req: Extract<FdSyscall, { op: 'fd-open-vfs' }>,
    marked: string | undefined
  ): Promise<string> {
    const nodes = this.nodes;
    if (req.orphan) return req.path;
    const { confined } = this.options;
    if (confined && req.handle === undefined)
      return this.confinedPath(confined, req, marked ?? req.path);
    if (req.exclusive) return nodes.entryKey(marked ?? req.path);
    if (marked !== undefined) return marked;
    if (req.create) return nodes.targetKey(req.path);
    if (unfollowed(req)) return nodes.entryKey(req.path);
    return this.keptOr(await nodes.targetKey(req.path), req.handle);
  }

  private async confinedPath(
    confined: Confined,
    req: Extract<FdSyscall, { op: 'fd-open-vfs' }>,
    path: string
  ): Promise<string> {
    const follow = !req.exclusive && req.nofollow !== true;
    const reads = openAccess(req.flags) !== 'write' && !(req.flags & O_PATH);
    const at = await (reads ? confined.content(path, follow) : confined.place(path, follow));
    return follow && !req.create ? this.keptOr(at) : at;
  }

  private async mayOpen(
    req: Extract<FdSyscall, { op: 'fd-open-vfs' }>,
    g = this.guarded()
  ): Promise<OpenTarget | undefined> {
    const { guard } = this.options;
    if (!g || req.orphan || req.handle !== undefined) return;
    if (req.exclusive) return exclusiveEntryTarget(g, 'open', req.path);
    const made = req.created ? guard?.created?.take(req.path) : undefined;
    if (made !== undefined) return { path: made };
    const want = accessBits(openWants(req.flags, req.truncate));
    return openable(g, 'open', req.path, want, req.create === true, !unfollowed(req));
  }

  private heldTarget(handle: number, want: number): string {
    const access = this.handleAccess?.(handle);
    const path = this.keptHandle?.(handle);
    if (path === undefined || access === undefined || (access & want) !== want)
      throw new KernelError('EBADF');
    return path;
  }

  private openTty(name: string | undefined, flags = 2): number {
    const tty =
      name === undefined ? this.controllingTerminal() : this.options.jobs?.terminalNamed(name);
    if (!tty) throw new KernelError('ENXIO');
    if (name !== undefined) ttyOpenable(this.guarded(), tty, openAccess(flags));
    const file = tty.file();
    return this.fds.installOpened(this.options.outputFilter?.(file) ?? file, flags);
  }

  private openSealed(flags: number): number {
    const broker = this.options.sealed;
    if (!broker) throw new KernelError('ENOENT');
    return this.fds.installOpened(broker.open(openAccess(flags)), flags);
  }

  private async openClipboard(flags: number): Promise<number> {
    const broker = this.options.clipboard;
    if (!broker) throw new KernelError('ENOENT');
    const file = broker.open(openAccess(flags), await this.clipboardStamp());
    return this.fds.installOpened(this.options.outputFilter?.(file) ?? file, flags);
  }

  private async clipboardStamp(): Promise<ClipboardStamp> {
    const shown = await this.options.identity?.();
    const broker = this.options.clipboard as ClipboardBroker;
    return {
      pid: shown?.pid ?? this.pid,
      uid: this.cred.euid,
      gid: this.cred.egid,
      users: broker.users,
      ...tagFields(broker.tagOf(this.pid)),
    };
  }

  private async stampClipboards(): Promise<void> {
    if (!this.options.clipboard) return;
    const open = this.fds.numbers().filter((fd) => this.fds.get(fd).file.clipboard);
    if (open.length === 0) return;
    const stamp = await this.clipboardStamp().catch(() => undefined);
    if (!stamp) return;
    for (const fd of open) {
      const channel = this.fds.get(fd).file.clipboard;
      if (channel) channel.stamp = stamp;
    }
  }

  connectorStamp(): Promise<SealedCaller> {
    return this.sealedCaller();
  }

  private readonly caller: CallerOf = async () => {
    const caller = await this.sealedCaller();
    if (this.dying) throw new KernelError('ESRCH');
    return caller;
  };

  private async sealedCaller(): Promise<SealedCaller> {
    const shown = await this.options.identity?.();
    const broker = this.options.sealed as SealedBroker;
    const ids = { pid: shown?.pid ?? this.pid, ppid: shown?.ppid ?? 0 };
    return broker.stamp(ids, this.cred, broker.tagOf(this.pid));
  }

  private async sealedRequester(): Promise<SealedRequester | undefined> {
    const facts = await (this.options.sealed as SealedBroker).factsOf(this.pid);
    return facts && { ...facts, stdin: this.stdinKind() };
  }

  private guarded(): Guard | undefined {
    const { guard } = this.options;
    return (
      guard && { fs: guard.fs, dac: guard.dac, cred: this.cred, pid: this.pid, links: guard.links }
    );
  }

  private ttyOwner(): Perm {
    return { uid: this.cred.euid, gid: this.cred.egid, mode: TTY_MODE };
  }

  private terminalByName(name: string): KernelTty {
    const n = ptsNumber(name);
    const tty =
      n === undefined
        ? (this.options.jobs?.terminalNamed(name) ?? this.options.devices?.openTty(name))
        : this.options.ptys?.get(n).slave;
    if (!tty) throw new KernelError('ENOENT');
    return tty;
  }

  private plainMode(mode: number | undefined): number | undefined {
    if (this.options.owners || mode === undefined) return undefined;
    const wanted = mode & 0o7777 & ~this.umask;
    return wanted === PLAIN_FILE_MODE ? undefined : wanted;
  }

  private newOwner(mode = 0o666): NewOwner | undefined {
    if (!this.options.owners) return undefined;
    return { uid: this.cred.euid, gid: this.cred.egid, mode: mode & 0o7777 & ~this.umask };
  }

  private creatorOf(mode: number | undefined): NewOwner {
    const wanted = mode === undefined ? {} : { mode: mode & 0o7777 & ~this.umask };
    return {
      uid: 0,
      gid: 0,
      ...wanted,
      ...this.newOwner(mode),
      plainCreate: true,
      ...(this.straight && { nofollow: true as const }),
    };
  }

  private get straight(): boolean {
    const g = this.guarded();
    if (this.options.confined !== undefined) return true;
    return g?.dac.enforcing === true && g.cred.euid !== 0;
  }

  private async openProc(
    req: Extract<FdSyscall, { op: 'fd-open-vfs' }>,
    path: string
  ): Promise<number> {
    return this.fds.lowest(await this.procFile(req, path));
  }

  private async procFile(
    req: Extract<FdSyscall, { op: 'fd-open-vfs' }>,
    path: string
  ): Promise<OpenFile> {
    if (req.flags & WRITE_ACCESS || req.create || req.truncate || req.exclusive) {
      throw new KernelError('EROFS');
    }
    const snapshot = (tree: SysTree | ProcTree) => {
      if (req.flags & O_PATH) return pathReference(path, tree.stat(path, !req.nofollow));
      const data = tree.read(path);
      const st = { ...tree.stat(path), size: data.length };
      return memoryFile(data, path, req.position, false, new InodeTimes(st.mtimeMs), st);
    };
    if (inSys(path)) {
      const sys = SysTree.of(this.options.devices, this.options.boot, this.options.dmi);
      if (req.flags & O_PATH) return snapshot(sys);
      const st = sys.stat(path, !req.nofollow);
      if (st.isSymbolicLink) throw new KernelError('ELOOP');
      return memoryFile(sys.read(path), path, req.position, false, new InodeTimes(st.mtimeMs), st);
    }
    const binfmts = inBinfmtMisc(path) ? await this.binfmtList() : [];
    const mounts = normalizePath(path) === '/proc/mounts' ? await this.mountList() : [];
    const tree = new ProcTree(
      {
        procList: () => this.options.processes?.(this.cred) ?? { boot: 0, processes: [] },
        mountList: () => mounts,
        binfmtList: () => binfmts,
      },
      this.setupProcPid ?? (await this.options.identity?.())?.pid ?? this.pid
    );
    return snapshot(tree);
  }

  private openVfsFile(
    req: Extract<FdSyscall, { op: 'fd-open-vfs' }>,
    id?: string,
    fs = this.openedFs(),
    bound?: object,
    may?: Reach
  ): OpenFile {
    const file = vfsFile(
      fs,
      {
        path: req.path,
        flags: req.flags,
        position: req.position,
        ...(req.contents !== undefined ? { contents: req.contents } : {}),
        ...(req.orphan ? { orphan: req.orphan } : {}),
        ...(req.truncate ? { truncate: true } : {}),
        ...(req.created ? { created: true } : {}),
        ...(req.pin ? { pin: req.pin } : {}),
        ...(req.begun !== undefined ? { begun: req.begun } : {}),
        ...(id !== undefined && !req.orphan ? { id } : {}),
        ...(!req.orphan && this.mountedIdentity(req.handle)),
        ...(!req.orphan && (bound === undefined ? this.boundOf(req.handle) : { bound })),
        ...this.staleOf(req.handle),
        may: may ?? this.sameAs(req.handle),
        ...(this.straight && { nofollow: true as const }),
      },
      this.nodes
    );
    if (req.handle !== undefined) this.lockHandles.set(file, req.handle);
    return file;
  }

  private async reopenFd(
    req: Extract<FdSyscall, { op: 'fd-reopen' }>,
    cancelled: AbortSignal
  ): Promise<number | null> {
    const file = this.fds.get(req.fd).file;
    if (!(req.flags & O_PATH)) {
      const opened = await this.fds.reopen(
        req.fd,
        req.flags,
        (source) => this.reopenFile(source, req.flags, cancelled, req.fresh),
        req.ifAvailable || file.pathOnly
      );
      if (opened === null && !req.ifAvailable) throw new KernelError('EBADF');
      return opened;
    }
    if (req.flags & 0o200000 && !file.stat) throw new KernelError('ENOTDIR');
    if (file.metadataRef) return this.fds.lowest(file.metadataRef());
    if (file.stat)
      return this.fds.lowest(
        new OpenFile({ pathOnly: true, stat: file.stat.bind(file), close: () => {} })
      );
    const info = this.fdInfo(req.fd);
    const path = file.fifo ?? info.name ?? `/proc/self/fd/${req.fd}`;
    const mode =
      info.kind === 'socket' ? 0o140777 : info.kind === 'stream' && !file.pty ? 0o010600 : 0o020666;
    const stat = info.fifoStat ?? {
      isFile: false,
      isDirectory: false,
      size: 0,
      ino: objectId(file),
      mode,
    };
    return this.fds.lowest(pathReference(path, stat));
  }

  private async truncateHeld(
    req: Extract<FdSyscall, { op: 'fd-truncate' }>,
    cancelled: AbortSignal
  ): Promise<void> {
    const source = this.fds.get(req.fd).retain();
    try {
      const opened = source.file.stat
        ? await this.reopenFile(source, WRITE_ONLY, cancelled, 'anywhere')
        : undefined;
      if (!opened) throw new KernelError('EINVAL');
      try {
        if (!opened.file.resize) throw new KernelError('EINVAL');
        await opened.file.resize(req.size);
      } finally {
        await opened.release();
      }
    } finally {
      await source.release();
    }
  }

  private async reopenFile(
    source: OpenFile,
    flags: number,
    cancelled: AbortSignal,
    fresh: boolean | 'anywhere' = false
  ): Promise<OpenFile | undefined> {
    const { file } = source;
    if (file instanceof KernelSocket || isDatagram(file)) throw new KernelError('ENXIO');
    const want = reopenAccess(flags);
    const guard = this.guarded();
    const check = (owner: Perm, path: string) => {
      if (guard && !permits(guard.cred, owner, want, false)) deny(guard, 'open', path);
    };
    if (file.fifo && file.fifoId) {
      const path = file.fifo;
      const backing = { path: this.options.fifos?.backing(file.fifoId) };
      const st = await this.heldStat(backing, this.options.confined?.open);
      if (identityKey(st, path) !== file.fifoId) throw new KernelError('ESTALE');
      check(permOf(st), path);
      return this.bindFifo(path, st, flags, cancelled)();
    }
    if (!file.stat && file.clockOwner) check(file.clockOwner, 'pipe');
    if (file.reopen) {
      const named = fresh !== false && (await this.reopensNamed(file, flags, fresh === 'anywhere'));
      const inner: ReopenFile = (held) => this.reopenFile(held, flags, cancelled, fresh);
      return file.reopen(flags, inner, check, named);
    }
    if (!file.tty && !file.pty) return undefined;
    if (file.tty?.owner) check(file.tty.owner, file.tty.name ?? '/dev/tty');
    return source.retain().withAccess(openAccess(flags));
  }

  private async reopensNamed(file: KernelFile, flags: number, anywhere: boolean): Promise<boolean> {
    const held = await file.stat?.();
    if (!held || held.orphan || held.kept) return false;
    if (!anywhere && !heldDirectoryPath(held.path)) return false;
    const { path } = held;
    const truncate = (flags & 0o1000) !== 0;
    const req = { op: 'fd-open-vfs' as const, path, flags, position: 0, truncate };
    const guard = this.guarded();
    await this.protectOpen(req);
    if (guard) await reopenable(guard, path, accessBits(openWants(flags, truncate)));
    await this.sourceOpen(req);
    await this.replacements?.settled(path);
    await this.refuseWrites(req, path);
    return true;
  }

  private nonblocking(fd: number, requested?: boolean): boolean {
    return (
      requested === true ||
      (!this.options.perCallNonblock && ((this.fds.statusFlags(fd) ?? 0) & O_NONBLOCK) !== 0)
    );
  }

  private async pipeFds(): Promise<[number, number]> {
    const pipe = openPipe(undefined, { uid: this.cred.euid, gid: this.cred.egid, mode: 0o600 });
    let read: number;
    try {
      read = this.fds.lowest(pipe.read);
    } catch (e) {
      await Promise.resolve(pipe.write.release());
      throw e;
    }
    try {
      return [read, this.fds.lowest(pipe.write)];
    } catch (e) {
      await Promise.resolve(this.fds.close(read));
      throw e;
    }
  }

  private async fdSyscall(req: FdSyscall, cancelled: AbortSignal): Promise<SyncFsResult> {
    if (isVfsSyscall(req)) return this.vfsSyscall(req);
    switch (req.op) {
      case 'fd-read':
        return {
          ok: true,
          kind: 'bytes',
          bytes: await this.read(
            { ...req, nonblock: this.nonblocking(req.fd, req.nonblock) },
            cancelled
          ),
        };
      case 'fd-write':
        return {
          ok: true,
          kind: 'json',
          json: await this.write(
            req.fd,
            req.body,
            this.nonblocking(req.fd, req.nonblock),
            cancelled,
            req.fileId
          ),
        };
      case 'fd-close':
        await this.replaced(req.quiet === true, this.closeFd(req.fd, req.fileId));
        return { ok: true, kind: 'void' };
      case 'fd-pipe':
        return { ok: true, kind: 'json', json: await this.pipeFds() };
      case 'fd-poll':
        return { ok: true, kind: 'json', json: pollFile(this.fds.get(req.fd).file) };
      case 'fd-open-ref':
        return {
          ok: true,
          kind: 'json',
          json: this.fds.lowest(pathReference(req.path, req.stat)),
        };
      case 'fd-open-vfs': {
        const fd = await this.openVfs(req, cancelled);
        this.fds.setStatusFlags(fd, req.flags);
        return { ok: true, kind: 'json', json: fd };
      }
      case 'fd-info':
        return { ok: true, kind: 'json', json: this.fdInfo(req.fd) };
      case 'fd-list':
        return {
          ok: true,
          kind: 'json',
          json: this.fds.numbers().map((fd) => ({ fd, ...this.fdInfo(fd) })),
        };
      case 'fd-meta': {
        if (!this.fds.get(req.fd).file.held) throw new KernelError('EBADF');
        const cloexec = this.fds.closesOnExec(req.fd);
        this.fds.installAt(req.fd, heldFile(req.meta));
        if (cloexec) this.fds.setCloseOnExec(req.fd);
        return { ok: true, kind: 'void' };
      }
      case 'fd-setfl':
        this.fds.setStatusFlags(req.fd, req.flags);
        return { ok: true, kind: 'void' };
      case 'fd-cloexec':
        if (req.on) this.fds.setCloseOnExec(req.fd);
        else this.fds.clearCloseOnExec(req.fd);
        return { ok: true, kind: 'void' };
      case 'fd-reopen':
        return { ok: true, kind: 'json', json: await this.reopenFd(req, cancelled) };
      case 'fd-truncate':
        await this.truncateHeld(req, cancelled);
        return { ok: true, kind: 'void' };
      case 'fd-dup':
        this.fds.beneath(req.floor ?? -1, 'EINVAL');
        return { ok: true, kind: 'json', json: this.fds.dup(req.fd, req.min ?? this.fds.floor) };
      case 'fd-reserve':
        this.fds.beneath(req.floor ?? -1, 'EINVAL');
        return {
          ok: true,
          kind: 'json',
          json: await this.reserve(req.fd, req.min, req.meta, req.directoryId, req.parent),
        };
      case 'fd-directory-track':
      case 'fd-directory-inspect':
      case 'fd-directory-promote':
      case 'fd-directory-promote-route':
        return { ok: true, kind: 'json', json: await this.directoryTicket(req) };
      case 'fd-directory-state':
        return {
          ok: true,
          kind: 'json',
          json: await this.directoryState(this.fds.get(req.fd), req.full),
        };
      case 'fd-directory-stat':
        return { ok: true, kind: 'json', json: await this.openedDirectoryStat(req.fd) };
      case 'fd-directory-route': {
        const held = directories.get(this.fds.get(req.fd));
        return {
          ok: true,
          kind: 'json',
          json: held ? { root: await held.current(), id: held.id } : null,
        };
      }
      case 'fd-search-dir':
        return { ok: true, kind: 'json', json: await this.searchDir(req.fd, req.hold) };
      case 'fd-hold-dir':
        return { ok: true, kind: 'json', json: await this.holdDirectory(req.path, req.id) };
      case 'fd-detached-group':
        return { ok: true, kind: 'json', json: this.promoteDetached(req) };
      case 'fd-promote':
        await this.promote(req);
        return { ok: true, kind: 'void' };
      case 'fd-renumber':
        if (req.from !== req.to) {
          this.fds.beneath(req.to, 'EBADF');
          await this.unsaved(await this.untilDead(this.fds.dup2Clipboard(req.from, req.to)));
          if (!req.keep) await Promise.resolve(this.fds.close(req.from));
        }
        return { ok: true, kind: 'void' };
      case 'fd-open-tty':
        return { ok: true, kind: 'json', json: this.openTty(req.name, req.flags) };
      case 'fd-tty-names':
        return { ok: true, kind: 'json', json: this.options.jobs?.terminalNames() ?? [] };
      case 'fd-open-sealed':
        return { ok: true, kind: 'json', json: this.openSealed(req.flags) };
      case 'fd-open-clipboard':
        return { ok: true, kind: 'json', json: await this.openClipboard(req.flags) };
      case 'fd-open-embedder':
        return { ok: true, kind: 'json', json: await this.openEmbedder(req.flags) };
      case 'fd-dev-nodes':
        return { ok: true, kind: 'json', json: this.options.devices?.list() ?? [] };
      case 'fd-open-dev':
        return { ok: true, kind: 'json', json: await this.openDev(req.path, req.flags, cancelled) };
      case 'fd-dev-ioctl':
        return { ok: true, kind: 'json', json: await this.devIoctl(req, cancelled) };
      case 'fd-dev-meta': {
        const { op: _, path, ...change } = req;
        return this.devMeta(path, change);
      }
      case 'fd-clipboard-abort': {
        const file = this.fds.get(req.fd);
        file.file.clipboard?.abort();
        return { ok: true, kind: 'void' };
      }
      case 'fd-dev-times':
        return this.devTimes(req.path);
      case 'fd-tty-owner':
        return { ok: true, kind: 'json', json: this.terminalByName(req.name).owner ?? null };
      case 'fd-select':
        return { ok: true, kind: 'json', json: await this.select(req, cancelled) };
      case 'fd-seek': {
        const file = this.fds.get(req.fd).file;
        if (!file.seek) throw new KernelError('ESPIPE');
        return { ok: true, kind: 'json', json: await file.seek(req.offset, req.whence) };
      }
      case 'fd-flush': {
        const file = this.fds.get(req.fd).file;
        await this.untilDead(Promise.resolve((file.sync ?? file.flush)?.call(file)));
        await this.options.durable?.();
        return { ok: true, kind: 'void' };
      }
    }
  }

  private async select(
    { read, write, timeoutMs, fileId }: Extract<FdSyscall, { op: 'fd-select' }>,
    cancelled: AbortSignal
  ) {
    if (this.owed && timeoutMs !== 0) {
      const now = this.interruption(cancelled);
      const ready = await selectFds(this.fds, read, write, 0, now, fileId);
      if (ready.read.length + ready.write.length > 0) return ready;
    }
    const signal = this.blockingSignal(cancelled, timeoutMs !== 0);
    return selectFds(this.fds, read, write, timeoutMs, signal, fileId);
  }

  private async vfsSyscall(req: VfsSyscall): Promise<SyncFsResult> {
    if ('path' in req || 'from' in req) {
      if (await this.shows('path' in req ? [req.path] : [req.from, req.to]))
        await this.pathNoted(req);
      return { ok: true, kind: 'void' };
    }
    const open = this.fds.get(req.fd);
    const file = open.file;
    if (req.op === 'fd-vfs-stat') return this.vfsStat(file, req);
    const result = this.specialFileMetadata(open, req);
    if (result !== undefined) return result;
    if (!file.pread || !file.pwrite || !file.resize || !file.stat) throw new KernelError('ESPIPE');
    switch (req.op) {
      case 'fd-pread':
        return {
          ok: true,
          kind: 'bytes',
          bytes: await file.pread(Math.min(req.max, MAX_PREAD), req.offset),
        };
      case 'fd-pwrite':
        return { ok: true, kind: 'json', json: await file.pwrite(req.body, req.offset) };
      case 'fd-resize':
        resizeRights(file, req.posix);
        await file.resize(req.size, req.grow);
        return { ok: true, kind: 'void' };
      case 'fd-utimes':
        await file.flush?.();
        return this.heldMetadata(file.stat.bind(file), req, file);
      case 'fd-chmod':
      case 'fd-chown':
        return this.heldMetadata(file.stat.bind(file), req, file);
    }
  }

  private async pathNoted(req: Extract<VfsSyscall, { path: string } | { from: string }>) {
    const nodes = this.nodes;
    if (req.op === 'fd-path-flush') {
      await nodes.flush(await nodes.targetKey(req.path).catch(() => req.path));
      if (!req.durable) return;
      await this.untilDead(Promise.resolve(this.options.synced?.(req.path)));
      await this.options.durable?.();
    } else if (req.op === 'fd-path-unlinking')
      await nodes.unlinking(await nodes.entryKey(req.path));
    else if (!nodes.keepsOnDisk) {
      if (req.op === 'fd-path-unlinked') nodes.unlinked(await nodes.entryKey(req.path));
      else nodes.renamed(await nodes.entryKey(req.from), await nodes.entryKey(req.to));
    }
  }

  private async shows(paths: readonly string[]): Promise<boolean> {
    const { confined } = this.options;
    if (!confined) return true;
    const placed = await Promise.allSettled(paths.map((path) => confined.place(path, false)));
    return placed.every(({ status }) => status === 'fulfilled');
  }

  private async vfsStat(
    file: KernelFile,
    req: Extract<VfsSyscall, { op: 'fd-vfs-stat' }>
  ): Promise<SyncFsResult> {
    if (!file.stat) throw new KernelError('ESPIPE');
    if (req.identity)
      return {
        ok: true,
        kind: 'json',
        json: await this.identified(file.stat.bind(file), file.known?.bind(file)),
      };
    const vfs = await file.stat();
    if (!req.full || 'stat' in vfs) return { ok: true, kind: 'json', json: vfs };
    if (vfs.orphan && file.clockOwner)
      return {
        ok: true,
        kind: 'json',
        json: {
          ...vfs,
          stat: {
            ...file.clockOwner,
            isFile: true,
            isDirectory: false,
            size: vfs.size,
            mode: 0o100000 | (file.clockOwner.mode & 0o7777),
            ...detachedLinks(vfs),
          },
        },
      };
    if (!vfs.orphan) await file.flush?.().catch(() => undefined);
    const look = () => this.heldStat(vfs, this.options.confined?.open).catch(() => undefined);
    const st = vfs.orphan ? undefined : await look();
    const links = vfs.kept && st?.nlink === undefined && { nlink: 0 };
    const stat = st && { ...statJson(st), ...links };
    return { ok: true, kind: 'json', json: { ...vfs, ...(stat && { stat }) } };
  }

  keptPath?: (path: string) => string | undefined;

  async holds(path: string): Promise<boolean> {
    for (const fd of this.fds.numbers()) {
      const { file } = this.fds.get(fd);
      if ((await file.stat?.().catch(() => undefined))?.path === path) return true;
    }
    return false;
  }

  keptHandle?: (handle: number) => string | undefined;

  holdsHandle?: (handle: number) => boolean;

  handleAccess?: (handle: number) => number | undefined;
  handleIdentity?: (handle: number) => { ino: number; mounted?: MountedFileExtent } | undefined;
  handleRef?: (handle: number) => object | undefined;

  handleReplaced?: (handle: number) => boolean;

  private staleOf(handle?: number): { stale: true } | undefined {
    return handle !== undefined && this.handleReplaced?.(handle) ? { stale: true } : undefined;
  }

  private boundOf(handle?: number): { bound: object } | undefined {
    const bound = handle === undefined ? undefined : this.handleRef?.(handle);
    return bound === undefined ? undefined : { bound };
  }

  private mountedIdentity(
    handle?: number
  ): { ino: number; dev: number; heldSize: number } | undefined {
    const bound = handle === undefined ? undefined : this.handleIdentity?.(handle);
    return (
      bound?.mounted && { ino: bound.ino, dev: bound.mounted.dev, heldSize: bound.mounted.size }
    );
  }

  replacements?: Replacements;

  private async unmissed<T, R>(
    path: () => Promise<string>,
    look: (at: string) => Promise<T>,
    make: (found: T, at: string) => R,
    first?: { at: string; gen: number }
  ): Promise<R> {
    let given = first;
    for (;;) {
      const r = this.replacements;
      const gen = given?.gen ?? r?.generation() ?? 0;
      const at = given?.at ?? (await path());
      given = undefined;
      await r?.settled(at);
      const found = await look(at);
      if (!r || (!r.missed(at) && !r.changedSince(at, gen) && !r.inFlight?.(at))) {
        return make(found, at);
      }
    }
  }

  private async stillOpen(at: string, handle: number | undefined): Promise<void> {
    if (handle === undefined || this.keptHandle?.(handle) !== undefined) return;
    if (this.holdsHandle?.(handle) !== false) return;
    if (!(await present(this.options.fs, at, true))) throw new KernelError('ENOENT');
  }

  private async keptOr(path: string, handle?: number): Promise<string> {
    if (handle !== undefined) return this.keptHandle?.(handle) ?? path;
    const kept = this.keptPath?.(path);
    return kept !== undefined && !(await present(this.options.fs, path, true)) ? kept : path;
  }

  private promoteDetached(req: DetachedGroup): number[] {
    const used = new Set(this.fds.numbers());
    const reserved = new Set<number>();
    let needed = 0;
    let next = 3;
    const targets = req.descriptions.map(({ flags, position, slots }) => {
      if (!Number.isSafeInteger(position) || position < 0 || (flags & 3) === 3)
        throw new KernelError('EINVAL');
      if (!slots) {
        while (used.has(next)) next++;
        if (next >= this.fds.top()) throw new KernelError('EMFILE');
        needed++;
        return [next++];
      }
      if (!slots.length) throw new KernelError('EINVAL');
      for (const fd of slots) {
        if (!this.fds.get(fd).file.held || reserved.has(fd)) throw new KernelError('EBADF');
        reserved.add(fd);
      }
      return slots;
    });
    this.fds.requireCapacity(needed);
    const describe = detachedDescriptions(
      this.openedFs(),
      req.path,
      req.orphan,
      req.contents,
      detachedShown(req.shown)
    );
    return req.descriptions.map(({ flags, position }, i) => {
      const open = describe(flags, position);
      const slots = targets[i]!;
      for (const [index, fd] of slots.entries()) {
        const cloexec = this.fds.closesOnExec(fd);
        this.fds.installAt(fd, index ? open.retain() : open);
        if (cloexec) this.fds.setCloseOnExec(fd);
      }
      return slots[0]!;
    });
  }

  private async promote(req: Extract<WasmSyscall, { op: 'fd-promote' }>): Promise<void> {
    if (!this.fds.get(req.fd).file.held) throw new KernelError('EBADF');
    if (req.share !== undefined) {
      await this.fds.dup2Clipboard(req.share, req.fd);
      return;
    }
    const flags = req.flags ?? 0;
    const want = openWants(flags);
    if (!req.orphan && (req.dirty || req.contents !== undefined)) {
      if (req.handle === undefined || !(want & HOLD_WRITE)) throw new KernelError('EBADF');
    }
    const asked = req.handle === undefined ? req.path : this.heldTarget(req.handle, want);
    if (asked === undefined) throw new KernelError('EINVAL');
    const permitted = () =>
      this.mayOpen({
        op: 'fd-open-vfs',
        path: asked,
        flags,
        position: 0,
        ...(req.orphan ? { orphan: true } : {}),
        ...(req.handle !== undefined ? { handle: req.handle } : {}),
      });
    const ruled = this.claims !== undefined && !req.orphan && req.handle === undefined;
    if (!ruled) await permitted();
    const install = ([path, id]: readonly [string, string | undefined]) => {
      if (!this.fds.get(req.fd).file.held) throw new KernelError('EBADF');
      const file = vfsFile(
        this.openedFs(),
        {
          path,
          flags,
          position: req.position ?? 0,
          ...(req.contents !== undefined ? { contents: req.contents } : {}),
          ...(req.orphan ? { orphan: req.orphan } : {}),
          ...(req.dirty ? { dirty: true } : {}),
          ...(req.pin ? { pin: req.pin } : {}),
          ...(req.begun !== undefined ? { begun: req.begun } : {}),
          ...(id !== undefined ? { id } : {}),
          ...(!req.orphan && this.mountedIdentity(req.handle)),
          ...(!req.orphan && this.boundOf(req.handle)),
          ...this.staleOf(req.handle),
        },
        this.nodes
      );
      this.fds.installAt(req.fd, file);
    };
    if (req.orphan) return install([asked, undefined]);
    await this.unmissed(
      async () =>
        ruled
          ? this.inFolders(((await permitted()) as OpenTarget).path)
          : this.options.confined && req.handle === undefined
            ? this.options.confined.content(asked, true)
            : this.nodes.targetKey(asked),
      async (target) => {
        const at = await this.keptOr(target, req.handle);
        await this.stillOpen(at, req.handle);
        return [at, await this.nodes.identify(at)] as const;
      },
      install
    );
  }

  private searchParent(stat: FsStat): void {
    const g = this.guarded();
    if (g && !permits(g.cred, permOf(stat), X_OK)) deny(g, 'search', '..');
  }

  private async departedParent(blocking?: () => AbortSignal) {
    const parent = await this.options.cwdParent?.((st) => this.searchParent(st), blocking);
    if (!parent) throw new KernelError('ENOENT');
    return parent;
  }

  async directoryPath(fd: number, id: string, cancelled?: AbortSignal): Promise<string> {
    if (fd === DEPARTED_PARENT) {
      const parent = await this.departedParent(() =>
        this.blockingSignal(cancelled ?? this.gone.signal, false)
      );
      if (parent.id !== id) throw new KernelError('ENOENT');
      return parent.root;
    }
    if (fd === -2) {
      const cwd = this.options.cwdRoute?.();
      if (!cwd || cwd.id !== id) throw new KernelError('ENOENT');
      const st = await this.heldStat({ path: cwd.root });
      if (!st.isDirectory || identityKey(st, cwd.root) !== id) throw new KernelError('ENOENT');
      return cwd.root;
    }
    const held = directories.get(this.fds.get(fd));
    if (!held || held.id !== id) throw new KernelError('EBADF');
    return held.current();
  }

  private async directoryMetadata(dir: OpenDirectory, req: DirectoryChange): Promise<SyncFsResult> {
    for (let attempt = 0; attempt < DIRECTORY_RETRIES; attempt++) {
      const path = dir.meta.dir;
      const apply = async () => {
        const bound = await this.boundChmod(dir, req);
        if (bound === undefined) return undefined;
        if (bound) return { ok: true, kind: 'void' } as const;
        const st = await dir.stat();
        if (dir.meta.detached) {
          dir.changeDetached(req, this.cred, this.guarded(), this.options.owners === true);
          return { ok: true, kind: 'void' } as const;
        }
        if (dir.meta.dir !== path) return undefined;
        const checked = req.op === 'fd-chmod' && (await this.identifiedChmod(dir, path, st, req));
        return checked === undefined ? undefined : checked || this.fdMetadata({ path }, req);
      };
      const result = this.replacements?.metadata
        ? await this.replacements.metadata(path, apply)
        : await apply();
      if (result) return result;
    }
    throw new KernelError('EAGAIN');
  }

  private async identifiedChmod(
    dir: OpenDirectory,
    path: string,
    st: FsStat,
    req: Extract<DirectoryChange, { op: 'fd-chmod' }>
  ): Promise<SyncFsResult | false | undefined> {
    const fs = this.heldFs();
    if (!fs.chmodIdentified) return false;
    const g = this.guarded();
    const mode = g ? heldChmodMode(g, path, st, req.mode) : req.mode;
    try {
      const keyed = dir.keyed(st);
      if (keyed === false) throw new KernelError('ENOENT');
      if (!(await fs.chmodIdentified(path, mode, keyed ? { ...st, keyed } : st))) return false;
    } catch (err) {
      if ((err as { code?: unknown })?.code === 'ENOENT' && dir.meta.dir !== path) return undefined;
      throw err;
    }
    return { ok: true, kind: 'void' };
  }

  private async boundChmod(dir: OpenDirectory, req: DirectoryChange): Promise<boolean | undefined> {
    const fs = this.heldFs();
    if (req.op !== 'fd-chmod' || !dir.ref || !fs.chmodDirectory || dir.meta.detached) return false;
    const g = this.guarded();
    const path = dir.meta.dir;
    try {
      const at = await fs.chmodDirectory(
        dir.ref,
        (st, at) => (g ? heldChmodMode(g, at, st, req.mode) : req.mode),
        { path, ino: dir.ino }
      );
      return at !== undefined;
    } catch (err) {
      const moved = dir.meta.detached || dir.meta.dir !== path;
      if ((err as { code?: unknown })?.code === 'ENOENT' && moved) return undefined;
      throw err;
    }
  }

  private namedDirectory(meta: Extract<HeldMeta, { dir: string }>): OpenDirectory | undefined {
    const lookup = async (path: string) => {
      await this.replacements?.landed?.(path);
      return this.heldStat({ path });
    };
    if (meta.preopen === undefined) return undefined;
    const named = (dir: string, known: string, key?: string) =>
      new OpenDirectory({ dir }, { known, key }, lookup);
    if (meta.rootId !== undefined) return named(meta.dir, meta.rootId, meta.rootKey);
    if (meta.preopen !== '.' && meta.preopen !== './') return undefined;
    const cwd = this.options.cwdRoute?.();
    return cwd ? named(cwd.root, cwd.id, cwd.key) : undefined;
  }

  private async namedDirectoryMetadata(
    meta: Extract<HeldMeta, { dir: string }>,
    req: Extract<DirectoryChange, { op: 'fd-chmod' }>
  ): Promise<SyncFsResult> {
    for (let attempt = 0; attempt < DIRECTORY_RETRIES; attempt++) {
      const dir = this.namedDirectory(meta);
      if (!dir) {
        if (this.heldFs().chmodsByPath?.(meta.dir)) return this.fdMetadata({ path: meta.dir }, req);
        throw new KernelError('ENOTSUP');
      }
      try {
        return await this.directoryMetadata(dir, req);
      } catch (err) {
        const now = meta.rootId === undefined ? this.options.cwdRoute?.() : undefined;
        const moved = now !== undefined && now !== null && now.root !== dir.meta.dir;
        if ((err as { code?: unknown })?.code !== 'ENOENT' || !moved) throw err;
      }
    }
    throw new KernelError('EAGAIN');
  }

  private async directoryTicket(
    req: Extract<
      FdSyscall,
      {
        op:
          | 'fd-directory-track'
          | 'fd-directory-inspect'
          | 'fd-directory-promote'
          | 'fd-directory-promote-route';
      }
    >
  ) {
    const tickets = this.options.directoryTickets;
    if (!tickets) throw new KernelError('EBADF');
    if (req.op === 'fd-directory-inspect')
      return this.directoryState(tickets.get(req.slot, req.ticket), req.full);
    if (req.op === 'fd-directory-promote') return tickets.take(req.slot, req.ticket);
    if (req.op === 'fd-directory-promote-route') {
      const dir = directories.get(tickets.get(req.slot, req.ticket))!;
      const root = await dir.current();
      return { root, id: dir.id, fd: tickets.take(req.slot, req.ticket) };
    }
    if (!req.id || !Number.isInteger(req.slot) || !heldDirectoryPath(req.path))
      throw new KernelError('EINVAL');
    return this.reserve(
      undefined,
      3,
      { dir: req.path, ...(req.pathOnly && { pathOnly: true }) },
      req.id,
      req.parent,
      req.slot
    );
  }

  private async directoryState(file: OpenFile, full?: true) {
    const held = directories.get(file);
    if (!held) return null;
    const st = await (full ? this.describe(held) : held.stat());
    return {
      path: held.meta.dir,
      id: held.id,
      ...(held.key !== undefined && { key: held.key }),
      ...(full && file.file.pathOnly && { pathOnly: true }),
      ...(full && { stat: statJson(st) }),
      ...(held.meta.detached && { detached: statJson(st) }),
    };
  }

  private describe(dir: OpenDirectory): Promise<FsStat> {
    const fs = this.heldFs();
    return dir.describe(async (ref) => fs.statDirectory?.(ref));
  }

  private async openedDirectoryStat(fd: number) {
    const file = this.fds.get(fd);
    const held = directories.get(file);
    if (held) return statJson(await this.describe(held));
    const meta = file.file.heldMeta;
    if (!meta || !('dir' in meta)) return null;
    for (let attempt = 0; attempt < DIRECTORY_RETRIES; attempt++) {
      const dir = this.namedDirectory(meta);
      if (!dir) break;
      try {
        return statJson(await this.describe(dir));
      } catch (err) {
        const now = meta.rootId === undefined ? this.options.cwdRoute?.() : undefined;
        const moved = now === null || (now !== undefined && now.root !== dir.meta.dir);
        if ((err as { code?: unknown })?.code !== 'ENOENT' || !moved) throw err;
      }
    }
    const cwd = meta.preopen === '.' || meta.preopen === './';
    return (cwd && (await this.options.cwdCheck?.())?.stat) || null;
  }

  private async changeDirectory(path: string, fd: number | undefined, cancelled: AbortSignal) {
    if (fd === DEPARTED_PARENT) {
      if (path !== '..' || !this.options.cwdUp) throw new KernelError('EINVAL');
      return this.options.cwdUp(
        (st) => this.searchParent(st),
        () => this.blockingSignal(cancelled)
      );
    }
    if (fd === undefined) return (await this.options.cwdChdir?.(path)) ?? {};
    const dir = directories.get(this.fds.get(fd));
    if (!dir) throw new KernelError('ENOTDIR');
    await this.searchDir(fd);
    return (await this.options.cwdChdir?.(dir.meta.dir, dir)) ?? {};
  }

  private async searchDir(
    fd: number,
    hold?: true
  ): Promise<string | { path: string; fd: number } | null> {
    const file = this.fds.get(fd);
    const held = directories.get(file);
    if (!held) return null;
    const g = this.guarded();
    const st = await held.stat();
    const path = held.meta.dir;
    if (g && !permits(g.cred, permOf(st), X_OK)) deny(g, 'fchdir', path);
    return hold ? { path: held.meta.dir, fd: this.fds.install(file.retain(), 3) } : held.meta.dir;
  }

  private async directoryStat(path: string, start?: string): Promise<FsStat | undefined> {
    try {
      const g = this.guarded();
      if (g) {
        const walked = await walk(g.fs, g.cred, path, true, g.links, start);
        if (walked.denied || !walked.perm || walked.path !== path) return undefined;
      }
      const st = await this.heldStat({ path });
      return st.isDirectory && st.ino !== undefined ? st : undefined;
    } catch (err) {
      if (typeof (err as { code?: unknown } | null)?.code !== 'string') throw err;
      return undefined;
    }
  }

  private holdDirectory(path: string, expected: string): Promise<number | null> | null {
    if (!heldDirectoryPath(path)) return null;
    return this.unmissed(
      async () => path,
      (at) => this.directoryStat(at),
      (st) => {
        if (!st || identityKey(st, path) !== expected) throw new KernelError('ENOENT');
        return this.reserveDirectory(undefined, 3, { dir: path }, st);
      }
    );
  }

  private reserve(
    fd: number | undefined,
    min = this.fds.floor,
    meta?: HeldMeta,
    directoryId?: string,
    parent?: DirectoryBasis,
    ticket?: number
  ): Promise<number> | number {
    if (parent) {
      if (!meta || !('dir' in meta) || meta.preopen !== undefined || !directoryId)
        throw new KernelError('EINVAL');
      return this.reserveChild(fd, min, directoryId, meta.pathOnly, parent, ticket);
    }
    if (!meta || !('dir' in meta) || meta.preopen !== undefined || !heldDirectoryPath(meta.dir))
      return this.reserveFile(fd, min, heldFile(meta));
    if (
      !this.options.guard &&
      directoryId !== undefined &&
      !this.heldFs().bindsDirectory?.(meta.dir)
    )
      return this.reserveDirectory(fd, min, meta, directoryId, ticket);
    return this.unmissed(
      async () => meta.dir,
      (path) => this.directoryStat(path),
      (st) => {
        if (directoryId !== undefined && (!st || identityKey(st, meta.dir) !== directoryId))
          throw new KernelError('ENOENT');
        return this.reserveDirectory(fd, min, meta, st, ticket);
      }
    );
  }

  private reserveChild(
    fd: number | undefined,
    min: number,
    id: string,
    pathOnly: true | undefined,
    parent: DirectoryBasis,
    ticket?: number
  ) {
    const { suffix } = parent;
    if (
      !Number.isSafeInteger(parent.fd) ||
      parent.fd < 0 ||
      typeof suffix !== 'string' ||
      (suffix !== '' &&
        suffix.split('/').some((s) => !s || s === '.' || s === '..' || s.includes('\0')))
    )
      throw new KernelError('EINVAL');
    const removed = suffix === '' ? this.removedDirectory(parent, id) : undefined;
    if (removed) {
      const meta: DirectoryLocation & { pathOnly?: true } = {
        dir: removed.meta.dir,
        detached: true,
        ...(pathOnly && { pathOnly }),
      };
      return this.reserveDirectory(fd, min, meta, removed.snapshot, ticket, removed.meta);
    }
    let root: string;
    return this.unmissed(
      async () => {
        root = await this.directoryPath(parent.fd, parent.id);
        return suffix ? joinName(root, suffix) : root;
      },
      async (at) => {
        const st = await this.directoryStat(at, root);
        if ((await this.directoryPath(parent.fd, parent.id)) !== root)
          throw new KernelError('EAGAIN');
        return st;
      },
      (st, at) => {
        if (!heldDirectoryPath(at) || !st || identityKey(st, at) !== id)
          throw new KernelError('ENOENT');
        return this.reserveDirectory(
          fd,
          min,
          { dir: at, ...(pathOnly && { pathOnly }) },
          st,
          ticket
        );
      }
    );
  }

  private removedDirectory(parent: DirectoryBasis, id: string): OpenDirectory | undefined {
    const dir = directories.get(this.fds.get(parent.fd));
    return dir?.meta.detached && dir.id === parent.id && dir.id === id && dir.snapshot
      ? dir
      : undefined;
  }

  private reserveDirectory(
    fd: number | undefined,
    min: number,
    meta: { dir: string },
    st?: FsStat | string,
    ticket?: number,
    from?: DirectoryLocation
  ): number {
    const file = heldFile(meta);
    if (st) {
      const opened = typeof st === 'string' ? { known: st } : st;
      const held = new OpenDirectory(meta, opened, async (path) => {
        await this.replacements?.landed?.(path);
        return this.heldStat({ path });
      });
      directories.set(file, held);
      if (this.options.trackDirectory)
        file.onClose(this.options.trackDirectory(meta, (st) => held.remember(st), held.id, from));
    }
    if (ticket !== undefined) return this.options.directoryTickets!.put(ticket, file);
    return this.reserveFile(fd, min, file);
  }

  private reserveFile(fd: number | undefined, min: number, file: OpenFile): number {
    if (fd === undefined) fd = this.fds.install(file, Math.max(this.fds.floor, min));
    else {
      if (this.fds.has(fd)) {
        void file.release();
        throw new KernelError('EBADF');
      }
      this.fds.installAt(fd, file);
    }
    return fd;
  }

  private heldPath(vfs: { path?: string | undefined; orphan?: boolean }): string {
    if (!vfs.path) throw new KernelError('EBADF');
    if (vfs.orphan) throw new KernelError('EOPNOTSUPP');
    return vfs.path;
  }

  private heldFs(): Partial<KernelFs> {
    return this.options.guard?.fs ?? (this.options.fs as Partial<KernelFs>);
  }

  private openedFs(opened = true, named = this.options.fs): VfsFileFs {
    return (opened ? this.options.confined?.open : undefined) ?? named;
  }

  private async heldStat(
    vfs: { path?: string | undefined; orphan?: boolean },
    fs: Pick<Partial<KernelFs>, 'stat'> = this.heldFs()
  ): Promise<FsStat> {
    if (!fs.stat) throw new KernelError('ENOSYS');
    return fs.stat(this.heldPath(vfs));
  }

  private specialPerm(file: KernelFile, change: DeviceMetaChange) {
    const { heldMeta, pty, tty } = file;
    if (heldMeta && 'device' in heldMeta) return this.devMeta(`/dev/${heldMeta.device}`, change);
    if (pty) return this.devMeta('/dev/ptmx', change);
    if (!tty) return undefined;
    this.terminalMeta(tty, tty.name ?? '/dev/tty', change);
    return { ok: true, kind: 'void' } as const;
  }

  private specialFileMetadata(open: OpenFile, req: VfsSyscall) {
    if (!changesDirectory(req)) return undefined;
    const dir = directories.get(open);
    if (dir) return this.directoryMetadata(dir, req);
    const file = open.file;
    const named = file.heldMeta;
    if (req.op === 'fd-chmod' && named && 'dir' in named && heldDirectoryPath(named.dir))
      return this.namedDirectoryMetadata(named, req);
    if (file.device) {
      const { op: _, fd: __, ...change } = req;
      return this.devMeta(file.device.path, change);
    }
    if (file.fifo && file.fifoId) {
      const path = file.fifo;
      const id = file.fifoId;
      const apply = async () => {
        if (identityKey(await this.heldStat({ path }), path) !== id)
          throw new KernelError('ESTALE');
        const changed = await this.fdMetadata({ path }, req);
        const after = await this.heldStat({ path });
        if (file.fifoStat && identityKey(after, path) === id) Object.assign(file.fifoStat, after);
        return changed;
      };
      return this.replacements?.metadata ? this.replacements.metadata(path, apply) : apply();
    }
    if (req.op !== 'fd-utimes') {
      const { op: _, fd: __, ...change } = req;
      return this.specialPerm(file, change);
    }
    if (!file.stat && file.clock && file.clockOwner) {
      file.clock.update(req, file.clockOwner, 'pipe', this.guarded());
      return { ok: true, kind: 'void' } as const;
    }
    const meta = file.heldMeta;
    if (meta && 'device' in meta) return this.devTimes('/dev/' + meta.device, req);
    if (file.pty) return this.devTimes('/dev/ptmx', req);
    const tty = file.tty;
    if (tty) {
      tty.times.update(
        req,
        tty.owner ?? { uid: 0, gid: 0, mode: 0o666 },
        tty.name ?? '/dev/tty',
        this.guarded()
      );
      return { ok: true, kind: 'void' } as const;
    }
    return file.stat ? undefined : ({ ok: true, kind: 'void' } as const);
  }

  private async heldMetadata(
    stat: NonNullable<KernelFile['stat']>,
    req: Extract<VfsSyscall, { op: 'fd-chmod' | 'fd-chown' | 'fd-utimes' }>,
    file?: KernelFile
  ): Promise<SyncFsResult> {
    const keeper = this.replacements;
    for (let attempt = 0; attempt < DIRECTORY_RETRIES; attempt++) {
      const vfs = await stat();
      if (heldReadOnly(vfs, req)) throw new KernelError('EROFS');
      if (req.op === 'fd-chmod' && vfs.orphan && file?.metadataRef && file.clockOwner) {
        const inode = file.clockOwner,
          g = this.guarded();
        if (inode.readonly) throw new KernelError('EROFS');
        inode.mode = (g ? heldChmodMode(g, vfs.path, inode, req.mode) : req.mode) & 0o7777;
        if (file.clock) file.clock.ctimeMs = Date.now();
        return { ok: true, kind: 'void' };
      }
      if (req.op === 'fd-utimes' && vfs.times && file?.clockOwner) {
        vfs.times.update(req, file.clockOwner, vfs.path, this.guarded());
        return { ok: true, kind: 'void' };
      }
      if (!keeper?.metadata || !vfs.path || vfs.orphan || kernelTree(vfs.path))
        return this.fdMetadata(vfs, req, this.options.confined?.open);
      const result = await keeper.metadata(vfs.path, async () => {
        const live = await stat(true);
        if (live.path !== vfs.path || live.orphan) return undefined;
        return this.fdMetadata(live, req, this.options.confined?.open);
      });
      if (result) return result;
    }
    throw new KernelError('EAGAIN');
  }

  private async fdMetadata(
    vfs: { path?: string; orphan?: boolean },
    req: Extract<VfsSyscall, { op: 'fd-chmod' | 'fd-chown' | 'fd-utimes' }>,
    fs: Partial<KernelFs> = this.heldFs()
  ): Promise<SyncFsResult> {
    if (req.op === 'fd-utimes' && (vfs.orphan || !vfs.path || kernelTree(vfs.path)))
      return { ok: true, kind: 'void' };
    const path = this.heldPath(vfs);
    const g = this.guarded();
    if (req.op === 'fd-chown') {
      const ids = {
        ...(req.uid !== undefined ? { uid: req.uid } : {}),
        ...(req.gid !== undefined ? { gid: req.gid } : {}),
      };
      const st = await this.heldStat(vfs, fs);
      if (this.options.owners && fs.chown && fs.stat) {
        const change = { ...ids, follow: true, ...this.sameHeld(st) };
        await chownAs(fs as KernelFs, this.cred, path, change);
      }
      return { ok: true, kind: 'void' };
    }
    const st = await this.heldStat(vfs, fs);
    const same = this.sameHeld(st);
    if (req.op === 'fd-chmod') {
      if (!fs.chmod) throw new KernelError('ENOSYS');
      const mode = g ? heldChmodMode(g, path, st, req.mode) : req.mode;
      await fs.chmod(path, mode, req.made === true && this.made.has(st), same);
      return { ok: true, kind: 'void' };
    }
    if (!fs.utimes) throw new KernelError('ENOSYS');
    if (g) heldRetimable(g, path, st, req.now === true);
    const at = (ms: number | null, kept: Date) =>
      ms === null ? kept : req.now ? new Date() : new Date(ms);
    const atime = at(req.atimeMs, st.atime);
    const mtime = at(req.mtimeMs, st.mtime);
    await fs.utimes(path, atime, mtime, same);
    return { ok: true, kind: 'void' };
  }

  private sameHeld(st: FsStat): Reaching {
    return { [reach]: this.sameFile(st) };
  }

  private fdInfo(fd: number): FdInfo {
    const file = this.fds.get(fd).file;
    const flags = this.fds.statusFlags(fd);
    const terminal = (file.tty ?? file.pty?.slave)?.name;
    return {
      tty: file.tty !== undefined,
      kind: file instanceof KernelSocket || isDatagram(file) ? 'socket' : kernelFdKind(file),
      ...(isDatagram(file) ? { dgram: true as const } : {}),
      ...(file.heldMeta ? { meta: file.heldMeta } : {}),
      ...(flags !== undefined ? { flags } : {}),
      ...(this.fds.closesOnExec(fd) ? { cloexec: true } : {}),
      ...(file.read && !file.write ? { access: 'read' as const } : {}),
      ...(file.write && !file.read ? { access: 'write' as const } : {}),
      ...(file.pathOnly ? { pathOnly: true as const } : {}),
      ...(file.tty?.name ? { name: file.tty.name } : file.pty ? { name: '/dev/ptmx' } : {}),
      ...(terminal ? { terminal } : {}),
      ...(file.fifo !== undefined ? { fifo: file.fifo } : {}),
      ...(file.fifoStat && { fifoStat: statJson(file.fifoStat) }),
      ...(!file.stat &&
        file.clock &&
        file.clockOwner && {
          fifoStat: {
            ...file.clock,
            ...file.clockOwner,
            mode: 0o010000 | file.clockOwner.mode,
            isFifo: true,
            isFile: false,
            isDirectory: false,
            isSymbolicLink: false,
            size: 0,
            dev: PIPEFS_DEV,
            ino: objectId(file),
          },
        }),
      ...(!file.stat && file.clock && { times: file.clock }),
    };
  }

  private async ttySyscall(req: TtySyscall, cancelled: AbortSignal): Promise<SyncFsResult> {
    const tty = this.tty(req.fd);
    const jobs = this.options.jobs;
    const device = this.fds.get(req.fd).file.device;
    if (device && req.op.startsWith('tty-pgrp')) throw new KernelError('ENOTTY');
    switch (req.op) {
      case 'tty-get':
        return { ok: true, kind: 'json', json: tty.tcgets() };
      case 'tty-set':
        if (device) {
          const how = { flush: req.flush === true, drain: req.drain === true };
          await device.setTermios(req.termios, how, this.blockingSignal(cancelled));
        } else tty.tcsets(req.termios, req.flush === true);
        return { ok: true, kind: 'void' };
      case 'tty-winsz': {
        const size = tty.winsize();
        this.sizesRead.set(tty, sizeKey(...size));
        return { ok: true, kind: 'json', json: size };
      }
      case 'tty-pgrp-get':
        return { ok: true, kind: 'json', json: jobs ? jobs.tcgetpgrp(tty, this.sid()) : this.pid };
      case 'tty-pgrp-set':
        if (jobs) jobs.tcsetpgrp(this.pid, tty, req.pgrp, this.options.settling?.() ?? false);
        else if (req.pgrp !== this.pid) throw new KernelError('EPERM');
        return { ok: true, kind: 'void' };
    }
  }

  private checkForeground(tty: KernelTty): void {
    const jobs = this.options.jobs;
    if (!jobs) return;
    const session = jobs.controllingTerminal(this.pid);
    if (session !== undefined && session !== tty) return;
    const pgid = this.pgid();
    if (jobs.tcgetpgrp(tty, this.sid()) === pgid) return;
    if (this.ignores(sigbit(SIG.TTIN))) throw new KernelError('EIO');
    jobs.killGroup(pgid, SIG.TTIN);
    throw new KernelError('EINTR');
  }

  private waitGroup(pid: number): ((child: number) => boolean) | undefined {
    const jobs = this.options.jobs;
    if (!jobs || pid > 0 || pid === -1) return undefined;
    const group = pid === 0 ? this.pgid() : -pid;

    return (child) => (jobs.pgidOf(child) ?? this.pgid()) === group;
  }

  private pgid(): number {
    return this.options.jobs?.getpgid(this.pid, 0) ?? this.pid;
  }

  private sid(): number {
    return this.options.jobs?.getsid(this.pid, 0) ?? this.pid;
  }

  private setupTerminal?: { detached: boolean; claim?: TerminalClaim };

  private acquireTerminal(tty: KernelTty): void {
    const setup = this.setupTerminal;
    if (!setup) this.options.jobs?.acquireTerminal(this.pid, tty);
    else if (setup.detached && !setup.claim) setup.claim = this.options.jobs?.reserveTerminal(tty);
  }

  private controllingTerminal(): KernelTty | undefined {
    if (this.setupTerminal?.detached) return this.setupTerminal.claim?.tty;
    const session = this.options.jobs?.controllingTerminal(this.pid);
    return session === undefined ? this.fds.stdioTerminal() : (session ?? undefined);
  }

  private jobSyscall(req: JobSyscall): SyncFsResult {
    const jobs = this.options.jobs;
    const self = (pid: number): number => {
      if (pid !== 0 && pid !== this.pid) throw new KernelError('ESRCH');
      return this.pid;
    };
    switch (req.op) {
      case 'proc-setpgid':
        if (jobs) jobs.setpgid(this.pid, req.pid, req.pgid);
        else if (self(req.pid) !== (req.pgid || this.pid)) throw new KernelError('EPERM');
        return { ok: true, kind: 'void' };
      case 'proc-getpgid':
        return { ok: true, kind: 'json', json: jobs?.getpgid(this.pid, req.pid) ?? self(req.pid) };
      case 'proc-getsid':
        return { ok: true, kind: 'json', json: jobs?.getsid(this.pid, req.pid) ?? self(req.pid) };
      case 'proc-setsid':
        if (!jobs) throw new KernelError('EPERM');
        return { ok: true, kind: 'json', json: jobs.setsid(this.pid) };
    }
  }

  private httpSyscall(req: HttpSyscall): Promise<SyncFsResult> {
    const http = this.options.http;
    if (!http) return Promise.resolve({ ok: false, errno: 'ENETUNREACH', message: NO_TRANSPORT });
    return http.syscall(req);
  }

  private semSyscall(req: SemSyscall, cancelled: AbortSignal): Promise<SyncFsResult> {
    const g = this.guarded();
    const known = this.fds.handles;
    const handles = known instanceof SemHandles ? known : new SemHandles();
    this.fds.handles = handles;
    return semSyscall(req, {
      table: this.options.sems,
      handles,
      cred: this.cred,
      denied: g ? (op, path) => deny(g, op, path) : undefined,
      umask: this.umask,
      blocking: () => this.blockingSignal(cancelled),
    });
  }

  private socketSyscall(req: SocketSyscall, cancelled: AbortSignal): Promise<SyncFsResult> {
    this.net ??= this.options.net ?? new LoopbackNet();
    const resolver = this.options.resolver ?? HOSTS_ONLY;
    if ('nonblock' in req && this.nonblocking(req.fd)) req = { ...req, nonblock: true };
    return socketSyscall(req, {
      fds: this.fds,
      net: this.net,
      blocking: () => this.blockingSignal(cancelled),
      cancelled,
      resolve: (name, family, blocking) => resolver.resolve(name, family, blocking),
      cred: () => ({ pid: this.pid, uid: this.cred.euid, gid: this.cred.egid }),
      stamp: () => this.connectorStamp(),
      caller: this.caller,
      sealed: this.options.sealed,
      names: socketNames({
        fs: this.heldFs() as KernelFs,
        guard: () => this.guarded(),
        claimed: this.claims && {
          fs: this.options.acts as KernelFs,
          claims: this.claims,
          within: (path, create) => this.inFolders(path, create),
        },
        create: async (path, owner, into) => {
          if (this.claims) return this.nodes.createExclusive(path, owner, into);
          const g = this.options.confined && this.guarded();
          const target = g && (await exclusiveEntryTarget(g, 'create', path));
          await this.nodes.createExclusive(target?.path ?? path, owner, target?.createIn);
        },
        owner: () => ({
          uid: this.cred.euid,
          gid: this.cred.egid,
          mode: 0o777 & ~this.umask,
          socket: true,
        }),
        owners: this.options.owners === true,
      }),
    });
  }

  private tty(fd: number): KernelTty {
    const file = this.fds.get(fd).file;
    const tty = file.tty ?? file.pty?.slave;
    if (!tty) throw new KernelError('ENOTTY');
    return tty;
  }

  private async spawnResult(
    req: Extract<WasmSyscall, { op: 'proc-spawn' }>,
    prepared?: () => Promise<number>
  ): Promise<SyncFsResult> {
    this.refuseIfPending(req.restart);
    return { ok: true, kind: 'json', json: await (prepared ? prepared() : this.spawn(req)) };
  }

  private prlimit(req: PrlimitRequest): Rlimit {
    const self: LimitTarget = { limits: this.limits, cred: this.cred, self: true };
    const pid = req.pid ?? 0;
    const target =
      pid === 0
        ? self
        : (this.options.prlimitTarget?.(pid) ?? (pid === this.pid ? self : undefined));
    if (!target) throw new KernelError('ESRCH');
    if (!target.self && !mayPrlimit(this.cred, target.cred)) throw new KernelError('EPERM');
    return target.limits.set(
      resourceOf(req.resource),
      req.limit ?? undefined,
      this.cred.euid === 0
    );
  }

  private prctl(option: number, arg?: number): number {
    if (option === PR_GET_DUMPABLE) return Number(this.dumpable);
    if (option !== PR_SET_DUMPABLE || (arg !== 0 && arg !== 1)) throw new KernelError('EINVAL');
    this.dumpable = arg === 1;
    return 0;
  }

  private async setCred(change: CredChange): Promise<Cred> {
    let next = changeCred(this.cred, change);
    try {
      for (;;) {
        const waiting = this.options.entering?.(next);
        if (waiting === undefined) break;
        await waiting;
        next = changeCred(this.cred, change);
      }
    } catch (err) {
      this.options.entered?.(this.cred);
      throw err;
    }
    if (next.euid !== this.cred.euid || next.egid !== this.cred.egid) this.dumpable = false;
    this.cred = next;
    this.options.entered?.(next);
    return copyCred(next);
  }

  private async procSyscall(
    req: Exclude<
      WasmSyscall,
      | FdSyscall
      | TtySyscall
      | JobSyscall
      | SocketSyscall
      | EpollSyscall
      | SemSyscall
      | HttpSyscall
      | PtySyscall
      | HostSyscall
      | WatchSyscall
    >,
    cancelled: AbortSignal,
    preparedSpawn?: () => Promise<number>
  ): Promise<SyncFsResult> {
    switch (req.op) {
      case 'proc-fork':
        this.refuseIfPending(req.restart);
        return { ok: true, kind: 'json', json: await this.children.fork(this.withDl(req.state)) };
      case 'proc-spawn':
        return this.spawnResult(req, preparedSpawn);
      case 'proc-wait':
        return { ok: true, kind: 'json', json: await this.procWait(req, cancelled) };
      case 'proc-run':
        return { ok: true, kind: 'bytes', bytes: await this.run(req) };
      case 'proc-exit':
        if (!this.options.exitNow) throw new KernelError('ENOSYS');
        this.options.exitNow(req.status & 0xff);
        return DYING;
      case 'proc-kill-self':
        return this.selfKill(req);
      case 'proc-identity':
        return { ok: true, kind: 'json', json: (await this.options.identity?.()) ?? null };
      case 'proc-exec':
        this.blocks.get(cancelled)?.();
        return { ok: true, kind: 'json', json: await this.awaitExec(req) };
      case 'proc-kill':
        if (req.sig !== 0 && !isSignal(req.sig)) throw new KernelError('EINVAL');

        if (!(await this.options.kill?.(req.pid === 0 ? -this.pgid() : req.pid, req.sig))) {
          throw new KernelError('ESRCH');
        }
        return { ok: true, kind: 'void' };
      case 'root-check':
        return { ok: true, kind: 'void' };
      case 'proc-list':
        return {
          ok: true,
          kind: 'json',
          json: {
            ...(this.options.processes?.(this.cred) ?? { boot: 0, processes: [] }),
            ...(req.messages && this.cred.euid === 0 && this.options.messages?.()),
          },
        };
      case 'mount-list':
        return { ok: true, kind: 'json', json: await this.mountList() };
      case 'binfmt-list':
        return { ok: true, kind: 'json', json: await this.binfmtList() };
      case 'mount':
      case 'umount':
        return this.mountSyscall(req, cancelled);
      case 'proc-alarm':
        this.setAlarm(req.sig, req.firstMs ?? req.ms, req.repeat ? req.ms : 0, req.timer);
        return { ok: true, kind: 'void' };
      case 'proc-umask':
        return { ok: true, kind: 'json', json: this.setUmask(req.mask) };
      case 'proc-prlimit':
        return { ok: true, kind: 'json', json: this.prlimit(req) };
      case 'cwd-check':
        return {
          ok: true,
          kind: 'json',
          json: (await this.options.cwdCheck?.()) ?? { gen: 0, alive: true },
        };
      case 'cwd-parent':
        return {
          ok: true,
          kind: 'json',
          json: await this.departedParent(() => this.blockingSignal(cancelled)),
        };
      case 'cwd-route':
        return { ok: true, kind: 'json', json: this.options.cwdRoute?.() ?? null };
      case 'cwd-chdir':
        return {
          ok: true,
          kind: 'json',
          json: await this.changeDirectory(req.path, req.fd, cancelled),
        };
      case 'proc-cred':
        return { ok: true, kind: 'json', json: copyCred(this.cred) };
      case 'proc-setcred':
        return { ok: true, kind: 'json', json: await this.setCred(req.change) };
      case 'proc-prctl':
        return { ok: true, kind: 'json', json: this.prctl(req.option, req.arg) };
      case 'proc-fd-owner':
        return { ok: true, kind: 'json', json: procOwner(this, PROC_FD_DIR_MODE) };
      case 'dl-allowed':
        return {
          ok: true,
          kind: 'json',
          json: await this.libraryAllowed(req.asked, req.real, req.rootOnly === true),
        };
      case 'dl-log':
        if (req.append) this.dlLog.push(req.append);
        return { ok: true, kind: 'json', json: this.dlLog.slice(req.from) };
      case 'dl-closure':
        return { ok: true, kind: 'json', json: this.allocateClosure(req.floor) };
      case 'dl-closure-free':
        this.freeClosure(req.index);
        return { ok: true, kind: 'void' };
      case 'dl-reserve':
        return { ok: true, kind: 'json', json: this.reserveSlots(req.floor, req.size) };
      case 'dl-load-reserve':
        return {
          ok: true,
          kind: 'json',
          json: { base: this.reserveSlots(req.floor, req.size), handle: this.closures.handle++ },
        };
      case 'dl-lock':
        await this.lockDl(req.owner);
        return { ok: true, kind: 'void' };
      case 'dl-unlock':
        this.unlockDl(req.owner);
        return { ok: true, kind: 'void' };
      case 'sig-waiting':
        this.setSigwaiter(req.tid, req.set);
        return { ok: true, kind: 'void' };
      case 'sig-timeout':
        this.block(cancelled);
        await selectFds(this.fds, [], [], req.timeoutMs, cancelled);
        return { ok: true, kind: 'void' };
      case 'sig-mask':
      case 'sig-inherited':
        return this.signalSyscall(req);
      case 'sig-pause':
        return this.pause(cancelled);
      case 'thread-kill':
        await this.threadKill(req.tid, req.sig);
        return { ok: true, kind: 'void' };
      case 'sig-info':
        return { ok: true, kind: 'json', json: this.takeSigInfo(req.sig, req.tid ?? 0) };
      case 'proc-captured':
        return { ok: true, kind: 'bytes', bytes: this.children.captured(req.pid, req.slot) };
      case 'proc-sudo':
        return { ok: true, kind: 'json', json: await this.sudo(req, cancelled) };
      case 'proc-visudo':
        return { ok: true, kind: 'json', json: await this.visudo(req) };
      case 'proc-crontab':
        return { ok: true, kind: 'json', json: await this.crontab(req) };
    }
  }

  private async mountList(): Promise<MountLine[]> {
    return (await this.options.mounts?.(this.cred)) ?? [];
  }

  private async binfmtList(): Promise<BinfmtLine[]> {
    return (await this.options.binfmts?.(this.cred)) ?? [];
  }

  private async visudo(req: VisudoCall): Promise<VisudoResult> {
    const { visudo } = this.options;
    if (!visudo) throw new KernelError('ENOSYS');
    const call = visudoCall(req);
    if (!call) throw new KernelError('EINVAL');
    return visudo(call);
  }

  private async crontab(req: CrontabCall): Promise<CrontabResult> {
    const { crontab } = this.options;
    if (!crontab) throw new KernelError('ENOSYS');
    const call = crontabCall(req);
    if (!call) throw new KernelError('EINVAL');
    return crontab(call);
  }

  private signalSyscall(
    req: Extract<WasmSyscall, { op: 'sig-mask' | 'sig-inherited' }>
  ): SyncFsResult {
    if (req.op === 'sig-inherited') {
      return { ok: true, kind: 'json', json: this.inherited & ~this.caught };
    }
    this.inherited &= ~(req.defaults ?? 0);
    if (req.seq !== undefined) {
      if (req.seq <= this.maskSeq) return { ok: true, kind: 'void' };
      this.maskSeq = req.seq;
    }
    this.dispose(req);
    return { ok: true, kind: 'void' };
  }

  private reapsChildren(): boolean {
    return this.nocldwait || this.ignores(sigbit(SIG.CHLD));
  }

  private async sudo(req: SudoCall, cancelled: AbortSignal): Promise<unknown> {
    const { sudo } = this.options;
    if (!sudo) throw new KernelError('ENOSYS');
    const budget = budgetAfterArgs(req.args);
    if (budget === 'nul')
      return { errno: 'EINVAL', error: 'sudo: an argument contains a NUL character' };
    if (budget === undefined) throw new KernelError('EINVAL');
    if (budget < 0) return { errno: 'E2BIG', error: 'sudo: the submitted arguments are too large' };
    const term = typeof req.term === 'string' ? req.term : undefined;
    const submitted = sudoVariables(req.env, term, budget);
    if (submitted === undefined)
      return { errno: 'E2BIG', error: 'sudo: the submitted environment is too large' };
    const call: SudoCall = {
      op: 'proc-sudo',
      args: sameBytesArgs(req.args),
      cwd: typeof req.cwd === 'string' && req.cwd.startsWith('/') ? req.cwd : '/',
      ...(term !== undefined ? { term } : {}),
      env: submitted,
    };
    const answer = await sudo(call, this.blockingSignal(cancelled), this.stdinKind(), (line) =>
      this.complainLine(line)
    );
    if (!('grant' in answer)) return answer;
    if (this.dying) throw new KernelError('EINTR');
    if (answer.notice !== undefined) await this.complainLine(answer.notice);
    const { file, asked, argv, env, cwd, cred, caller, files } = answer.grant;
    const stdio = [{ fd: 0 }, { fd: 1 }, { fd: 2 }];
    try {
      return {
        pid: await this.children.spawn({ file, argv, env, cwd, pgid: 0 }, stdio, [], {
          cred,
          caller,
          files,
          asked,
        }),
      };
    } catch (err) {
      if (err instanceof ChangedError) return { error: await changedText(argv), errno: err.code };
      throw err;
    }
  }

  private stdinKind(): SudoStdin {
    if (!this.fds.has(0)) return 'none';
    const { file } = this.fds.get(0);
    if (file.tty) return 'tty';
    const meta = file.heldMeta;
    if (meta && 'device' in meta) return meta.device === 'null' ? 'none' : 'file';
    return file.seek || file.held ? 'file' : 'pipe';
  }

  private async mountSyscall(
    req: Extract<WasmSyscall, { op: 'mount' | 'umount' }>,
    cancelled: AbortSignal
  ): Promise<SyncFsResult> {
    const { mount, umount } = this.options;
    if (!mount || !umount) throw new KernelError('ENOSYS');
    try {
      if (req.op === 'umount') await umount(req.target, req.flags);
      else {
        const { source, target, type, flags, data } = req;
        const signal = this.blockingSignal(cancelled);
        await Promise.race([mount({ source, target, type, flags, data }, signal), aborted(signal)]);
      }
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      if (typeof code !== 'string') throw err;
      return { ok: false, errno: code, message: (err as Error).message };
    }
    return { ok: true, kind: 'void' };
  }

  private pause(cancelled: AbortSignal): Promise<never> {
    return aborted(this.blockingSignal(cancelled));
  }

  private alarm: (() => void) | undefined;
  private async libraryAllowed(asked: string, real: string, rootOnly: boolean): Promise<boolean> {
    return (
      (await this.options.dlAllowed?.(asked, real, this.cred.euid, rootOnly).catch(() => false)) ??
      true
    );
  }

  private readonly dlLog: LinkRecord[] = [];
  private readonly closures = {
    next: 0,
    handle: 1,
    free: [] as number[],
    live: new Set<number>(),
  };

  private withDl(state: ForkState): ForkState {
    if (this.dlLog.length === 0) return state;
    const { next, handle, free, live } = this.closures;
    const dl = { log: [...this.dlLog], next, handle, free: [...free], live: [...live] };
    return { ...state, dl };
  }

  private seedDl(dl: DlState | undefined): void {
    if (!dl) return;
    this.dlLog.push(...dl.log);
    this.closures.next = dl.next;
    this.closures.handle = dl.handle;
    this.closures.free.push(...dl.free);
    for (const index of dl.live) this.closures.live.add(index);
  }

  private allocateClosure(floor: number): number {
    const index = this.closures.free.pop() ?? Math.max(floor, this.closures.next);
    this.closures.next = Math.max(this.closures.next, index + 1);
    this.closures.live.add(index);
    this.dlLog.push({ kind: 'closure', index });
    return index;
  }

  private freeClosure(index: number): void {
    if (!this.closures.live.delete(index)) throw new KernelError('EINVAL');
    this.closures.free.push(index);
    this.dlLog.push({ kind: 'closure-free', index });
  }

  private readonly dlLock = {
    owner: 0,
    depth: 0,
    waiters: new Set<{ owner: number; wake: (gone: boolean) => void }>(),
  };

  private async lockDl(owner: number): Promise<void> {
    while (this.dlLock.depth > 0 && this.dlLock.owner !== owner) {
      if (this.dying) throw new KernelError('EINTR');
      const interrupt = this.interrupt.signal;
      const gone = await new Promise<boolean>((resolve) => {
        const waiter = {
          owner,
          wake: (ended: boolean) => {
            this.dlLock.waiters.delete(waiter);
            interrupt.removeEventListener('abort', recheck);
            resolve(ended);
          },
        };
        const recheck = () => waiter.wake(false);
        this.dlLock.waiters.add(waiter);
        interrupt.addEventListener('abort', recheck, { once: true });
      });
      if (gone) throw new KernelError('EINTR');
    }
    this.dlLock.owner = owner;
    this.dlLock.depth++;
  }

  threadEnded(tid: number): void {
    for (const waiter of [...this.dlLock.waiters]) if (waiter.owner === tid) waiter.wake(true);
    if (this.dlLock.depth === 0 || this.dlLock.owner !== tid) return;
    this.dlLock.depth = 0;
    this.wakeDl();
  }

  private unlockDl(owner: number): void {
    if (this.dlLock.depth === 0 || this.dlLock.owner !== owner) throw new KernelError('EPERM');
    this.dlLock.depth--;
    if (this.dlLock.depth === 0) this.wakeDl();
  }

  private wakeDl(): void {
    for (const waiter of [...this.dlLock.waiters]) waiter.wake(false);
  }

  private reserveSlots(floor: number, size: number): number {
    const base = Math.max(floor, this.closures.next);
    this.closures.next = base + size;
    return base;
  }
  private readonly asyncOps = new AsyncOps(
    (req, cancelled) => this.syscall(req as WasmSyscall, cancelled),
    () => this.options.onAsync?.()
  );

  private setAlarm(sig: number, first: number, every: number, timer?: number): void {
    if (!isSignal(sig)) throw new KernelError('EINVAL');
    this.clearAlarm();
    if (first <= 0) return;
    const fire =
      timer === undefined ? () => this.options.raise?.(sig) : () => this.timerExpired(timer);
    this.alarm = repeating(first, every, fire);
  }

  private timerExpired(which: number): void {
    this.options.onTimer?.(which);
    const blocked = this.interrupt;
    this.interrupt = new AbortController();
    blocked.abort();
  }

  private clearAlarm(): void {
    this.alarm?.();
    this.alarm = undefined;
  }

  async exit(): Promise<void> {
    if (this.exited) return;
    this.exited = true;
    this.gone.abort();
    this.die();
    this.clearAlarm();
    this.options.directoryTickets?.close();
    this.interrupt.abort();
    this.options.locks?.release(this.pid);
    for (const owner of this.lockOwners) this.options.locks?.release(owner);
    this.asyncOps.close();
    this.watches.closeAll();
    for (const [target, sig] of this.deathSignals) this.sendDeath(target, sig);
    this.deathSignals.clear();
    this.children.orphan((pid) => this.options.onReap?.(pid));
    const starts = this.children.endStarts();
    if (starts !== undefined) await starts;
    await this.stampClipboards();
    await this.fds.closeAll(this.options.unheard);
    if (!this.options.nodes) this.options.openFiles?.delete(this.nodes);
    await this.options.http?.closeAll();
  }
}

function passed(stdio: ChildStdio[], inherit: InheritedSlot[] = []): Set<number> {
  const fds = new Set<number>();
  for (const slot of stdio) if ('fd' in slot) fds.add(slot.fd);
  for (const slot of inherit) if ('kernel' in slot) fds.add(slot.kernel);
  return fds;
}

function heldReadOnly(
  vfs: { path: string; orphan?: true },
  req: Extract<VfsSyscall, { op: 'fd-chmod' | 'fd-chown' | 'fd-utimes' }>
): boolean {
  if (!vfs.orphan && inSys(vfs.path)) return true;
  if ((vfs as { stat?: SyncFsBridgeStat }).stat?.readonly !== true) return false;
  return req.op !== 'fd-utimes' || req.atimeMs != null || req.mtimeMs != null;
}

function pathReference(path: string, stat: SyncFsBridgeStat): OpenFile {
  return new OpenFile({
    pathOnly: true,
    stat: async () => ({ path, size: stat.size, stat }),
    ...(stat.isSymbolicLink && {
      reopen: () => {
        throw new KernelError('ELOOP');
      },
      metadataRef: () => pathReference(path, stat),
    }),
    close: () => {},
  });
}

interface OpenTarget extends Targets, Openable {
  createIn?: CreateTarget['createIn'];
}

function pathOpen(
  req: Extract<FdSyscall, { op: 'fd-open-vfs' }>
): Extract<FdSyscall, { op: 'fd-open-vfs' }> {
  if (!req.orphan && req.contents !== undefined) throw new KernelError('EBADF');
  if (!(req.flags & O_PATH)) return { ...req };
  return {
    ...req,
    flags: req.flags & PATH_FLAGS,
    create: false,
    truncate: false,
    exclusive: false,
  };
}

function openWants(flags: number, truncate?: boolean): number {
  if (flags & O_PATH) return 0;
  const access = openAccess(flags);
  return (access === 'write' ? 0 : HOLD_READ) | (access !== 'read' || truncate ? HOLD_WRITE : 0);
}

function accessBits(want: number): number {
  return (want & HOLD_READ ? R_OK : 0) | (want & HOLD_WRITE ? W_OK : 0);
}

function writesData(req: Extract<FdSyscall, { op: 'fd-open-vfs' }>): boolean {
  const inherited = req.orphan || req.contents !== undefined || req.handle !== undefined;
  return (
    !inherited && !req.exclusive && (req.truncate === true || (req.flags & WRITE_ACCESS) !== 0)
  );
}

function unfollowed(req: Extract<FdSyscall, { op: 'fd-open-vfs' }>): boolean {
  return req.nofollow === true && req.handle === undefined;
}

async function notLink(fs: VfsFileFs, path: string): Promise<void> {
  const st = (await fs.lstat?.(path)) as FsStat | undefined;
  if (st?.isSymbolicLink) throw new KernelError('ELOOP');
}
