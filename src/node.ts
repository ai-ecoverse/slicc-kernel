import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { MessageChannel, type MessagePort, type Worker } from 'node:worker_threads';
import { type AsyncProcessOptions, nodeAsyncHost } from './async/node-host.ts';
import { kernelSupports, supported, usersSupport } from './capabilities.ts';
import { type CdpLeaseOptions, checkedLease, leaseHook } from './cdp/lease.ts';
import type { CdpHook } from './cdp/types.ts';
import type { SudoRun, SudoRunOptions } from './client/attach.ts';
import type { MessagePortLike } from './client/protocol.ts';
import { type ServedClient, serveClient } from './client/serve-client.ts';
import { type CronClock, clockZone } from './cron/clock.ts';
import type { FacadeSpecs } from './facade/types.ts';
import type { Attestation, AttestTombstone } from './fs/attest.ts';
import type { DenialHook } from './fs/dac.ts';
import type { MetaStore } from './fs/meta.ts';
import { OpfsFs } from './fs/opfs.ts';
import type { Protection } from './fs/protect.ts';
import { Room, rootProbe } from './fs/room.ts';
import { DEFAULT_USERS, emptyWithMode, fsError, modeOption, type UsersMode } from './fs/types.ts';
import { pidOwner } from './fs/unlinked.ts';
import type {
  ConnectOptions,
  DeviceAddOptions,
  KernelDevices,
  KernelGroups,
  KernelIntegrity,
  KernelSealed,
  KernelUsers,
  RunOptions,
  RunResult,
  Terminal,
  TerminalOptions,
} from './index.ts';
import type { ClipboardHook } from './kernel/clipboard.ts';
import { type DeviceHook, devicesHook } from './kernel/devices.ts';
import { type Dmi, dmiOption } from './kernel/dmi.ts';
import { type EmbedderHook, kindsOf } from './kernel/embedder.ts';
import type { WasmWorkerLike } from './kernel/host.ts';
import type { RouteTable } from './kernel/net/routes.ts';
import { type SealedOption, sealedHooks } from './kernel/net/sealed-fetch.ts';
import type { NetworkUplink } from './kernel/net/uplink.ts';
import { quiet, signalField } from './kernel/signals.ts';
import { testRootChannel } from './kernel/test-hooks.ts';
import { Launcher, type LauncherOptions, tagOption } from './launcher.ts';
import type { HostfsGrantHook } from './mount/hostfs.ts';
import type { HostfsMountOrigin, PageMountEntry } from './mount/hostfs-origins.ts';
import { type HostfsRecords, memoryRecords } from './mount/hostfs-records.ts';
import type { MountSpec } from './mount/mount-fs.ts';
import type { ProcessMountPolicy } from './mount/syscall.ts';
import { guardedLoopback, type HostLoopback } from './node/loopback.ts';
import { isMemoryRoot, isUnlimited, memoryRoot } from './node/memory-root.ts';
import { bootWorker } from './node/worker-boot.ts';
import { diagnosing } from './node/ws-diagnose.ts';
import { signalNumber } from './serve.ts';
import type { ApproveHook, SudoReplay } from './sudo.ts';
import { systemTimeZone } from './time-zone.ts';
import { fetchTransport, type NetworkTransport } from './transport.ts';
import { withheldBy } from './withheld.ts';

export type { KernelLink, ProcessLink } from './async/link.ts';
export { type MessageLinks, type MessagePortLike, messageLinks } from './async/message-link.ts';
export type {
  AsyncProcessDeps,
  AsyncProcessEntry,
  AsyncProcessOptions,
} from './async/node-host.ts';
export { type RemoteWorkerOptions, remoteWorker } from './async/remote-worker.ts';
export {
  type AsyncTransport,
  type AsyncTransportOptions,
  createAsyncTransport,
} from './async/transport.ts';
export type { AsyncProcessInit } from './async/wire.ts';
export {
  CDP_LEASE_VERSION,
  type CdpLeaseAction,
  type CdpLeaseAdapter,
  type CdpLeaseContext,
  type CdpLeaseOptions,
  type CdpLeaseRequest,
} from './cdp/lease.ts';
export type { CdpConnection, CdpHook, CdpRequest } from './cdp/types.ts';
export {
  type AttachOptions,
  attachKernel,
  type ClientEnded,
  type ClientFetchRequest,
  type ClientFs,
  type ClientRunOptions,
  type ClientRunResult,
  type ClientTerminal,
  type ClientTerminalOptions,
  KernelCallError,
  type KernelClient,
  KernelGoneError,
  type ProcessEntry,
  type SpawnedProcess,
  type SpawnOptions,
  type SudoRun,
  type SudoRunOptions,
  type TraceBatch,
  type TraceEvent,
  type TraceExec,
  type TraceExit,
  type TraceFork,
  type TraceOptions,
  type WatchChange,
} from './client/attach.ts';
export type {
  FacadeConnection,
  FacadeHook,
  FacadeInfo,
  FacadeSpec,
  FacadeSpecs,
} from './facade/types.ts';
export type { Attestation, AttestedDir, AttestOptions, AttestTombstone } from './fs/attest.ts';
export type { Denial, DenialHook } from './fs/dac.ts';
export type {
  ConnectOptions,
  CwdMissing,
  DeviceAddOptions,
  DeviceNodeHandle,
  Ended,
  KernelDevices,
  KernelGroups,
  KernelIntegrity,
  KernelSealed,
  KernelUsers,
  NetworkUplink,
  ResolveAnswer,
  ResolveFamily,
  RouteTable,
  RunOptions,
  RunResult,
  Terminal,
  TerminalOptions,
  TerminalSignal,
} from './index.ts';
export type { ClipboardHook, ClipboardStamp } from './kernel/clipboard.ts';
export type {
  DeviceHook,
  DeviceOpenRequest,
  DeviceSignals,
  DeviceSpec,
  DeviceStamp,
  DeviceStreams,
} from './kernel/devices.ts';
export type { Dmi } from './kernel/dmi.ts';
export type {
  EmbedderHook,
  EmbedderKindPolicy,
  EmbedderReply,
  EmbedderRequest,
  EmbedderStamp,
} from './kernel/embedder.ts';
export {
  SEALED_FETCH_VERSION,
  type SealedFetchHook,
  type SealedFetchRequest,
  type SealedOption,
} from './kernel/net/sealed-fetch.ts';
export type {
  SealedAbortReason,
  SealedCaller,
  SealedHook,
  SealedRequest,
  SealedRequester,
} from './kernel/sealed.ts';
export type {
  SealedOAuthConfig,
  SealedOAuthError,
  SealedOAuthIdentity,
  SealedOAuthReply,
  SealedOAuthRequest,
  SealedOAuthState,
  SealedOAuthStatus,
} from './kernel/sealed-oauth.ts';
export type { ConnectorStamp } from './kernel/socket.ts';
export type {
  HostfsEvent,
  HostfsGrantHook,
  HostfsGrantOptions,
  HostfsPortGrant,
  HostfsRefusal,
  HostfsTransport,
} from './mount/hostfs.ts';
export { serveHostfsPort } from './mount/hostfs.ts';
export type { HostfsMountOrigin, PageMountEntry } from './mount/hostfs-origins.ts';
export type { HostfsOrigin } from './mount/hostfs-records.ts';
export type { MountEntry, MountSpec } from './mount/mount-fs.ts';
export { type ReleaseOptions, requestRelease } from './release.ts';
export type {
  ApproveHook,
  SudoAnswer,
  SudoApproval,
  SudoDenial,
  SudoEnvPathFact,
  SudoFile,
  SudoReplay,
  SudoReply,
  SudoRequest,
  SudoStdin,
} from './sudo.ts';
export type { NetworkRedirectPolicy } from './transport.ts';
export { fetchTransport, type NetworkCaller, type NetworkTransport } from './transport.ts';
export { memoryRoot };

export interface NodeKernelOptions {
  root?: FileSystemDirectoryHandle;
  meta?: MetaStore;
  ranged?: boolean;
  durable?: () => void | Promise<void>;
  modules?: string;
  commands?: { append?: readonly string[] };
  env?: Record<string, string>;
  network?: { transport?: NetworkTransport; uplink?: NetworkUplink; doh?: string | false };
  worker?: string | URL;
  driverWorker?: string | URL;
  processMounts?: ProcessMountPolicy;
  fstabRetries?: readonly number[];
  hostfs?: HostfsGrantHook;
  hostfsOrigins?: boolean;
  cdp?: CdpHook;
  cdpLease?: CdpLeaseOptions;
  facades?: FacadeSpecs;
  hostname?: string;
  dmi?: Dmi;
  timeZone?: string;
  users?: UsersMode;
  onDenial?: DenialHook;
  sealed?: SealedOption;
  clipboard?: ClipboardHook;
  requests?: EmbedderHook;
  devices?: DeviceHook;
  approve?: ApproveHook;
  protect?: Protection;
  cron?: { clock?: CronClock; poll?: boolean };
  sudo?: { clock?: { now(): number } };
  compileCache?: string | false;
  warmWorker?: boolean;
  warmWorkers?: number;
  wasmMemories?: { ceiling?: number; idleMs?: number };
  emscripten?: 'glue' | 'kernel';
  blocking?: 'sync' | 'async';
  asyncProcess?: AsyncProcessOptions;
  loopSignals?: boolean;
}

export interface NodeKernel {
  readonly root: FileSystemDirectoryHandle;
  run(argv: string[], options?: RunOptions): Promise<RunResult>;
  openTerminal(argv: string[], options?: TerminalOptions): Promise<Terminal>;
  writeFile(path: string, data: string | Uint8Array, options?: { mode?: number }): Promise<void>;
  readFile(path: string): Promise<Uint8Array>;
  chmod(path: string, mode: number): Promise<void>;
  readonly integrity: KernelIntegrity;
  readonly sealed: KernelSealed;
  attest(path: string): Promise<Attestation>;
  attest(path: string, options: { absent: 'allow' }): Promise<Attestation | AttestTombstone>;
  supports(name: string): boolean;
  connect(options?: ConnectOptions): Promise<MessagePort>;
  sudoRun(request: SudoReplay, options?: SudoRunOptions): Promise<SudoRun>;
  sudoAudit(): Promise<string[]>;
  readonly users: KernelUsers;
  readonly groups: KernelGroups;
  readonly devices: KernelDevices;
  setRoutes(routes: RouteTable): Promise<void>;
  updateTransportTraits(): Promise<boolean>;
  mount(spec: MountSpec, how?: HostfsMountOrigin): Promise<PageMountEntry>;
  umount(target: string): Promise<void>;
  mounts(): Promise<PageMountEntry[]>;
  terminate(): void;
}

function tuningOf(
  options: NodeKernelOptions
): Pick<LauncherOptions, 'wasmMemories' | 'emscripten' | 'loopSignals'> {
  return {
    ...(options.wasmMemories ? { wasmMemories: options.wasmMemories } : {}),
    ...(options.emscripten ? { emscripten: options.emscripten } : {}),
    ...(options.loopSignals === true ? { loopSignals: true } : {}),
  };
}

export interface NodeTransportOptions {
  hostLoopback?: HostLoopback;
}

export function nodeTransport(options: NodeTransportOptions = {}): NetworkTransport {
  const transport = fetchTransport({
    webSocket: true,
    webSocketHeaders: true,
    redirect: 'manual',
    streamingBodies: true,
  });
  const open = { ...transport, traits: { ...transport.traits, crossOrigin: 'any' as const } };
  return diagnosing(guardedLoopback(open, options.hostLoopback ?? false));
}

const TERMINATED = 'the kernel is terminated';
const EXIT_GRACE_MS = 50;

export const WARM_IDLE_MS = 30_000;
export const MAX_WARM_WORKERS = 64;

type MakeWorker = () => Worker;

export function warmPool(make: MakeWorker, live: Set<() => void>, idleMs = WARM_IDLE_MS, size = 1) {
  const spares: Worker[] = [];
  let idle: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const drop = (worker: Worker) => {
    const at = spares.indexOf(worker);
    if (at < 0) return;
    spares.splice(at, 1);
    if (spares.length > 0) return;
    clearTimeout(idle);
    live.delete(kill);
  };
  const kill = () => {
    for (const worker of [...spares]) {
      drop(worker);
      void worker.terminate();
    }
  };
  const fill = () => {
    while (!closed && spares.length < size) {
      let worker: Worker;
      try {
        worker = make();
      } catch {
        closed = true;
        return;
      }
      worker.unref();
      worker.once('error', () => drop(worker));
      worker.once('exit', () => drop(worker));
      spares.push(worker);
      live.add(kill);
    }
    clearTimeout(idle);
    idle = setTimeout(kill, idleMs);
    idle.unref?.();
  };
  return {
    take(): Worker {
      const worker = spares[0];
      if (worker) {
        drop(worker);
        worker.removeAllListeners('error');
        worker.removeAllListeners('exit');
        worker.ref();
      }
      setImmediate(fill);
      return worker ?? make();
    },
    close() {
      closed = true;
      kill();
    },
  };
}

export function sparesOf(options: { warmWorker?: boolean; warmWorkers?: unknown }): number {
  if (options.warmWorker === false) return 0;
  const n = options.warmWorkers ?? 1;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > MAX_WARM_WORKERS) {
    throw new TypeError(
      `createNodeKernel: warmWorkers must be an integer from 0 to ${MAX_WARM_WORKERS}`
    );
  }
  return n;
}

const INTERNALS = '--expose-internals';
let internalArgv: string[] | null | undefined;

export function narrowArgv(argv: readonly string[], message: string): string[] | null {
  const at = message.indexOf(': ');
  if (at < 0) return null;
  const bad = new Set(message.slice(at + 2).split(', '));
  const kept = argv.filter((arg) => !bad.has(arg));
  return kept.length < argv.length ? kept : null;
}

export function internalsWorker(
  make: (execArgv?: string[]) => Worker,
  argv: readonly string[] = process.execArgv
): Worker {
  internalArgv ??= [...argv, INTERNALS];
  for (let tries = 0; internalArgv !== null && tries < 2; tries++) {
    try {
      return make(internalArgv);
    } catch (err) {
      const { code, message } = err as { code?: unknown; message?: unknown };
      if (code !== 'ERR_WORKER_INVALID_EXEC_ARGV' || typeof message !== 'string') throw err;
      internalArgv = narrowArgv(internalArgv, message);
    }
  }
  internalArgv = null;
  return make();
}

export function resetInternalArgv(): void {
  internalArgv = undefined;
}

function processWorker(
  file: string | URL,
  workerData?: { compileCache: string; ownedCache?: boolean },
  internals = false
): Worker {
  const make = (execArgv?: string[]) =>
    bootWorker(
      file,
      { env: workerEnv(), ...(workerData ? { workerData } : {}), execArgv },
      new URL('./node-process-worker.cjs', import.meta.url)
    );
  return internals ? internalsWorker(make) : make();
}

export function sourceModule(source: string): { url: string; source: string; revoke(): void } {
  const url = `slicc-module:${createHash('sha256').update(source).digest('hex')}`;
  return { url, source, revoke: () => {} };
}

function warmPoolOf(
  options: NodeKernelOptions,
  file: string | URL,
  workerData: { compileCache: string; ownedCache?: boolean } | undefined,
  live: Set<() => void>
) {
  const size = sparesOf(options);
  if (size === 0) return undefined;
  return warmPool(() => processWorker(file, workerData, true), live, WARM_IDLE_MS, size);
}

function nodeWorker(
  file: string | URL,
  live: Set<() => void>,
  closed: boolean,
  workerData?: { compileCache: string; ownedCache?: boolean },
  take?: () => Worker,
  internals = false
): WasmWorkerLike {
  const errors = new Set<(event: MessageEvent) => void>();
  const messages = new Map<(event: MessageEvent) => void, (data: unknown) => void>();
  const fail = (message: string) => {
    for (const handler of [...errors]) {
      handler({ message, preventDefault() {} } as unknown as MessageEvent);
    }
  };
  const worker = closed ? undefined : (take?.() ?? processWorker(file, workerData, internals));
  let ending = false;
  if (worker) {
    const kill = () => {
      ending = true;
      void worker.terminate();
      fail(TERMINATED);
    };
    live.add(kill);
    worker.once('exit', (code) => {
      live.delete(kill);
      setTimeout(() => {
        if (!ending) fail(`the process worker exited with ${code}`);
      }, EXIT_GRACE_MS);
    });
    worker.on('error', (err) => fail(String(err)));
  } else {
    setTimeout(() => fail(TERMINATED), 0);
  }
  return {
    postMessage: (message, transfer) => worker?.postMessage(message, transfer as never),
    addEventListener(type, handler) {
      if (type === 'error') {
        errors.add(handler);
        return;
      }
      const listener = (data: unknown) => handler({ data } as MessageEvent);
      messages.set(handler, listener);
      worker?.on('message', listener);
    },
    removeEventListener(type, handler) {
      errors.delete(handler);
      const listener = messages.get(handler);
      if (listener) worker?.off('message', listener);
    },
    terminate: () => {
      ending = true;
      void worker?.terminate();
    },
  };
}

function textOf(on: ((text: string) => void) | undefined) {
  if (!on) return undefined;
  const decoder = new TextDecoder();
  return (bytes: Uint8Array) => on(decoder.decode(bytes, { stream: true }));
}

const cronLocks = new WeakMap<FileSystemDirectoryHandle, string>();

function cronLock(root: FileSystemDirectoryHandle): string {
  let lock = cronLocks.get(root);
  if (!lock) cronLocks.set(root, (lock = `slicc-kernel-cron:${crypto.randomUUID()}`));
  return lock;
}

function workerEnv(): NodeJS.ProcessEnv {
  const { NODE_COMPILE_CACHE: _inherited, ...env } = process.env;
  return env;
}

const CACHE_PREFIX = 'slicc-kernel-cc-';

function cacheDirOf(dir: unknown): { dir: string; own: boolean } | undefined {
  if (dir === false) return undefined;
  if (dir === undefined) return ownCacheDir();
  if (typeof dir !== 'string' || !isAbsolute(dir)) {
    throw new TypeError(
      'createNodeKernel: compileCache must be an absolute directory path or false'
    );
  }
  return { dir, own: false };
}

function cacheData(
  cache: { dir: string; own: boolean } | undefined
): { compileCache: string; ownedCache?: boolean } | undefined {
  if (!cache) return undefined;
  return { compileCache: cache.dir, ...(cache.own ? { ownedCache: true } : {}) };
}

function dropCache(cache: { dir: string; own: boolean } | undefined): void {
  if (!cache?.own) return;
  try {
    rmSync(cache.dir, { recursive: true, force: true });
  } catch {}
}

function ownCacheDir(
  make: () => string = privateCacheDir
): { dir: string; own: boolean } | undefined {
  try {
    return { dir: make(), own: true };
  } catch {
    return undefined;
  }
}

export { ownCacheDir };

let swept = false;

export function privateCacheDir(
  base = tmpdir(),
  alive = pidAlive,
  uid: number | undefined = process.getuid?.()
): string {
  const parent = cacheParent(base, uid);
  if (!swept) {
    swept = true;
    sweepCacheDirs(parent, alive, uid);
  }
  return mkdtempSync(join(parent, `${process.pid}-`));
}

function cacheParent(base: string, uid: number | undefined): string {
  const parent = join(base, uid === undefined ? 'slicc-kernel-cc' : `${CACHE_PREFIX}u${uid}`);
  try {
    mkdirSync(parent, { mode: 0o700 });
  } catch (err) {
    if ((err as { code?: string }).code !== 'EEXIST') throw err;
  }
  const st = lstatSync(parent);
  if (!st.isDirectory() || (uid !== undefined && (st.uid !== uid || (st.mode & 0o077) !== 0))) {
    throw new Error(`slicc-kernel: ${parent} is not a private directory of this user`);
  }
  return parent;
}

export function sweepCacheDirs(
  parent: string,
  alive: (pid: number) => boolean = pidAlive,
  uid: number | undefined = process.getuid?.()
): void {
  let names: string[];
  try {
    names = readdirSync(parent);
  } catch {
    return;
  }
  for (const name of names) {
    const pid = Number(name.split('-')[0]);
    if (!Number.isInteger(pid) || pid <= 0 || alive(pid)) continue;
    removeOurs(join(parent, name), uid);
  }
}

function removeOurs(path: string, uid: number | undefined): void {
  try {
    const st = lstatSync(path);
    if (!st.isDirectory() || (uid !== undefined && st.uid !== uid)) return;
    rmSync(path, { recursive: true, force: true });
  } catch {}
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === 'EPERM';
  }
}

let nodeSessions = 0;

const portSessions = new WeakMap<object, number>();

function nodeClient(
  launcher: Launcher,
  clients: Set<ServedClient>,
  { user, tag, requests, devices, ...limits }: ConnectOptions
): MessagePort {
  tagOption(tag);
  supported(limits, kernelSupports);
  const withheld = withheldBy({ ...limits, requests, devices });
  const session = ++nodeSessions;
  const endLease = launcher.cdp.bindClient(session, tag, requests || devices);
  const { port1, port2 } = new MessageChannel();
  const served = serveClient(port1 as unknown as MessagePortLike, {
    launcher: async () => launcher,
    signal: signalNumber,
    session,
    withheld,
    ...(requests === 'attach' ? { attachRequests: true } : {}),
    ...(devices === 'attach' ? { attachDevices: true } : {}),
    ...(user !== undefined ? { user } : {}),
    ...(tag !== undefined ? { tag } : {}),
  });
  clients.add(served);
  const unbind =
    requests && requests !== 'attach'
      ? launcher.embedder.register(session, checkedRequests(requests))
      : undefined;
  const unbindDevices =
    devices && devices !== 'attach'
      ? launcher.devices.register(session, devicesHook(devices))
      : undefined;
  void served.closed.then(() => {
    endLease?.();
    clients.delete(served);
    unbind?.();
    unbindDevices?.();
  });
  portSessions.set(port2, session);
  return port2 as unknown as MessagePort;
}

function sessionOfPort(client: DeviceAddOptions['client']): number {
  if (client === undefined) return 0;
  const session = portSessions.get(client as object);
  if (session === undefined) throw fsError('EINVAL', 'client is not a port from connect()');
  return session;
}

function checkedRequests(hook: EmbedderHook): EmbedderHook {
  const kinds = kindsOf(hook);
  return { kinds, handle: (request) => hook.handle(request) };
}

function rootFs(root: FileSystemDirectoryHandle, options: NodeKernelOptions): OpfsFs {
  return new OpfsFs(root, options.meta, testRootChannel(), {
    ranged: options.ranged ?? isMemoryRoot(root),
    room: isUnlimited(root) ? undefined : new Room(rootProbe(root)),
  });
}

function blockingOf(options: NodeKernelOptions): 'sync' | 'async' {
  const { blocking } = options;
  if (blocking === undefined || blocking === 'sync' || blocking === 'async')
    return blocking ?? 'sync';
  throw new TypeError("createNodeKernel: blocking must be 'sync' or 'async'");
}

function processWorkers(
  options: NodeKernelOptions,
  file: string | URL,
  workerData: { compileCache: string; ownedCache?: boolean } | undefined,
  live: Set<() => void>,
  closed: () => boolean
) {
  if (blockingOf(options) === 'async') {
    const remote = nodeAsyncHost(options.asyncProcess ?? {}, live);
    return {
      warm: undefined,
      launch: { createWorker: () => remote.createWorker(closed()), compile: remote.compile },
    };
  }
  const warm = warmPoolOf(options, file, workerData, live);
  const take = warm ? () => warm.take() : undefined;
  return {
    warm,
    launch: { createWorker: () => nodeWorker(file, live, closed(), workerData, take, true) },
  };
}

function nodeAccounts(
  launcher: Launcher,
  guard: <T>(work: () => Promise<T>) => Promise<T>
): Pick<NodeKernel, 'users' | 'groups'> {
  return {
    users: {
      mode: launcher.usersMode,
      add: (user) => guard(() => launcher.users.add(user)),
      remove: (name, options) => guard(() => launcher.users.remove(name, options)),
      setQuota: (name, bytes) => guard(() => launcher.users.setQuota(name, bytes)),
      quota: (name) => guard(() => launcher.users.quota(name)),
      list: () => guard(() => launcher.users.list()),
    },
    groups: {
      list: () => guard(() => launcher.users.groups()),
      add: (name, options) => guard(() => launcher.users.addGroup(name, options?.gid)),
      addMember: (group, user) => guard(() => launcher.users.addMember(group, user)),
      removeMember: (group, user) => guard(() => launcher.users.removeMember(group, user)),
    },
  };
}

async function nodeSudoRun(
  launcher: Launcher,
  guard: <T>(work: () => Promise<T>) => Promise<T>,
  replay: SudoReplay,
  options: SudoRunOptions
): Promise<SudoRun> {
  const running = await guard(() => launcher.sudoRun(replay, options));
  const ended = guard(async () => {
    const { status, signal } = await running.ended;
    return { status, ...signalField(signal) };
  });
  return { pid: running.pid, pgid: running.pid, ended: quiet(ended) };
}

function pageHooks(options: NodeKernelOptions): {
  clipboard?: ClipboardHook;
  embedder?: EmbedderHook;
  devices?: DeviceHook;
  approve?: ApproveHook;
} {
  return {
    ...(options.clipboard ? { clipboard: options.clipboard } : {}),
    ...(options.approve ? { approve: options.approve } : {}),
    ...(options.requests ? { embedder: checkedRequests(options.requests) } : {}),
    ...(options.devices ? { devices: devicesHook(options.devices) } : {}),
  };
}

function nodeDevices(
  launcher: Launcher,
  guard: <T>(work: () => Promise<T>) => Promise<T>
): KernelDevices {
  return {
    add: ({ client, ...spec }) =>
      guard(async () => {
        const id = await launcher.devices.add(spec, sessionOfPort(client));
        return { remove: async () => void launcher.devices.remove(id) };
      }),
  };
}

const hostfsRecords = new WeakMap<FileSystemDirectoryHandle, HostfsRecords>();

function recordsOf(root: FileSystemDirectoryHandle): HostfsRecords {
  const records = hostfsRecords.get(root) ?? memoryRecords();
  hostfsRecords.set(root, records);
  return records;
}

export async function createNodeKernel(options: NodeKernelOptions = {}): Promise<NodeKernel> {
  const lease = checkedLease(options, 'node');
  const hooks = sealedHooks(options.sealed);
  const timeZone = systemTimeZone(options.timeZone, clockZone(options.cron?.clock));
  const root = options.root ?? memoryRoot();
  const fs = rootFs(root, options);
  await fs.reconcile();
  const live = new Set<() => void>();
  const pending = new Set<(err: Error) => void>();
  const clients = new Set<ServedClient>();
  let terminated = false;
  const file = options.worker ?? new URL('./node-process-worker.cjs', import.meta.url);
  const cache = cacheDirOf(options.compileCache);
  const workerData = cacheData(cache);
  const { warm, launch } = processWorkers(options, file, workerData, live, () => terminated);
  const transport = options.network?.transport;
  const launcher = new Launcher({
    fs,
    moduleUrl: sourceModule,
    unlinkOwner: pidOwner(process),
    ...(options.durable ? { durable: options.durable } : {}),
    ...launch,
    createDriverWorker: () =>
      nodeWorker(
        options.driverWorker ?? new URL('./node-driver-worker.js', import.meta.url),
        live,
        terminated
      ),
    ...(options.modules ? { modules: options.modules } : {}),
    ...(options.commands ? { commands: options.commands } : {}),
    ...(options.env ? { env: options.env } : {}),
    ...(transport ? { transport } : {}),
    ...(options.network?.uplink ? { uplink: options.network.uplink } : {}),
    ...(options.network?.doh !== undefined ? { doh: options.network.doh } : {}),
    ...(options.processMounts !== undefined ? { processMounts: options.processMounts } : {}),
    ...(options.fstabRetries ? { fstabRetries: options.fstabRetries } : {}),
    ...(options.hostfs ? { hostfs: options.hostfs } : {}),
    ...(options.hostfsOrigins === true ? { hostfsRecords: recordsOf(root) } : {}),
    ...(options.cdp ? { cdp: options.cdp } : {}),
    ...(lease ? { leaseTag: lease.tag, cdp: leaseHook(lease) } : {}),
    ...(options.facades ? { facades: options.facades } : {}),
    ...(options.hostname !== undefined ? { hostname: options.hostname } : {}),
    ...dmiOption(options.dmi),
    timeZone,
    users: options.users === undefined ? DEFAULT_USERS : options.users,
    ...(options.onDenial ? { onDenial: options.onDenial } : {}),
    ...(options.protect ? { protect: options.protect } : {}),
    ...(hooks.request ? { sealed: hooks.request } : {}),
    ...(hooks.fetch ? { sealedFetch: hooks.fetch } : {}),
    ...pageHooks(options),
    ...(options.sudo?.clock ? { sudoClock: options.sudo.clock } : {}),
    ...tuningOf(options),
    cron: { lock: cronLock(root), ...options.cron },
  });
  await launcher.prepare();
  const guard = <T>(work: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      if (terminated) return reject(new Error(TERMINATED));
      pending.add(reject);
      work()
        .then(resolve, reject)
        .finally(() => pending.delete(reject));
    });
  const decoder = new TextDecoder();
  return {
    root,
    async run(argv, opts = {}) {
      const { stdin, onStdout, onStderr, ...rest } = opts;
      const onOut = textOf(onStdout);
      const onErr = textOf(onStderr);
      const result = await guard(() =>
        launcher.run(argv, {
          ...rest,
          ...(stdin !== undefined
            ? { stdin: typeof stdin === 'string' ? new TextEncoder().encode(stdin) : stdin }
            : {}),
          ...(onOut ? { onStdout: onOut } : {}),
          ...(onErr ? { onStderr: onErr } : {}),
        })
      );
      return {
        status: result.status,
        ...signalField(result.signal),
        stdout: decoder.decode(result.stdout),
        stderr: decoder.decode(result.stderr),
      };
    },
    async openTerminal(argv, opts = {}) {
      const { onData, ...rest } = opts;
      let listener = onData ?? null;
      const backlog: Uint8Array[] = [];
      const session = await guard(() =>
        launcher.openTerminal(argv, {
          ...rest,
          onData: (bytes) => (listener ? listener(bytes) : backlog.push(bytes)),
        })
      );
      return {
        pid: session.pid,
        exited: quiet(guard(() => session.exited)),
        ended: quiet(
          guard(async () => ({ status: await session.exited, ...signalField(session.termsig()) }))
        ),
        get onData() {
          return listener;
        },
        set onData(next) {
          listener = next;
          if (next) for (const bytes of backlog.splice(0)) next(bytes);
        },
        write: (data) =>
          session.write(typeof data === 'string' ? new TextEncoder().encode(data) : data),
        resize: (cols, rows) => session.resize(cols, rows),
        signal: (name) => session.signal(signalNumber(name)),
        close: () => session.close(),
      };
    },
    async writeFile(path, data, options = {}) {
      const mode = options.mode === undefined ? undefined : modeOption(options.mode);
      const parent = path.slice(0, path.lastIndexOf('/')) || '/';
      await launcher.fs.mkdir(parent, { recursive: true });
      if (mode !== undefined) await emptyWithMode(launcher.fs, path, mode);
      await launcher.fs.writeFile(path, data);
    },
    chmod: async (path, mode) => launcher.fs.chmod(path, modeOption(mode)),
    integrity: { revoke: (path) => guard(() => launcher.revokeIntegrity(path)) },
    sealed: { setPlaceholders: (list) => guard(async () => launcher.setPlaceholders(list)) },
    attest: ((path, attestOptions) =>
      guard(() => launcher.attest(path, attestOptions))) as NodeKernel['attest'],
    readFile: async (path) => launcher.fs.readFileBuffer(path),
    mount: (spec, how) => guard(() => launcher.mount(spec, how)),
    umount: (target) => guard(async () => launcher.umount(target)),
    mounts: async () => launcher.pageMounts(),
    setRoutes: (routes) => guard(async () => launcher.setRoutes(routes)),
    updateTransportTraits: () => guard(async () => launcher.updateTransportTraits()),
    ...nodeAccounts(launcher, guard),
    sudoRun: (replay, sudoOptions = {}) => nodeSudoRun(launcher, guard, replay, sudoOptions),
    sudoAudit: () => guard(async () => launcher.sudoAudit()),
    devices: nodeDevices(launcher, guard),
    supports: (name) => !terminated && usersSupport(kernelSupports, launcher.usersMode)(name),
    async connect(connectOptions = {}) {
      if (terminated) throw new Error(TERMINATED);
      const { user } = connectOptions;
      if (user !== undefined && !(await guard(() => launcher.users.lookup(user)))) {
        throw fsError('ENOENT', `no user ${String(user)}`);
      }
      return nodeClient(launcher, clients, connectOptions);
    },
    terminate() {
      terminated = true;
      warm?.close();
      for (const client of [...clients]) client.detach();
      for (const reject of [...pending]) reject(new Error(TERMINATED));
      for (const kill of [...live]) kill();
      launcher.cdp.close();
      launcher.endFills();
      launcher.unmountAll();
      dropCache(cache);
    },
  };
}
