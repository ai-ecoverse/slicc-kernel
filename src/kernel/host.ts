import { headerNotified, headerWatched } from '../async/header-hook.ts';
import type { Claims } from '../fs/acting.ts';
import { ChangeView } from '../fs/changes.ts';
import { Created, type Dac } from '../fs/dac.ts';
import type { Confined } from '../fs/folders.ts';
import { type PathGate, type Replacements, UNLINKED_DIR } from '../fs/unlinked.ts';
import type { Unsettled } from '../fs/unsettled.ts';
import { type AtRoot, HeldPaths, type HeldSet, type MountedFileExtent } from '../mount/mount-fs.ts';
import { lost } from '../mount/unsaved.ts';
import { holdsThread } from '../process/wasi/wasi-threads.ts';
import { dispatchSyncFs, toErrno } from '../realm/sync-fs-dispatch.ts';
import {
  mintSyncFsToken,
  revokeSyncFsToken,
  type SourceCheck,
  type SyncFsTokenEntry,
} from '../realm/sync-fs-token-registry.ts';
import type { SyncFsResult } from '../realm/sync-fs-wire.ts';
import {
  attachSyncSabResponder,
  type SyncSabDispatchRequest,
} from '../realm/sync-sab-responder.ts';
import {
  anyBlocked,
  type BlockedMask,
  callAbort,
  loadBlocked,
  SAB_DEFAULT_WINDOW_BYTES,
  SAB_HEADER_BYTES,
  SAB_HEADER_I32,
  SAB_I_ASYNC,
  SAB_I_AWAITED,
  SAB_I_BLOCKED,
  SAB_I_FIRST,
  SAB_I_KILLED,
  SAB_I_MEMORY,
  SAB_I_SIGNALS,
  SAB_I_STOP,
  SAB_I_TAKES,
  SAB_I_TIMERS,
  storeBlocked,
  storeNofile,
  takeShared,
  threadPending,
} from '../realm/sync-sab-wire.ts';
import type { ChildForker, ChildSpawner } from './children.ts';
import type { ClipboardBroker } from './clipboard.ts';
import { type CpuTimes, ProcessClocks } from './cpu-clock.ts';
import { CpuLimit } from './cpu-limit.ts';
import { type Cred, copyCred } from './cred.ts';
import type { DeviceNodes } from './devices.ts';
import { DirectoryTickets, hasGlue } from './directory-tickets.ts';
import type { Dmi } from './dmi.ts';
import type { EmbedderBroker } from './embedder.ts';
import {
  type FdTable,
  GLUE_FLOOR,
  kernelFdKind,
  type OpenFile,
  PATH_ONLY,
  STATUS_FLAGS,
} from './fd-table.ts';
import type { FifoTable } from './fifo.ts';
import {
  type ChangeDirectory,
  type CwdAnswer,
  type CwdRoute,
  type HeldOptions,
  heldHooks,
  heldInit,
  type TrackDirectory,
} from './held-cwd.ts';
import type { JobTable } from './jobs.ts';
import { type Admission, JsThreads, jsThreadCap } from './js-threads.ts';
import type { KernelLocks } from './lock-service.ts';
import type { KernelMessages } from './messages.ts';
import type { HttpHandles } from './net/http-syscalls.ts';
import type { Resolver } from './net/resolver.ts';
import type { BinfmtLine, MountLine } from './proc-info.ts';
import {
  type Dispositions,
  isWasmSyscall,
  type StateListener,
  WasmProcess,
  type WasmProcessOptions,
  type WasmSyscall,
} from './process.ts';
import {
  type ForkState,
  type InheritedFd,
  JS_THREAD_SPAWN,
  type JsLane,
  type JsProcessInitMsg,
  type JsThreadSpawnMsg,
  type ProcessInitMsg,
  type Program,
  WASM_MAX_THREADS,
  WASM_PROCESS_ERROR,
  WASM_PROCESS_EXIT,
  WASM_PROCESS_INIT,
  WASM_PROCESS_READY,
  WASM_SETTLE,
  WASM_THREAD_EXIT,
  WASM_THREAD_INIT,
  WASM_THREAD_SPAWN,
  type WasmThread,
  type WasmThreadInitMsg,
} from './protocol.ts';
import type { PtyTable } from './pty.ts';
import { RLIMIT, type Rlimits } from './rlimits.ts';
import type { SealedBroker } from './sealed.ts';
import type { SemTable } from './sem.ts';
import { SIG, type SigInfo, sigbit } from './signals.ts';
import { KernelSocket, type LoopbackNet } from './socket.ts';
import { SpawnLane } from './spawn-setup.ts';
import { testSyscallHook } from './test-hooks.ts';
import { ThreadTable } from './thread-table.ts';
import { isDatagram } from './unix-dgram.ts';
import type { VfsNodes } from './vfs-file.ts';

export interface WasmWorkerLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: 'message' | 'error', handler: (event: MessageEvent) => void): void;
  removeEventListener(type: 'message' | 'error', handler: (event: MessageEvent) => void): void;
  terminate(who?: string): void | Promise<void>;
}

export interface SpawnWasmOptions {
  entering?: WasmProcessOptions['entering'];
  entered?: WasmProcessOptions['entered'];
  pid: number;
  hostname?: string | undefined;
  boot?: number;
  dmi?: Dmi | undefined;
  admission: Admission;
  atRoot?: AtRoot;
  unsettled?: Unsettled;
  messages?: KernelMessages;
  messagesShown?: boolean;
  changes?: SharedArrayBuffer;
  cwds?: SharedArrayBuffer;
  trackDirectory?: TrackDirectory;
  cwdSlot?: number;
  cwdState?: { seen: number; dead: boolean };
  cwdCheck?: () => Promise<CwdAnswer>;
  cwdParent?: HeldOptions['cwdParent'];
  cwdUp?: HeldOptions['cwdUp'];
  atDirectory?: HeldOptions['atDirectory'];
  directoryParent?: HeldOptions['directoryParent'];
  cwdRoute?: () => CwdRoute | null;
  cwdChdir?: ChangeDirectory;
  ignored?: number;
  dispositions?: Dispositions | undefined;
  blocked?: BlockedMask;
  umask?: number;
  limits?: Rlimits | undefined;
  cpuSpent?: number | undefined;
  prlimitTarget?: WasmProcessOptions['prlimitTarget'];
  cred?: Cred;
  dumpable?: boolean;
  owners?: boolean;
  links?: number;
  fresh?: (path: string, umask: number) => void;
  source?: SourceCheck;
  sealed?: SealedBroker;
  dlAllowed?: WasmProcessOptions['dlAllowed'];
  outputFilter?: (file: OpenFile) => OpenFile;
  clipboard?: ClipboardBroker;
  embedder?: { broker: EmbedderBroker; session: () => { client: number; uid: number } };
  devices?: DeviceNodes;
  readonlyAt?: (path: string) => boolean;
  dac?: Dac;
  identity?: () => Promise<{ pid: number; ppid: number }>;
  onSyscall?: (req: WasmSyscall) => void;
  durable?: (() => void | Promise<void>) | undefined;
  synced?: ((path: string) => Promise<void> | undefined) | undefined;

  settling?: () => boolean;
  program: Program;
  argv0: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  fds: FdTable;
  fs: SyncFsTokenEntry['fs'];
  noLinks: SyncFsTokenEntry['fs'];
  acts?: SyncFsTokenEntry['fs'];
  claims?: Claims;
  confined?: Confined | undefined;
  createWorker: () => WasmWorkerLike;
  onError?: (message: string) => void;
  onOom?: (unused?: Uint8Array) => boolean;
  spawner?: ChildSpawner;
  forker?: ChildForker;
  fork?: ForkState;
  ppid?: number;

  shownPid?: number;
  kill?: (pid: number, sig: number, info?: SigInfo) => boolean | Promise<boolean>;
  writesBack?: (pid: number) => boolean;
  processes?: WasmProcessOptions['processes'];
  reservePid?: () => number;
  sudo?: WasmProcessOptions['sudo'];
  visudo?: WasmProcessOptions['visudo'];
  crontab?: WasmProcessOptions['crontab'];
  openFiles?: Set<VfsNodes>;
  nodes?: VfsNodes;
  holdsMount?: (path: string) => boolean;
  statfs?: (path: string) => Promise<{ quota: number; usage: number } | undefined>;
  renames?: (
    since: number,
    held: readonly string[]
  ) => { now: number; renames: Array<[string, string]> };
  fileId?: (path: string) => Promise<string | undefined> | undefined;
  mountedExtent?: (path: string, ino: number) => Promise<MountedFileExtent | undefined> | undefined;
  announceHold?: (
    path: string,
    fid: string | undefined,
    created: boolean
  ) => Promise<void> | undefined;
  renameSeq?: (from: string, to: string) => number | undefined;
  mounts?: (viewer: Cred) => Promise<MountLine[]>;
  binfmts?: (viewer: Cred) => Promise<BinfmtLine[]>;
  mount?: WasmProcessOptions['mount'];
  umount?: WasmProcessOptions['umount'];
  held?: HeldSet;
  unlinkGate?: PathGate;
  replacements?: Replacements;
  jobs?: JobTable;
  ptys?: PtyTable;

  net?: LoopbackNet;

  http?: HttpHandles;
  locks?: KernelLocks;
  fifos?: FifoTable;
  sems?: SemTable;
  watches?: WasmProcessOptions['watches'];
  onReap?: (pid: number) => void;
  resolver?: Resolver;
}

export interface WasmProcessHandle {
  pid: number;
  exited: Promise<number>;
  kill(code?: number): void;
  signal(sig: number, info?: SigInfo): void;
  termsig(): number | undefined;
  onState(listener: StateListener): void;
  memory(): number;
  ignoredSignals(fork?: boolean): number;
  blockedSignals?(): BlockedMask;
  signalMasks?(): { ignored: number; caught: number };
  dispositions?(): Dispositions;
  umask?(): number;
  limits?(): Rlimits;
  cred(): Cred;
  dumpable(): boolean;
  writesBack(): boolean;
  times?(): CpuTimes | undefined;
  running?(): number;
  threads?(): Array<{ tid: number; state: 'R' | 'S' }>;
  ready?: Promise<boolean>;
}

const CRASHED = 70;
const NO_MEMORY = 126;
const WASM_OOM = /Cannot allocate Wasm memory|WebAssembly\.Memory\(\): could not allocate memory/;

export const KILL_GRACE_MS = 2000;
export const KILL_HARD_MS = 5000;

const descIds = new WeakMap<OpenFile, number>();
let nextDescId = 1;

function descId(file: OpenFile): number {
  const id = descIds.get(file) ?? nextDescId++;
  descIds.set(file, id);
  return id;
}

export function inheritedFds(fds: FdTable): InheritedFd[] {
  return fds
    .numbers()
    .filter((fd) => {
      const { held, heldMeta } = fds.get(fd).file;
      return fd > 2 && (!held || (heldMeta && 'dir' in heldMeta));
    })
    .map((fd): InheritedFd => {
      const open = fds.get(fd);
      const access = open.file.pathOnly
        ? PATH_ONLY
        : !open.file.write
          ? 0
          : !open.file.read
            ? 1
            : 2;
      const flags = access | ((fds.statusFlags(fd) ?? 0) & STATUS_FLAGS);
      const kind =
        open.file instanceof KernelSocket || isDatagram(open.file)
          ? 'socket'
          : kernelFdKind(open.file);
      const meta = open.file.heldMeta;
      return {
        fd,
        kind,
        ...(meta && 'dir' in meta ? { dir: meta.dir } : {}),
        ...(kind === 'device' && meta && 'device' in meta ? { device: meta } : {}),
        flags,
        ...(fds.closesOnExec(fd) ? { cloexec: true } : {}),
        ...(kind === 'stream' ? { desc: descId(open) } : {}),
        ...(open.file.fifo ? { fifo: open.file.fifo } : {}),
      };
    });
}

interface WorkerSays {
  type?: string;
  code?: unknown;
  message?: unknown;
  unused?: Uint8Array;
  thread?: WasmThread;
  id?: unknown;
  how?: unknown;
}

class Dying {
  ending: { code: number; sig: number } | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private hard: ReturnType<typeof setTimeout> | undefined;
  private busy = 0;
  private finish: (() => void) | undefined;

  start(code: number, sig: number, header: Int32Array, process: WasmProcess, finish: () => void) {
    if (this.ending) return;
    this.ending = { code, sig };
    this.finish = finish;
    this.hard = setTimeout(finish, KILL_HARD_MS);
    this.arm();
    Atomics.store(header, SAB_I_KILLED, code);
    headerNotified(header, SAB_I_KILLED);
    process.die();
  }

  serve<T>(req: SyncSabDispatchRequest, work: () => Promise<T>): Promise<T> {
    return this.ending && isWasmSyscall(req) ? work() : this.serving(work);
  }

  async serving<T>(work: () => Promise<T>): Promise<T> {
    this.busy++;
    clearTimeout(this.timer);
    try {
      return await work();
    } finally {
      this.busy--;
      this.arm();
    }
  }

  private arm(): void {
    clearTimeout(this.timer);
    if (this.busy === 0 && this.finish) this.timer = setTimeout(this.finish, KILL_GRACE_MS);
  }

  clear(): void {
    clearTimeout(this.timer);
    clearTimeout(this.hard);
  }

  status(reported: unknown): [number, number | undefined] {
    if (this.ending) return [this.ending.code, this.ending.sig];
    return [typeof reported === 'number' ? reported : CRASHED, undefined];
  }
}

interface ThreadSignals {
  header: Int32Array;
  interrupt: AbortController;
  live: () => boolean;
  call: object | undefined;
}

function killThread(thread: ThreadSignals | undefined, caught: number, sig: number): boolean {
  if (!thread) return false;
  const held = (Atomics.load(thread.header, SAB_I_BLOCKED) & sigbit(sig)) !== 0;
  if (!held && (caught & sigbit(sig)) === 0) return false;
  Atomics.or(thread.header, SAB_I_SIGNALS, sigbit(sig));
  Atomics.notify(thread.header, SAB_I_SIGNALS);
  headerNotified(thread.header, SAB_I_SIGNALS, sigbit(sig));
  if (!held) interruptThread(thread);
  return true;
}

function interruptThread(thread: ThreadSignals): void {
  const blocked = thread.interrupt;
  thread.interrupt = new AbortController();
  blocked.abort();
}

function unblockedThread(
  threads: Map<number, ThreadSignals>,
  sig: number,
  where: (thread: ThreadSignals) => boolean
): number | undefined {
  for (const [tid, thread] of threads) {
    const blocked = Atomics.load(thread.header, SAB_I_BLOCKED) & sigbit(sig);
    if (blocked === 0 && where(thread)) return tid;
  }
  return undefined;
}

function takes({ header, call }: ThreadSignals): boolean {
  return call !== undefined && Atomics.load(header, SAB_I_TAKES) !== 0 && !headerWatched(header);
}

function certainThread(
  threads: Map<number, ThreadSignals>,
  sig: number,
  caught: boolean
): number | undefined {
  if (caught) return unblockedThread(threads, sig, takes);
  return unblockedThread(threads, sig, (t) => t.call !== undefined || headerWatched(t.header));
}

function unshare(header: Int32Array, threads: Map<number, ThreadSignals>, sig: number): boolean {
  if (unblockedThread(threads, sig, (thread) => thread.live()) === undefined) return false;
  return (Atomics.and(header, SAB_I_SIGNALS, ~sigbit(sig)) & sigbit(sig)) !== 0;
}

function handShared(header: Int32Array, thread: ThreadSignals): void {
  if (takes(thread) && takeShared(header, thread.header)) interruptThread(thread);
}

function threadCalls<A extends unknown[], T>(
  header: Int32Array,
  thread: ThreadSignals,
  dispatch: (...args: A) => Promise<T>
): (...args: A) => Promise<T> {
  return (...args) => {
    const call = {};
    thread.call = call;
    handShared(header, thread);
    return dispatch(...args).finally(() => {
      if (thread.call === call) thread.call = undefined;
    });
  };
}

type ThreadHooks = Pick<
  WasmProcessOptions,
  'threadKill' | 'threadAlive' | 'certainThread' | 'onShared' | 'unshare' | 'onSigwait'
>;

function threadHooks(
  threads: ThreadTable<ThreadSignals>,
  header: Int32Array,
  caught: () => number
): ThreadHooks {
  return {
    threadKill: (tid, sig) => killThread(threads.get(tid), caught(), sig),
    threadAlive: (tid) => threads.alive(tid),
    certainThread: (sig, caught) => certainThread(threads, sig, caught),
    onShared: (sig) => {
      for (const thread of threads.values()) Atomics.notify(thread.header, SAB_I_SIGNALS);
      return unblockedThread(threads, sig, () => true) !== undefined;
    },
    unshare: (sig) => unshare(header, threads, sig),
    onSigwait: (sigs) => {
      Atomics.store(header, SAB_I_AWAITED, sigs);
      headerNotified(header, SAB_I_AWAITED);
      for (const thread of threads.values()) handShared(header, thread);
    },
  };
}

function pendingIn(header: Int32Array, first?: boolean): number {
  if (first === undefined) return threadPending(header);
  return Atomics.load(header, first ? SAB_I_FIRST : SAB_I_SIGNALS);
}

function unblocked(header: Int32Array): number {
  return threadPending(header) & ~Atomics.load(header, SAB_I_BLOCKED);
}

function processCall(
  process: WasmProcess,
  req: SyncSabDispatchRequest,
  setup: SpawnLane | undefined,
  cancelled?: AbortSignal,
  block?: () => void,
  inThread = false
): Promise<SyncFsResult> {
  const abort = callAbort(req);
  const signal = abort && cancelled ? AbortSignal.any([cancelled, abort]) : (abort ?? cancelled);
  if (req.op === 'spawn-step' && req.rootVersion !== undefined && isWasmSyscall(req.step)) {
    req = { ...req, step: { ...req.step, rootVersion: req.rootVersion } };
  }
  if (req.op === 'spawn-enter' || req.op === 'spawn-step' || req.op === 'spawn-leave') {
    return setup
      ? setup.serve(req, signal)
      : Promise.resolve({ ok: false, errno: 'ENOSYS', message: 'not a WASI worker' });
  }
  return isWasmSyscall(req)
    ? process.syscall(req, signal, block, undefined, inThread)
    : dispatchSyncFs(req, undefined, signal);
}

function workerCalls(
  process: WasmProcess,
  token: string,
  dying: Dying,
  abi: Program['abi'],
  { atRoot, argv0, messages }: SpawnWasmOptions,
  thread?: ThreadSignals
) {
  const setup =
    abi === 'wasi'
      ? new SpawnLane(
          (attrs, cwd) => process.spawnFrame(attrs, cwd),
          (req, cred, signal) => dispatchSyncFs({ ...req, token }, cred, signal)
        )
      : undefined;
  return {
    dispatch: async (req: SyncSabDispatchRequest, block?: () => void) => {
      const result = await dying.serve(req, async () => {
        const hook = 'path' in req && testSyscallHook();
        if (hook)
          await hook({
            pid: process.pid,
            op: 'path-request',
            path: req.path,
            request: req.op,
            ...(req.op === 'hold' && req.mode !== undefined && { holdMode: req.mode }),
            onBlock: () => {},
          });
        const run = () =>
          processCall(
            process,
            req,
            setup,
            thread && threadCancel(thread),
            block,
            thread !== undefined
          );
        if (req.rootVersion === undefined) return run();
        const step = req.op === 'spawn-step' ? req.step : req;
        if (isWasmSyscall(step)) return run();
        if (!atRoot) return { ok: false as const, errno: 'ENOENT', message: 'no proc root' };
        return atRoot(req.rootVersion, run).catch(toErrno);
      });
      messages?.answered(argv0, process.pid, req, result);
      return result;
    },
    close: () => void setup?.close(),
  };
}

function threadSignalsOf(sab: SharedArrayBuffer, thread: WasmThread): ThreadSignals {
  const { tid, ids, blocked } = thread;
  const header = new Int32Array(sab, 0, SAB_HEADER_I32);
  if (blocked) storeBlocked(header, blocked);
  const live = () => holdsThread(new Int32Array(ids), tid);
  return { header, interrupt: new AbortController(), live, call: undefined };
}

function threadCancel(thread: ThreadSignals): AbortSignal {
  return unblocked(thread.header) !== 0 ? AbortSignal.abort() : thread.interrupt.signal;
}

const asyncFanout = new WeakMap<Int32Array, Set<Int32Array>>();

function notifiers(header: Int32Array): {
  onPending(sig: number, first?: boolean): void;
  onAsync(): void;
} {
  return {
    onPending(sig, first = false) {
      const word = first ? SAB_I_FIRST : SAB_I_SIGNALS;
      Atomics.or(header, word, sigbit(sig));
      Atomics.notify(header, SAB_I_SIGNALS);
      headerNotified(header, word, sigbit(sig));
    },
    onAsync() {
      for (const at of [header, ...(asyncFanout.get(header) ?? [])]) {
        Atomics.add(at, SAB_I_ASYNC, 1);
        Atomics.notify(at, SAB_I_ASYNC);
        headerNotified(at, SAB_I_ASYNC);
      }
    },
  };
}

function publishStops(process: WasmProcess, header: Int32Array): void {
  process.onState((state) => {
    Atomics.store(header, SAB_I_STOP, state === 'stopped' ? 1 : 0);
    Atomics.notify(header, SAB_I_STOP);
    headerNotified(header, SAB_I_STOP);
  });
}

function transferOf(opts: SpawnWasmOptions, lane: JsLane | undefined): Transferable[] {
  const transfer: Transferable[] = opts.fork ? [opts.fork.memory.buffer as ArrayBuffer] : [];
  return lane ? [...transfer, lane.port] : transfer;
}

function openLane(
  token: string,
  dispatch: (req: SyncSabDispatchRequest) => Promise<SyncFsResult>
): { lane: JsLane; dispose(): void } {
  const sab = new SharedArrayBuffer(SAB_HEADER_BYTES + SAB_DEFAULT_WINDOW_BYTES);
  const { port1, port2 } = new MessageChannel();
  const responder = attachSyncSabResponder(port1, sab, token, { dispatch });
  port1.start();
  return {
    lane: { sab, port: port2 },
    dispose() {
      responder.dispose();
      port1.close();
    },
  };
}

export function processInit(
  opts: SpawnWasmOptions,
  sab: SharedArrayBuffer,
  umask: number,
  cred: Cred,
  lane: JsLane | undefined
): ProcessInitMsg {
  const base = {
    type: WASM_PROCESS_INIT,
    pid: opts.shownPid ?? opts.pid,
    argv0: opts.argv0,
    args: opts.args,
    env: opts.env,
    cwd: opts.cwd,
    hostname: opts.hostname,
    ...(opts.boot !== undefined ? { boot: opts.boot } : {}),
    dmi: opts.dmi,
    sab,
    umask,
    cred,
    ...(opts.changes ? { changes: opts.changes } : {}),
    ...heldInit(opts),
    ...(opts.owners ? { owners: true } : {}),
    ...(opts.links !== undefined ? { links: true } : {}),
    ...(opts.confined?.folders.has('/etc') === false ? { noEtc: true as const } : {}),
    ...(opts.ppid !== undefined ? { ppid: opts.ppid } : {}),
  } as const;
  if (opts.program.abi === 'js') {
    return {
      ...base,
      program: opts.program,
      fds: inheritedFds(opts.fds),
      lane,
    };
  }
  return {
    ...base,
    program: opts.program,
    ...(opts.fork ? { fork: opts.fork } : { fds: inheritedFds(opts.fds) }),
  };
}

function workerInit(
  opts: SpawnWasmOptions,
  sab: SharedArrayBuffer,
  process: WasmProcess,
  lane?: JsLane
): ProcessInitMsg {
  const init = processInit(opts, sab, process.umask, copyCred(process.cred), lane);
  const slots = process.directorySlots;
  if (slots) init.directorySlots = slots;
  return init;
}

function inherited(
  opts: SpawnWasmOptions
): Pick<
  WasmProcessOptions,
  | 'ignored'
  | 'dispositions'
  | 'umask'
  | 'limits'
  | 'prlimitTarget'
  | 'cred'
  | 'dumpable'
  | 'boot'
  | 'dmi'
> {
  return {
    ...(opts.ignored ? { ignored: opts.ignored } : {}),
    ...(opts.dispositions ? { dispositions: opts.dispositions } : {}),
    ...(opts.boot !== undefined ? { boot: opts.boot } : {}),
    dmi: opts.dmi,
    ...(opts.umask !== undefined ? { umask: opts.umask } : {}),
    ...(opts.limits ? { limits: opts.limits } : {}),
    ...(opts.prlimitTarget ? { prlimitTarget: opts.prlimitTarget } : {}),
    ...(opts.cred ? { cred: opts.cred } : {}),
    ...(opts.dumpable === false && { dumpable: false }),
  };
}

function heldBy(
  process: WasmProcess,
  holds: HeldPaths,
  { held, replacements }: Pick<SpawnWasmOptions, 'held' | 'replacements'>
): void {
  process.execed = () => held?.execed(holds);
  process.keptPath = (path) => holds.keptAt(path)?.hidden;
  process.keptHandle = (handle) => holds.keptFor(handle)?.hidden ?? holds.pathOf(handle);
  process.holdsHandle = (handle) => holds.holdsHandle(handle);
  process.handleAccess = (handle) => holds.accessOf(handle);
  process.handleIdentity = (handle) => holds.heldIdentity(handle);
  process.handleRef = holds.refOf.bind(holds);
  process.handleReplaced = holds.isReplaced.bind(holds);
  if (replacements) process.replacements = replacements;
}

function holdingToken(
  opts: SpawnWasmOptions,
  holds: HeldPaths,
  process: WasmProcess,
  caller: {
    cred: () => Cred;
    umask: () => number;
    created: Created;
    holdsKept: (path: string) => Promise<boolean>;
  }
): string {
  return mintSyncFsToken({
    ...(opts.owners ? caller : { umask: caller.umask }),
    made: process.made,
    directoryPath: (fd, id, signal) => process.directoryPath(fd, id, signal),
    ...(opts.dac ? { dac: opts.dac, pid: opts.pid, created: caller.created } : {}),
    settles: opts.dac?.enforcing === true && opts.unsettled !== undefined,
    ...(opts.links !== undefined ? { links: opts.links } : {}),
    ...(opts.fresh ? { fresh: (path: string) => opts.fresh?.(path, caller.umask()) } : {}),
    ...(opts.source ? { source: opts.source } : {}),
    ...(opts.replacements ? { replacements: opts.replacements } : {}),
    ...(opts.changes ? { changes: new ChangeView(opts.changes) } : {}),
    fs: opts.fs,
    noLinks: opts.noLinks,
    acts: opts.acts,
    claims: opts.claims,
    ...(opts.confined ? { confined: opts.confined } : {}),
    cwd: opts.cwd,
    holdsMount: opts.holdsMount,
    ...(opts.statfs ? { statfs: opts.statfs } : {}),
    ...(opts.renames ? { renames: opts.renames } : {}),
    ...(opts.fileId ? { fileId: opts.fileId } : {}),
    mountedExtent: opts.mountedExtent,
    ...(opts.announceHold ? { announceHold: opts.announceHold } : {}),
    ...(opts.renameSeq ? { renameSeq: opts.renameSeq } : {}),
    ...(opts.program.abi === 'wasi' && { preopened: opts.fds.preopened.bind(opts.fds) }),
    hold: holds.hold.bind(holds),
    synced: (path) => process.untilDead(Promise.resolve(opts.synced?.(path))),
    saved: async (quiet) => {
      const saving = holds.takeSaving();
      if (saving === undefined) return;
      await process.untilDead(saving).catch(async (err: unknown) => {
        if (!quiet) throw err;
        await process.unsaved(err);
      });
    },
    accessOf: (handle) => holds.accessOf(handle),
    heldRef: holds.refOf.bind(holds),
    boundIno: holds.boundIno.bind(holds),
    retired: holds.isRetired.bind(holds),
    replaced: holds.isReplaced.bind(holds),
    heldIdentity: holds.heldIdentity.bind(holds),
    trust: holds.trust.bind(holds),
    keptFor: (handle) => holds.keptFor(handle),
    heldAt: (handle) => holds.pathOf(handle),
    unlinked: (path) => holds.keptAt(path),
    gate: (path, op) =>
      opts.unlinkGate && holds.holding(path) ? opts.unlinkGate.run(holds.keyOf(path), op) : op(),
    own: (path, op) => holds.own(path, op),
    revoked: (path) => holds.isRevoked(path),
    renamed: (from, to) => holds.renamed(from, to),
  });
}

type Hears = (data: WorkerSays | undefined, from?: WasmWorkerLike) => void;

function settling({ unsettled }: SpawnWasmOptions, handle: Hears): Hears {
  return (data, from) => {
    if (data?.type !== WASM_SETTLE) return handle(data, from);
    const id = String(data.id);
    if (data.how === 'asks') unsettled?.asks(id);
    else void unsettled?.settle(id, data.how === 'asked').catch(() => undefined);
  };
}

function ended(token: string, { unsettled }: SpawnWasmOptions): void {
  revokeSyncFsToken(token);
  void unsettled?.ended(token);
}

function linksOf(opts: SpawnWasmOptions): { links?: number } {
  return opts.links === undefined ? {} : { links: opts.links };
}

function told({
  messages,
  messagesShown,
  argv0,
  pid,
}: SpawnWasmOptions): Partial<WasmProcessOptions> {
  if (!messages) return {};
  return {
    unheard: messages.unheard,
    unsaved: ({ code, message }) =>
      messages.answered(argv0, pid, { op: 'close' }, { ok: false, errno: code, message }),
    ...(messagesShown ? { messages: () => ({ messages: messages.text() }) } : {}),
  };
}

function clipboardName(opts: SpawnWasmOptions): { clipboardName?: string } {
  return opts.program.abi === 'js' ? {} : { clipboardName: opts.argv0 };
}

function embedderOptions(opts: SpawnWasmOptions): Partial<WasmProcessOptions> {
  if (!opts.embedder) return {};
  return {
    embedder: opts.embedder.broker,
    embedderSession: opts.embedder.session,
    embedderName: opts.argv0,
    ...clipboardName(opts),
  };
}

type EndHooks = Pick<WasmProcessOptions, 'exitNow'> &
  Required<Pick<WasmProcessOptions, 'exitSignal' | 'replaced'>>;

export function processOptions(
  opts: SpawnWasmOptions,
  header: Int32Array,
  hooks: Pick<WasmProcessOptions, 'raise' | keyof ThreadHooks> & EndHooks,
  created: Created
): WasmProcessOptions {
  return {
    ...inherited(opts),
    entering: opts.entering,
    entered: opts.entered,
    directoryTickets: DirectoryTickets.forGlue(opts.program, opts.fds),
    perCallNonblock: opts.program.abi === 'js',
    atRoot: opts.atRoot,
    ...(opts.owners ? { owners: true } : {}),
    ...(opts.sealed ? { sealed: opts.sealed } : {}),
    dlAllowed: opts.dlAllowed,
    ...(opts.outputFilter ? { outputFilter: opts.outputFilter } : {}),
    ...(opts.clipboard ? { clipboard: opts.clipboard, ...clipboardName(opts) } : {}),
    ...embedderOptions(opts),
    devices: opts.devices,
    ...(opts.readonlyAt ? { readonlyAt: opts.readonlyAt } : {}),
    ...(opts.source ? { source: opts.source } : {}),
    synced: opts.synced,
    noLinks: opts.noLinks,
    acts: opts.acts,
    claims: opts.claims,
    confined: opts.confined,
    ...(opts.dac ? { guard: { dac: opts.dac, fs: opts.fs, created, ...linksOf(opts) } } : {}),
    ...(opts.identity ? { identity: opts.identity } : {}),
    ...(opts.onSyscall ? { onSyscall: opts.onSyscall } : {}),
    ...(opts.durable ? { durable: opts.durable } : {}),
    ...(opts.settling ? { settling: opts.settling } : {}),
    ...heldHooks(opts),
    spawner: opts.spawner,
    forker: opts.forker,
    ...(opts.fork?.dl ? { dl: opts.fork.dl } : {}),
    fs: opts.fs,
    kill: opts.kill,
    ...(opts.writesBack ? { writesBack: opts.writesBack } : {}),
    processes: opts.processes,
    ...told(opts),
    reservePid: opts.reservePid,
    ...(opts.sudo ? { sudo: opts.sudo } : {}),
    ...(opts.visudo ? { visudo: opts.visudo } : {}),
    ...(opts.crontab ? { crontab: opts.crontab } : {}),
    openFiles: opts.openFiles,
    ...(opts.nodes ? { nodes: opts.nodes } : {}),
    mounts: opts.mounts,
    binfmts: opts.binfmts,
    ...(opts.mount ? { mount: opts.mount } : {}),
    ...(opts.umount ? { umount: opts.umount } : {}),
    jobs: opts.jobs,
    ptys: opts.ptys,
    net: opts.net,
    http: opts.http,
    locks: opts.locks,
    fifos: opts.fifos,
    ...(opts.sems ? { sems: opts.sems } : {}),
    watches: opts.watches,
    onReap: opts.onReap,
    resolver: opts.resolver,
    ...notifiers(header),
    onTimer: (which) => {
      Atomics.or(header, SAB_I_TIMERS, 1 << which);
      headerNotified(header, SAB_I_TIMERS, 1 << which);
    },
    hasPending: () => unblocked(header) !== 0 || Atomics.load(header, SAB_I_TIMERS) !== 0,
    raise: hooks.raise,
    threadKill: hooks.threadKill,
    threadAlive: hooks.threadAlive,
    certainThread: hooks.certainThread,
    onShared: hooks.onShared,
    unshare: hooks.unshare,
    onSigwait: hooks.onSigwait,
    ...(hooks.exitNow ? { exitNow: hooks.exitNow } : {}),
    exitSignal: hooks.exitSignal,
    replaced: hooks.replaced,
    ...(opts.program.abi === 'wasi' || opts.program.abi === 'js'
      ? { pendingBits: (first) => pendingIn(header, first) }
      : {}),
    ...(opts.program.abi === 'wasi'
      ? { blockedBits: () => Atomics.load(header, SAB_I_BLOCKED) }
      : {}),
  };
}

export function threadInit(
  opts: SpawnWasmOptions,
  program: WasmThreadInitMsg['program'],
  sab: SharedArrayBuffer,
  cred: WasmProcess['cred'],
  thread: WasmThread,
  main: SharedArrayBuffer
): WasmThreadInitMsg {
  return {
    type: WASM_THREAD_INIT,
    pid: opts.shownPid ?? opts.pid,
    program,
    argv0: opts.argv0,
    args: opts.args,
    env: opts.env,
    cwd: opts.cwd,
    ...(opts.boot !== undefined ? { boot: opts.boot } : {}),
    dmi: opts.dmi,
    sab,
    cred: copyCred(cred),
    owners: opts.owners === true,
    ...(opts.links !== undefined ? { links: true } : {}),
    ...(opts.confined?.folders.has('/etc') === false ? { noEtc: true as const } : {}),
    ...(opts.changes ? { changes: opts.changes } : {}),
    ...heldInit(opts),
    ...(opts.ppid !== undefined ? { ppid: opts.ppid } : {}),
    thread,
    signals: main,
  };
}

class EndingWorkers {
  private readonly done = new Set<WasmWorkerLike>();
  private readonly still = new Set<Promise<void>>();
  private readonly dying: Dying;
  private readonly who: string;
  constructor(dying: Dying, who: string) {
    this.dying = dying;
    this.who = who;
  }

  said<T>(worker: WasmWorkerLike, code: T): T {
    this.done.add(worker);
    return code;
  }

  readonly end = (worker: WasmWorkerLike): void => {
    const over = worker.terminate(this.who);
    if (!over || (this.done.has(worker) && !this.dying.ending)) return;
    this.still.add(over);
    void over.then(() => this.still.delete(over));
  };

  async gone(): Promise<void> {
    await Promise.all(this.still);
  }
}

class Exit {
  private readonly cut = Promise.withResolvers<void>();
  private readonly process: WasmProcess;
  private readonly workers: EndingWorkers;
  private running = false;

  constructor(process: WasmProcess, workers: EndingWorkers) {
    this.process = process;
    this.workers = workers;
  }

  signal(sig: number): void {
    if (this.running && this.process.endsOn(sig)) this.cut.resolve();
  }

  start(
    saving: ReadonlyArray<Promise<void> | undefined>,
    settle: (status: number) => void,
    code: number
  ): void {
    this.running = true;
    const saved = saving.map((one) => one?.catch(lost));
    const over = Promise.all([this.process.exit().catch(() => undefined), ...saved]);
    void Promise.race([over, this.cut.promise])
      .then(() => this.workers.gone())
      .then(() => settle(code & 0xff));
  }
}

type Listener = (event: MessageEvent) => void;

function listen(worker: WasmWorkerLike, onMessage: Listener, onError: Listener): () => void {
  worker.addEventListener('message', onMessage);
  worker.addEventListener('error', onError);
  return () => {
    worker.removeEventListener('message', onMessage);
    worker.removeEventListener('error', onError);
  };
}

type Saving = ReadonlyArray<Promise<void> | undefined>;

class Lease {
  private saving: Saving | undefined;
  private readonly release: () => Saving;

  constructor(release: () => Saving) {
    this.release = release;
  }

  get over(): boolean {
    return this.saving !== undefined;
  }

  end(): Saving {
    this.saving ??= this.release();
    return this.saving;
  }
}

function readiness(abi: string | undefined): PromiseWithResolvers<boolean> {
  const ready = Promise.withResolvers<boolean>();
  if (abi === 'js') ready.resolve(true);
  return ready;
}

function outOfMemory(opts: SpawnWasmOptions, data: WorkerSays | undefined): boolean {
  if (data?.type !== WASM_PROCESS_ERROR || !WASM_OOM.test(String(data.message))) return false;
  if (!opts.onOom?.(data.unused)) {
    opts.onError?.(
      `${opts.argv0}: cannot allocate memory for a new process (too many processes at once)`
    );
  }
  return true;
}

function workerError(event: MessageEvent): string {
  return String((event as unknown as ErrorEvent).message ?? 'worker error');
}

class CrashSlot {
  status: [number, number?] | undefined;
  reported = false;
  private readonly report: (message: string) => Promise<void>;
  constructor(report: (message: string) => Promise<void>) {
    this.report = report;
  }

  take(status: [number, number?], message: string, finish: (code: number, sig?: number) => void) {
    if (this.status) return;
    this.status = status;
    const done = (): void => {
      this.reported = true;
      finish(...status);
    };
    void this.report(message).then(done, done);
  }
}

async function crashReport(
  process: WasmProcess,
  onError: ((message: string) => void) | undefined,
  message: string
): Promise<void> {
  if (!(await process.complain(message))) onError?.(message);
}

function numbered({ fds, program }: SpawnWasmOptions): FdTable {
  fds.floor = hasGlue(program) ? GLUE_FLOOR : 0;
  return fds;
}

export function spawnWasmProcess(opts: SpawnWasmOptions): WasmProcessHandle {
  const { promise: ready, resolve: started } = readiness(opts.program.abi);
  const sab = new SharedArrayBuffer(SAB_HEADER_BYTES + SAB_DEFAULT_WINDOW_BYTES);
  const header = new Int32Array(sab, 0, SAB_HEADER_I32);
  const blocked = opts.fork?.wasi?.blocked ?? opts.blocked;
  if (blocked && anyBlocked(blocked) && opts.program.abi === 'wasi') storeBlocked(header, blocked);
  const threadSignals = new ThreadTable<ThreadSignals>(opts.program.abi === 'wasi');
  const created = new Created(opts.claims);
  const process: WasmProcess = new WasmProcess(
    opts.pid,
    numbered(opts),
    processOptions(
      opts,
      header,
      {
        raise: (sig, info, first) => signal(sig, info, first),
        ...threadHooks(threadSignals, header, () => process.signalMasks().caught),
        ...(opts.program.abi === 'js'
          ? {
              exitNow: (code: number) => exitNow(code),
              exitSignal: (sig: number) => queueMicrotask(() => finish(128 + sig, sig)),
            }
          : { exitSignal: (sig: number) => terminate(128 + sig, sig) }),
        replaced: () => holding.end() && finish,
      },
      created
    )
  );
  publishStops(process, header);
  const nofile = publishNofile(process, header, threadSignals);
  const holds = new HeldPaths();
  opts.held?.add(holds);
  const token = holdingToken(opts, holds, process, {
    cred: () => process.cred,
    umask: () => process.umask,
    created,
    holdsKept: async (path) =>
      path.includes(`/${UNLINKED_DIR}/`) && (holds.keeps(path) || (await process.holds(path))),
  });
  heldBy(process, holds, opts);
  const worker = opts.createWorker();
  const dying = new Dying();
  const workers = new EndingWorkers(dying, `${opts.argv0} (pid ${opts.shownPid ?? opts.pid})`);
  const { dispatch, close } = workerCalls(process, token, dying, opts.program.abi, opts);
  const clocks = new ProcessClocks(sab, opts.program.abi !== 'js', process);
  const responder = attachSyncSabResponder(worker, sab, token, {
    dispatch: clocks.timed(undefined, dispatch),
  });
  const lane = opts.program.abi === 'js' ? openLane(token, dispatch) : undefined;
  const jsThreads = jsThreadsOf(opts, process, token, dispatch, clocks, header, workers.end);

  const { promise: exited, resolve: settle } = Promise.withResolvers<number>();
  let done = false;
  let cpu: CpuLimit | undefined;
  const crash = new CrashSlot((message) => crashReport(process, opts.onError, message));
  let endedBy: number | undefined;
  const exit = new Exit(process, workers);

  const holding = new Lease(() => {
    deafen();
    for (const tid of [...threads.keys()]) endThread(tid);
    for (const part of [threadSignals, jsThreads]) part?.close();
    close();
    for (const link of [responder, lane]) link?.dispose();
    ended(token, opts);
    const saving = opts.held?.ended(holds) ?? [];
    workers.end(worker);
    return saving;
  });

  const finish = (code: number, sig?: number): void => {
    if (done) return void exit.signal(SIG.KILL);
    if (crash.status && !crash.reported) return;
    done = true;
    started(true);
    cpu?.stop();
    clocks.freeze();
    dying.clear();
    endedBy = sig ?? process.execTermsig;
    exit.start(holding.end(), settle, code);
  };
  const exitNow = (code: number): void => {
    queueMicrotask(() => finish(...dying.status(workers.said(worker, code))));
  };
  const handle = settling(opts, (data, from = worker): void => {
    if (data?.type === WASM_PROCESS_READY) {
      started(true);
    } else if (outOfMemory(opts, data)) {
      started(false);
      finish(NO_MEMORY);
    } else if (data?.type === WASM_PROCESS_EXIT) {
      finish(...dying.status(workers.said(from, data.code)));
    } else if (data?.type === WASM_PROCESS_ERROR) {
      const status = dying.status(data.code);
      if (dying.ending) finish(...status);
      else crash.take(status, String(data.message), finish);
    } else if (data?.type === WASM_THREAD_SPAWN && data.thread) {
      spawnThread(data.thread);
    } else if (data?.type === JS_THREAD_SPAWN && jsThreads) {
      jsThreads.spawn(data as unknown as JsThreadSpawnMsg);
    }
  });
  const onMessage = (event: MessageEvent): void => handle(event.data as WorkerSays | undefined);
  const onError = (event: MessageEvent): void => {
    event.preventDefault();
    crash.take([CRASHED], workerError(event), finish);
  };
  const deafen = listen(worker, onMessage, onError);
  const threads = new Map<number, () => void>();
  const endThread = (tid: number): void => {
    const end = threads.get(tid);
    threads.delete(tid);
    clocks.threadEnded(tid);
    process.threadEnded(tid);
    end?.();
  };
  const spawnThread = (thread: WasmThread): void => {
    const { program } = opts;
    if (done || program.abi === 'js') return;
    if (threads.size >= WASM_MAX_THREADS - 1) {
      opts.onError?.(`more than ${WASM_MAX_THREADS} threads`);
      finish(CRASHED);
      return;
    }
    const { tid } = thread;
    const tsab = new SharedArrayBuffer(SAB_HEADER_BYTES + SAB_DEFAULT_WINDOW_BYTES);
    const tw = opts.createWorker();
    const tsignals = threadSignalsOf(tsab, thread);
    nofile(tsignals.header);
    threadSignals.set(tid, tsignals);
    const calls = workerCalls(process, token, dying, program.abi, opts, tsignals);
    const followed = threadCalls(header, tsignals, calls.dispatch);
    const tresponder = attachSyncSabResponder(tw, tsab, token, {
      dispatch: clocks.timed(clocks.thread(tid, tsab), followed),
    });
    const onThreadMessage = (event: MessageEvent): void => {
      const data = event.data as WorkerSays | undefined;
      if (data?.type === WASM_THREAD_EXIT) endThread(workers.said(tw, tid));
      else handle(data, tw);
    };
    const deafenThread = listen(tw, onThreadMessage, onError);
    threads.set(tid, () => {
      threadSignals.delete(tid);
      deafenThread();
      calls.close();
      tresponder.dispose();
      workers.end(tw);
    });
    tw.postMessage(threadInit(opts, program, tsab, process.cred, thread, sab));
  };
  worker.postMessage(workerInit(opts, sab, process, lane?.lane), transferOf(opts, lane?.lane));
  const terminate = (code: number, sig: number): void => {
    if (opts.program.abi !== 'wasi' || done || holding.over) finish(code, sig);
    else dying.start(code, sig, header, process, () => finish(code, sig));
  };
  const signal = (sig: number, info?: SigInfo, first?: boolean): void => {
    exit.signal(sig);
    if (process.signal(sig, info, first) === 'terminate')
      terminate(sig === SIG.KILL ? 137 : 128 + sig, sig);
  };
  const kill = (code = 137): void =>
    finish(code, code > 128 && code < 160 ? code - 128 : undefined);
  cpu = cpuLimit(clocks, process, signal, opts.cpuSpent, () => done);
  return {
    pid: opts.pid,
    exited,
    ready,
    kill,
    signal,
    termsig: () => endedBy,
    onState: (listener) => process.onState(listener),
    memory: () => Atomics.load(header, SAB_I_MEMORY) * 65536,
    ...processViews(process, opts, header),
    writesBack: () => opts.program.abi === 'wasi' && !done && !holding.over,
    ...clockViews(clocks),
  };
}

function publishNofile(
  process: WasmProcess,
  header: Int32Array,
  threads: Map<number, ThreadSignals>
): (into: Int32Array) => void {
  const nofile = (into: Int32Array) => storeNofile(into, process.limits.soft(RLIMIT.NOFILE));
  nofile(header);
  process.limits.onChange((resource) => {
    if (resource !== RLIMIT.NOFILE) return;
    nofile(header);
    for (const thread of threads.values()) nofile(thread.header);
  });
  return nofile;
}

function cpuLimit(
  clocks: ProcessClocks,
  process: WasmProcess,
  signal: (sig: number) => void,
  spent: number | undefined,
  ended: () => boolean
): CpuLimit {
  const limit = new CpuLimit({
    times: () => clocks.times(),
    running: () => clocks.running(),
    limits: process.limits,
    signal: (sig) => signal(sig),
    spent,
  });
  if (ended()) limit.stop();
  return limit;
}

function jsThreadsOf(
  opts: SpawnWasmOptions,
  process: WasmProcess,
  token: string,
  dispatch: (req: SyncSabDispatchRequest, block?: () => void) => Promise<SyncFsResult>,
  clocks: ProcessClocks,
  header: Int32Array,
  endWorker: (worker: WasmWorkerLike) => void
): JsThreads | undefined {
  if (opts.program.abi !== 'js') return undefined;
  const wakes = new Set<Int32Array>();
  asyncFanout.set(header, wakes);
  const threads = new JsThreads({
    wakes,
    cap: jsThreadCap(opts.env),
    createWorker: opts.createWorker,
    endWorker,
    init: (sab, lane) =>
      processInit(opts, sab, process.umask, copyCred(process.cred), lane) as JsProcessInitMsg,
    openLane: (laneDispatch) => openLane(token, laneDispatch),
    attach: (worker, sab, threadDispatch) =>
      attachSyncSabResponder(worker, sab, token, { dispatch: threadDispatch }),
    dispatch,
    clocks,
    admission: opts.admission,
  });
  process.onState((state) => threads.stopped(state === 'stopped'));
  return threads;
}

function processViews(
  process: WasmProcess,
  opts: SpawnWasmOptions,
  header: Int32Array
): Pick<
  WasmProcessHandle,
  | 'ignoredSignals'
  | 'blockedSignals'
  | 'signalMasks'
  | 'dispositions'
  | 'umask'
  | 'limits'
  | 'cred'
  | 'dumpable'
> {
  return {
    ignoredSignals: (fork) => process.inheritable(fork),
    blockedSignals: () => (opts.program.abi === 'wasi' ? loadBlocked(header) : [0, 0]),
    signalMasks: () => process.signalMasks(),
    dispositions: () => process.dispositions(),
    umask: () => process.umask,
    limits: () => process.limits,
    cred: () => copyCred(process.cred),
    dumpable: () => process.dumpable,
  };
}

function clockViews(
  clocks: ProcessClocks
): Pick<WasmProcessHandle, 'times' | 'running' | 'threads'> {
  return {
    times: () => clocks.times(),
    running: () => clocks.running(),
    threads: () => clocks.states(),
  };
}
