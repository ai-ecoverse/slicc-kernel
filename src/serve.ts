import {
  declaredSupports,
  KERNEL_CAPABILITIES,
  kernelSupports,
  received,
  type Supports,
  usersSupport,
} from './capabilities.ts';
import { LEASE_USER, LeaseCliImage, type LeaseCliInput } from './cdp/lease-cli.ts';
import { portCdpHook } from './cdp/port.ts';
import type { CdpHook } from './cdp/types.ts';
import { type LockManagerLike, locksOf } from './client/protocol.ts';
import { type ServedClient, serveClient } from './client/serve-client.ts';
import { type ClipboardReply, clipboardAsker } from './clipboard-relay.ts';
import { devicesAsker, devicesReplyOf } from './devices-relay.ts';
import { embedderAsker, embedderReplyOf } from './embedder-relay.ts';
import { portFacadeHook } from './facade/port.ts';
import type { FacadeSpec } from './facade/types.ts';
import type { Attestation, AttestOptions } from './fs/attest.ts';
import type { Denial, DenialHook } from './fs/dac.ts';
import type { IntegrityLookup } from './fs/integrity.ts';
import { keepsOpenFiles } from './fs/keeps-open.ts';
import type { LastingStorage } from './fs/lasting.ts';
import type { Lasting } from './fs/lasting-meta.ts';
import { LEASE_FS_ENTRIES } from './fs/memory-budget.ts';
import { META_DB, MemoryMeta, type MetaStore } from './fs/meta.ts';
import { dirsChannel } from './fs/notice.ts';
import { OpfsFs } from './fs/opfs.ts';
import { clonable, directoryAt, type Portable } from './fs/portable.ts';
import { type ProtectInit, type Protection, protectInit } from './fs/protect.ts';
import { lockManager } from './fs/remote.ts';
import { opfsProbe, Room, rootProbe } from './fs/room.ts';
import { metadataName } from './fs/roots.ts';
import { fsError, modeOption, type UsersMode } from './fs/types.ts';
import { type IntegrityReply, integrityAsker } from './integrity-relay.ts';
import type { ClipboardHook } from './kernel/clipboard.ts';
import type { DeviceHook, DeviceSpec } from './kernel/devices.ts';
import { dialSocket, serveSocket } from './kernel/dial.ts';
import { type Dmi, dmiOption } from './kernel/dmi.ts';
import type { EmbedderHook, EmbedderKindPolicy } from './kernel/embedder.ts';
import type { WasmWorkerLike } from './kernel/host.ts';
import { CA_DB, caStore } from './kernel/net/network.ts';
import { RemoteTransport, type TransportReply } from './kernel/net/remote-transport.ts';
import type { RouteTable } from './kernel/net/routes.ts';
import type { SealedFetchHook } from './kernel/net/sealed-fetch.ts';
import type { RealmTransportTraits } from './kernel/net/transport.ts';
import { RemoteUplink, type UplinkReply, type UplinkTraits } from './kernel/net/uplink.ts';
import type { SealedHook } from './kernel/sealed.ts';
import { SIG } from './kernel/signals.ts';
import {
  type CronOptions,
  Launcher,
  type LauncherOptions,
  type ModuleUrlMaker,
  type PendingMedium,
  type RunOptions,
  type TerminalOptions,
  type TerminalSession,
  tagOption,
} from './launcher.ts';
import type { MediumHandle } from './mount/fsa.ts';
import type { HostfsGrantHook, HostfsPortGrant, HostfsRefusal } from './mount/hostfs.ts';
import type { HostfsMountOrigin } from './mount/hostfs-origins.ts';
import { type HostfsRecords, noRecords } from './mount/hostfs-records.ts';
import type { MediaStore } from './mount/media.ts';
import type { MountSpec } from './mount/mount-fs.ts';
import type { ProcessMountRequest } from './mount/syscall.ts';
import { leaseMemoryRoot } from './node/memory-root.ts';
import type { WorkerScripts } from './pin.ts';
import { localPorts } from './ports.ts';
import { type SealedReply, sealedAsker } from './sealed-relay.ts';
import type { ApproveHook, SudoReply } from './sudo.ts';
import type { AddUser, RemoveUser } from './users.ts';
import { withheldBy } from './withheld.ts';
import { declaredPolicy, type WorkerPolicies } from './worker-policy.ts';

export interface KernelPort {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: 'message', handler: (event: MessageEvent) => void): void;
}

export interface InitRequest {
  id: number;
  op: 'init';
  root?: FileSystemDirectoryHandle;
  rootPath?: string[];
  modules?: string;
  commands?: { append?: readonly string[] };
  env?: Record<string, string>;
  metadata?: string | false;
  media?: string | false;
  ca?: string | false;
  transport?: RealmTransportTraits;
  uplink?: { traits: UplinkTraits; routes?: RouteTable; nameserver?: string };
  doh?: string | false;
  hostfs?: boolean;
  hostfsOrigins?: boolean;
  hostname?: string;
  dmi?: Dmi;
  timeZone?: string;
  users?: UsersMode;
  loopSignals?: boolean;
  holdFiles?: boolean;
  protect?: ProtectInit;
  denials?: boolean;
  sealed?: boolean;
  sealedFetch?: boolean;
  clipboard?: boolean;
  requests?: Record<string, EmbedderKindPolicy>;
  devices?: boolean;
  approve?: boolean;
  processMounts?: boolean | 'ask';
  cdp?: boolean;
  leaseTag?: string;
  leaseMemory?: true;
  capabilities?: true;
  workerPolicy?: WorkerPolicies;
  workerScripts?: WorkerScripts;
  facades?: Record<string, { port: number; hook?: boolean }>;
}

export interface RunRequest {
  id: number;
  op: 'run';
  argv: string[];
  options: Omit<RunOptions, 'onStdout' | 'onStderr'>;
}

export interface OpenTerminalRequest {
  id: number;
  op: 'open-terminal';
  argv: string[];
  options: Omit<TerminalOptions, 'onData'>;
}

export interface SudoRunKernelRequest {
  id: number;
  op: 'sudo-run';
  replay: unknown;
  options: { stdout?: string; stderr?: string; tag?: string | readonly string[] };
}

export type TerminalAction =
  | { action: 'write'; bytes: Uint8Array }
  | { action: 'resize'; cols: number; rows: number }
  | { action: 'signal'; signal: string }
  | { action: 'close' };

export type TerminalRequest = { id: number; op: 'terminal'; terminal: number } & TerminalAction;

export interface ConnectRequest {
  id: number;
  op: 'connect';
  user?: string | number;
  tag?: string;
  sudo?: boolean;
  spawn?: boolean;
  readonly?: boolean;
  network?: boolean;
  folders?: readonly string[];
  require?: readonly string[];
  requests?: Record<string, EmbedderKindPolicy> | 'attach';
  devices?: true | 'attach';
}

export type DevicesRequest =
  | { id: number; op: 'devices-add'; spec: DeviceSpec; client: number }
  | { id: number; op: 'devices-remove'; node: number };

export type UsersRequest =
  | { id: number; op: 'users-add'; user: AddUser }
  | { id: number; op: 'users-remove'; name: string; options?: RemoveUser }
  | { id: number; op: 'users-set-quota'; name: string; bytes: number | null }
  | { id: number; op: 'users-quota'; name: string }
  | { id: number; op: 'users-set-nproc'; name: string; programs: number | null }
  | { id: number; op: 'users-nproc'; name: string }
  | { id: number; op: 'users-set-home'; name: string; path: string }
  | { id: number; op: 'users-list' }
  | { id: number; op: 'groups-list' }
  | { id: number; op: 'groups-add'; name: string; gid: number }
  | { id: number; op: 'groups-add-member' | 'groups-remove-member'; group: string; user: string };

export interface RoutesRequest {
  id: number;
  op: 'routes';
  routes: RouteTable;
}

export interface TraitsRequest {
  id: number;
  op: 'transport-traits';
  traits?: RealmTransportTraits;
}

export type MountRequest =
  | { id: number; op: 'mount'; spec: MountSpec; how?: HostfsMountOrigin }
  | { id: number; op: 'umount'; target: string }
  | { id: number; op: 'mounts' }
  | ({ id: number; op: 'insert'; target: string; source?: string } & Portable<MediumHandle>);

export interface DialRequest {
  id: number;
  op: 'dial';
  port: number;
  host?: string;
}

export type AttestRequest =
  | { id: number; op: 'attest'; path: string; options?: AttestOptions }
  | { id: number; op: 'chmod'; path: string; mode: number }
  | { id: number; op: 'integrity-revoke'; path?: string }
  | { id: number; op: 'watch-files'; paths: string[] }
  | { id: number; op: 'unwatch-files'; watch: number };

export interface FileChanged {
  fileChanged: { watch: number; path: string };
}

type SudoKernelRequest = SudoRunKernelRequest | { id: number; op: 'sudo-audit' };

function isSudoRequest(req: KernelRequest): req is SudoKernelRequest {
  return req.op === 'sudo-run' || req.op === 'sudo-audit';
}

export type KernelRequest =
  | { id: number; op: 'lease-cli-install'; input: LeaseCliInput }
  | { id: number; op: 'lease-memory-end' }
  | { id: number; op: 'sealed-placeholders'; list: readonly string[] }
  | AttestRequest
  | InitRequest
  | RunRequest
  | OpenTerminalRequest
  | SudoKernelRequest
  | TerminalRequest
  | ConnectRequest
  | DevicesRequest
  | UsersRequest
  | MountRequest
  | DialRequest
  | RoutesRequest
  | TraitsRequest;

type WithoutId<T> = T extends unknown ? Omit<T, 'id'> : never;

export type KernelCall = WithoutId<KernelRequest>;

function networkOp(
  l: Launcher,
  req: RoutesRequest | TraitsRequest,
  remote: RemoteTransport | undefined
): boolean {
  if (req.op === 'routes') {
    l.setRoutes(req.routes);
    return true;
  }
  if (remote && req.traits) remote.traits = req.traits;
  return l.updateTransportTraits();
}

export async function inOpfs(deps: ServeDeps, root: FileSystemDirectoryHandle): Promise<boolean> {
  if (deps.syncAccess !== true) return false;
  const opfs = await deps.storage().catch(() => undefined);
  return (await opfs?.resolve(root).catch(() => null)) != null;
}

async function rootNamed(
  deps: ServeDeps,
  req: InitRequest,
  root: FileSystemDirectoryHandle
): Promise<InitRequest> {
  if (req.metadata !== undefined || (!req.root && !req.rootPath) || !deps.rootId) return req;
  const top = await deps.storage().catch(() => undefined);
  const name = await metadataName(top, root, deps.rootId);
  return name === META_DB ? req : { ...req, metadata: name };
}

async function checkedSupport(
  declared: Supports,
  users: unknown,
  root: FileSystemDirectoryHandle
): Promise<Supports> {
  return usersSupport(declared, users, users === 'enforce' && (await keepsOpenFiles(root)));
}

async function rootOf(deps: ServeDeps, req: InitRequest): Promise<FileSystemDirectoryHandle> {
  if (req.root) return req.root;
  const top = await deps.storage();
  return req.rootPath ? directoryAt(top, req.rootPath) : top;
}

type InsertRequest = Extract<MountRequest, { op: 'insert' }>;

async function insertedHandle(
  deps: ServeDeps,
  req: InsertRequest,
  lasting: LastingStorage | undefined
): Promise<MediumHandle> {
  const handle = 'path' in req ? await directoryAt(await deps.storage(), req.path) : req.handle;
  return lasting ? lasting.adopt(handle) : handle;
}

export function crossable(medium: PendingMedium): PendingMedium {
  if (!medium.handle || clonable(medium.handle)) return medium;
  const { handle: _, ...rest } = medium;
  return rest;
}

export type LastingHost = (metadata: string | false) => Promise<Lasting>;

export interface ServeDeps {
  rootId?: (root: FileSystemDirectoryHandle) => Promise<string>;
  storage: () => Promise<FileSystemDirectoryHandle>;
  syncAccess?: boolean;
  leavesCopies?: boolean;
  lasting?: LastingHost;
  shown?: (shown: boolean) => void;
  createWorker: () => WasmWorkerLike;
  createDriverWorker?: () => WasmWorkerLike;
  pin?: (scripts: WorkerScripts | undefined) => void;
  moduleUrl?: ModuleUrlMaker;
  metadata?: (name: string) => Promise<MetaStore>;
  media?: (name: string, lasting?: LastingStorage) => Promise<MediaStore>;
  hostfsRecords?: (name: string) => Promise<HostfsRecords>;
  locks?: LockManagerLike | null;
}

function workers(
  deps: ServeDeps
): Pick<LauncherOptions, 'createWorker' | 'createDriverWorker' | 'moduleUrl'> {
  return {
    createWorker: deps.createWorker,
    ...(deps.createDriverWorker ? { createDriverWorker: deps.createDriverWorker } : {}),
    ...(deps.moduleUrl ? { moduleUrl: deps.moduleUrl } : {}),
  };
}

export function signalNumber(name: string): number {
  const key = name.slice(3);
  if (!name.startsWith('SIG') || !Object.hasOwn(SIG, key))
    throw new Error(`unknown signal ${name}`);
  return (SIG as Record<string, number>)[key];
}

function act(session: TerminalSession, req: TerminalAction): void {
  if (req.action === 'write') session.write(req.bytes);
  else if (req.action === 'resize') session.resize(req.cols, req.rows);
  else if (req.action === 'signal') session.signal(signalNumber(req.signal));
  else session.close();
}

function dirsChannelOf(name: string | false): string | undefined {
  return name === false ? undefined : dirsChannel(name);
}

function caDb(req: InitRequest): string | false {
  const name = req.ca ?? (req.metadata ? `${req.metadata}-ca` : CA_DB);
  const taken = [req.metadata ?? META_DB, req.media ?? `${req.metadata ?? META_DB}:media`];
  if (name !== false && taken.includes(name)) {
    throw new Error(`the CA cannot share the IndexedDB database ${name}`);
  }
  return name;
}

async function stores(
  deps: ServeDeps,
  name: string | false,
  media: string | false | undefined
): Promise<{ meta?: MetaStore | undefined; media?: MediaStore | undefined }> {
  const handles = media ?? (name === false ? false : `${name}:media`);
  if (handles !== false && handles === name) {
    throw new Error(`media and metadata cannot share the IndexedDB database ${name}`);
  }
  return {
    ...(name === false ? {} : { meta: await deps.metadata?.(name) }),
    ...(handles === false ? {} : { media: await deps.media?.(handles) }),
  };
}

async function rootFs(
  deps: ServeDeps,
  req: InitRequest,
  found: FileSystemDirectoryHandle,
  name: string | false,
  { lasting, meta }: { lasting: Lasting | undefined; meta: MetaStore | undefined }
): Promise<OpfsFs> {
  const ranged = await inOpfs(deps, found);
  const root = (await lasting?.storage.adopt(found)) ?? found;
  const room = ranged ? new Room(opfsProbe(deps.storage)) : undefined;
  return new OpfsFs(root, meta, dirsChannelOf(name), {
    ranged,
    room,
    aside: deps.leavesCopies,
    ...holdFilesOf(req),
  });
}

type Media = NonNullable<ServeDeps['media']>;

const overLasting = (deps: ServeDeps, lasting: Lasting | undefined): ServeDeps =>
  lasting
    ? {
        ...deps,
        metadata: async () => lasting.meta as MetaStore,
        media: deps.media && ((name) => (deps.media as Media)(name, lasting.storage)),
      }
    : deps;

async function hostfsHooks(
  deps: ServeDeps,
  req: InitRequest,
  name: string | false,
  hostfs: HostfsGrantHook
): Promise<Pick<LauncherOptions, 'hostfs' | 'hostfsRecords'>> {
  if (!req.hostfs) return {};
  if (!req.hostfsOrigins) return { hostfs };
  if (name === false || !deps.hostfsRecords) return { hostfs, hostfsRecords: noRecords() };
  const hostfsRecords = await deps.hostfsRecords(`${name}:hostfs`).catch(noRecords);
  return { hostfs, hostfsRecords };
}

interface Held {
  name: string;
  release?: () => void;
}

async function ownLock(locks: LockManagerLike): Promise<Held> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const name = `slicc-kernel:${crypto.randomUUID()}`;
  await new Promise<void>((granted) => {
    void locks.request(name, () => {
      granted();
      return promise;
    });
  });
  return { name, release: resolve };
}

class Losses {
  private readonly open = new Set<() => void>();
  private next = Promise.withResolvers<void>();
  storage: LastingStorage | undefined;

  readonly gone = (): Promise<void> => this.next.promise;

  use(storage: LastingStorage | undefined, port: KernelPort, clients: Set<ServedClient>): void {
    this.storage = storage;
    storage?.onLost(() => {
      const { resolve } = this.next;
      this.next = Promise.withResolvers<void>();
      resolve();
      for (const close of [...this.open]) close();
      for (const client of [...clients]) client.detach(false, CUT);
      port.postMessage({ cut: true });
    });
  }

  async over(): Promise<void> {
    await this.storage?.live();
  }

  after<A extends unknown[], R>(op: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
    return async (...args) => {
      await this.over();
      return op(...args);
    };
  }

  add(serve: (done: () => void) => () => void): void {
    const close = serve(() => this.open.delete(close));
    this.open.add(close);
  }
}

function cdpOption(
  req: InitRequest,
  port: KernelPort,
  losses: Losses
): { cdp?: CdpHook; leaseTag?: string } {
  if (!req.cdp && !req.leaseTag) return {};
  return {
    ...(req.leaseTag ? { leaseTag: req.leaseTag } : {}),
    cdp: portCdpHook(
      (request, cdp) =>
        port.postMessage({ cdpOpen: request, port: cdp }, [cdp as unknown as MessagePort]),
      losses.storage && losses.gone
    ),
  };
}

function pageHooks(req: InitRequest, port: KernelPort, losses: Losses) {
  return { ...cdpOption(req, port, losses), ...facadesOption(req, port, losses) };
}

function facadesOption(
  req: InitRequest,
  port: KernelPort,
  losses: Losses
): { facades?: Record<string, FacadeSpec> } {
  if (!req.facades) return {};
  const hook = portFacadeHook(
    (request, facade) =>
      port.postMessage({ facadeOpen: request, port: facade }, [facade as unknown as MessagePort]),
    losses.storage && losses.gone
  );
  const facades: Record<string, FacadeSpec> = {};
  for (const [name, spec] of Object.entries(req.facades)) {
    facades[name] = { port: spec.port, ...(spec.hook ? { hook } : {}) };
  }
  return { facades };
}

function remotes(
  port: KernelPort,
  req: InitRequest
): { transport?: RemoteTransport; uplink?: RemoteUplink } {
  return {
    ...(req.transport ? { transport: new RemoteTransport(port, req.transport, true) } : {}),
    ...(req.uplink
      ? {
          uplink: new RemoteUplink(
            port,
            req.uplink.traits,
            req.uplink.routes,
            req.uplink.nameserver
          ),
        }
      : {}),
  };
}

async function dial(l: Launcher, req: DialRequest, losses: Losses): Promise<MessagePort> {
  await losses.over();
  const socket = dialSocket(l.net, req.port, req.host);
  const { port1, port2 } = new MessageChannel();
  losses.add((done) => serveSocket(socket, port1, done));
  return port2;
}

interface SudoApprovals {
  ask: ApproveHook;
  answer(reply: { id: string; answer: SudoReply }): void;
}

function sudoApprovals(port: KernelPort): SudoApprovals {
  const waiting = new Map<string, (answer: SudoReply) => void>();
  return {
    ask: (req, { signal }) =>
      new Promise<SudoReply>((resolve) => {
        waiting.set(req.id, resolve);
        signal.addEventListener(
          'abort',
          () => {
            waiting.delete(req.id);
            port.postMessage({ sudoAbort: { id: req.id, reason: String(signal.reason) } });
            resolve('deny');
          },
          { once: true }
        );
        port.postMessage({ sudoAsk: req });
      }),
    answer({ id, answer }) {
      waiting.get(id)?.(answer);
      waiting.delete(id);
    },
  };
}

function answered(
  data: {
    net?: unknown;
    uplink?: unknown;
    sudoAnswer?: { id: string; answer: SudoReply };
  },
  remote: RemoteTransport | undefined,
  uplink: RemoteUplink | undefined,
  approvals: SudoApprovals
): boolean {
  if (data.sudoAnswer) approvals.answer(data.sudoAnswer);
  else if (data.net !== undefined) remote?.receive(data as TransportReply);
  else if (typeof data.uplink === 'string') uplink?.receive(data as UplinkReply);
  else return false;
  return true;
}

export interface GrantReply {
  id: number;
  grant?: HostfsPortGrant | HostfsRefusal;
  error?: string;
}

const USERS_OPS: ReadonlySet<string> = new Set([
  'users-add',
  'users-remove',
  'users-set-quota',
  'users-quota',
  'users-set-nproc',
  'users-nproc',
  'users-set-home',
  'users-list',
  'groups-list',
  'groups-add',
  'groups-add-member',
  'groups-remove-member',
]);

const ATTEST_OPS: ReadonlySet<string> = new Set([
  'attest',
  'watch-files',
  'unwatch-files',
  'chmod',
  'integrity-revoke',
]);

const MOUNT_OPS: ReadonlySet<string> = new Set(['mount', 'umount', 'mounts', 'insert']);

function isMountRequest(req: KernelRequest): req is MountRequest {
  return MOUNT_OPS.has(req.op);
}

function isAttestRequest(req: KernelRequest): req is AttestRequest {
  return ATTEST_OPS.has(req.op);
}

function isUsersRequest(req: KernelRequest): req is UsersRequest | DevicesRequest {
  return USERS_OPS.has(req.op) || req.op === 'devices-add' || req.op === 'devices-remove';
}

function transferOf(req: KernelRequest, result: unknown): Transferable[] | undefined {
  if (result instanceof MessagePort) return [result];
  const bound = (result as { port?: unknown } | null)?.port;
  if (req.op === 'connect' && bound instanceof MessagePort) return [bound];
  if (req.op === 'attest' && 'bytes' in (result as object)) {
    return [(result as Attestation).bytes.buffer as ArrayBuffer];
  }
  return undefined;
}

function attestOps(port: KernelPort) {
  const watches = new Map<number, () => void>();
  return async (l: Launcher, req: AttestRequest): Promise<unknown> => {
    if (req.op === 'attest') return l.attest(req.path, req.options);
    if (req.op === 'chmod') return l.fs.chmod(req.path, modeOption(req.mode)).then(() => true);
    if (req.op === 'integrity-revoke') return l.revokeIntegrity(req.path).then(() => true);
    if (req.op === 'unwatch-files') {
      watches.get(req.watch)?.();
      return watches.delete(req.watch);
    }
    const notify = (path: string) => port.postMessage({ fileChanged: { watch: req.id, path } });
    watches.set(req.id, await l.watchFiles(req.paths, notify));
    return req.id;
  };
}

function pageSupports(workerPolicy?: WorkerPolicies): Supports {
  return declaredSupports(kernelSupports, declaredPolicy(workerPolicy));
}

function offered(req: KernelRequest, supports: Supports): { capabilities?: readonly string[] } {
  return req.op === 'init' && req.capabilities === true
    ? { capabilities: KERNEL_CAPABILITIES.filter(supports) }
    : {};
}

function failure(err: unknown): { error: string; code?: string } {
  const code = (err as { code?: unknown } | null)?.code;
  return {
    error: err instanceof Error ? err.message : String(err),
    ...(typeof code === 'string' ? { code } : {}),
  };
}

function pageReplied(
  data: unknown,
  requests: ReturnType<typeof embedderAsker>,
  devices: ReturnType<typeof devicesAsker>
): boolean {
  const embedderReply = embedderReplyOf(data);
  if (embedderReply) requests.answer(embedderReply);
  const devicesReply = devicesReplyOf(data);
  if (devicesReply) devices.answer(devicesReply);
  return embedderReply !== undefined || devicesReply !== undefined;
}

function devicesOp(l: Launcher, req: DevicesRequest): Promise<number> | boolean {
  return req.op === 'devices-add'
    ? l.devices.add(req.spec, req.client)
    : l.devices.remove(req.node);
}

function usersOp(l: Launcher, req: UsersRequest | DevicesRequest): Promise<unknown> | boolean {
  if (req.op === 'devices-add' || req.op === 'devices-remove') return devicesOp(l, req);
  if (req.op === 'users-add') return l.users.add(req.user);
  if (req.op === 'users-remove') return l.users.remove(req.name, req.options);
  if (req.op === 'users-set-quota') return l.users.setQuota(req.name, req.bytes);
  if (req.op === 'users-quota') return l.users.quota(req.name);
  if (req.op === 'users-set-nproc') return l.users.setNproc(req.name, req.programs);
  if (req.op === 'users-nproc') return l.users.nproc(req.name);
  if (req.op === 'users-set-home') return l.users.setHome(req.name, req.path);
  if (req.op === 'groups-list') return l.users.groups();
  if (req.op === 'groups-add') return l.users.addGroup(req.name, req.gid);
  if (req.op === 'groups-add-member') return l.users.addMember(req.group, req.user);
  if (req.op === 'groups-remove-member') return l.users.removeMember(req.group, req.user);
  return l.users.list();
}

interface ConnectDeps {
  ready(): Promise<Launcher>;
  clients: Set<ServedClient>;
  requests: ReturnType<typeof embedderAsker>;
  devices: ReturnType<typeof devicesAsker>;
  held: (() => Promise<Held>) | undefined;
  losses: Losses;
  locks: LockManagerLike | undefined;
  supports: Supports;
}

const CUT = "the browser cut this client's connection to the slicc-kernel";

let clientIds = 0;

async function connectClient(
  deps: ConnectDeps,
  { user, tag, requests: bind, devices, require, ...limits }: Omit<ConnectRequest, 'id' | 'op'>
): Promise<MessagePort | { port: MessagePort; client: number }> {
  const l = await deps.ready();
  tagOption(tag);
  received(limits, require, deps.supports);
  const withheld = withheldBy({ ...limits, requests: bind, devices });
  if (user !== undefined && !(await l.users.lookup(user))) {
    throw fsError('ENOENT', `no user ${String(user)}`);
  }
  if (l.leaseImage) {
    l.leaseImage.ready();
    if (user !== undefined && user !== LEASE_USER)
      throw fsError('EPERM', 'lease job user is fixed');
    user = LEASE_USER;
  }
  const held = !l.leaseImage && deps.held ? await deps.held() : undefined;
  await deps.losses.over();
  const client = ++clientIds;
  const endLease = l.cdp.bindClient(client, tag, bind || devices);
  const { port1, port2 } = new MessageChannel();
  const served = serveClient(port1, {
    launcher: deps.ready,
    signal: signalNumber,
    session: client,
    withheld,
    ...(bind === 'attach' ? { attachRequests: true } : {}),
    ...(devices === 'attach' ? { attachDevices: true } : {}),
    ...(user !== undefined ? { user } : {}),
    ...(tag !== undefined ? { tag } : {}),
    ...(!l.leaseImage && deps.locks ? { locks: deps.locks } : {}),
    ...(held ? { lock: held.name } : {}),
  });
  deps.clients.add(served);
  const unbind =
    bind && bind !== 'attach'
      ? l.embedder.register(client, deps.requests.hookFor(client, bind))
      : undefined;
  const unbindDevices =
    devices === true ? l.devices.register(client, deps.devices.hookFor(client)) : undefined;
  void served.closed.then(() => {
    endLease?.();
    held?.release?.();
    deps.clients.delete(served);
    unbind?.();
    unbindDevices?.();
  });
  return unbind || devices ? { port: port2, client } : port2;
}

const loopSignalsOf = (on: boolean | undefined): { loopSignals?: true } =>
  on === true ? { loopSignals: true } : {};

const holdFilesOf = (req: { holdFiles?: boolean }): { holdFiles?: true } =>
  req.holdFiles === true ? { holdFiles: true } : {};

function hostOptions(
  req: InitRequest,
  port: KernelPort,
  sealed: SealedHook,
  sealedFetch: SealedFetchHook,
  clipboard: ClipboardHook,
  lookup: IntegrityLookup,
  requests: ReturnType<typeof embedderAsker>,
  devices: ReturnType<typeof devicesAsker>
): {
  hostname?: string;
  dmi?: Dmi;
  timeZone?: string;
  doh?: string | false;
  users?: UsersMode;
  onDenial?: DenialHook;
  sealed?: SealedHook;
  sealedFetch?: SealedFetchHook;
  clipboard?: ClipboardHook;
  embedder?: EmbedderHook;
  devices?: DeviceHook;
  protect?: Protection;
  cron: CronOptions;
} {
  return {
    cron: { lock: `slicc-kernel-cron:${req.metadata ?? META_DB}` },
    ...(req.hostname !== undefined ? { hostname: req.hostname } : {}),
    ...dmiOption(req.dmi),
    ...(req.timeZone !== undefined ? { timeZone: req.timeZone } : {}),
    ...(req.doh !== undefined ? { doh: req.doh } : {}),
    ...(req.users !== undefined ? { users: req.users } : {}),
    ...(req.denials ? { onDenial: (denial: Denial) => port.postMessage({ denial }) } : {}),
    ...(req.protect ? { protect: hostProtect(req.protect, lookup) } : {}),
    ...(req.sealed ? { sealed } : {}),
    ...(req.sealedFetch ? { sealedFetch } : {}),
    ...(req.clipboard ? { clipboard } : {}),
    ...(req.requests ? { embedder: requests.hookFor(0, req.requests) } : {}),
    ...(req.devices ? { devices: devices.hookFor(0) } : {}),
  };
}

function hostProtect(init: ProtectInit, lookup: IntegrityLookup): Protection {
  const { integrity, ...rest } = protectInit(init);
  return { ...rest, ...(integrity ? { integrity: { ...integrity, lookup } } : {}) };
}

function policyAsker(port: KernelPort) {
  const policies = new Map<number, (allowed: boolean) => void>();
  let nextPolicy = 0;
  const askPolicy = (req: ProcessMountRequest) =>
    new Promise<boolean>((resolve) => {
      const id = ++nextPolicy;
      policies.set(id, resolve);
      port.postMessage({ mountPolicy: { id, req } });
    });
  return {
    mountPolicy: (policy: InitRequest['processMounts']) =>
      policy === undefined ? {} : { processMounts: policy === 'ask' ? askPolicy : policy },
    allowed(data: unknown): boolean {
      const answer = (data as { mountAllowed?: { id: number; allowed: boolean } }).mountAllowed;
      if (!answer) return false;
      policies.get(answer.id)?.(answer.allowed);
      policies.delete(answer.id);
      return true;
    },
  };
}

function processOps(ready: () => Promise<Launcher>, reply: (id: number, body: object) => void) {
  const terminals = new Map<number, TerminalSession>();

  async function terminal(
    req: OpenTerminalRequest
  ): Promise<number | { status: number; signal: number }> {
    const onData = (bytes: Uint8Array) => reply(req.id, { fd: 1, bytes });
    const session = await (await ready()).openTerminal(req.argv, { ...req.options, onData });
    terminals.set(req.id, session);
    reply(req.id, { started: session.pid });
    try {
      const status = await session.exited;
      const signal = session.termsig();
      return signal ? { status, signal } : status;
    } finally {
      terminals.delete(req.id);
    }
  }

  async function run(req: RunRequest): Promise<unknown> {
    return (await ready()).run(req.argv, {
      ...req.options,
      onStdout: (bytes) => reply(req.id, { fd: 1, bytes }),
      onStderr: (bytes) => reply(req.id, { fd: 2, bytes }),
    });
  }

  async function sudoRun(req: SudoRunKernelRequest): Promise<{ status: number; signal?: number }> {
    const running = await (await ready()).sudoRun(req.replay, req.options);
    reply(req.id, { started: running.pid });
    return running.ended;
  }

  function onTerminal(req: TerminalRequest): boolean {
    const session = terminals.get(req.terminal);
    if (!session) throw new Error(`no terminal ${req.terminal}`);
    act(session, req);
    return true;
  }

  return { terminal, run, sudoRun, act: onTerminal };
}

function lockHolder(): (locks: LockManagerLike) => Promise<string> {
  let holding: Promise<string> | undefined;
  return (locks) => {
    holding ??= new Promise<string>((resolve) => {
      const name = `slicc-kernel:${crypto.randomUUID()}`;
      void locks.request(name, () => {
        resolve(name);
        return new Promise(() => {});
      });
    });
    return holding;
  };
}

async function memoryLauncher(
  deps: ServeDeps,
  port: KernelPort,
  req: InitRequest,
  root: FileSystemDirectoryHandle
): Promise<Launcher> {
  const fs = new OpfsFs(root, new MemoryMeta(LEASE_FS_ENTRIES), undefined, {
    ranged: true,
    locks: null,
    room: new Room(rootProbe(root)),
  });
  const image = new LeaseCliImage(fs.unguarded());
  const l = new Launcher({
    fs,
    ...workers(deps),
    ...cdpOption(req, port, new Losses()),
    leaseImage: image,
    protect: { paths: ['/node_modules'] },
    users: 'enforce',
    cron: { poll: false },
  });
  await l.prepare();
  await l.users.add({ name: LEASE_USER });
  return l;
}

class LeaseWorker {
  private memory: ReturnType<typeof leaseMemoryRoot> | undefined;
  disposed = false;
  get active() {
    return this.memory !== undefined;
  }
  boot(req: InitRequest, deps: ServeDeps, port: KernelPort, initialized: boolean) {
    if (
      initialized ||
      !req.leaseTag ||
      !req.leaseMemory ||
      req.root ||
      req.rootPath ||
      req.metadata !== false ||
      req.media !== false ||
      req.ca !== false
    )
      throw fsError('EINVAL', 'invalid memory lease initialization');
    this.memory = leaseMemoryRoot();
    return memoryLauncher(deps, port, req, this.memory.root);
  }
  async command(
    req: KernelRequest,
    ready: () => Promise<Launcher>,
    clients: Set<ServedClient>,
    next: (
      req: Exclude<KernelRequest, { op: 'lease-cli-install' | 'lease-memory-end' }>
    ) => Promise<unknown>
  ) {
    if (this.disposed) throw fsError('EPERM', 'lease job ended');
    if (req.op === 'lease-memory-end') {
      if (this.memory === undefined) throw fsError('EPERM', 'not a memory lease');
      this.disposed = true;
      const l = await ready();
      l.endLeaseProcesses();
      for (const c of clients) c.detach();
      l.unmountAll();
      this.memory.clear();
      return true;
    }
    if (req.op === 'lease-cli-install') {
      const l = await ready();
      if (!l.leaseImage) throw fsError('EPERM', 'not a memory lease');
      await l.leaseImage.install(req.input);
      return true;
    }
    if (this.active && req.op !== 'attest' && req.op !== 'connect')
      throw fsError('EPERM', 'use the bound lease job port');
    return next(req);
  }
}

export function grantAsker(port: KernelPort): {
  ask: HostfsGrantHook;
  granted(reply: GrantReply): void;
} {
  const grants = new Map<number, PromiseWithResolvers<HostfsPortGrant | HostfsRefusal>>();
  let nextGrant = 0;
  return {
    ask(source, options) {
      const id = ++nextGrant;
      const waiting = Promise.withResolvers<HostfsPortGrant | HostfsRefusal>();
      grants.set(id, waiting);
      port.postMessage({ hostfs: { id, source, ...options } });
      return waiting.promise;
    },
    granted({ id, grant, error }) {
      const waiting = grants.get(id);
      if (!waiting) return;
      grants.delete(id);
      if (grant) waiting.resolve(grant);
      else waiting.reject(Object.assign(new Error(error ?? 'no grant'), { code: 'EACCES' }));
    },
  };
}

export function serveKernel(port: KernelPort, deps: ServeDeps): void {
  let launcher: Promise<Launcher> | undefined;
  const leaseWorker = new LeaseWorker();
  let remote: RemoteTransport | undefined;
  let uplink: RemoteUplink | undefined;
  let storage: LastingStorage | undefined;
  const reply = (id: number, body: object, transfer?: Transferable[]) =>
    port.postMessage({ id, ...body }, transfer);
  const clients = new Set<ServedClient>();
  const sealed = sealedAsker(port);
  const clipboard = clipboardAsker(port);
  const requests = embedderAsker(port);
  const devices = devicesAsker(port);
  const integrity = integrityAsker(port);
  const approvals = sudoApprovals(port);
  const locks = deps.locks === null ? undefined : (deps.locks ?? locksOf());
  const holdLock = lockHolder();
  const losses = new Losses();
  let supports = pageSupports();

  const connect = (req: ConnectRequest) =>
    connectClient(
      {
        ready,
        clients,
        requests,
        devices,
        held:
          locks &&
          (async () => (losses.storage ? ownLock(locks) : { name: await holdLock(locks) })),
        losses,
        locks,
        supports,
      },
      req
    );

  async function ready(): Promise<Launcher> {
    if (!launcher) throw new Error('the kernel is not initialized');
    return launcher;
  }

  const processes = processOps(ready, reply);

  async function init(req: InitRequest): Promise<true | 'cdp-lease-v1'> {
    const users = lockManager() ? req.users : 'off';
    const declared = pageSupports(req.workerScripts && req.workerPolicy);
    supports = usersSupport(declared, users, false);
    deps.pin?.(req.workerScripts);
    if (req.leaseTag || req.leaseMemory) {
      launcher = leaseWorker.boot(req, deps, port, launcher !== undefined);
      await launcher;
      return 'cdp-lease-v1';
    }
    launcher = rootOf(deps, req).then(async (found) => {
      req = await rootNamed(deps, req, found);
      const name = req.metadata ?? META_DB;
      const lasting = await deps.lasting?.(name);
      storage = lasting?.storage;
      losses.use(storage, port, clients);
      const { meta, media } = await stores(overLasting(deps, lasting), name, req.media);
      const net = remotes(port, req);
      ({ transport: remote, uplink } = net);
      const fs = await rootFs(deps, req, found, name, { lasting, meta });
      await fs.reconcile();
      const started = new Launcher({
        fs,
        ...(name ? { packageLocks: name } : {}),
        ...workers(deps),
        ...(lasting ? { mountPorts: localPorts } : {}),
        ...(req.modules ? { modules: req.modules } : {}),
        ...(req.commands ? { commands: req.commands } : {}),
        ...(req.env ? { env: req.env } : {}),
        ...loopSignalsOf(req.loopSignals),
        ...hostOptions(
          req,
          port,
          sealed.hook,
          sealed.fetch,
          clipboard.hook,
          integrity.lookup,
          requests,
          devices
        ),
        ...(req.approve ? { approve: approvals.ask } : {}),
        ...net,
        ...(media ? { media } : {}),
        onMountPending: (medium) => port.postMessage({ medium: crossable(medium) }),
        ...(await hostfsHooks(deps, req, name, losses.after(askGrant))),
        ...pageHooks(req, port, losses),
        ...mountPolicy(req.processMounts),
        caStore: caStore(deps.metadata ? caDb(req) : false),
      });
      await started.prepare();
      lasting?.storage.onLost(() => started.portsCut());
      lasting?.storage.onBack(() => started.reopened());
      void lasting?.storage.gone.then(({ message }) => port.postMessage({ ended: message }));
      supports = await checkedSupport(declared, users, found);
      return started;
    });
    await launcher;
    return true;
  }

  async function mountOp(req: MountRequest): Promise<unknown> {
    const l = await ready();
    if (req.op === 'mount') return l.mount(req.spec, req.how);
    if (req.op === 'umount') return l.umount(req.target);
    if (req.op === 'insert')
      return l.insert(req.target, await insertedHandle(deps, req, storage), req.source);
    return l.pageMounts();
  }

  const attestOp = attestOps(port);

  async function sudoOp(req: SudoKernelRequest) {
    return req.op === 'sudo-audit' ? (await ready()).sudoAudit() : processes.sudoRun(req);
  }

  async function handle(
    req: Exclude<KernelRequest, { op: 'lease-cli-install' | 'lease-memory-end' }>
  ): Promise<unknown> {
    if (req.op === 'init') return init(req);
    if (isAttestRequest(req)) return attestOp(await ready(), req);
    if (req.op === 'sealed-placeholders') return (await ready()).setPlaceholders(req.list);
    if (req.op === 'open-terminal') return processes.terminal(req);
    if (isSudoRequest(req)) return sudoOp(req);
    if (req.op === 'connect') return connect(req);
    if (isUsersRequest(req)) return usersOp(await ready(), req);
    if (req.op === 'routes' || req.op === 'transport-traits') {
      return networkOp(await ready(), req, remote);
    }
    if (req.op === 'dial') return dial(await ready(), req, losses);
    if (isMountRequest(req)) return mountOp(req);
    if (req.op === 'terminal') return processes.act(req);
    if (req.op === 'run') return processes.run(req);
    throw fsError('ENOSYS', `unknown op ${String((req as { op: unknown }).op)}`);
  }

  const { ask: askGrant, granted } = grantAsker(port);

  const { mountPolicy, allowed } = policyAsker(port);

  port.addEventListener('message', (event) => {
    const sealedReply = (event.data as { sealedReply?: SealedReply }).sealedReply;
    if (sealedReply) return sealed.answer(sealedReply);
    const clipboardReply = (event.data as { clipboardReply?: ClipboardReply }).clipboardReply;
    if (clipboardReply) return clipboard.answer(clipboardReply);
    if (pageReplied(event.data, requests, devices)) return;
    const { shown } = event.data as { shown?: boolean };
    if (shown !== undefined) return deps.shown?.(shown);
    const integrityReply = (event.data as { integrityReply?: IntegrityReply }).integrityReply;
    if (integrityReply) return integrity.answer(integrityReply);
    const grant = (event.data as { hostfsGrant?: GrantReply }).hostfsGrant;
    if (grant) return granted(grant);
    if (allowed(event.data)) return;
    if (answered(event.data, remote, uplink, approvals)) return;
    const req = event.data as KernelRequest;
    leaseWorker.command(req, ready, clients, handle).then(
      (result) => reply(req.id, { result, ...offered(req, supports) }, transferOf(req, result)),
      (err) => reply(req.id, failure(err))
    );
  });
}
