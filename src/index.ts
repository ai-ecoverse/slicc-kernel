import {
  capabilitiesOf,
  declaredSupports,
  needsUserNproc,
  needsUserQuota,
  needsUsersSetHome,
  type Supports,
  supported,
} from './capabilities.ts';
import { type CdpLeaseOptions, checkedLease, leaseHook } from './cdp/lease.ts';
import { checkCli, type LeaseCliInput } from './cdp/lease-cli.ts';
import { type CdpOpen, serveCdpPort } from './cdp/port.ts';
import type { CdpHook } from './cdp/types.ts';
import type { SudoRun, SudoRunOptions } from './client/attach.ts';
import {
  type DialHandle,
  type DialledSocket,
  type DialOptions,
  dialStream,
  errorWithCode,
} from './client/dial-stream.ts';
import { type LoopbackFetchOptions, loopbackFetch } from './client/loopback-fetch.ts';
import { clipboardAnswerer } from './clipboard-relay.ts';
import { devicesAnswerer } from './devices-relay.ts';
import { embedderAnswerer } from './embedder-relay.ts';
import { type FacadeOpen, serveFacadePort } from './facade/port.ts';
import type { FacadeSpecs } from './facade/types.ts';
import type { Attestation, AttestOptions, AttestTombstone } from './fs/attest.ts';
import type { Denial, DenialHook } from './fs/dac.ts';
import { integrityOptions } from './fs/integrity.ts';
import type { NprocUsage } from './fs/nproc.ts';
import { type Portable, portable } from './fs/portable.ts';
import { type Protection, protectInit } from './fs/protect.ts';
import type { QuotaUsage } from './fs/quota.ts';
import { DEFAULT_USERS, type UsersMode } from './fs/types.ts';
import { integrityAnswerer } from './integrity-relay.ts';
import type { ClipboardHook } from './kernel/clipboard.ts';
import { type DeviceHook, type DeviceSpec, devicesHook } from './kernel/devices.ts';
import { type Dmi, dmiOf, dmiOption } from './kernel/dmi.ts';
import { type EmbedderHook, kindsOf } from './kernel/embedder.ts';
import { isHostname } from './kernel/net/loopback-names.ts';
import type { TransportCall } from './kernel/net/remote-transport.ts';
import type { RouteTable } from './kernel/net/routes.ts';
import { type SealedOption, sealedHooks } from './kernel/net/sealed-fetch.ts';
import {
  carriesUdp,
  type NetworkUplink,
  serveUplink,
  type UplinkCall,
} from './kernel/net/uplink.ts';
import { quiet, signalField } from './kernel/signals.ts';
import type { PendingMedium } from './launcher.ts';
import type { MediumHandle } from './mount/fsa.ts';
import { type HostfsGrantHook, type HostfsGrantOptions, stopHostfsPorts } from './mount/hostfs.ts';
import type { HostfsMountOrigin, PageMountEntry } from './mount/hostfs-origins.ts';
import type { MountSpec } from './mount/mount-fs.ts';
import type { ProcessMountPolicy, ProcessMountRequest } from './mount/syscall.ts';
import { readScripts } from './pin.ts';
import { sealedAnswerer } from './sealed-relay.ts';
import type { FileChanged, InitRequest, KernelCall, TerminalAction } from './serve.ts';
import type { ApproveHook, SudoReplay, SudoRequest } from './sudo.ts';
import { systemTimeZone } from './time-zone.ts';
import { type NetworkTransport, serveTransport } from './transport.ts';
import type { Account, AddGroup, AddUser, Group, RemoveUser } from './users.ts';
import { withheldBy } from './withheld.ts';
import {
  type DeclaredPolicy,
  declaredPolicy,
  requirePolicy,
  type WorkerPolicies,
} from './worker-policy.ts';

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
export type { DialledSocket, DialOptions } from './client/dial-stream.ts';
export type { LoopbackFetchOptions } from './client/loopback-fetch.ts';
export type {
  FacadeConnection,
  FacadeHook,
  FacadeInfo,
  FacadeSpec,
  FacadeSpecs,
} from './facade/types.ts';
export type { Attestation, AttestedDir, AttestOptions, AttestTombstone } from './fs/attest.ts';
export type { Denial, DenialHook } from './fs/dac.ts';
export type { NprocUsage } from './fs/nproc.ts';
export type { QuotaUsage } from './fs/quota.ts';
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
export type { RouteTable } from './kernel/net/routes.ts';
export {
  SEALED_FETCH_VERSION,
  type SealedFetchHook,
  type SealedFetchRequest,
  type SealedOption,
} from './kernel/net/sealed-fetch.ts';
export type {
  NetworkUplink,
  ResolveAnswer,
  ResolveFamily,
  UplinkTraits,
} from './kernel/net/uplink.ts';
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
export type { ProcessMountPolicy, ProcessMountRequest } from './mount/syscall.ts';
export type { JsChild, JsExited, JsSpawnOptions, JsStdio } from './process/js/js-children.ts';
export type {
  JsCrontabAnswer,
  JsCrontabCall,
  JsFdStatus,
  JsFdType,
  JsFile,
  JsOpenOptions,
  JsProgramContext,
  JsSelected,
  JsSelectSets,
  JsSignal,
  JsSudoAnswer,
  JsVisudoAnswer,
  JsVisudoCall,
  JsWriteOptions,
} from './process/js/js-context.ts';
export type { JsStatFs } from './process/js/js-io.ts';
export type { JsResource, JsRlimit } from './process/js/js-kernel.ts';
export type {
  JsAddress,
  JsConnection,
  JsConnectOptions,
  JsListener,
  JsListenOptions,
  JsNet,
  JsResolveOptions,
  JsTlsChoice,
  JsTlsCipher,
  JsTlsContext,
  JsTlsContextOptions,
  JsTlsOffer,
  JsTlsOptions,
  JsTlsSelect,
  JsTlsServerSession,
  JsTlsSession,
  JsTlsVersion,
} from './process/js/js-net.ts';
export type { JsRunOptions, JsRunResult, JsRunStdio } from './process/js/js-run.ts';
export type { JsCred, JsSyncContext, JsSyncFile } from './process/js/js-sync.ts';
export type { JsThread, JsThreadContext, JsThreadSpawnOptions } from './process/js/js-thread.ts';
export type { JsTermios, JsTty, JsTtySize } from './process/js/js-tty.ts';
export type {
  JsWebSocket,
  JsWebSocketClose,
  JsWebSocketMessage,
  JsWebSocketOptions,
} from './process/js/js-websocket.ts';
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
export {
  type FetchTransportOptions,
  fetchTransport,
  type HeaderList,
  type NetworkCaller,
  type NetworkExit,
  type NetworkRedirectPolicy,
  type NetworkRequest,
  type NetworkResponse,
  type NetworkTraits,
  type NetworkTransport,
  type NetworkWebSocket,
  type NetworkWebSocketRequest,
} from './transport.ts';
export type { Account, AddGroup, AddUser, Group, RemoveUser } from './users.ts';
export {
  type MissingPolicy,
  NetworkPolicyError,
  WORKER_POLICY,
  type WorkerPolicies,
  type WorkerScript,
} from './worker-policy.ts';

export interface NetworkOptions {
  transport?: NetworkTransport;
  uplink?: NetworkUplink;
  doh?: string | false;
}

export interface KernelOptions {
  root?: FileSystemDirectoryHandle;
  modules?: string;
  commands?: { append?: readonly string[] };
  env?: Record<string, string>;
  metadata?: string | false;
  media?: string | false;
  ca?: string | false;
  worker?: string | URL;
  network?: NetworkOptions;
  requestDirectory?: () => Promise<FileSystemDirectoryHandle>;
  onMountPending?: (pending: MountPending) => void;
  hostfs?: HostfsGrantHook;
  hostfsOrigins?: boolean;
  processMounts?: ProcessMountPolicy;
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
  loopSignals?: boolean;
  holdFiles?: boolean;
  workerPolicy?: WorkerPolicies;
}

interface HostfsRequest extends HostfsGrantOptions {
  id: number;
  source: string;
}

export interface MountPending {
  target: string;
  source: string;
  insert(): Promise<void>;
}

export type CwdMissing = 'create' | 'error';

export interface RunOptions {
  cwd?: string;
  cwdMissing?: CwdMissing;
  user?: string | number;
  tag?: string;
  env?: Record<string, string>;
  stdin?: string | Uint8Array;
  onStdout?: (text: string) => void;
  onStderr?: (text: string) => void;
}

export interface RunResult {
  status: number;
  signal?: string;
  stdout: string;
  stderr: string;
}

export interface ConnectOptions {
  user?: string | number;
  tag?: string;
  sudo?: boolean;
  spawn?: boolean;
  network?: boolean;
  readonly?: boolean;
  folders?: readonly string[];
  requests?: EmbedderHook | 'attach';
  devices?: DeviceHook | 'attach';
}

export interface DeviceAddOptions extends DeviceSpec {
  client?: MessagePort;
}

export interface DeviceNodeHandle {
  remove(): Promise<void>;
}

export interface KernelDevices {
  add(spec: DeviceAddOptions): Promise<DeviceNodeHandle>;
}

export interface KernelGroups {
  list(): Promise<Group[]>;
  add(name: string, options: AddGroup): Promise<Group>;
  addMember(group: string, user: string): Promise<Group>;
  removeMember(group: string, user: string): Promise<Group>;
}

export interface KernelUsers {
  readonly mode: UsersMode;
  add(user: AddUser): Promise<Account>;
  remove(name: string, options?: RemoveUser): Promise<boolean>;
  setQuota(name: string, bytes: number | null): Promise<void>;
  quota(name: string): Promise<QuotaUsage | undefined>;
  setNproc(name: string, programs: number | null): Promise<void>;
  nproc(name: string): Promise<NprocUsage | undefined>;
  setHome(name: string, path: string): Promise<Account>;
  list(): Promise<Account[]>;
}

export interface KernelIntegrity {
  revoke(path?: string): Promise<void>;
}

export interface KernelSealed {
  setPlaceholders(list: readonly string[]): Promise<void>;
}

export interface Kernel {
  supports(name: string): boolean;
  installLeaseCli(input: LeaseCliInput): Promise<void>;
  run(argv: string[], options?: RunOptions): Promise<RunResult>;
  openTerminal(argv: string[], options?: TerminalOptions): Promise<Terminal>;
  connect(options?: ConnectOptions): Promise<MessagePort>;
  sudoRun(request: SudoReplay, options?: SudoRunOptions): Promise<SudoRun>;
  sudoAudit(): Promise<string[]>;
  readonly users: KernelUsers;
  readonly groups: KernelGroups;
  readonly devices: KernelDevices;
  setRoutes(routes: RouteTable): Promise<void>;
  chmod(path: string, mode: number): Promise<void>;
  readonly integrity: KernelIntegrity;
  readonly sealed: KernelSealed;
  updateTransportTraits(): Promise<boolean>;
  dial(options: DialOptions): Promise<DialledSocket>;
  loopbackFetch(input: RequestInfo | URL, options: LoopbackFetchOptions): Promise<Response>;
  mount(spec: MountSpec, how?: HostfsMountOrigin): Promise<PageMountEntry>;
  umount(target: string): Promise<void>;
  mounts(): Promise<PageMountEntry[]>;
  insert(target: string, handle: FileSystemDirectoryHandle): Promise<void>;
  attest(path: string): Promise<Attestation>;
  attest(path: string, options: { absent: 'allow' }): Promise<Attestation | AttestTombstone>;
  watch(paths: string[], onChange: (path: string) => void): Promise<() => void>;
  terminate(): void | Promise<void>;
}

export interface TerminalOptions {
  cwd?: string;
  cwdMissing?: CwdMissing;
  user?: string | number;
  tag?: string;
  env?: Record<string, string>;
  cols?: number;
  rows?: number;
  onData?: (bytes: Uint8Array) => void;
}

export type TerminalSignal =
  'SIGINT' | 'SIGTSTP' | 'SIGQUIT' | 'SIGHUP' | 'SIGTERM' | 'SIGKILL' | 'SIGCONT';

export interface Ended {
  status: number;
  signal?: string;
}

export interface Terminal {
  readonly pid: number;
  readonly exited: Promise<number>;
  readonly ended: Promise<Ended>;
  onData: ((bytes: Uint8Array) => void) | null;
  write(data: string | Uint8Array): void;
  resize(cols: number, rows: number): void;
  signal(name: TerminalSignal): void;
  close(): void;
}

interface Reply {
  id: number;
  result?: unknown;
  error?: string;
  code?: string;
  fd?: 1 | 2;
  bytes?: Uint8Array;
  started?: number;
  capabilities?: unknown;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  output?: (fd: 1 | 2, bytes: Uint8Array) => void;
  started?: (pid: number) => void;
  capabilities?: (answer: unknown) => void;
}

interface Handlers {
  output?: Pending['output'];
  started?: Pending['started'];
  capabilities?: Pending['capabilities'];
}

const ISOLATION =
  'slicc-kernel needs a cross-origin isolated page (Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp or credentialless)';

function streamer(callback: ((text: string) => void) | undefined) {
  const decoder = new TextDecoder();
  return (bytes: Uint8Array) => callback?.(decoder.decode(bytes, { stream: true }));
}

function dialer(call: (req: KernelCall) => Promise<unknown>) {
  const open = new Set<DialHandle>();
  const dial = async ({ port, host }: DialOptions): Promise<DialledSocket> => {
    let reply: unknown;
    try {
      reply = await call({ op: 'dial', port, ...(host ? { host } : {}) });
    } catch (err) {
      throw errorWithCode((err as Error).message);
    }
    const handle = dialStream(reply as MessagePort, () => open.delete(handle));
    open.add(handle);
    return handle;
  };
  const reset = (why = 'the kernel is gone') => {
    for (const handle of [...open]) handle.fail(errorWithCode(`ECONNRESET: ${why}`));
  };
  return { dial, reset };
}

function uplinkInit(uplink: NetworkUplink | undefined): Pick<InitRequest, 'uplink'> {
  if (!uplink) return {};
  const traits = { tcp: true, udp: carriesUdp(uplink), ipv6: uplink.traits.ipv6 === true } as const;
  const nameserver = typeof uplink.nameserver === 'string' ? { nameserver: uplink.nameserver } : {};
  return { uplink: { traits, ...(uplink.routes ? { routes: uplink.routes } : {}), ...nameserver } };
}

function rootField(
  at: Portable<FileSystemDirectoryHandle>
): Pick<InitRequest, 'root' | 'rootPath'> {
  return 'path' in at ? { rootPath: at.path } : { root: at.handle };
}

async function insertCall(
  target: string,
  handle: FileSystemDirectoryHandle,
  source?: string
): Promise<KernelCall> {
  return { op: 'insert', target, source, ...(await portable(handle)) };
}

const loopSignalsOf = (on: boolean | undefined): { loopSignals?: true } =>
  on === true ? { loopSignals: true } : {};

const holdFilesOf = (on: boolean | undefined): { holdFiles?: true } =>
  on === true ? { holdFiles: true } : {};

function hostfsInit(options: KernelOptions): Pick<InitRequest, 'hostfs' | 'hostfsOrigins'> {
  if (!options.hostfs) return {};
  return { hostfs: true, ...(options.hostfsOrigins === true ? { hostfsOrigins: true } : {}) };
}

async function initCall(
  options: KernelOptions,
  transport: NetworkTransport | undefined
): Promise<KernelCall> {
  const hooks = sealedHooks(options.sealed);
  return {
    op: 'init',
    capabilities: true,
    ...(options.root ? rootField(await portable(options.root)) : {}),
    ...(options.modules ? { modules: options.modules } : {}),
    ...(options.commands ? { commands: options.commands } : {}),
    ...(options.env ? { env: options.env } : {}),
    ...(options.metadata !== undefined ? { metadata: options.metadata } : {}),
    ...(options.media !== undefined ? { media: options.media } : {}),
    ...(options.ca !== undefined ? { ca: options.ca } : {}),
    ...(transport ? { transport: transport.traits } : {}),
    ...uplinkInit(options.network?.uplink),
    ...(options.network?.doh !== undefined ? { doh: options.network.doh } : {}),
    ...hostfsInit(options),
    ...(options.cdp ? { cdp: true } : {}),
    ...facadesInit(options.facades),
    ...(options.hostname !== undefined ? { hostname: options.hostname } : {}),
    ...dmiOption(options.dmi),
    ...(options.timeZone !== undefined ? { timeZone: options.timeZone } : {}),
    ...loopSignalsOf(options.loopSignals),
    ...holdFilesOf(options.holdFiles),
    users: options.users === undefined ? DEFAULT_USERS : options.users,
    ...(options.onDenial ? { denials: true } : {}),
    ...(hooks.request ? { sealed: true } : {}),
    ...(hooks.fetch ? { sealedFetch: true } : {}),
    ...(options.clipboard ? { clipboard: true } : {}),
    ...(options.requests ? { requests: kindsOf(options.requests) } : {}),
    ...(options.devices ? { devices: true } : {}),
    ...(options.approve ? { approve: true } : {}),
    ...(options.protect ? { protect: protectInit(options.protect) } : {}),
    ...(options.processMounts !== undefined
      ? {
          processMounts:
            typeof options.processMounts === 'function' ? 'ask' : options.processMounts,
        }
      : {}),
  };
}

interface PageHosts {
  cdp: { open(data: CdpOpen): void };
  facades: { open(data: FacadeOpen): void };
  policy(data: { id: number; req: ProcessMountRequest }): Promise<void>;
  medium(medium: PendingMedium): void;
  hostfs(req: HostfsRequest): Promise<void>;
  cut(): void;
}

function hostedMessage(data: WorkerMessage, on: PageHosts): data is Exclude<WorkerMessage, Reply> {
  if ('cdpOpen' in data) on.cdp.open(data);
  else if ('facadeOpen' in data) on.facades.open(data);
  else if ('mountPolicy' in data) void on.policy(data.mountPolicy);
  else if ('medium' in data) on.medium(data.medium);
  else if ('hostfs' in data) void on.hostfs(data.hostfs);
  else if ('cut' in data) on.cut();
  else return false;
  return true;
}

function tellsShown(worker: Worker): () => void {
  if (typeof document === 'undefined') return () => undefined;
  const page = document;
  const tell = () => worker.postMessage({ shown: page.visibilityState === 'visible' });
  page.addEventListener('visibilitychange', tell);
  tell();
  return () => page.removeEventListener('visibilitychange', tell);
}

function hasEnded(
  data: WorkerMessage,
  worker: Worker,
  fail: (error: Error) => void
): data is { ended: string } {
  if (!('ended' in data)) return false;
  fail(new Error(`slicc-kernel ended: ${data.ended}`));
  worker.terminate();
  return true;
}

function facadesInit(specs: FacadeSpecs | undefined) {
  if (!specs) return {};
  const facades: Record<string, { port: number; hook?: boolean }> = {};
  for (const [name, spec] of Object.entries(specs)) {
    if (spec?.hook !== undefined && typeof spec.hook !== 'function') {
      throw new TypeError(`facades.${name}: hook must be a function`);
    }
    facades[name] = { port: spec?.port, ...(spec?.hook ? { hook: true } : {}) };
  }
  return { facades };
}

const cutter =
  (dials: { reset(why: string): void }, hosts: ReadonlyArray<{ cut(): void }>) => () => {
    dials.reset('the browser cut the connection');
    for (const host of hosts) host.cut();
    stopHostfsPorts();
  };

function facadeBridge(specs: FacadeSpecs | undefined) {
  const open = new Set<() => void>();
  let closed = false;
  return {
    open({ facadeOpen, port }: FacadeOpen): void {
      const hook = specs?.[facadeOpen.name]?.hook;
      if (!hook || closed) {
        port.postMessage({ error: 'no facade host' });
        port.close();
        return;
      }
      const close = serveFacadePort(port, hook, facadeOpen, () => open.delete(close));
      open.add(close);
    },
    cut(): void {
      for (const close of [...open]) close();
    },
    close(): void {
      closed = true;
      this.cut();
    },
  };
}

function cdpBridge(hook: CdpHook | undefined) {
  const open = new Set<() => void>();
  let closed = false;
  return {
    open({ cdpOpen, port }: CdpOpen): void {
      if (!hook || closed) {
        port.close();
        return;
      }
      const close = serveCdpPort(port, hook, cdpOpen, () => open.delete(close));
      open.add(close);
    },
    cut(): void {
      for (const close of [...open]) close();
    },
    close(): void {
      closed = true;
      this.cut();
    },
  };
}

function failed(message: string, code: string | undefined): Error {
  return Object.assign(new Error(message), code === undefined ? {} : { code });
}

function kernelGroups(call: (req: KernelCall) => Promise<unknown>): KernelGroups {
  const member =
    (op: 'groups-add-member' | 'groups-remove-member') => async (group: string, user: string) =>
      (await call({ op, group, user })) as Group;
  return {
    list: async () => (await call({ op: 'groups-list' })) as Group[],
    add: async (name: string, options: AddGroup) =>
      (await call({ op: 'groups-add', name, gid: options?.gid })) as Group,
    addMember: member('groups-add-member'),
    removeMember: member('groups-remove-member'),
  };
}

function accounts(
  call: (req: KernelCall) => Promise<unknown>,
  supports: Supports,
  mode: UsersMode | undefined
): { users: KernelUsers; groups: KernelGroups } {
  return { users: kernelUsers(call, supports, mode), groups: kernelGroups(call) };
}

function kernelUsers(
  call: (req: KernelCall) => Promise<unknown>,
  supports: Supports,
  mode: UsersMode = DEFAULT_USERS
): KernelUsers {
  return {
    mode,
    add: async (user) => (await call({ op: 'users-add', user })) as Account,
    remove: async (name, options) =>
      (await call({ op: 'users-remove', name, ...(options ? { options } : {}) })) as boolean,
    setQuota: async (name, bytes) => {
      needsUserQuota(supports);
      await call({ op: 'users-set-quota', name, bytes });
    },
    quota: async (name) => {
      needsUserQuota(supports);
      return (await call({ op: 'users-quota', name })) as QuotaUsage | undefined;
    },
    setNproc: async (name, programs) => {
      needsUserNproc(supports);
      await call({ op: 'users-set-nproc', name, programs });
    },
    nproc: async (name) => {
      needsUserNproc(supports);
      return (await call({ op: 'users-nproc', name })) as NprocUsage | undefined;
    },
    setHome: async (name, path) => {
      needsUsersSetHome(supports);
      return (await call({ op: 'users-set-home', name, path })) as Account;
    },
    list: async () => (await call({ op: 'users-list' })) as Account[],
  };
}

async function mountPolicy(
  options: KernelOptions,
  worker: Worker,
  { id, req }: { id: number; req: ProcessMountRequest }
): Promise<void> {
  const decide = options.processMounts;
  let allowed = false;
  try {
    allowed = typeof decide === 'function' ? await decide(req) : decide !== false;
  } catch {}
  worker.postMessage({ mountAllowed: { id, allowed } });
}

type SudoMessage = { sudoAsk: SudoRequest } | { sudoAbort: { id: string; reason: string } };

type WorkerMessage =
  | Reply
  | TransportCall
  | UplinkCall
  | { ended: string }
  | { cut: true }
  | { medium: PendingMedium }
  | { hostfs: HostfsRequest }
  | { mountPolicy: { id: number; req: ProcessMountRequest } }
  | CdpOpen
  | FacadeOpen
  | { denial: Denial }
  | FileChanged
  | SudoMessage;

type Requester = (req: KernelCall) => { id: number; done: Promise<unknown> };

function fileWatches(request: Requester, call: (req: KernelCall) => Promise<unknown>) {
  const watching = new Map<number, (path: string) => void>();
  return {
    event(data: WorkerMessage): data is FileChanged {
      if (!('fileChanged' in data)) return false;
      watching.get(data.fileChanged.watch)?.(data.fileChanged.path);
      return true;
    },
    async watch(paths: string[], onChange: (path: string) => void): Promise<() => void> {
      const { id, done } = request({ op: 'watch-files', paths });
      watching.set(id, onChange);
      await done.catch((err: unknown) => {
        watching.delete(id);
        throw err;
      });
      return () => {
        if (!watching.delete(id)) return;
        void call({ op: 'unwatch-files', watch: id }).catch(() => undefined);
      };
    },
  };
}

function relayable(answer: unknown): unknown {
  if (typeof answer === 'symbol' || typeof answer === 'function') return 'deny';
  if (typeof answer !== 'object' || answer === null) return answer;
  try {
    const {
      answer: kind,
      message,
      timestamp,
    } = answer as {
      answer?: unknown;
      message?: unknown;
      timestamp?: unknown;
    };
    if ((kind === 'once' || kind === 'always') && timestamp === true) {
      return { answer: kind, timestamp };
    }
    return kind === 'deny' && typeof message === 'string' ? { answer: kind, message } : 'deny';
  } catch {
    return 'deny';
  }
}

function approver(approve: ApproveHook | undefined, worker: Worker) {
  const asked = new Map<string, AbortController>();
  const handlers = {
    handle(data: WorkerMessage): data is SudoMessage {
      if ('sudoAsk' in data) void handlers.ask(data.sudoAsk);
      else if ('sudoAbort' in data) handlers.abort(data.sudoAbort);
      else return false;
      return true;
    },
    async ask(req: SudoRequest): Promise<void> {
      const control = new AbortController();
      asked.set(req.id, control);
      let answer: unknown = 'deny';
      try {
        answer = await approve?.(req, { signal: control.signal });
      } catch {}
      asked.delete(req.id);
      if (control.signal.aborted) return;
      worker.postMessage({ sudoAnswer: { id: req.id, answer: relayable(answer) } });
    },
    abort({ id, reason }: { id: string; reason: string }): void {
      asked.get(id)?.abort(reason);
      asked.delete(id);
    },
    close(): void {
      for (const control of asked.values()) control.abort('withdrawn');
      asked.clear();
    },
  };
  return handlers;
}

function checkOptions(options: KernelOptions): CdpLeaseOptions | undefined {
  if (!globalThis.crossOriginIsolated) throw new Error(ISOLATION);
  if (options.hostname !== undefined && !isHostname(options.hostname)) {
    throw new Error(`not a host name: ${String(options.hostname)}`);
  }
  if (options.timeZone !== undefined) systemTimeZone(options.timeZone);
  dmiOf(options.dmi);
  if (options.protect) protectInit(options.protect);
  if (options.devices) devicesHook(options.devices);
  integrityOptions(options.protect?.integrity);
  facadesInit(options.facades);
  sealedHooks(options.sealed);
  const lease = checkedLease(options, 'browser');
  if (lease && (options.metadata !== false || options.media !== false || options.ca !== false)) {
    throw new TypeError(
      'a browser lease-only kernel requires metadata:false, media:false, ca:false'
    );
  }
  return lease;
}

interface Bound {
  requests: Map<number, EmbedderHook>;
  devices: Map<number, DeviceHook>;
  ports: WeakMap<object, number>;
  supports: Supports;
  declared: DeclaredPolicy;
}

function settle(call: Pending, { capabilities, error, code, result }: Reply): void {
  call.capabilities?.(capabilities);
  if (error !== undefined) call.reject(failed(error, code));
  else call.resolve(result);
}

interface Offers {
  supports: Supports;
  declared: DeclaredPolicy;
  take(answer: unknown): void;
}

function offers(alive: () => boolean, workerPolicy: unknown): Offers {
  const declared = declaredPolicy(workerPolicy);
  let names = capabilitiesOf(undefined);
  return {
    supports: declaredSupports((name) => alive() && names.has(name), declared),
    declared,
    take: (answer) => {
      names = capabilitiesOf(answer);
    },
  };
}

function boundTo({ supports, declared }: Offers): Bound {
  return { requests: new Map(), devices: new Map(), ports: new WeakMap(), supports, declared };
}

function connector(
  call: (req: KernelCall) => Promise<unknown>,
  bound: Bound
): (options?: ConnectOptions) => Promise<MessagePort> {
  return async (connectOptions = {}) => {
    if (connectOptions.network === false) requirePolicy(bound.declared);
    const require = supported(connectOptions, bound.supports);
    withheldBy(connectOptions);
    const { requests, devices, ...rest } = connectOptions;
    const hook = devices !== undefined && devices !== 'attach' ? devicesHook(devices) : undefined;
    const made = (await call({
      op: 'connect',
      ...rest,
      ...(require.length > 0 ? { require } : {}),
      ...(requests === 'attach' ? { requests } : requests ? { requests: kindsOf(requests) } : {}),
      ...(devices === 'attach' ? { devices } : hook ? { devices: true as const } : {}),
    })) as MessagePort | { port: MessagePort; client: number };
    if (!('client' in made)) return made;
    if (requests && requests !== 'attach') bound.requests.set(made.client, requests);
    if (hook) bound.devices.set(made.client, hook);
    bound.ports.set(made.port, made.client);
    return made.port;
  };
}

function clientApi(
  call: (req: KernelCall) => Promise<unknown>,
  bound: Bound
): Pick<Kernel, 'connect' | 'devices' | 'supports'> {
  return {
    supports: bound.supports,
    connect: connector(call, bound),
    devices: kernelDevices(call, bound),
  };
}

function kernelDevices(call: (req: KernelCall) => Promise<unknown>, bound: Bound): KernelDevices {
  return {
    async add({ client, ...spec }) {
      const id = client === undefined ? 0 : bound.ports.get(client);
      if (id === undefined)
        throw Object.assign(new Error('EINVAL: client is not a port from connect({ devices })'), {
          code: 'EINVAL',
        });
      const node = (await call({ op: 'devices-add', spec, client: id })) as number;
      return { remove: async () => void (await call({ op: 'devices-remove', node })) };
    },
  };
}

function hookRelays(
  worker: Worker,
  options: KernelOptions,
  bound: Bound
): { handle(data: unknown): boolean; close(): void } {
  const hooks = sealedHooks(options.sealed);
  const quiet = tellsShown(worker);
  const sealed = sealedAnswerer(worker, hooks.request, hooks.fetch);
  const clipboard = clipboardAnswerer(worker, options.clipboard);
  const integrity = integrityAnswerer(worker, options.protect?.integrity?.lookup);
  const requests = embedderAnswerer(worker, (client) =>
    client === 0 ? options.requests : bound.requests.get(client)
  );
  const pageDevices = options.devices ? devicesHook(options.devices) : undefined;
  const devices = devicesAnswerer(worker, (client) =>
    client === 0 ? pageDevices : bound.devices.get(client)
  );
  return {
    handle: (data) =>
      sealed.handle(data) ||
      clipboard.handle(data) ||
      requests.handle(data) ||
      devices.handle(data) ||
      integrity(data),
    close: () => {
      quiet();
      sealed.close();
    },
  };
}

interface RawRun {
  status: number;
  signal?: number;
  stdout: Uint8Array;
  stderr: Uint8Array;
}

function decodedRun(result: RawRun): RunResult {
  const decoder = new TextDecoder();
  return {
    status: result.status,
    ...signalField(result.signal),
    stdout: decoder.decode(result.stdout),
    stderr: decoder.decode(result.stderr),
  };
}

async function sudoRunOn(
  request: (req: KernelCall, handlers: Handlers) => { done: Promise<unknown> },
  replay: SudoReplay,
  { stdout, stderr, tag }: SudoRunOptions
): Promise<SudoRun> {
  const started = Promise.withResolvers<number>();
  const { done } = request(
    { op: 'sudo-run', replay, options: { stdout, stderr, tag } },
    { started: started.resolve }
  );
  done.catch(started.reject);
  const pid = await started.promise;
  return { pid, pgid: pid, ended: quiet(done.then(endedOf)) };
}

function endedOf(r: unknown): Ended {
  if (typeof r === 'number') return { status: r };
  const { status, signal } = r as { status: number; signal?: number };
  return { status, ...signalField(signal) };
}

function uplinkServer(
  worker: Worker,
  uplink: NetworkUplink | undefined
): ReturnType<typeof serveUplink> | undefined {
  return uplink ? serveUplink(worker, uplink) : undefined;
}

function traitsUpdater(
  transport: NetworkTransport | undefined,
  call: (req: KernelCall) => Promise<unknown>
): () => Promise<boolean> {
  return async () => {
    const traits = transport ? { traits: { ...transport.traits } } : {};
    return (await call({ op: 'transport-traits', ...traits })) === true;
  };
}

function transportBridge(
  worker: Worker,
  transport: NetworkTransport | undefined
): ReturnType<typeof serveTransport> | undefined {
  return transport ? serveTransport(worker, transport, { attributed: true }) : undefined;
}

function pageOnly(call: (req: KernelCall) => Promise<unknown>): Pick<Kernel, 'attest' | 'sealed'> {
  return {
    sealed: {
      setPlaceholders: async (list) => void (await call({ op: 'sealed-placeholders', list })),
    },
    attest: ((path: string, options?: AttestOptions) =>
      call({ op: 'attest', path, ...(options ? { options } : {}) })) as Kernel['attest'],
  };
}

async function declaration(
  { worker }: KernelOptions,
  { complete }: DeclaredPolicy
): Promise<Pick<InitRequest, 'workerPolicy' | 'workerScripts'>> {
  return complete ? { workerPolicy: complete, workerScripts: await readScripts(worker) } : {};
}

async function bootWorker(
  options: KernelOptions,
  leaseTag: string | undefined,
  call: (req: KernelCall, handlers?: Handlers) => Promise<unknown>,
  worker: Worker,
  fail: (err: Error) => void,
  { declared, take }: Offers
) {
  try {
    const init = await initCall(options, options.network?.transport);
    const initialized = await call(
      {
        ...init,
        ...(await declaration(options, declared)),
        ...(leaseTag ? { leaseTag, leaseMemory: true as const } : {}),
      },
      { capabilities: take }
    );
    if (leaseTag && initialized !== 'cdp-lease-v1')
      throw new Error('worker does not support a lease-only kernel');
  } catch (err) {
    fail(err instanceof Error ? err : new Error('kernel initialization failed'));
    worker.terminate();
    throw err;
  }
}

function endWorker(
  worker: Worker,
  lease: boolean,
  call: (req: KernelCall) => Promise<unknown>,
  close: () => void
) {
  let ending: Promise<void> | undefined;
  const end = () => {
    close();
    worker.terminate();
  };
  return () => {
    if (!lease) return end();
    ending ??= call({ op: 'lease-memory-end' })
      .then(
        () => {},
        () => {}
      )
      .finally(end);
    return ending;
  };
}

function installer(call: (req: KernelCall) => Promise<unknown>) {
  return async (input: LeaseCliInput) => {
    checkCli(input);
    await call({ op: 'lease-cli-install', input });
  };
}

function mountCalls(
  call: (request: KernelCall) => Promise<unknown>
): Pick<Kernel, 'mount' | 'umount' | 'mounts'> {
  return {
    mount: async (spec, how) =>
      (await call({
        op: 'mount',
        spec,
        ...(how !== undefined ? { how } : {}),
      })) as PageMountEntry,
    umount: async (target) => void (await call({ op: 'umount', target })),
    mounts: async () => (await call({ op: 'mounts' })) as PageMountEntry[],
  };
}

export async function createKernel(options: KernelOptions = {}): Promise<Kernel> {
  const lease = checkOptions(options);
  const offered = offers(() => failure === undefined, options.workerPolicy);
  const url = options.worker ?? new URL('./kernel-worker.js', import.meta.url);
  const worker = new Worker(url, { type: 'module', name: 'slicc-kernel' });
  const pending = new Map<number, Pending>();
  let nextId = 0;
  let failure: Error | undefined;

  const dials = dialer((req) => call(req));
  const files = fileWatches(
    (req) => request(req),
    (req) => call(req)
  );
  const cdp = cdpBridge(lease ? leaseHook(lease) : options.cdp);
  const facades = facadeBridge(options.facades);
  const bound = boundTo(offered);
  const sealed = hookRelays(worker, options, bound);
  const approvals = approver(options.approve, worker);
  const fail = (error: Error) => {
    dials.reset();
    for (const each of [cdp, facades, sealed, approvals]) each.close();
    failure = error;
    bridge?.close();
    uplinks?.close();
    for (const call of pending.values()) call.reject(error);
    pending.clear();
  };
  const transport = options.network?.transport;
  const bridge = transportBridge(worker, transport);
  const uplinks = uplinkServer(worker, options.network?.uplink);
  async function chosen(handle: MediumHandle | undefined): Promise<FileSystemDirectoryHandle> {
    if (handle) {
      const state = await handle.requestPermission?.({ mode: 'readwrite' });
      if (state === undefined || state === 'granted') return handle;
      throw new Error('permission for the folder was not granted');
    }
    if (!options.requestDirectory) throw new Error('this page cannot ask for a folder');
    return options.requestDirectory();
  }
  async function grantHostfs({ id, source, ...asked }: HostfsRequest): Promise<void> {
    try {
      if (!options.hostfs) throw new Error('this page gives no host folders');
      const grant = await options.hostfs(source, asked);
      const ports = grant && 'port' in grant ? [grant.port] : [];
      worker.postMessage({ hostfsGrant: { id, grant } }, ports);
    } catch (err) {
      worker.postMessage({ hostfsGrant: { id, error: (err as Error).message ?? String(err) } });
    }
  }
  const policy = (asked: { id: number; req: ProcessMountRequest }) =>
    mountPolicy(options, worker, asked);
  const pendingMedium = ({ target, source, handle }: PendingMedium) =>
    options.onMountPending?.({
      target,
      source,
      insert: async () => void (await call(await insertCall(target, await chosen(handle), source))),
    });
  const aside = (data: WorkerMessage): data is { denial: Denial } | FileChanged => {
    if (files.event(data)) return true;
    if (!('denial' in data)) return sealed.handle(data);
    options.onDenial?.(data.denial);
    return true;
  };
  const relays = { cdp, facades, cut: cutter(dials, [cdp, facades]) };
  const hosts = { ...relays, policy, medium: pendingMedium, hostfs: grantHostfs };
  worker.addEventListener('message', ({ data }: MessageEvent<WorkerMessage>) => {
    if (aside(data)) return;
    if (approvals.handle(data)) return;
    if (hasEnded(data, worker, fail)) return;
    if ('net' in data) return bridge?.answer(data);
    if ('uplink' in data) return uplinks?.answer(data);
    if (hostedMessage(data, hosts)) return;
    const call = pending.get(data.id);
    if (!call) return;
    if (data.fd !== undefined) return call.output?.(data.fd, data.bytes as Uint8Array);
    if (data.started !== undefined) return call.started?.(data.started);
    pending.delete(data.id);
    settle(call, data);
  });
  worker.addEventListener('error', (event) => {
    event.preventDefault();
    fail(new Error(`slicc-kernel worker failed: ${event.message}`));
  });

  function request(
    req: KernelCall,
    handlers: Handlers = {}
  ): { id: number; done: Promise<unknown> } {
    const id = ++nextId;
    if (failure) return { id, done: Promise.reject(failure) };
    const done = new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject, ...handlers });
      worker.postMessage({ ...req, id });
    });
    return { id, done };
  }

  const call = (req: KernelCall, handlers?: Handlers) => request(req, handlers).done;

  async function openTerminal(argv: string[], opts: TerminalOptions = {}): Promise<Terminal> {
    const { onData, ...options } = opts;
    let listener = onData ?? null;
    const backlog: Uint8Array[] = [];
    const started = Promise.withResolvers<number>();
    const { id, done } = request(
      { op: 'open-terminal', argv, options },
      {
        output: (_fd, bytes) => (listener ? listener(bytes) : backlog.push(bytes)),
        started: started.resolve,
      }
    );
    done.catch(started.reject);
    const pid = await started.promise;
    const send = (action: TerminalAction) =>
      void call({ op: 'terminal', terminal: id, ...action }).catch(() => undefined);
    return {
      pid,
      exited: quiet(done.then((r) => endedOf(r).status)),
      ended: quiet(done.then(endedOf)),
      get onData() {
        return listener;
      },
      set onData(next) {
        listener = next;
        if (next) for (const bytes of backlog.splice(0)) next(bytes);
      },
      write: (data) =>
        send({
          action: 'write',
          bytes: typeof data === 'string' ? new TextEncoder().encode(data) : data,
        }),
      resize: (cols, rows) => send({ action: 'resize', cols, rows }),
      signal: (name) => send({ action: 'signal', signal: name }),
      close: () => send({ action: 'close' }),
    };
  }

  await bootWorker(options, lease?.tag, call, worker, fail, offered);

  return {
    installLeaseCli: installer(call),
    async run(argv, runOptions = {}) {
      const { onStdout, onStderr, stdin, ...rest } = runOptions;
      const streams = { 1: streamer(onStdout), 2: streamer(onStderr) };
      const input = typeof stdin === 'string' ? new TextEncoder().encode(stdin) : stdin;
      const result = (await call(
        { op: 'run', argv, options: { ...rest, ...(input ? { stdin: input } : {}) } },
        { output: (fd, bytes) => streams[fd](bytes) }
      )) as RawRun;
      return decodedRun(result);
    },
    openTerminal,
    sudoRun: (replay, sudoOptions = {}) => sudoRunOn(request, replay, sudoOptions),
    sudoAudit: async () => (await call({ op: 'sudo-audit' })) as string[],
    ...clientApi(call, bound),
    ...accounts(call, bound.supports, options.users === undefined ? DEFAULT_USERS : options.users),
    setRoutes: async (routes) => void (await call({ op: 'routes', routes })),
    chmod: async (path, mode) => void (await call({ op: 'chmod', path, mode })),
    integrity: {
      revoke: async (path) =>
        void (await call({ op: 'integrity-revoke', ...(path !== undefined ? { path } : {}) })),
    },
    updateTransportTraits: traitsUpdater(transport, call),
    dial: dials.dial,
    loopbackFetch: (input, fetchOptions) => loopbackFetch(dials.dial, input, fetchOptions),
    ...mountCalls(call),
    insert: async (target, handle) => void (await call(await insertCall(target, handle))),
    ...pageOnly(call),
    watch: files.watch,
    terminate: endWorker(worker, Boolean(lease), call, () =>
      fail(new Error('slicc-kernel terminated'))
    ),
  };
}
