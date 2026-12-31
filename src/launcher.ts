import type { Scrubber } from '@ai-ecoverse/slicc-scrub';
import { type CatalogEnv, CatalogPathError, expandDefaults, planDefaults } from './catalog-env.ts';
import { enableCdp } from './cdp/facade.ts';
import { CdpHosts } from './cdp/hosts.ts';
import { CLI_FILE, CLI_MAX, type LeaseCliImage } from './cdp/lease-cli.ts';
import type { CdpHook } from './cdp/types.ts';
import type { FileViews } from './client/claimed-files.ts';
import { refusedTransport } from './client/refusals.ts';
import { readRegular } from './client/regular-file.ts';
import { serveClient } from './client/serve-client.ts';
import {
  type Abi,
  type BinfmtRule,
  binfmtFor,
  binfmtHex,
  binfmtInputs,
  type Command,
  type CommandVariant,
  pnpmGlobalRoots,
  scanBinfmts,
  scanCommands,
  scanFilesystems,
  variantFor,
} from './commands.ts';
import { type CronClock, clockZone } from './cron/clock.ts';
import { CRONTAB_COMMAND, CRONTAB_PATH, CRONTAB_SOURCE } from './cron/command.ts';
import { type CrontabCall, type CrontabResult, Crontabs } from './cron/crontab.ts';
import { CRON_DIRS, type CronLocks, CronService } from './cron/service.ts';
import { FacadeHosts } from './facade/hosts.ts';
import type { FacadeSpecs } from './facade/types.ts';
import { access, permits, permOf, R_OK, walk, X_OK } from './fs/access.ts';
import { acting } from './fs/acting.ts';
import {
  type Attestation,
  type AttestOptions,
  type AttestTombstone,
  attest,
  FileWatches,
  type RemoteFs,
} from './fs/attest.ts';
import { FileChanges } from './fs/changes.ts';
import { BIN_ENTRY, type EntryTarget, followLinks, withCommandDirs } from './fs/commands.ts';
import {
  Dac,
  type DenialHook,
  deny,
  execDirLink,
  type Guard,
  need,
  operationGuard,
  reachProgram,
  readable,
  TTY_MODE,
  writable,
} from './fs/dac.ts';
import { SHM } from './fs/dev-removal.ts';
import { HOSTNAME_PATH, withEtcFiles } from './fs/etc-files.ts';
import { type Confined, confined, type Folders, shownFs } from './fs/folders.ts';
import { FreshModules } from './fs/fresh-modules.ts';
import type { HeldFile as HeldWrite } from './fs/held-files.ts';
import {
  Integrity,
  type IntegrityCaller,
  integrityOptions,
  KERNEL_CALLER,
  sha256,
} from './fs/integrity.ts';
import { longParent, overPath } from './fs/limits.ts';
import { META_DB } from './fs/meta.ts';
import {
  decodeName,
  decodeText,
  nameError,
  namesItself,
  sameBytesArgs,
  sameBytesEnv,
} from './fs/name-bytes.ts';
import { chain } from './fs/owners.ts';
import { physicalPathAsync } from './fs/physical-path.ts';
import {
  holdsProtected,
  isProtected,
  ProtectedFs,
  type Protection,
  protectedPrefixes,
  writerTags,
} from './fs/protect.ts';
import { ReleaseGate, ReleaseGates } from './fs/release-gate.ts';
import { TextBusy } from './fs/text-busy.ts';
import type {
  HeardChange,
  KernelFs,
  MakeStep,
  NewOwner,
  OwnerChange,
  PeerKeeps,
  Peers,
  Reach,
  UsersMode,
} from './fs/types.ts';
import { crossedLink, fsError, isOutdated, normalizePath, reach, writeNew } from './fs/types.ts';
import {
  DIRECTORY_NAMESPACE,
  type KeptFile,
  PathMarks,
  PEER_GATE_MS,
  sharedKept,
  UNLINKED_DIR,
  UnlinkedKeeper,
  type UnlinkOwner,
  webLocks,
} from './fs/unlinked.ts';
import { askedPath, joinName, parentOf, realDir, walkDir } from './fs/walk.ts';
import { FsWatchers, type WatchChange } from './fs/watch.ts';
import {
  ChangedError,
  type ChildForker,
  type ChildHandle,
  type ChildSpawner,
  type ChildSpawnRequest,
  SpawnError,
  type SpawnGrant,
  type Start,
} from './kernel/children.ts';
import { ClipboardBroker, type ClipboardHook } from './kernel/clipboard.ts';
import { type DeviceHook, DeviceNodes } from './kernel/devices.ts';
import { EmbedderBroker, type EmbedderHook } from './kernel/embedder.ts';
import { isErrno } from './process/wasi-errno.ts';
import { systemTimeZone } from './time-zone.ts';

type EmbedderSession = { client: number; uid: number };

const NO_SESSION: EmbedderSession = { client: -1, uid: -1 };

import type { CpuTimes } from './kernel/cpu-clock.ts';
import { type Cred, copyCred, maySee, maySignal, ROOT, sameCred } from './kernel/cred.ts';
import { type Dmi, dmiOf } from './kernel/dmi.ts';
import { argvDigest, type Booked, TICKET_ENV } from './kernel/exec-ticket.ts';
import {
  bytesSource,
  deviceFile,
  FdTable,
  KernelError,
  memoryFile,
  type OpenFile,
  sinkFile,
} from './kernel/fd-table.ts';
import { FifoTable } from './kernel/fifo.ts';
import {
  CwdTable,
  type HeldCwdReply,
  type HeldDirectory,
  type HeldOptions,
  inheritedCwd,
} from './kernel/held-cwd.ts';
import {
  type SpawnWasmOptions,
  spawnWasmProcess,
  type WasmProcessHandle,
  type WasmWorkerLike,
} from './kernel/host.ts';
import { type JobMember, JobTable } from './kernel/jobs.ts';
import { type KernelLocks, kernelLocks } from './kernel/lock-service.ts';
import { KernelMessages } from './kernel/messages.ts';
import {
  DnsStub,
  dnsForward,
  enableDnsStub,
  RESOLV_CONF,
  RESOLV_CONF_PATH,
} from './kernel/net/dns-stub.ts';
import { hostsReader } from './kernel/net/hosts-file.ts';
import { HttpHandles } from './kernel/net/http-syscalls.ts';
import { DEFAULT_HOSTNAME, isHostname } from './kernel/net/loopback-names.ts';
import { KernelLoopback } from './kernel/net/loopback-transport.ts';
import {
  enableNetwork,
  kernelCa,
  kernelTlsEngine,
  memoryCaStore,
  missingTransport,
  networkEnv,
  packageTlsEngine,
  packageTlsRoots,
  writeCaFile,
} from './kernel/net/network.ts';
import { type PlaceholderFill, placeholderFloor } from './kernel/net/placeholder-floor.ts';
import { REALM_PROXY_PORT } from './kernel/net/proxy-service.ts';
import type { CaStore, RealmCa } from './kernel/net/realm-ca.ts';
import { replayingHops } from './kernel/net/redirect-hops.ts';
import { Resolver } from './kernel/net/resolver.ts';
import { Routes, type RouteTable } from './kernel/net/routes.ts';
import { type SealedFetchHook, sealedFetcher } from './kernel/net/sealed-fetch.ts';
import type { ScrubTree } from './kernel/net/sealed-scrubs.ts';
import type { TlsEngine, TlsEngineModule } from './kernel/net/tls-engine.ts';
import type { RealmTransport } from './kernel/net/transport.ts';
import type { NetworkUplink } from './kernel/net/uplink.ts';
import { PackageSwaps } from './kernel/package-swaps.ts';
import {
  type BinfmtLine,
  directoryIdentity,
  fileIdentity,
  type ProcessInfo,
  traceCredentials,
} from './kernel/proc-info.ts';
import {
  DEFAULT_UMASK,
  type Dispositions,
  type LimitTarget,
  type PlanningChild,
} from './kernel/process.ts';
import type { ForkState, Program } from './kernel/protocol.ts';
import { PtyTable } from './kernel/pty.ts';
import { RenameLog } from './kernel/rename-log.ts';
import { PackageLocks } from './kernel/replacing.ts';
import { Rlimits } from './kernel/rlimits.ts';
import { type ScrubSecret, scrubbedAll, scrubberOf, scrubStdio } from './kernel/scrub-file.ts';
import {
  SealedBroker,
  type SealedCaller,
  type SealedHook,
  type SealedProcessFacts,
  tagFields,
} from './kernel/sealed.ts';
import { SemTable } from './kernel/sem.ts';
import { SettlingChildren } from './kernel/settling.ts';
import { SI, SIG, type SigInfo, sigbit, signalField } from './kernel/signals.ts';
import { LoopbackNet } from './kernel/socket.ts';
import { childGroup } from './kernel/spawn-setup.ts';
import { inSys, SysTree } from './kernel/sysfs.ts';
import { type TraceDraft, TraceHub } from './kernel/trace.ts';
import { KernelTty } from './kernel/tty.ts';
import { type CountedProgram, UserNproc } from './kernel/user-nproc.ts';
import { sharedUsers, type UserProgram, UserPrograms } from './kernel/user-programs.ts';
import {
  keepingOpen,
  straightKeys,
  type VfsFileFs,
  type VfsNode,
  VfsNodes,
  vfsFile,
} from './kernel/vfs-file.ts';
import { BigMemories, defaultCeiling, WasmMemories } from './kernel/wasm-memories.ts';
import { namedWithin, visibleTo, type WatchSource } from './kernel/watch-ops.ts';
import { type ServedFilesystem, serveFilesystem } from './mount/driver.ts';
import {
  fsaCapabilities,
  granted,
  type Medium,
  type MediumHandle,
  overlap,
  removableMedium,
} from './mount/fsa.ts';
import {
  FSTAB_PATH,
  FSTAB_RETRIES,
  type FstabResult,
  mountFstab,
  parseFstab,
} from './mount/fstab.ts';
import {
  grantConnect,
  type HostfsGrantHook,
  HostfsRefused,
  type HostfsTiming,
  openHostfs,
} from './mount/hostfs.ts';
import {
  type HostfsMountOrigin,
  type HostfsOrigins,
  type HostfsUse,
  hostfsOrigins,
  type PageMountEntry,
  useOf,
  withUse,
} from './mount/hostfs-origins.ts';
import type { HostfsOrigin, HostfsRecords } from './mount/hostfs-records.ts';
import { openInProcess } from './mount/in-process.ts';
import { type MediaStore, memoryMedia } from './mount/media.ts';
import {
  type AttachMount,
  HeldPaths,
  HeldSet,
  heldUnder,
  type MountEntry,
  type MountSpec,
  MountTable,
  type OpenedDriver,
} from './mount/mount-fs.ts';
import { shownSources } from './mount/shown-sources.ts';
import {
  type MountCall,
  mountCall,
  type ProcessMountPolicy,
  type ProcessMountRequest,
  refusedTarget,
  UMOUNT_NOFOLLOW,
  umountCall,
} from './mount/syscall.ts';
import { tmpfs } from './mount/tmpfs.ts';
import { type MakePortPair, messageChannel } from './ports.ts';
import { execDevDirectory } from './process/js/js-dev.ts';
import { loopChecked } from './process/wasi/loop-checks.ts';
import {
  customSectionsOf,
  type ForeignResults,
  foreignImports,
  type ImportedMemory,
  importedMemory,
  libcVersionOf,
} from './process/wasi/wasi-module.ts';
import { inProc, ProcTree } from './process/wasi/wasi-procfs.ts';
import { servedFsCalls, staleFdCount, statJson } from './realm/sync-fs-dispatch.ts';
import type { SourceCheck } from './realm/sync-fs-token-registry.ts';
import { anyBlocked, type BlockedMask } from './realm/sync-sab-wire.ts';
import { REFUSED_PATH, REFUSED_SOURCE, refusing } from './refused-command.ts';
import { SEALED_BIN, SEALED_COMMAND, SEALED_SOURCE } from './sealed-command.ts';
import {
  type ApproveHook,
  changedFile,
  requestedText,
  SECURE_PATH,
  Sudo,
  type SudoCall,
  type SudoCaller,
  type SudoResult,
  type SudoStdin,
  type VisudoCall,
  type VisudoResult,
} from './sudo.ts';
import {
  SUDO_COMMAND,
  SUDO_PATH,
  SUDO_SOURCE,
  VISUDO_COMMAND,
  VISUDO_PATH,
  VISUDO_SOURCE,
} from './sudo-command.ts';
import { HEADER_BYTES as SHEBANG_MAX, type SudoFiles, type SudoReads } from './sudo-files.ts';
import { SUDOERS, SUDOERS_D, wordDisplay } from './sudoers.ts';
import {
  type Account,
  credOf,
  GROUP,
  PASSWD,
  pnpmHomeOf,
  ROOT_HOME,
  SYSTEM_PNPM_HOME,
  UserDb,
  type UserDbHooks,
  userEnv,
} from './users.ts';
import type { Withheld } from './withheld.ts';

export interface LauncherOptions {
  unlinkOwner?: UnlinkOwner;
  durable?: () => void | Promise<void>;
  fs: KernelFs;
  createWorker: () => WasmWorkerLike;
  modules?: string;
  commands?: { append?: readonly string[] };
  env?: Record<string, string>;
  transport?: RealmTransport;
  caStore?: CaStore;
  createDriverWorker?: () => WasmWorkerLike;
  media?: MediaStore;
  onMountPending?: (pending: PendingMedium) => void;
  hostfs?: HostfsGrantHook;
  hostfsRecords?: HostfsRecords;
  hostfsTiming?: HostfsTiming;
  processMounts?: ProcessMountPolicy;
  fstabRetries?: readonly number[];
  cdp?: CdpHook;
  leaseTag?: string;
  leaseImage?: LeaseCliImage;
  facades?: FacadeSpecs;
  uplink?: NetworkUplink;
  doh?: string | false;
  hostname?: string;
  dmi?: Dmi;
  timeZone?: string;
  users?: UsersMode;
  wasmMemories?: { ceiling?: number; idleMs?: number };
  onDenial?: DenialHook;
  sealed?: SealedHook;
  sealedFetch?: SealedFetchHook;
  clipboard?: ClipboardHook;
  embedder?: EmbedderHook;
  devices?: DeviceHook;
  approve?: ApproveHook;
  sudoTimeoutMs?: number;
  sudoClock?: { now(): number };
  protect?: Protection;
  cron?: CronOptions;
  moduleUrl?: ModuleUrlMaker;
  packageLocks?: string;
  emscripten?: 'glue' | 'kernel';
  loopSignals?: boolean;
  admit?: (program: Program, from: { ppid?: number }) => Promise<() => void>;
  compile?: (bytes: Uint8Array, key: string, source: ProgramSource) => Promise<WebAssembly.Module>;
  tlsEngine?: () => Promise<TlsEngineModule>;
  ports?: MakePortPair;
}

export interface ProgramSource {
  readonly path: string;
  read(): Promise<Uint8Array>;
  stale(): void;
  kept(): { path: string; read(): Promise<Uint8Array> }[];
}

interface ImageHold {
  readonly module: object;
  readonly holds: HeldPaths | undefined;
  readonly busy: () => void;
  users: number;
}

interface ImagePath {
  readonly path: string;
  readonly real: string;
  readonly id: string | undefined;
}

function tlsEngineOf(
  options: LauncherOptions,
  fs: KernelFs,
  modules: string
): () => Promise<TlsEngine> {
  return kernelTlsEngine(options.tlsEngine ?? packageTlsEngine(fs, modules));
}

export interface ModuleUrl {
  url: string;
  revoke(): void;
  source?: string;
}

export type ModuleUrlMaker = (source: string) => ModuleUrl;

const MODULE_URLS = 16;

interface HeldUrl {
  made: ModuleUrl;
  users: number;
  evicted: boolean;
}

export function dataModuleUrl(source: string): ModuleUrl {
  const bytes = new TextEncoder().encode(source);
  let binary = '';
  for (let at = 0; at < bytes.length; at += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  }
  return { url: `data:text/javascript;base64,${btoa(binary)}`, revoke: () => {} };
}

export function blobModuleUrl(source: string): ModuleUrl {
  const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
  return { url, revoke: () => URL.revokeObjectURL(url) };
}

export interface CronOptions {
  clock?: CronClock;
  lock?: string;
  poll?: boolean;
}

export interface PendingMedium {
  target: string;
  source: string;
  handle?: MediumHandle;
}

interface Removable {
  id: string;
  handle?: MediumHandle;
  medium: Medium;
  served: ServedFilesystem;
  readonly target: string;
  readonly handles: Set<MediumHandle>;
  readonly over: PromiseWithResolvers<void>;
  before?: Promise<void> | undefined;
}

export interface RunOptions {
  cwd?: string;
  env?: Record<string, string>;
  stdin?: Uint8Array;
  onStdout?: (bytes: Uint8Array) => void;
  onStderr?: (bytes: Uint8Array) => void;
  onStarted?: (pid: number) => void;
  collect?: boolean;
  pgid?: number;
  user?: string | number | Account;
  tag?: string;
  tags?: readonly string[];
  tagBase?: number;
  withheld?: Withheld | undefined;
  login?: boolean;
  session?: number;
  cwdMissing?: CwdMissing;
}

export interface TerminalOptions {
  cwd?: string;
  cwdMissing?: CwdMissing;
  env?: Record<string, string>;
  cols?: number;
  rows?: number;
  user?: string | number | Account;
  tag?: string;
  tags?: readonly string[];
  tagBase?: number;
  withheld?: Withheld | undefined;
  session?: number;
  onData: (bytes: Uint8Array) => void;
}

export interface TerminalSession {
  pid: number;
  exited: Promise<number>;
  termsig(): number | undefined;
  write(bytes: Uint8Array): void;
  resize(cols: number, rows: number): void;
  signal(sig: number): void;
  close(): void;
}

export interface RunResult {
  status: number;
  launchRefusal?: string;
  failed?: string;
  signal?: number;
  stdout: Uint8Array;
  stderr: Uint8Array;
}

interface Target {
  abi: Abi;
  command?: string;
  glue: string;
  wasm: string;
  argv0: string;
  fixed?: true;
  prefix?: string[];
  env?: CatalogEnv;
  unset?: string[];
  imports?: string;
  preopenRoot?: boolean;
  loopSignals?: boolean;
  asked?: string;
  variants?: readonly CommandVariant[];
  copy?: string;
  shim?: string;
  file?: string;
}

interface Compiled {
  module: WebAssembly.Module;
  memory?: ImportedMemory;
  foreign?: ForeignResults | undefined;
  pathImports: boolean[];
  named: boolean;
}

interface UserScopes {
  byUid: Map<number, string>;
  byBin: Map<string, string>;
  owners?: Map<string, Cred>;
}

interface Planned {
  rootWalk?: ExecRootWalk | undefined;
  reads?: SudoReads;
  target: Target;
  args: string[];
  script?: true;
  via?: string[];
  walkedVia?: string[];
  sources?: string[];
  bins?: string[];
  binfmts?: string[];
  asked?: Record<string, string>;
  cwdBinding?: ReturnType<CwdTable['binding']>;
  execBinding?: ReturnType<CwdTable['binding']>;
  defaults?: Record<string, string>;
  vars?: Record<string, string> | undefined;
  replan?: Replan;
  rights?: Rights | undefined;
  recheck?: ((planned: Planned) => Promise<void>) | undefined;
}

interface Rights {
  gen: number;
  paths: string[];
}

interface PlanContext {
  initial?: InitialProcess | undefined;
  cwdBinding?: ReturnType<CwdTable['binding']> | undefined;
  execBinding?: ReturnType<CwdTable['binding']> | undefined;
  ppid: number;
  cred: Readonly<Cred>;
  scope: string;
  grant?: SpawnGrant | undefined;
  folders?: Folders | undefined;
}

interface ExecFile {
  file: string;
  parentHops: number;
}

interface Plan {
  planned?: Planned | undefined;
  examined?: string;
}

interface Redeemed {
  trusted?: boolean;
  env: Record<string, string>;
  pid?: number;
  cwd?: string;
  scrub?: Scrubber;
  recheck?: (planned: Planned) => Promise<void>;
}

type Replan = () => Promise<Planned | undefined>;

interface LoadedProgram {
  planned: Planned;
  env: Record<string, string>;
  program: Program;
  exeId: { exeId?: string };
}

interface Redeemer {
  reserve(): number;
  resolved: string;
  ppid: number;
  cred: Readonly<Cred>;
  scope: string;
  tags: readonly string[] | undefined;
  booked: Booked | null | undefined;
}

interface WriterStack {
  fs: KernelFs;
  noLinks: KernelFs;
  acts: KernelFs;
  nodes: VfsNodes;
  unlinked: UnlinkedKeeper;
  writer: boolean;
}

function exeIdOf(exeId: string | undefined): { exeId?: string } {
  return exeId === undefined ? {} : { exeId };
}

type InitialProcess = () => ProcessInfo;

function initialInfo(pid: number, cred: Readonly<Cred>, rootId: string | undefined): ProcessInfo {
  return {
    pid,
    tid: pid,
    ppid: INIT_PID,
    pgid: pid,
    sid: pid,
    tpgid: -1,
    cred,
    ...(rootId && { root: { id: rootId } }),
    argv: [],
    tty: null,
    started: 0,
    state: 'S',
    memory: 0,
  };
}

class ExecRootWalk {
  private version: number | undefined;

  readonly initial: InitialProcess | undefined;

  constructor(initial?: InitialProcess) {
    this.initial = initial;
  }
  hold(version: number): void {
    this.check(version);
    this.version = version;
  }
  check(version: number): void {
    if (this.version !== undefined && this.version !== version)
      throw fsError('ENOENT', '/proc root changed');
  }
}

function refusedCwd(cwd: string, code = 'EIO'): Error {
  const reason = ERRNO_TEXT[code] ?? code;
  return Object.assign(new Error(`cannot change to ${cwd}: ${reason}`), { code });
}

function describe(req: StartRequest, tty: string | null) {
  const exe = {
    ...(req.exe === undefined ? {} : { exe: req.exe }),
    ...(req.exeId === undefined ? {} : { exeId: req.exeId }),
  };
  return { argv: [req.argv0, ...req.args], tty, started: Date.now(), ...exe };
}

type LoadCaller = IntegrityCaller & {
  pinned?: SudoFiles | undefined;
  view?: KernelFs | undefined;
};

function refuseChanged(
  approved: Readonly<Record<string, string>>,
  now: Readonly<Record<string, string>>
): void {
  if (changedFile(approved, now) !== undefined) throw new ChangedError();
}

const O_WRONLY = 0o1;
const OUTPUT_MODE = 0o600;
const ERRNO_TEXT: Readonly<Record<string, string>> = {
  EACCES: 'Permission denied',
  ENOEXEC: 'Exec format error',
  EISDIR: 'Is a directory',
  ENOENT: 'No such file or directory',
  ENOTDIR: 'Not a directory',
  EROFS: 'Read-only file system',
};

export function sudoFailure(errno: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: errno });
}

function sudoCause(err: unknown): string {
  const code = codeOf(err);
  if (typeof code !== 'string') throw err;
  return code;
}

const LOST_ROUTE: ReadonlySet<unknown> = new Set([
  'ENOENT',
  'ENOTDIR',
  'EACCES',
  'ELOOP',
  'ESTALE',
  'ENAMETOOLONG',
]);

export interface SudoRunRequest {
  stdout?: unknown;
  stderr?: unknown;
  tag?: unknown;
  base?: string | undefined;
  session?: number | undefined;
  withheld?: Withheld | undefined;
}

export interface SudoRunning {
  pid: number;
  ended: Promise<{ status: number; signal?: number }>;
}

export const MAX_SPAWN_TAGS = 8;

export function tagList(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    tagOption(value);
    return value === undefined ? [] : [value as string];
  }
  if (value.length > MAX_SPAWN_TAGS) {
    throw new TypeError(`a spawn adds at most ${MAX_SPAWN_TAGS} tags`);
  }
  for (const each of value) tagOption(each ?? 0);
  return value as string[];
}

interface HeldTrace {
  replaces: number | undefined;
  events: Array<{ tags: readonly string[] | undefined; cred: Cred; draft: TraceDraft }>;
}

interface StartRequest {
  dumpable?: boolean;
  trusted?: boolean;
  pinned?: SudoFiles | undefined;
  quietOom?: boolean | undefined;
  regain?: (memory: Uint8Array) => void;
  link?: Start | undefined;
  program: Program;
  argv0: string;
  exe?: string;
  exeId?: string;
  command?: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  fds: FdTable;
  report: (message: string) => void;
  ppid?: number;
  fork?: ForkState;
  exec?: boolean;
  pgid?: number;
  group?: 'lead' | 'session';
  terminalClaim?: ChildSpawnRequest['terminalClaim'];
  ignored?: number;
  dispositions?: Dispositions | undefined;
  blocked?: BlockedMask;
  umask?: number;
  limits?: Rlimits | undefined;
  cpuSpent?: number | undefined;
  cred: Cred;
  tags?: readonly string[] | undefined;
  tagBase?: number | undefined;
  withheld?: Withheld | undefined;
  session?: EmbedderSession | undefined;
  parent?: LaunchContext | undefined;
  links?: number | undefined;
  decided?: Promise<boolean>;
  pid?: number | undefined;
  scrub?: Scrubber;
  cwdFrom?: number | undefined;
  directory?: ChildSpawnRequest['directory'];
  exactCwd?: true;
  rootId?: string | undefined;
  cwdSlot?: number | undefined;
}

type ProcessTags = Readonly<Pick<StartRequest, 'tags' | 'tagBase'>>;

interface LaunchContext extends ProcessTags {
  readonly session: EmbedderSession | undefined;
  readonly withheld: Withheld | undefined;
  readonly scrubs: readonly Scrubber[] | undefined;
  readonly sealedScrubs: ScrubTree;
  readonly links: number | undefined;
  readonly sudoTree: object | undefined;
  readonly rootId: string | undefined;
}

function tagsAtStart({ tags, tagBase }: StartRequest): ProcessTags {
  if (!tags?.length) return Object.freeze({ tags: undefined, tagBase: undefined });
  return Object.freeze({ tags: Object.freeze([...tags]), tagBase: tagBase ?? tags.length });
}

function processAttributes(req: StartRequest) {
  return {
    cred: req.cred,
    ...(req.umask !== undefined && { umask: req.umask }),
    ...(req.limits && { limits: req.limits }),
    ...(req.cpuSpent !== undefined && { cpuSpent: req.cpuSpent }),
    ...(req.dumpable === false && { dumpable: false }),
  };
}

function programUids(req: StartRequest, { ruid, euid, suid }: Readonly<Cred>): number[] {
  const session = (req.session ?? req.parent?.session)?.uid;
  return [...new Set([ruid, euid, suid, ...(session === undefined ? [] : [session])])];
}

function linksOf(req: StartRequest): { links?: number } {
  return req.links === undefined ? {} : { links: req.links };
}

const COMMAND = /^\/(?:usr\/)?bin\/([^/]+)$/;
const SHIM_MARKER = /^\/\/ pnpm-wasm-shim=(\{.*\})$/gm;
const SHIM_MAX = 64 * 1024;
const PACKAGE_ROOT = /^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//;
const NODE_MODULES = /\/node_modules(?:\/|$)/;
const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d];
const MAX_INTERPRETERS = 4;
const SHELL = '/bin/sh';
const LOAD_TRIES = 8;
const HEAD_TRIES = 3;
const HEAD_WAIT_MS = 5;
const NOT_FOUND = 127;
const NOT_EXECUTABLE = 126;
const DECIDE_MS = 100;
const INIT_PID = 1;
const SHARED_DIRS = ['/tmp', '/home'];
const TMP_MODE = 0o1777;
const TMP_NEEDS = 0o1303;

const LAYOUT: ReadonlyArray<[string, number]> = [
  ['/', 0o755],
  [ROOT_HOME, 0o700],
  ['/home', 0o755],
  ['/etc', 0o755],
  [PASSWD, 0o644],
  [GROUP, 0o644],
  [RESOLV_CONF_PATH, 0o644],
  [SUDOERS, 0o440],
  [SUDOERS_D, 0o750],
  ...CRON_DIRS,
  ['/usr', 0o755],
  ['/usr/local', 0o755],
];
const IN_TREE: ReadonlySet<string> = new Set([SUDO_PATH, VISUDO_PATH, CRONTAB_PATH, SEALED_BIN]);
const LOAD_SAMPLE_MS = 5000;
const LOAD_WINDOWS_MS = [60_000, 300_000, 900_000] as const;
const encoder = new TextEncoder();

const USERS_MODES: readonly UsersMode[] = ['off', 'report', 'enforce'];

function usersMode(mode: unknown = 'off'): UsersMode {
  if (USERS_MODES.includes(mode as UsersMode)) return mode as UsersMode;
  throw new Error(`users must be 'off', 'report' or 'enforce', not ${String(mode)}`);
}

export function tagOption(tag: unknown): void {
  if (tag !== undefined && typeof tag !== 'string') throw new TypeError('a tag must be a string');
}

export type CwdMissing = 'create' | 'error';

export function cwdMissingOption(value: unknown): CwdMissing {
  if (value === undefined || value === 'create') return 'create';
  if (value === 'error') return 'error';
  throw new TypeError("cwdMissing must be 'create' or 'error'");
}

export function withTag(
  tags: readonly string[] | undefined,
  tag: string | undefined
): readonly string[] | undefined {
  if (tag === undefined || tags?.includes(tag)) return tags;
  return [...(tags ?? []), tag];
}

function tagsOption(options: {
  tag?: string;
  tags?: readonly string[];
  tagBase?: number;
  withheld?: Withheld | undefined;
}) {
  tagOption(options.tag);
  const tags = options.tags ?? withTag(undefined, options.tag);
  return {
    tags,
    tagBase: options.tags ? (options.tagBase ?? 0) : (tags?.length ?? 0),
    withheld: options.withheld,
  };
}

const CRON_PATHS = ['/etc/crontab', '/var/spool/cron'];
const CRON_FENCE = new ProtectedFs(CRON_PATHS);

function generated(path: string): boolean {
  const at = normalizePath(path);
  return inProc(at) || inSys(at) || (at.startsWith('/dev/') && !around([SHM], at));
}

function around(paths: readonly string[], path: string): boolean {
  return paths.some(
    (at) =>
      path === at || path.startsWith(`${at}/`) || at.startsWith(path === '/' ? '/' : `${path}/`)
  );
}

export function cronPath(path: string): boolean {
  return around(CRON_PATHS, path);
}

const LATER_PATHS = [...CRON_PATHS, FSTAB_PATH];

export function laterPath(path: string): boolean {
  return around(LATER_PATHS, path);
}

export function shownTo<T extends Pick<ProcessInfo, 'exe' | 'exeId' | 'exeDenied' | 'cwd'>>(
  folders: Folders | undefined,
  info: T
): T {
  if (!folders) return info;
  const { exe, exeId, cwd, ...rest } = info;
  const image =
    exe === undefined || folders.shows(exe)
      ? { ...(exe !== undefined && { exe }), ...(exeId !== undefined && { exeId }) }
      : { exeDenied: true as const };
  const seen = cwd && 'path' in cwd && !folders.shows(cwd.path) ? { denied: true as const } : cwd;
  return { ...rest, ...image, ...(seen && { cwd: seen }) } as T;
}

const ETC_HOSTNAME_LIBC = 42;

function readsEtcHostname(program: Program, libc: number | undefined): boolean {
  return program.abi === 'wasi' && (libc ?? 0) >= ETC_HOSTNAME_LIBC;
}

function setOrDrop(env: Record<string, string>, key: string, value: string | undefined): void {
  if (value === undefined) delete env[key];
  else env[key] = value;
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function packageRootOf(path: string, roots: readonly string[]): string | undefined {
  for (const root of roots) {
    const base = normalizePath(root);
    if (!path.startsWith(`${base}/`)) continue;
    const [first = '', second] = path.slice(base.length + 1).split('/');
    return first.startsWith('@') && second !== undefined
      ? `${base}/${first}/${second}`
      : `${base}/${first}`;
  }
  return undefined;
}

interface Searcher {
  listed(file: string): Promise<unknown>;
  plan(req: ChildSpawnRequest, catalogOnly?: boolean): Promise<Planned>;
  searchable(dir: string): Promise<unknown>;
}

const PASSED: ReadonlySet<unknown> = new Set([
  'ENOENT',
  'ENOTDIR',
  'ESTALE',
  'ENODEV',
  'ETIMEDOUT',
]);

function spawnFailure(err: unknown): never {
  const code = codeOf(err);
  if (!(err instanceof SpawnError) && isErrno(code))
    throw new SpawnError(code, err instanceof KernelError ? err.detail : undefined);
  throw err;
}

async function planOrSearch(req: ChildSpawnRequest, s: Searcher): Promise<Planned> {
  if (req.search !== false) await checkSpelling(req.file, s);
  const bare = !req.file.includes('/') && !COMMAND.test(req.file);
  const searched = bare && req.search !== false;
  if (searched && (typeof req.search === 'string' || !(await s.listed(req.file))))
    return onPath(req, s);
  return s.plan(req, searched);
}

async function checkSpelling(file: string, s: Pick<Searcher, 'searchable'>): Promise<void> {
  if (overPath(file)) throw new SpawnError('ENAMETOOLONG');
  const prefix = longParent(file);
  if (prefix === undefined) return;
  if (file.includes('/')) await s.searchable(prefix || '.');
  throw new SpawnError('ENAMETOOLONG');
}

async function onPath(req: ChildSpawnRequest, s: Searcher): Promise<Planned> {
  const path = typeof req.search === 'string' ? req.search : req.env.PATH;
  if (typeof path !== 'string') throw new SpawnError('ENOENT');
  let denied: unknown;
  let last: unknown;
  for (const dir of path.split(':')) {
    if (overPath(dir)) continue;
    const spelling = dir === '' ? req.file : `${dir}/${req.file}`;
    const file = dir === '' ? `./${req.file}` : `${dir.replace(/\/+$/, '')}/${req.file}`;
    try {
      await checkSpelling(spelling, s);
      await s.searchable(dir === '' ? '.' : dir);
      return await s.plan({ ...req, file });
    } catch (err) {
      const code = codeOf(err);
      if (code === 'EACCES') denied = err;
      else if (PASSED.has(code)) last = err;
      else throw err;
    }
  }
  throw denied ?? last ?? new SpawnError('ENOENT');
}

async function unrunnable(file: {
  directory(): Promise<boolean>;
  read(): Promise<Uint8Array>;
  binfmt(head: Uint8Array): Promise<unknown>;
  interpreter(path: string): Promise<unknown>;
}): Promise<string> {
  if (await file.directory()) return 'EACCES';
  let failed: unknown;
  const bytes = await file.read().catch((err: unknown) => {
    failed = codeOf(err);
    return null;
  });
  if (!bytes)
    return failed === 'EISDIR' ? 'EACCES' : typeof failed === 'string' ? failed : 'ENOENT';
  const interp = shebang(bytes)?.[0];
  if (interp) {
    const why = await file.interpreter(interp).catch(codeOf);
    return typeof why === 'string' ? why : 'ENOENT';
  }
  if (bytes[0] === 0x23 && bytes[1] === 0x21) return 'ENOENT';
  return (await file.binfmt(bytes.subarray(0, SHEBANG_MAX))) ? 'ENOENT' : 'ENOEXEC';
}

function planFiles(planned: Planned): string[] {
  const { target } = planned;
  const files = [
    target.glue,
    target.wasm,
    target.imports,
    target.copy,
    ...(target.variants ?? []).map((variant) => variant.wasm),
    ...(planned.sources ?? []),
    ...(planned.binfmts ?? []),
  ];
  return files.filter((file): file is string => file !== undefined);
}

function both(
  ...checks: Array<((planned: Planned) => Promise<void>) | undefined>
): ((planned: Planned) => Promise<void>) | undefined {
  const set = checks.filter((check) => check !== undefined);
  if (set.length === 0) return undefined;
  return async (planned) => {
    for (const check of set) await check(planned);
  };
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, i) => item === b[i]);
}

function modulePath(glue: string): string {
  return glue.endsWith('.js') ? `${glue.slice(0, -3)}.wasm` : `${glue}.wasm`;
}

function isWasm(bytes: Uint8Array): boolean {
  return WASM_MAGIC.every((b, i) => bytes[i] === b);
}

function shebang(head: Uint8Array): string[] | undefined {
  if (head[0] !== 0x23 || head[1] !== 0x21) return undefined;
  const line = head.subarray(2, SHEBANG_MAX);
  const end = line.indexOf(0x0a);
  return decodeName(end < 0 ? line : line.subarray(0, end))
    .replace(/^[ \t]+|[ \t\r]+$/g, '')
    .split(/[ \t]+/);
}

async function rootOnlyDir(fs: KernelFs, path: string): Promise<boolean> {
  for (const at of chain(path)) {
    const st = await fs.lstat(at).catch(() => undefined);
    if (!st?.isDirectory || st.uid !== 0 || (st.mode & 0o022) !== 0) return false;
  }
  return true;
}

function appendedRoots(given: { append?: readonly string[] } | undefined): string[] {
  const roots = given?.append ?? [];
  if (!Array.isArray(roots)) throw new TypeError('commands.append must be an array of paths');
  for (const root of roots) {
    if (typeof root !== 'string' || !root.startsWith('/') || normalizePath(root) !== root) {
      throw new TypeError(`commands.append: not an absolute, normalised path: ${String(root)}`);
    }
  }
  return [...roots];
}

function asSudo(reads: SudoReads | undefined): true | undefined {
  return reads && !reads.descendant ? true : undefined;
}

function plainEnv(words: string[]): boolean {
  const next = words[1];
  if (baseName(words[0] ?? '') !== 'env' || next === undefined) return false;
  return next === '-S' || (!next.startsWith('-') && !next.includes('='));
}

interface Shebang {
  interp: string | undefined;
  args: string[];
  searched?: true;
  real?: true;
  env?: true;
  vars?: Record<string, string>;
}

interface InterpreterLine {
  interp: string;
  called: string;
  args: string[];
  env: true | undefined;
  vars: Record<string, string> | undefined;
  elsewhere: string[];
}

function shebangCommand(words: string[]): Shebang {
  const through = (real?: true): Shebang => {
    const arg = words.slice(1).join(' ');
    return { interp: words[0], args: arg ? [arg] : [], ...(real && { real }) };
  };
  if (!plainEnv(words)) return through();
  const split = words[1] === '-S';
  const rest = words.slice(split ? 2 : 1);
  const vars: Record<string, string> = {};
  while (split && (rest[0]?.indexOf('=') ?? 0) > 0) {
    const word = rest.shift() as string;
    const at = word.indexOf('=');
    if (/["'\\$#]/.test(word)) return through(true);
    vars[word.slice(0, at)] = word.slice(at + 1);
  }
  const interp = rest.shift();
  if (split && interp?.startsWith('-')) return through(true);
  const arg = rest.join(' ');
  return {
    interp,
    args: split ? rest : arg ? [arg] : [],
    env: true,
    ...(interp && !interp.includes('/') && { searched: true as const }),
    ...(Object.keys(vars).length > 0 && { vars }),
  };
}

function interpreter(head: Uint8Array): string {
  const words = shebang(head);
  if (!words) return 'node';
  if (baseName(words[0]) === 'env') words.shift();
  if (words[0] === '-S') words.shift();
  return baseName(words[0] ?? '');
}

export { expandDefaults };

function loopSource(source: ProgramSource): ProgramSource {
  const checked = (read: () => Promise<Uint8Array>) => async () => loopChecked(await read());
  return {
    ...source,
    read: checked(source.read),
    kept: () => source.kept().map((at) => ({ path: at.path, read: checked(at.read) })),
  };
}

function targetOf(command: Command, reads?: SudoReads): Target {
  reads?.include(command.manifests);
  return {
    abi: command.abi,
    command: command.name,
    glue: command.glue,
    wasm: command.wasm,
    argv0: command.argv0,
    ...(command.argv0Fixed ? { fixed: true as const } : {}),
    ...(command.args ? { prefix: command.args } : {}),
    ...(command.env ? { env: { ...command.env, ...command.packageEnv } } : {}),
    ...(command.unset ? { unset: command.unset } : {}),
    ...(command.imports ? { imports: command.imports } : {}),
    ...(command.preopenRoot ? { preopenRoot: true } : {}),
    ...(command.loopSignals ? { loopSignals: true } : {}),
    ...(command.variants ? { variants: command.variants } : {}),
  };
}

function scriptFd(fds: FdTable, bytes: Uint8Array): string {
  for (let fd = FdTable.MAX_FDS - 1; fd >= 3; fd--) {
    if (fds.has(fd)) continue;
    const name = `/dev/fd/${fd}`;
    fds.installAt(fd, memoryFile(bytes, name, 0, true));
    return name;
  }
  throw new KernelError('EMFILE');
}

function chosen(planned: Planned, env: Record<string, string>): Planned {
  const { target } = planned;
  const wasm = variantFor(target.variants, env);
  if (wasm === undefined) return planned;
  const { asked: _asked, ...rest } = target;
  const glue = target.abi === 'wasi' ? wasm : target.glue;
  return { ...planned, target: { ...rest, wasm, glue } };
}

function withScriptEnv(target: Target, command: Command | undefined): Target {
  if (!command) return target;
  return {
    ...target,
    env: { ...target.env, ...command.env, ...command.packageEnv },
    unset: [
      ...(target.unset ?? []).filter((key) => !Object.hasOwn(command.env ?? {}, key)),
      ...(command.unset ?? []),
    ],
  };
}

function decisionOn({ decided, quietOom, program }: StartRequest): Promise<boolean> {
  if (!decided) return Promise.resolve(true);
  if (!quietOom || reserves(program)) return decided;
  const late = new Promise<boolean>((resolve) => setTimeout(() => resolve(false), DECIDE_MS));
  return Promise.race([decided, late]);
}

function reserves(program: Program): boolean {
  return program.abi !== 'js' && program.memory?.shared === true;
}

function memoriesOf(given: LauncherOptions['wasmMemories']): [WasmMemories, BigMemories] {
  const { ceiling = defaultCeiling(), idleMs } = given ?? {};
  return [new WasmMemories(ceiling, idleMs), new BigMemories(idleMs)];
}

function forkInCwd(state: ForkState, cwd: string): ForkState {
  const wasi = state.wasi;
  if (!wasi || wasi.cwd === cwd) return { ...state, cwd };
  const fds = wasi.fds.map((fd) =>
    fd.type === 'dir' && (fd.preopen === '.' || fd.preopen === './') ? { ...fd, path: cwd } : fd
  );
  return { ...state, cwd, wasi: { ...wasi, cwd, fds } };
}

function childHandle(handle: WasmProcessHandle): ChildHandle {
  return {
    pid: handle.pid,
    exited: handle.exited,
    termsig: handle.termsig,
    onState: (listener) => handle.onState(listener),
    uid: () => handle.cred?.().ruid,
  };
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, chunk) => n + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function addTimes(into: Map<number, CpuTimes>, pid: number, t: CpuTimes): void {
  const at = into.get(pid) ?? { utime: 0, stime: 0 };
  into.set(pid, { utime: at.utime + t.utime, stime: at.stime + t.stime });
}

function locksForPackages(options: LauncherOptions) {
  return new PackageLocks(options.packageLocks ?? META_DB, options.leaseImage ? null : undefined);
}

function programView(fs: KernelFs): KernelFs {
  return fs.programs?.() ?? fs;
}

class CatalogCache {
  readonly commands = new Map<string, Promise<Map<string, Command>>>();
  readonly own = new Map<string, Promise<ReadonlySet<string>>>();
  readonly rules = new Map<string, Promise<BinfmtRule[]>>();
  readonly declarations = new Map<string, BinfmtRule[]>();
}

function nodeName(given: string | undefined): string {
  const hostname = given ?? DEFAULT_HOSTNAME;
  if (!isHostname(hostname)) throw new Error(`not a host name: ${String(hostname)}`);
  return hostname;
}

export class Launcher {
  private readonly emscripten: LauncherOptions['emscripten'];
  private readonly loopSignals: LauncherOptions['loopSignals'];
  private readonly admit: LauncherOptions['admit'];
  readonly fs: KernelFs;
  readonly processFs: KernelFs;
  private readonly programFs: KernelFs;
  private readonly noLinksFs: KernelFs;
  private readonly actsFs: KernelFs;
  private readonly mounted: KernelFs;
  private protection: ProtectedFs | undefined;
  private readonly prefixes: string[];
  private readonly writerTags: ReadonlySet<string>;
  private readonly unguardedRoot: KernelFs;
  private writers: WriterStack | undefined;
  private readonly unlinkOwnerOption: UnlinkOwner | undefined;
  private readonly durable: (() => void | Promise<void>) | undefined;
  private readonly base: KernelFs;
  private readonly commandBase: KernelFs;
  readonly leaseImage: LeaseCliImage | undefined;
  private disposing = false;
  private readonly createWorker: () => WasmWorkerLike;
  private readonly compile: LauncherOptions['compile'];
  private readonly moduleUrl: ModuleUrlMaker | undefined;
  private readonly moduleUrls = new Map<string, HeldUrl>();
  private readonly urlsInUse = new Map<string, HeldUrl>();
  private readonly modulesDir: string;
  private readonly appended: string[];
  private readonly reportedRoots = new Set<string>();
  private readonly env: Record<string, string>;
  private catalog = new CatalogCache();
  private readonly planCatalogs = new WeakMap<SudoReads, CatalogCache>();
  private readonly planViews = new WeakMap<SudoReads, KernelFs>();
  private readonly sudoTrees = new Map<number, object>();
  private descendantCatalogs = new WeakMap<object, CatalogCache>();
  private scopes: Promise<UserScopes> | undefined;
  private unwatchScopes: () => void = () => undefined;
  private readonly warned = new Set<string>();
  private readonly compiled = new Map<string, Promise<Compiled>>();
  private readonly looped = new Map<string, Promise<Compiled>>();
  private readonly libcs = new WeakMap<WebAssembly.Module, number>();
  private readonly texts = new Map<string, Promise<string>>();
  private revocations = 0;
  private integrity: Integrity | undefined;
  private scannedFs: KernelFs | undefined;

  private get scanned(): KernelFs {
    this.scannedFs ??= this.verifiedFs(this.base);
    return this.scannedFs;
  }
  private readonly processes = new Map<number, WasmProcessHandle>();
  private readonly zombies = new Set<number>();
  private readonly orphans = new Set<number>();
  private readonly described = new Map<
    number,
    Pick<ProcessInfo, 'argv' | 'tty' | 'started' | 'exe' | 'exeId'>
  >();
  private readonly creds = new Map<number, { cred(): Cred; dumpable(): boolean }>();
  private readonly programs = new Map<number, string>();
  private readonly cwdPaths = new Map<number, string>();
  private readonly processRoots = new Map<number, string>();
  private rootIdentity: Promise<string | undefined> | undefined;

  private heldRoot(): Promise<string | undefined> {
    return (this.rootIdentity ??= this.base
      .stat('/')
      .then(directoryIdentity)
      .catch(() => undefined));
  }
  private readonly tags = new Map<number, readonly string[]>();
  private readonly sessions = new Map<number, EmbedderSession>();
  private readonly tagBases = new Map<number, number>();
  private readonly withheldFrom = new Map<number, Withheld>();
  private readonly links = new Map<number, number>();
  private readonly freshModules = new FreshModules();
  private readonly imagePaths = new WeakMap<object, ImagePath>();
  private readonly textBusy: TextBusy;
  private readonly imageHolds = new Map<string, Set<ImageHold>>();
  private readonly imageReleases = new Map<number, () => void>();
  private readonly granted = new Map<number, number>();
  readonly users: UserDb;
  private readonly userPrograms: UserPrograms;
  private readonly nproc: UserNproc;
  private readonly sudoer: Sudo;
  private readonly jobs = new JobTable();
  private readonly locks: KernelLocks;
  private readonly packageLocks: PackageLocks;
  private readonly swaps = new PackageSwaps(
    (path) => this.packageRootIs(path),
    (root) => this.packageLocks.holding(root),
    (root) => this.packageSwapped(root)
  );
  private readonly fifos = new FifoTable();
  private readonly memories: WasmMemories;
  private readonly bigMemories: BigMemories;

  private readonly sems = new SemTable();
  private readonly settling = new SettlingChildren((pid) => this.jobs.pgidOf(pid));
  private readonly ptys = new PtyTable(
    (tty, sig) => this.keySignal(tty, 0, sig, () => this.jobs.signalOwnedForeground(tty, sig)),
    (tty) => this.settling.reading(this.jobs.tcgetpgrp(tty, 0))
  );
  readonly net = new LoopbackNet();
  private offline: Required<Pick<SpawnWasmOptions, 'net' | 'resolver'>> | undefined;
  readonly cdp: CdpHosts;
  readonly facades: FacadeHosts;
  private readonly ca: () => Promise<RealmCa>;
  readonly transport: RealmTransport;
  readonly uplink: NetworkUplink | undefined;
  readonly routes: Routes;
  readonly resolver: Resolver;
  readonly hostname: string;
  readonly dmi: Dmi;
  readonly timeZone: string;
  readonly watchers = new FsWatchers();
  private readonly changes = new FileChanges();

  private peerHeldPaths: ReadonlySet<string> = new Set();
  private readonly renameLog = new RenameLog(this.changes);
  readonly cwds = new CwdTable(
    (path) => this.commandBase.stat(path),
    (path) => this.changes.renamed(path),
    () => this.rootFs.peers?.()?.crowded() === true,
    { has: generated, stands: (path) => this.generatedStands(path) }
  );
  private readonly cwdSlots = new Map<number, number>();
  private readonly pnpmHome: string;
  private readonly pnpmChain: ReadonlySet<string>;
  private rootOpen = false;
  private unmade = false;
  private pnpmMade: Promise<void> | undefined;
  private pnpmEpoch = 0;
  readonly mounts: MountTable;
  private readonly createDriverWorker: (() => WasmWorkerLike) | undefined;
  private readonly media: MediaStore;
  private readonly onMountPending: ((pending: PendingMedium) => void) | undefined;
  private readonly removable = new Map<string, Removable>();
  private readonly drives = new Set<Removable>();
  private readonly hostfs: Pick<LauncherOptions, 'hostfs' | 'hostfsTiming' | 'ports'>;
  private readonly origins: HostfsOrigins | undefined;

  get ports(): MakePortPair {
    return this.hostfs.ports ?? messageChannel;
  }
  private readonly fstabRetries: readonly number[];
  private readonly inserted = new Map<string, MediumHandle>();
  private readonly openFiles = new Set<VfsNodes>();
  private readonly pathMarks = new PathMarks(
    (path) => this.mounts.locate(path)?.mount.target ?? '/',
    (target) => this.mounts.stuck(target),
    () => this.usersMode === 'enforce',
    (path) => this.locks.shared?.() === true || (path !== undefined && this.mounts.keyedAt(path))
  );
  private readonly deciding = new Map<number, Set<(byParent: boolean) => void>>();
  readonly identities = { asked: 0, timedOut: 0 };
  private readonly nodes: VfsNodes;
  private readonly unlinked: UnlinkedKeeper;
  private readonly messages = new KernelMessages();
  private readonly held = new HeldSet(
    (path) => this.released(path),
    (from, to) => {
      if (this.mounts.locate(to) === undefined) this.rootFs.rehold?.(from, to);
    },
    (holds, id, path, on) => this.handleWriting(holds, id, path, on),
    (path) => this.saved(path)
  );

  private readonly writeHolds = new WeakMap<object, Map<number, Promise<HeldWrite | undefined>>>();

  private writeHold(path: string): Promise<HeldWrite | undefined> {
    const hold = this.rootFs.holdWrite;
    if (!hold || this.mounts.locate(path) !== undefined) return Promise.resolve(undefined);
    return hold.call(this.rootFs, path).catch(() => undefined);
  }

  private readonly nodeHolds = new WeakMap<object, Promise<HeldWrite | undefined>>();

  private nodeWriting(node: { path: string }, on: boolean): void {
    if (on) {
      this.nodeHolds.set(node, this.writeHold(node.path));
      return;
    }
    const hold = this.nodeHolds.get(node);
    this.nodeHolds.delete(node);
    void hold?.then((held) => held?.release());
  }

  private handleWriting(holds: object, id: number, path: string, on: boolean): void {
    let mine = this.writeHolds.get(holds);
    if (!mine) this.writeHolds.set(holds, (mine = new Map()));
    if (on) {
      mine.set(id, this.writeHold(path));
      return;
    }
    const hold = mine.get(id);
    mine.delete(id);
    void hold?.then((held) => held?.release());
  }
  private readonly processMounts: ProcessMountPolicy;
  private readonly booting = new AbortController();
  fstab: Promise<FstabResult[]> = Promise.resolve([]);
  readonly usersMode: UsersMode;
  readonly dac: Dac | undefined;
  private readonly sealed: SealedBroker;
  private fill: PlaceholderFill | undefined;
  private readonly fills = new AbortController();
  private placeholders: readonly string[] = [];
  private readonly clipboard: ClipboardBroker;
  readonly embedder: EmbedderBroker;
  readonly devices: DeviceNodes;
  private readonly rootFs: KernelFs;
  private fileWatches: FileWatches | undefined;
  private nextPid = 1000;
  private readonly reservePid = () => this.nextPid++;
  readonly boot = Date.now();
  readonly bootId = crypto.randomUUID();
  readonly cron: CronService;
  private crontabs: Crontabs | undefined;
  private terminals = 0;

  constructor(options: LauncherOptions) {
    this.usersMode = usersMode(options.users);
    [this.memories, this.bigMemories] = memoriesOf(options.wasmMemories);
    this.rootFs = options.fs;
    this.locks = kernelLocks(options.fs.rootName, this.flushingPeers(options.fs));
    this.leaseImage = options.leaseImage;
    this.packageLocks = locksForPackages(options);
    this.dac = this.usersMode === 'off' ? undefined : new Dac(this.usersMode, options.onDenial);
    if (this.dac) this.wireDac(this.dac);
    this.clipboard = new ClipboardBroker(options.clipboard, this.usersMode, undefined, (pid) =>
      this.tagsOf(pid)
    );
    this.embedder = this.embedderBroker(options.embedder);
    this.embedder.denied = options.onDenial;
    this.devices = this.deviceNodes(options.devices);
    this.sealed = new SealedBroker(options.sealed, this.usersMode, undefined, (pid) =>
      this.tagsOf(pid)
    );
    this.wireSealed();
    if (this.owners) options.fs.trackOwners?.();
    this.watchers.tap((paths) => {
      this.changes.publish(...paths);
      this.cwds.touched(paths);
    });
    this.watchers.onReshape(() => {
      for (const nodes of this.openFiles) nodes.reshaped();
    });
    this.mounts = new MountTable({
      open: (type, spec) => this.driver(type, spec),
      busy: (target) => this.inUse(target),
      writing: (path) => this.writing(path),
      unheard: this.messages.unheard,
      changed: (...paths) => {
        if (paths.some((path) => this.pnpmChain.has(path))) this.pnpmStale();
        this.watchers.changed(...paths);
      },
      doubted: (target) => {
        for (const nodes of this.openFiles) nodes.doubted(target);
      },
      reshaped: (target) => this.remounted(target),
      owners: this.owners,
    });
    this.mounted = this.mounts.wrap(options.fs);
    this.base = this.rooted(this.mounted);
    ({ createWorker: this.createWorker, loopSignals: this.loopSignals } = options);
    ({ compile: this.compile, emscripten: this.emscripten, admit: this.admit } = options);
    ({ moduleUrl: this.moduleUrl, createDriverWorker: this.createDriverWorker } = options);
    this.media = options.media ?? memoryMedia();
    this.onMountPending = options.onMountPending;
    [this.hostfs, this.origins] = [options, hostfsOrigins(options)];
    this.fstabRetries = options.fstabRetries ?? FSTAB_RETRIES;
    this.processMounts = options.processMounts ?? true;
    this.pnpmHome = options.env?.PNPM_HOME ?? SYSTEM_PNPM_HOME;
    this.pnpmChain = new Set(chain(normalizePath(this.pnpmHome)));
    this.modulesDir = options.modules ?? '/node_modules';
    this.appended = appendedRoots(options.commands);
    this.cdp = new CdpHosts(options.cdp, options.leaseTag, (pid) => this.sessionOf(pid).client);
    this.facades = new FacadeHosts(options.facades);
    const hostname = nodeName(options.hostname);
    this.hostname = hostname;
    this.dmi = dmiOf(options.dmi);
    this.timeZone = systemTimeZone(options.timeZone, clockZone(options.cron?.clock));
    this.env = sameBytesEnv({
      ...networkEnv(hostname),
      HOSTNAME: hostname,
      TZ: this.timeZone,
      ...this.cdp.env(),
      ...this.facades.env(),
      ...options.env,
    });
    this.ca = kernelCa(options.caStore ?? memoryCaStore());
    this.transport = this.floored(options);
    this.announcedTraits = JSON.stringify(this.transport.traits);
    this.uplink = options.uplink;
    this.routes = new Routes(options.uplink?.traits.ipv6 === true);
    if (options.uplink?.routes) this.routes.set(options.uplink.routes);
    const forward = dnsForward(options.uplink, this.transport, options.doh);
    this.resolver = new Resolver({
      uplink: options.uplink,
      forward,
      routes: this.routes,
      hostname,
      hosts: hostsReader(this.base),
    });
    if (options.uplink) this.net.useUplink({ uplink: options.uplink, routes: this.routes });
    enableNetwork(this.net, {
      transport: this.transport,
      engine: tlsEngineOf(options, this.verifiedFs(options.fs), this.modulesDir),
      roots: packageTlsRoots(this.verifiedFs(options.fs), this.modulesDir),
      ca: this.ca,
    });
    enableDnsStub(this.net, new DnsStub({ resolver: this.resolver, forward }));
    enableCdp(this.net, this.cdp);
    this.facades.enable(this.net);
    const fs = (this.commandBase = this.commandFs(this.base));
    this.textBusy = this.busyImages(fs);
    const guests = this.mounts.wrap(programView(options.fs));
    const guestFs = this.commandFs(this.rooted(guests));
    this.nodes = this.openNodes(guestFs);
    this.nodes.keepsOnDisk = true;
    this.openFiles.add(this.nodes);
    options.fs.onPeer?.(() => this.flushOpen());
    options.fs.remoteChanges?.((change) => this.remoteChanged(change));
    options.fs.directoryHolds?.((dir) =>
      this.cwds.heldPaths(dir).filter((p) => this.mounts.locate(p) === undefined)
    );
    this.held.add(this.fifos.holds);
    const holders = [this.held, this.openFiles];
    options.fs.heldBy?.((dir) =>
      [
        ...this.cwds.heldPaths(dir),
        ...holders.flatMap((set) => [...set].flatMap((holder) => [...holder.held()])),
      ].filter((p) => p.startsWith(`${dir}/`) && this.mounts.locate(p) === undefined)
    );
    if (!options.fs.noLinks) throw new TypeError('the root file system needs a noLinks view');
    this.unlinked = new UnlinkedKeeper(
      this.commandFs(this.rooted(this.noLinksOf(this.mounted))),
      { [Symbol.iterator]: () => holders.flatMap((set) => [...set]).values() },
      (path) => this.mountRoot(path),
      {
        locks: this.leaseImage ? undefined : webLocks(),
        busy: (path) => [...this.openFiles].some((nodes) => nodes.holds(path)),
        owner: options.unlinkOwner,
        marks: this.pathMarks,
        ...this.peerOptions(options.fs),
      }
    );
    this.fs = this.processChain(fs, this.nodes, this.unlinked);
    this.writerTags = writerTags(options.protect);
    ({ unlinkOwner: this.unlinkOwnerOption, durable: this.durable } = options);
    if (this.writerTags.size > 0 && options.fs.protect && !options.fs.unguarded) {
      throw new TypeError('protect.writers needs a root file system with an unguarded view');
    }
    this.unguardedRoot = programView(options.fs.unguarded?.() ?? options.fs);
    this.prefixes = protectedPrefixes(options.protect?.paths ?? []);
    this.protection = this.prefixes.length > 0 ? new ProtectedFs(this.prefixes) : undefined;
    this.programFs = this.guestChain(guestFs);
    this.processFs = this.shielded(this.programFs);
    const noLinks = this.commandFs(this.rooted(this.noLinksOf(guests)));
    [this.noLinksFs, this.actsFs] = this.straightViews(noLinks);
    const integrity = options.protect?.integrity;
    integrityOptions(integrity);
    options.fs.protect?.(this.prefixes, Boolean(integrity));
    if (integrity && this.prefixes.length > 0) {
      this.integrity = new Integrity(this.prefixes, options.fs, integrity, (event) =>
        options.onDenial?.(event)
      );
    }
    [this.userPrograms, this.nproc] = this.programsByUser(options);
    this.users = this.userDb();
    this.sudoer = new Sudo({
      fs: this.fs,
      users: this.users,
      mode: this.usersMode,
      hostname,
      env: () => this.env,
      pnpmHome: this.pnpmHome,
      backing: (path, cwd, reads, pid) => this.backing(path, cwd, reads, pid),
      planFs: (reads) => this.sudoFs(reads),
      approve: options.approve,
      timeoutMs: options.sudoTimeoutMs,
      now: options.sudoClock?.now.bind(options.sudoClock),
    });
    this.cron = this.cronService(options.cron);
    this.watchCatalogs();
  }

  private programsByUser({ cron }: LauncherOptions): [UserPrograms, UserNproc] {
    const { nproc, rootName } = this.rootFs;
    const users = sharedUsers(rootName ?? cron?.lock, this.locks);
    const shared = rootName === undefined ? undefined : users;
    const counts = this.owners && (rootName === undefined || shared !== undefined);
    return [
      new UserPrograms(users, (uid) => this.users.wasRemoved(uid)),
      new UserNproc(counts ? nproc : undefined, shared),
    ];
  }

  private userDb(): UserDb {
    return new UserDb(this.fs, this.owners, {
      exclusive: (run) => this.userPrograms.exclusive(run),
      leaving: ({ name, uid }, remove) =>
        this.userPrograms.finish(uid, name, async () => {
          await this.cronTables().drop(name);
          await remove();
          if (!this.owners) return;
          await this.rootFs.setUserQuota?.(uid, undefined).catch(() => undefined);
          await this.nproc.set(uid, undefined).catch(() => undefined);
        }),
      rights: async (path, change) => void (await this.rights(path, change, this.fs)),
      ...this.quotaHooks(),
      ...(this.nproc.supported ? { nproc: this.nproc } : {}),
    });
  }

  private quotaHooks(): Pick<UserDbHooks, 'quota'> {
    const fs = this.rootFs;
    const { setUserQuota, userQuota } = fs;
    if (!this.owners || !setUserQuota || !userQuota) return {};
    return {
      quota: {
        set: (uid, limit) => setUserQuota.call(fs, uid, limit),
        usage: (uid) => userQuota.call(fs, uid),
      },
    };
  }

  private watchCatalogs() {
    void this.unlinked.sweep('/');
    this.watchers.watch(
      [this.modulesDir, this.pnpmHome, ...this.appended],
      { recursive: true },
      (change) => this.catalogNotice(change)
    );
    this.watchers.watch([PASSWD], { recursive: false }, () => {
      this.scopes = undefined;
      this.resetCatalogs();
    });
  }

  private cronService(options: CronOptions = {}): CronService {
    return new CronService({
      fs: this.fs,
      owners: this.owners,
      lock: options.lock ?? 'slicc-kernel-cron',
      bootId: this.bootId,
      timeZone: this.timeZone,
      ...(options.clock ? { clock: options.clock } : {}),
      ...(options.poll === false ? { poll: false } : {}),
      locks: cronLocks(),
      ready: () => this.fstab,
      lookup: (name) => this.users.lookup(name),
      watch: async (paths, notify) => {
        const local = this.watchers.watch(paths, { recursive: true }, () => notify());
        const remote = await this.watchFiles(paths, notify);
        return () => {
          local();
          remote();
        };
      },
      run: async ({ account, argv, cwd, env, output, tags, tagBase }) => {
        const ended = await this.run(argv, {
          ...(tags ? { tags, tagBase: tagBase as number } : {}),
          user: account,
          cwd,
          env,
          login: true,
          collect: false,
          onStdout: output,
          onStderr: output,
        });
        return { status: ended.status, ...signalField(ended.signal) };
      },
    });
  }

  get owners(): boolean {
    return this.usersMode !== 'off';
  }

  setRoutes(table: RouteTable): void {
    this.routes.set(table);
  }

  private readonly traitsListeners = new Set<() => void>();

  private announcedTraits = '';

  onTraits(listener: () => void): () => void {
    this.traitsListeners.add(listener);
    return () => this.traitsListeners.delete(listener);
  }

  updateTransportTraits(): boolean {
    const now = JSON.stringify(this.transport.traits);
    if (now === this.announcedTraits) return false;
    this.announcedTraits = now;
    for (const listener of [...this.traitsListeners]) listener();
    return true;
  }

  private catalogOf(reads?: SudoReads): CatalogCache {
    if (!reads) return this.catalog;
    let cache = this.planCatalogs.get(reads);
    if (!cache) {
      cache = new CatalogCache();
      this.planCatalogs.set(reads, cache);
    }
    return cache;
  }

  private scanFs(reads?: SudoReads): KernelFs {
    if (!reads) return this.scanned;
    return Object.assign(Object.create(this.scanned) as KernelFs, {
      readFile: (path: string) =>
        reads.manifest(
          path,
          async (real, hash) => {
            await this.integrity?.checkManifest(path, real, hash, KERNEL_CALLER);
          },
          (real) => this.base.readFileBuffer(real)
        ),
    });
  }

  private sudoFs(reads: SudoReads): KernelFs {
    let fs = this.planViews.get(reads);
    if (!fs) {
      fs = this.processView(this.commandFs(this.base, reads), this.nodes, this.unlinked);
      this.planViews.set(reads, fs);
    }
    return fs;
  }

  commands(scope = '', reads?: SudoReads): Promise<Map<string, Command>> {
    const cache = this.catalogOf(reads).commands;
    let found = cache.get(scope);
    if (!found) {
      found = this.swaps
        .scan(async () => {
          const appended = await this.trustedAppended();
          const tiers = await this.tiers(scope, appended);
          const refused: Command[] = [];
          const commands = await scanCommands(
            this.scanFs(reads),
            tiers,
            tiers.length - appended.length,
            undefined,
            refused,
            await this.globalRoots(scope),
            reads !== undefined
          );
          this.refusedOf.set(commands, refused.map(refusing));
          return commands;
        })
        .then((commands) =>
          this.refusals(commands)
            .set(SUDO_COMMAND.name, SUDO_COMMAND)
            .set(VISUDO_COMMAND.name, VISUDO_COMMAND)
            .set(CRONTAB_COMMAND.name, CRONTAB_COMMAND)
            .set(SEALED_COMMAND.name, SEALED_COMMAND)
        );
      cache.set(scope, found);
    }
    return found;
  }

  private readonly refusedOf = new WeakMap<Map<string, Command>, Command[]>();

  private refusals(commands: Map<string, Command>): Map<string, Command> {
    for (const [name, command] of commands) {
      if (!command.refused) continue;
      commands.set(name, refusing(command));
      const key = command.refusedManifest ?? command.refused;
      if (this.warned.has(key)) continue;
      this.warned.add(key);
      console.warn(
        command.refusedManifest
          ? `slicc-kernel: refusing ${name}: ${command.refused}`
          : `slicc-kernel: refusing the commands of ${command.refused}`
      );
    }
    return commands;
  }

  private ownCommands(scope: string, reads?: SudoReads): Promise<ReadonlySet<string>> {
    const cache = this.catalogOf(reads).own;
    let found = cache.get(scope);
    if (!found) {
      found = this.swaps.scan(() => this.ownCatalog(scope, reads));
      cache.set(scope, found);
    }
    return found;
  }

  private async ownCatalog(scope: string, reads?: SudoReads): Promise<ReadonlySet<string>> {
    const roots = await pnpmGlobalRoots(this.base, scope);
    const own = await scanCommands(
      this.scanFs(reads),
      roots,
      undefined,
      undefined,
      undefined,
      new Set(roots)
    );
    const system = await this.commands('', reads);
    return new Set(
      [...own.values()]
        .filter((command) => !command.dependency || !system.has(command.name))
        .map((command) => command.name)
    );
  }

  private async globalRoots(scope: string): Promise<ReadonlySet<string>> {
    const homes = scope ? [scope, this.pnpmHome] : [this.pnpmHome];
    const roots = await Promise.all(homes.map((home) => pnpmGlobalRoots(this.base, home)));
    return new Set(roots.flat());
  }

  private interpreters(scope = '', reads?: SudoReads): Promise<BinfmtRule[]> {
    if (this.leaseImage) return Promise.resolve([]);
    const cache = this.catalogOf(reads).rules;
    let found = cache.get(scope);
    if (!found) {
      found = this.swaps.scan(() => this.scanInterpreters(scope, reads));
      cache.set(scope, found);
    }
    return found;
  }

  private async scanInterpreters(scope: string, reads?: SudoReads): Promise<BinfmtRule[]> {
    const declarations: BinfmtRule[] | undefined = reads && [];
    if (declarations) this.catalogOf(reads).declarations.set(scope, declarations);
    return scanBinfmts(
      this.scanFs(reads),
      await this.roots(scope),
      (message) => {
        if (this.warned.has(message)) return;
        this.warned.add(message);
        console.warn(message);
      },
      declarations
    );
  }

  private async tiers(scope = '', appended?: readonly string[]): Promise<string[][]> {
    const system = [
      [this.modulesDir],
      await pnpmGlobalRoots(this.base, this.pnpmHome),
      ...(appended ?? (await this.trustedAppended())).map((root) => [root]),
    ];
    return scope ? [await pnpmGlobalRoots(this.base, scope), ...system] : system;
  }

  private async roots(scope = ''): Promise<string[]> {
    return (await this.tiers(scope)).flat();
  }

  private async rootOnlyPath(root: string): Promise<boolean> {
    for (const at of chain(root)) {
      const real = await physicalPathAsync(this.base, at);
      if (!(await rootOnlyDir(this.base, real))) return false;
    }
    return true;
  }

  private async trustedAppended(): Promise<string[]> {
    if (this.appended.length === 0 || this.usersMode === 'off') return this.appended;
    const trusted: string[] = [];
    for (const root of this.appended) {
      const real = await physicalPathAsync(this.base, root);
      if (await this.rootOnlyPath(root)) trusted.push(root);
      else if (this.usersMode === 'report' && (await this.base.exists(real))) {
        if (!this.reportedRoots.has(root)) {
          this.reportedRoots.add(root);
          this.dac?.denied({ pid: 0, uid: 0, op: 'commands', path: root, errno: 'EACCES' });
        }
        trusted.push(root);
      }
    }
    return trusted;
  }

  private remoteChanged(change: HeardChange): void {
    this.held.doubt(change.paths, change.moved?.to);
    if (change.removed?.directoryPath) {
      this.cwds.removed(change.removed.directoryPath, change.removed, change.parentId);
      for (const st of change.descendants ?? []) this.cwds.removed(st.directoryPath!, st);
    }
    if (change.moved) this.moved(change.moved.from, change.moved.to);
    for (const p of change.trees ?? []) {
      if (p !== change.moved?.from) this.changes.renamed(p);
    }
    this.changes.flush();
    this.cwds.touched(change.paths, change.trees);
    this.rewritten(change.paths, change.trees);
    this.watchers.heard(change.content ? 'change' : 'rename', change.paths);
    this.watchers.heard('rename', change.trees ?? []);
    this.watchers.peerChanged([...change.paths, ...(change.trees ?? [])]);
    if (change.outside && this.catalogChanged([...change.paths, ...(change.trees ?? [])])) {
      this.resetCatalogs();
    }
  }

  private catalogChanged(paths: readonly string[]): boolean {
    const roots = [this.modulesDir, this.pnpmHome, ...this.appended].map(normalizePath);
    return paths
      .map(normalizePath)
      .some(
        (at) =>
          at === '/' ||
          NODE_MODULES.test(at) ||
          roots.some(
            (root) => at === root || at.startsWith(`${root}/`) || root.startsWith(`${at}/`)
          )
      );
  }

  private packageSwapped(root: string): void {
    const prefix = root + '/';
    for (const cache of [this.compiled, this.looped, this.texts])
      for (const key of cache.keys()) if (key.startsWith(prefix)) cache.delete(key);
    this.resetCatalogs();
  }

  private catalogNotice(change: WatchChange): void {
    if (!('paths' in change) || !this.swaps.containsChanges(change.paths)) this.resetCatalogs();
  }

  private resetCatalogs(): void {
    this.catalog = new CatalogCache();
    this.descendantCatalogs = new WeakMap();
  }

  private userScopes(): Promise<UserScopes> {
    if (this.scopes !== undefined) return this.scopes;
    const scopes: Promise<UserScopes> = this.users.list().then(
      (accounts) => {
        const users = accounts.filter((account) => account.uid !== 0);
        const homes = users.map((account) => pnpmHomeOf(account, this.pnpmHome));
        this.unwatchScopes();
        this.unwatchScopes = this.watchers.watch(homes, { recursive: true }, (change) =>
          this.catalogNotice(change)
        );
        return {
          byUid: new Map(users.map((account, i) => [account.uid, homes[i] as string])),
          byBin: new Map(homes.map((home) => [`${home}/bin`, home])),
          owners: new Map(homes.map((home, i) => [home, credOf(users[i] as Account)])),
        };
      },
      () => {
        if (this.scopes === scopes) this.scopes = undefined;
        return { byUid: new Map(), byBin: new Map() };
      }
    );
    this.scopes = scopes;
    return scopes;
  }

  private async userCommandDir(
    dir: string,
    reads?: SudoReads
  ): Promise<ReadonlySet<string> | undefined> {
    const scope = (await this.userScopes()).byBin.get(dir);
    return scope === undefined ? undefined : this.ownCommands(scope, reads);
  }

  private async scopeOf(uid: number): Promise<string> {
    return (await this.userScopes()).byUid.get(uid) ?? '';
  }

  private async namedCommand(
    scope: string,
    name: string,
    reads?: SudoReads
  ): Promise<Command | undefined> {
    const command = (await this.commands(scope, reads)).get(name);
    if (this.swaps.active) {
      if (!command) {
        await this.swaps.settled();
        return (await this.commands(scope, reads)).get(name);
      }
      const waiting = this.swaps.waitFor(
        command.glue,
        command.wasm,
        ...(command.imports ? [command.imports] : []),
        ...(command.script ? [command.script] : []),
        ...(command.variants ?? []).map((v) => v.wasm)
      );
      if (waiting !== undefined) {
        await waiting;
        return (await this.commands(scope, reads)).get(name);
      }
    }
    return command;
  }

  private async commandAt(
    file: string,
    scope: string,
    reads?: SudoReads
  ): Promise<Command | undefined> {
    const system = COMMAND.exec(file)?.[1];
    if (system !== undefined) return this.namedCommand('', system, reads);
    if (!file.includes('/')) return this.namedCommand(scope, file, reads);
    const slash = file.lastIndexOf('/');
    const owner = (await this.userScopes()).byBin.get(file.slice(0, slash));
    if (owner === undefined || !(await this.ownCommands(owner, reads)).has(file.slice(slash + 1))) {
      return undefined;
    }
    return this.namedCommand(owner, file.slice(slash + 1), reads);
  }

  async resolve(
    file: string,
    argv0: string,
    cwd: string,
    scope = '',
    reads?: SudoReads,
    parentHops = 0,
    own?: string,
    may?: Reach
  ): Promise<Target | undefined> {
    if (!file.includes('/') || COMMAND.test(file)) {
      const command = await this.commandAt(file, scope, reads);
      return command && !command.script ? targetOf(command, reads) : undefined;
    }
    const path = this.fs.resolvePath(cwd, file);
    const glue = await this.followCommand(path, scope, reads, parentHops);
    const target = await this.resolveAt(glue, { file, path, argv0, cwd, scope, reads, own, may });
    return target && (COMMAND.test(glue) ? target : { ...target, file: glue });
  }

  private async resolveAt(
    glue: string,
    {
      file,
      path,
      argv0,
      cwd,
      scope,
      reads,
      own: real,
      may,
    }: {
      file: string;
      path: string;
      argv0: string;
      cwd: string;
      scope: string;
      reads: SudoReads | undefined;
      own: string | undefined;
      may: Reach | undefined;
    }
  ): Promise<Target | undefined> {
    const name = baseName(real ?? file);
    const asked = glue === path ? {} : { asked: path };
    const linked = COMMAND.exec(glue)?.[1];
    if (linked !== undefined) {
      const found = await this.resolve(`/bin/${linked}`, argv0, cwd, '', reads);
      const target = found && { ...found, ...asked };
      const byPath =
        real === undefined &&
        !COMMAND.test(path) &&
        (await this.commands('', reads)).get(linked)?.argv0Path === true;
      return target && byPath ? { ...target, argv0: path } : target;
    }
    const own = await this.ownOrRefused(glue, name, scope, reads);
    if (own) return own.script ? undefined : { ...targetOf(own, reads), ...asked };
    const head = await this.head(glue, reads, may);
    if (!head) return undefined;
    if (isWasm(head)) {
      const owner = await this.wasmOwner(glue, name.replace(/\.wasm$/, ''), scope, reads);
      if (owner) return { ...targetOf(owner, reads), ...asked };
      return {
        abi: 'wasi',
        glue,
        wasm: glue,
        argv0,
        preopenRoot: true,
        ...asked,
      };
    }
    if (interpreter(head) !== 'node') return undefined;
    const wasm = modulePath(glue);
    if (await this.base.exists(wasm)) {
      return { abi: 'emscripten', glue, wasm, argv0: baseName(argv0 || file), ...asked };
    }
    const owner = await this.glueOwner(glue, name, scope, reads);
    if (!owner) {
      const shim = await this.shimOwner(glue, name, scope, reads);
      return shim && { ...targetOf(shim, reads), ...asked, shim: glue };
    }
    return { ...targetOf(owner, reads), ...asked, ...(owner.glue === glue ? {} : { copy: glue }) };
  }

  private async ownOrRefused(path: string, name: string, scope: string, reads?: SudoReads) {
    return (
      (await this.commandAt(path, scope, reads)) ?? (await this.refusedAt(path, name, scope, reads))
    );
  }

  private async refusedAt(
    path: string,
    name: string,
    scope: string,
    reads?: SudoReads
  ): Promise<Command | undefined> {
    const refused = this.refusedOf.get(await this.commands(scope, reads)) ?? [];
    if (refused.length === 0) return undefined;
    const st = await this.base.stat(path).catch(() => undefined);
    if (!st?.isFile) return undefined;
    const real = await physicalPathAsync(this.base, path).catch(() => path);
    const same = async (own: string) =>
      own === path || (await physicalPathAsync(this.base, own).catch(() => own)) === real;
    const owners: Command[] = [];
    for (const c of refused) {
      const origin = c.origin as NonNullable<Command['origin']>;
      for (const own of [origin.glue, origin.wasm, ...(origin.variants ?? [])]) {
        if (!(await same(own))) continue;
        owners.push(c);
        break;
      }
    }
    const stem = name.replace(/\.wasm$/, '');
    const named = owners.find((c) => c.name === name) ?? owners.find((c) => c.name === stem);
    return named ?? owners[0] ?? (await this.refusedCopy(real, name, refused, reads));
  }

  private async refusedCopy(real: string, name: string, refused: Command[], reads?: SudoReads) {
    const dir = real.slice(0, real.lastIndexOf('/'));
    for (const c of refused) {
      const origin = c.origin as NonNullable<Command['origin']>;
      if (origin.abi !== 'emscripten' || origin.script || c.name !== name) continue;
      const own = await physicalPathAsync(this.base, origin.glue).catch(() => origin.glue);
      if (own.slice(0, own.lastIndexOf('/')) === dir && (await this.sameFile(real, own, reads)))
        return c;
    }
    return undefined;
  }

  private async shimOwner(
    script: string,
    name: string,
    scope: string,
    reads?: SudoReads
  ): Promise<Command | undefined> {
    const target = await this.shimTarget(script, reads);
    if (target === undefined) return undefined;
    const real = await physicalPathAsync(this.base, target);
    const waiting = this.swaps.waitFor(real);
    if (waiting !== undefined) {
      await waiting;
      return this.shimOwner(script, name, scope, reads);
    }
    const command = await this.namedCommand(scope, name, reads);
    if (!command || command.script || command.origin?.script) return undefined;
    const pkg = await this.installedPackage(real, scope);
    if (!pkg) return undefined;
    const glue = command.origin?.glue ?? command.glue;
    const own = await physicalPathAsync(this.base, glue).catch(() => undefined);
    return own?.startsWith(`${pkg}/`) ? command : undefined;
  }

  private async shimTarget(script: string, reads?: SudoReads): Promise<string | undefined> {
    const st = await this.base.stat(script).catch(() => undefined);
    if (!st?.isFile || st.size > SHIM_MAX) return undefined;
    const text = reads
      ? ((await reads.text(script)) ?? '')
      : await this.base.readFile(script).catch(() => '');
    const marker = [...text.matchAll(SHIM_MARKER)].at(-1)?.[1];
    if (marker === undefined) return undefined;
    let target: unknown;
    try {
      target = (JSON.parse(marker) as { target?: unknown }).target;
    } catch {
      return undefined;
    }
    if (typeof target !== 'string' || target === '') return undefined;
    const dir = await physicalPathAsync(this.base, script.slice(0, script.lastIndexOf('/')) || '/');
    return this.fs.resolvePath(dir, target);
  }

  private async installedPackage(real: string, scope: string): Promise<string | undefined> {
    for (const root of await this.roots(scope)) {
      const top = await physicalPathAsync(this.base, root).catch(() => undefined);
      if (!top || !real.startsWith(`${top}/`)) continue;
      const [first = '', second] = real.slice(top.length + 1).split('/');
      const pkg = first.startsWith('@') && second ? `${top}/${first}/${second}` : `${top}/${first}`;
      if (pkg !== real && (await this.base.exists(`${pkg}/package.json`))) return pkg;
    }
    return undefined;
  }

  private async glueOwner(
    glue: string,
    name: string,
    scope: string,
    reads?: SudoReads
  ): Promise<Command | undefined> {
    const commands = [...(await this.commands(scope, reads)).values()];
    const owners = commands.filter((c) => c.abi === 'emscripten' && !c.script && c.glue === glue);
    if (owners.length > 0) return owners.find((c) => c.name === name) ?? owners[0];
    const leaf = baseName(glue);
    const dir = glue.slice(0, glue.lastIndexOf('/'));
    for (const c of commands) {
      if (c.abi !== 'emscripten' || c.script || c.name !== leaf) continue;
      const own = await physicalPathAsync(this.base, c.glue).catch(() => c.glue);
      if (own.slice(0, own.lastIndexOf('/')) !== dir) continue;
      if (await this.sameFile(glue, own, reads)) return c;
    }
    return undefined;
  }

  private readonly sameFiles = new Map<string, { stamp: string; same: boolean }>();

  private async sameFile(a: string, b: string, reads?: SudoReads): Promise<boolean> {
    if (reads) {
      const [left, right] = await Promise.all([reads.digest(a), reads.digest(b)]);
      return left !== undefined && left === right;
    }
    const [x, y] = await Promise.all([this.base.stat(a), this.base.stat(b)]).catch(() => []);
    if (!x?.isFile || !y?.isFile || x.size !== y.size) return false;
    const stamp = [x, y].map((st) => `${st.size}:${st.mtime.getTime()}:${st.ino}`).join('|');
    const known = this.sameFiles.get(`${a}|${b}`);
    if (known?.stamp === stamp) return known.same;
    const [p, q] = await Promise.all([this.base.readFileBuffer(a), this.base.readFileBuffer(b)]);
    const same = p.length === q.length && p.every((byte, i) => byte === q[i]);
    this.sameFiles.set(`${a}|${b}`, { stamp, same });
    return same;
  }

  private async wasmOwner(
    wasm: string,
    name: string,
    scope: string,
    reads?: SudoReads
  ): Promise<Command | undefined> {
    const leaf = baseName(wasm);
    const real = await physicalPathAsync(this.base, wasm);
    const owners: Command[] = [];
    for (const command of (await this.commands(scope, reads)).values()) {
      if (command.abi !== 'wasi' || command.script || baseName(command.wasm) !== leaf) continue;
      if (command.wasm === wasm || (await physicalPathAsync(this.base, command.wasm)) === real)
        owners.push(command);
    }
    return owners.find((c) => c.name === name) ?? owners[0];
  }

  private async head(
    path: string,
    reads?: SudoReads,
    may?: Reach
  ): Promise<Uint8Array | undefined> {
    if (reads) return reads.head(path);
    for (let tries = 1; ; tries++) {
      try {
        return (await this.base.readFileBuffer(path, { [reach]: may })).subarray(0, SHEBANG_MAX);
      } catch (err) {
        if (!isOutdated(err) || tries >= HEAD_TRIES) return undefined;
        await new Promise((resolve) => setTimeout(resolve, tries * HEAD_WAIT_MS));
      }
    }
  }

  private async followCommand(
    path: string,
    scope: string,
    reads?: SudoReads,
    parentHops = 0
  ): Promise<string> {
    const at = await followLinks(this.base, path, parentHops, {
      mayBe: async (name) => (await this.commands(scope, reads)).has(name),
      accepts: async (real) => (await this.commandAt(real, '', reads)) !== undefined,
    });
    if (at !== path) await reads?.through(path, at);
    return at;
  }

  private async scriptCommand(
    file: string,
    cwd: string,
    scope: string,
    reads?: SudoReads,
    parentHops = 0
  ) {
    const direct = !file.includes('/') || COMMAND.test(file);
    const at = direct
      ? file
      : await this.followCommand(this.fs.resolvePath(cwd, file), scope, reads, parentHops);
    const command = await this.commandAt(at, scope, reads);
    if (!command?.script) return undefined;
    reads?.include(command.manifests);
    return command;
  }

  private async mayRead(
    reader: Readonly<Cred> | undefined,
    path: string,
    reads?: SudoReads
  ): Promise<boolean> {
    if (!reader || !this.dac) return true;
    return (
      (await access(reads ? this.sudoFs(reads) : this.fs, reader, path, R_OK)).denied === undefined
    );
  }

  private async binfmtOf(
    path: string,
    head: Uint8Array,
    scope: string,
    reader: Readonly<Cred> | undefined,
    reads?: SudoReads
  ): Promise<BinfmtRule | undefined> {
    const shown = (await this.mayRead(reader, path, reads)) ? head : undefined;
    const rules = await this.interpreters(scope, reads);
    if (reads)
      reads.include(binfmtInputs(this.catalogOf(reads).declarations.get(scope) ?? [], path, shown));
    return binfmtFor(rules, path, shown);
  }

  private async interpreterWords(
    head: Uint8Array,
    script: string,
    who: {
      argv: string[];
      argv0?: string | undefined;
      scope: string;
      reader?: Readonly<Cred> | undefined;
      reads?: SudoReads | undefined;
      plainRuns?: true | undefined;
    }
  ): Promise<{ words: string[]; kept: string[]; binfmts: string[] } | undefined> {
    const bang = shebang(head);
    if (bang) return { words: bang, kept: [], binfmts: [] };
    if (isWasm(head)) return undefined;
    const binfmt = await this.binfmtOf(script, head, who.scope, who.reader, who.reads);
    if (!binfmt) return who.plainRuns && { words: [SHELL], kept: [], binfmts: [] };
    const kept = binfmt.preserveArgv0 ? [who.argv0 ?? (who.argv[0] as string)] : [];
    return { words: [binfmt.command], kept, binfmts: [`${binfmt.pkg}/package.json`] };
  }

  async binfmtLines(cred: Readonly<Cred> = ROOT, folders?: Folders): Promise<BinfmtLine[]> {
    const rules = await this.interpreters(await this.scopeOf(cred.euid));
    const shown: BinfmtRule[] = [];
    for (const rule of rules) {
      const manifest = `${rule.pkg}/package.json`;
      if (folders && !(await this.seen(folders).fs.exists(manifest))) continue;
      if (await this.mayRead(cred, manifest)) shown.push(rule);
    }
    return shown.map(({ name, pkg, command, preserveArgv0, offset, magic, mask }) => ({
      name,
      pkg,
      command,
      preserveArgv0,
      ...(magic && mask ? { offset, magic: binfmtHex(magic), mask: binfmtHex(mask) } : {}),
    }));
  }

  private async interpreterFile(
    interp: string,
    cwd: string,
    reader?: Readonly<Cred>,
    pid?: number,
    rootWalk?: ExecRootWalk,
    relative?: () => void,
    folders?: Folders
  ): Promise<ExecFile | undefined> {
    const guard = reader && this.execGuard(reader, pid ?? 0, undefined, folders);
    if (interp.includes('/') && !interp.startsWith('/')) relative?.();
    try {
      return await this.execFile(interp, cwd, guard, pid, rootWalk);
    } catch (err) {
      const code = codeOf(err);
      if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
      throw err;
    }
  }

  private async interpreterLine(
    words: string[],
    cwd: string,
    who: Parameters<Launcher['onEnvPath']>[2]
  ): Promise<InterpreterLine | undefined> {
    const line = shebangCommand(words);
    const { interp: called, args } = line;
    if (!called || (line.real && who.reads)) return undefined;
    const vars = line.vars ? { ...who.vars, ...line.vars } : who.vars;
    const interp = line.searched ? await this.onEnvPath(called, cwd, { ...who, vars }) : called;
    return {
      interp,
      called,
      args,
      env: line.env,
      vars,
      elsewhere: interp === called ? [] : [interp],
    };
  }

  private async onEnvPath(
    name: string,
    cwd: string,
    who: {
      scope: string;
      reader?: Readonly<Cred> | undefined;
      reads?: SudoReads | undefined;
      pid?: number | undefined;
      folders?: Folders | undefined;
      env?: Readonly<Record<string, string>> | undefined;
      vars?: Record<string, string> | undefined;
    }
  ): Promise<string> {
    const { scope, reads } = who;
    const path = who.vars?.PATH ?? who.env?.PATH ?? '/bin:/usr/bin';
    let refused = false;
    for (const dir of path.split(':')) {
      const file = dir === '' ? `./${name}` : `${dir.replace(/\/+$/, '')}/${name}`;
      if (overPath(file)) continue;
      const command = await this.commandAt(file, scope, reads);
      if (command) return command === (await this.commandAt(name, scope, reads)) ? name : file;
      const may = await this.mayRun(askedPath(cwd, file), who);
      if (may) return file;
      refused ||= may === false;
    }
    if (refused && !(await this.commandAt(name, scope, reads))) throw fsError('EACCES', name);
    return name;
  }

  private async mayRun(
    path: string,
    {
      reader,
      reads,
      pid = 0,
      folders,
    }: {
      reader?: Readonly<Cred> | undefined;
      reads?: SudoReads | undefined;
      pid?: number | undefined;
      folders?: Folders | undefined;
    }
  ): Promise<boolean | undefined> {
    const missing = (err: unknown) => codeOf(err) === 'ENOENT' && !crossedLink(err);
    if (await this.base.stat(path).then(() => false, missing)) return undefined;
    const fs = shownFs(reads ? this.sudoFs(reads) : this.fs, folders);
    const st = await fs.stat(path).catch(() => undefined);
    if (!st) return undefined;
    if (!st.isFile || (st.mode & 0o111) === 0) return false;
    if (!reader || !this.dac?.enforcing) return true;
    const walked = await access(fs, reader, path, X_OK, { links: this.links.get(pid) });
    return !walked.missing && walked.denied === undefined;
  }

  private async interpreterTarget(
    { interp, called: name }: InterpreterLine,
    { file, parentHops }: ExecFile,
    cwd: string,
    { scope, reads, may }: { scope: string; reads?: SudoReads | undefined; may?: Reach | undefined }
  ): Promise<{ found: Target | undefined; called: string }> {
    const own = interp.includes('/')
      ? await reads?.behindOpenLink(askedPath(cwd, interp))
      : undefined;
    const called = own ?? name;
    const found = await this.resolve(file, called, cwd, scope, reads, parentHops, own, may);
    return { found, called };
  }

  private async interpreted(
    file: string,
    argv: string[],
    cwd: string,
    who: {
      scope: string;
      reader?: Readonly<Cred> | undefined;
      may?: Reach | undefined;
      argv0?: string | undefined;
      reads?: SudoReads | undefined;
      pid?: number | undefined;
      rootWalk?: ExecRootWalk | undefined;
      relative?: (() => void) | undefined;
      folders?: Folders | undefined;
      env?: Readonly<Record<string, string>> | undefined;
      vars?: Record<string, string> | undefined;
      plainRuns?: true | undefined;
    },
    command: Command | undefined,
    depth = 0
  ): Promise<(Planned & { walkedVia: string[] }) | undefined> {
    const { scope, reader } = who;
    const script = command?.script ?? this.fs.resolvePath(cwd, file);
    const byPath = command && file.includes('/') && !COMMAND.test(file);
    const named = byPath ? { [script]: this.fs.resolvePath(cwd, file) } : {};
    const head = await this.head(script, who.reads, who.may);
    if (!head) return undefined;
    const words = await this.interpreterWords(head, script, { ...who, argv: [...argv, file] });
    if (!words) return undefined;
    if (depth > MAX_INTERPRETERS) throw fsError('ELOOP', file);
    const line = await this.interpreterLine(words.words, cwd, who);
    if (!line) return undefined;
    const { interp, args, env: plainRuns, vars, elsewhere } = line;
    const passed = [...args, command ? script : file, ...words.kept, ...argv.slice(1)];
    who.reads?.operandsFromEnd.set(passed.length - args.length, script);
    who.reads?.interpreters.push([script, ...words.words, String(words.kept.length), ...elsewhere]);
    const entry = await this.interpreterFile(
      interp,
      cwd,
      reader,
      who.pid,
      who.rootWalk,
      who.relative,
      who.folders
    );
    if (!entry) return undefined;
    const { file: walked, parentHops } = entry;
    const { found, called } = await this.interpreterTarget(line, entry, cwd, who);
    if (!found) {
      const next = await this.scriptCommand(walked, cwd, scope, who.reads, parentHops);
      if (!next && !walked.includes('/')) return undefined;
      const inner = await this.interpreted(
        walked,
        [called, ...passed],
        cwd,
        { ...who, argv0: undefined, vars, plainRuns },
        next,
        depth + 1
      );
      const via = [interp, ...(inner?.via ?? [])];
      const sources = [script, ...(inner?.sources ?? [])];
      const bins = [...(command?.bin ? [script] : []), ...(inner?.bins ?? [])];
      const chain = [...words.binfmts, ...(inner?.binfmts ?? [])];
      return (
        inner && {
          ...inner,
          target: withScriptEnv(inner.target, command),
          via,
          walkedVia: [walked, ...inner.walkedVia],
          sources,
          ...(bins.length > 0 ? { bins } : {}),
          binfmts: chain,
          asked: { ...inner.asked, ...named },
        }
      );
    }
    const target = withScriptEnv(found, command);
    return {
      target,
      args: [...(target.prefix ?? []), ...passed],
      via: [interp],
      walkedVia: [walked],
      sources: [script],
      ...(command?.bin ? { bins: [script] } : {}),
      ...(words.binfmts.length > 0 ? { binfmts: words.binfmts } : {}),
      vars,
      asked: named,
    };
  }

  private async plan(
    file: string,
    argv: string[],
    cwd: string,
    scope: string,
    {
      argv0,
      catalogOnly,
      relative,
      reader,
      may,
      reads,
      pid,
      parentHops,
      rootWalk,
      folders,
      env = reads?.env,
    }: {
      env?: Readonly<Record<string, string>> | undefined;
      folders?: Folders | undefined;
      rootWalk?: ExecRootWalk | undefined;
      parentHops?: number;
      argv0?: unknown;
      pid?: number | undefined;
      catalogOnly?: boolean;
      relative?: (() => void) | undefined;
      reader?: Readonly<Cred>;
      may?: Reach | undefined;
      reads?: SudoReads | undefined;
    }
  ): Promise<Plan> {
    if (
      this.leaseImage &&
      file !== 'playwright-cli' &&
      file !== '/usr/bin/playwright-cli' &&
      file !== CLI_FILE
    )
      throw fsError('EACCES', 'only the installed lease CLI can execute');
    const called = argv[0] ?? file;
    const found = await this.resolve(file, called, cwd, scope, reads, parentHops, undefined, may);
    const named = typeof argv0 === 'string' && found && !found.fixed;
    const direct = named ? { ...found, argv0 } : found;
    if (this.leaseImage && (!direct || direct.wasm !== CLI_FILE || direct.shim || direct.copy))
      throw fsError('EACCES', 'lease CLI path mismatch');
    if (direct) {
      const shim = direct.shim
        ? { sources: [direct.shim], asked: direct.asked ? { [direct.shim]: direct.asked } : {} }
        : {};
      const args = [...(direct.prefix ?? []), ...argv.slice(1)];
      const planned = { target: direct, args, ...shim };
      await this.stampDirect(reads, planned, cwd);
      return { planned };
    }
    const command = await this.scriptCommand(file, cwd, scope, reads, parentHops);
    if (catalogOnly && !command) return {};
    const examined = command || file === '' ? {} : { examined: this.fs.resolvePath(cwd, file) };
    const given = typeof argv0 === 'string' ? { argv0 } : {};
    if (!command && !file.startsWith('/')) relative?.();
    const who = {
      scope,
      reader,
      may,
      reads,
      pid,
      rootWalk,
      relative,
      folders,
      env,
      plainRuns: asSudo(reads),
      ...given,
    };
    const script = await this.interpreted(file, argv, cwd, who, command);
    if (reads && script) await this.stampChain(reads, script, cwd);
    return { planned: script && { ...script, script: true }, ...examined };
  }

  private async stampDirect(
    reads: SudoReads | undefined,
    plan: Planned,
    cwd: string
  ): Promise<void> {
    if (reads && plan.target.command) await this.stampChain(reads, plan, cwd);
  }

  private async stampChain(reads: SudoReads, plan: Planned, cwd: string): Promise<void> {
    let target: unknown = plan.target;
    const env = plan.vars ? { ...reads.env, ...plan.vars } : reads.env;
    if (plan.target.env) {
      const fs = this.sudoFs(reads);
      const defaults = await planDefaults(
        plan.target.env,
        { ...env, HOSTNAME: this.hostname, cwd },
        env,
        (path) => fs.exists(path),
        plan.target.unset
      );
      reads.include(undefined, defaults.paths);
      reads.uncertainEnv ||= defaults.uncertain;
      plan.defaults = defaults.env;
      target = { ...plan.target, env: defaults.proof };
    }
    reads.chainSha256 = await sha256(
      new TextEncoder().encode(JSON.stringify([reads.interpreters, plan.binfmts, target]))
    );
  }

  private async mayExec(
    cred: Readonly<Cred>,
    req: {
      file: string;
      cwd: string;
      pid: number;
      tag?: string | undefined;
      folders?: Folders | undefined;
    },
    { planned, examined }: Plan,
    gen: number,
    reads?: SudoReads
  ): Promise<Rights | undefined> {
    const { dac } = this;
    if (!dac) return undefined;
    const files = reads ? this.sudoFs(reads) : this.fs;
    const g = {
      fs: shownFs(files, req.folders),
      cred,
      pid: req.pid,
      dac,
      tag: req.tag,
      links: this.links.get(req.pid),
    };
    const byPath = (file: string) => file.includes('/') && !COMMAND.test(file);
    const path = byPath(req.file) ? this.fs.resolvePath(req.cwd, req.file) : examined;
    const paths: string[] = [];
    const walked = new Set<string>();
    const may = async (at: string, want: number) => {
      const { path: real, links = [] } = await need(g, 'exec', at, want);
      walked.add(at);
      paths.push(real, ...links);
    };
    if (path !== undefined) await may(path, planned?.script ? R_OK | X_OK : X_OK);
    const via = planned?.walkedVia ?? [];
    for (const [i, file] of via.entries()) {
      if (!byPath(file)) continue;
      const want = i < via.length - 1 ? R_OK | X_OK : X_OK;
      await may(this.fs.resolvePath(req.cwd, file), want);
    }
    for (const bin of planned?.bins ?? []) await may(bin, R_OK | X_OK);
    if (planned?.target.copy) await may(planned.target.copy, R_OK | X_OK);
    const file = planned?.target.file;
    if (dac.enforcing && !reads && file !== undefined && !walked.has(file) && !paths.includes(file))
      return { gen: Number.NEGATIVE_INFINITY, paths: [file] };
    return dac.enforcing && !reads ? { gen, paths } : undefined;
  }

  private async checkedPlan(
    req: ChildSpawnRequest,
    ctx: PlanContext,
    fds: FdTable
  ): Promise<Planned> {
    try {
      return await this.planOrSearch(req, ctx);
    } catch (err) {
      await fds.closeAll();
      throw err;
    }
  }

  private async planOrSearch(req: ChildSpawnRequest, ctx: PlanContext): Promise<Planned> {
    const reads = await this.spawnReads(ctx, req.env);
    const { execBinding } = ctx;
    if (execBinding) {
      const dir = execBinding.check();
      if (!req.file.startsWith('/')) req = { ...req, file: joinName(dir.path, req.file) };
    }
    const planned = await planOrSearch(req, {
      listed: (file) => this.commandAt(file, ctx.scope, reads),
      plan: (candidate, catalogOnly) => this.planOne(candidate, ctx, catalogOnly, reads),
      searchable: (dir) => {
        if (!dir.startsWith('/')) ctx.cwdBinding?.check();
        return this.execDirectory(
          dir.startsWith('/') ? dir : `${req.cwd}/${dir}`,
          this.execGuard(ctx.cred, ctx.ppid, undefined, ctx.folders),
          ctx.ppid,
          undefined,
          new ExecRootWalk(ctx.initial)
        );
      },
    });
    return execBinding ? { ...planned, execBinding } : planned;
  }

  private async planOne(
    req: ChildSpawnRequest,
    { ppid, cred, scope, grant, cwdBinding, initial, folders }: PlanContext,
    catalogOnly = false,
    prepared?: SudoReads
  ): Promise<Planned> {
    const gen = this.pathMarks.generation();
    const rootWalk = new ExecRootWalk(initial);
    if (req.rootVersion !== undefined) {
      rootWalk.hold(req.rootVersion);
      rootWalk.check(this.mounts.rootVersion);
    }
    let bound = false;
    const relative = () => {
      cwdBinding?.check();
      bound = true;
    };
    if (req.file.includes('/') && !req.file.startsWith('/')) relative();
    const lost = (err: unknown): never => {
      if (LOST_ROUTE.has(codeOf(err))) throw new ChangedError();
      throw err;
    };
    const g = this.execGuard(cred, ppid, undefined, folders);
    const { file, parentHops } = await this.execFile(req.file, req.cwd, g, ppid, rootWalk).catch(
      grant?.files ? lost : undefined
    );
    const reads = prepared ?? (await this.spawnReads({ grant, cred, ppid, scope }, req.env));
    if (grant?.asked && reads) {
      const destination = await this.sudoer
        .executablePath(this.sudoFs(reads), cred, grant.asked)
        .catch(lost);
      if (destination !== file) throw new ChangedError();
    }
    const own = grant?.asked && (await reads?.behindOpenLink(grant.asked));
    const argv = own ? [file, ...req.argv.slice(1)] : req.argv;
    const plan = await this.plan(file, argv, req.cwd, scope, {
      argv0: req.argv0,
      rootWalk,
      parentHops,
      catalogOnly,
      relative,
      reader: cred,
      may: reachProgram(g),
      reads,
      pid: ppid,
      folders,
      env: req.env,
    });
    if (!(await this.planShown({ ...req, file }, plan, folders))) throw new SpawnError('ENOENT');
    const rights = await this.mayExec(cred, { ...req, file, pid: ppid, folders }, plan, gen, reads);
    if (plan.planned)
      return {
        ...plan.planned,
        rights,
        rootWalk,
        ...(reads && { reads }),
        ...(bound && cwdBinding ? { cwdBinding } : {}),
      };
    if (grant?.files) await this.checkFailedPlan(file, req, scope, grant);
    if (catalogOnly) throw new SpawnError('ENOENT');
    throw new SpawnError(await this.unrunnable(file, req.cwd, scope, cred, folders));
  }

  private async checkFailedPlan(
    file: string,
    req: ChildSpawnRequest,
    scope: string,
    grant: SpawnGrant
  ): Promise<void> {
    const reads = this.sudoer.reads();
    reads.env = req.env;
    const { planned } = await this.plan(file, req.argv, req.cwd, scope, { reads });
    if (!planned) throw new ChangedError();
    await this.unchanged({ ...planned, reads }, file, req.cwd, grant);
  }

  private async enterable(
    g: Guard | undefined,
    cwd: string,
    directory?: HeldDirectory
  ): Promise<void> {
    if (directory) return this.searchHeldDirectory(directory, g);
    if (!g) return;
    if (g.folders && !generated(cwd)) await this.seen(g.folders).place(cwd, true);
    const denied = new Error(`cannot change to ${cwd}: Permission denied`);
    await need(g, 'chdir', cwd, X_OK, { directory: true }).catch((err: unknown) => {
      throw (err as { code?: unknown }).code === 'EACCES'
        ? Object.assign(denied, { code: 'EACCES' })
        : err;
    });
  }

  private execGuard(
    cred: Readonly<Cred>,
    pid: number,
    tag?: string,
    folders?: Folders
  ): Guard | undefined {
    const { dac } = this;
    const fs = folders ? this.seen(folders).fs : this.programFs;
    return dac && { fs, cred, pid, dac, tag, links: this.links.get(pid), folders };
  }

  private readonly views = new WeakMap<Folders, Confined>();

  private seen(folders: Folders): Confined {
    let view = this.views.get(folders);
    if (!view) this.views.set(folders, (view = confined(folders, this.noLinksFs)));
    return view;
  }

  placed(folders: Folders, path: string, follow: boolean): Promise<string> {
    return this.seen(folders)
      .place(path, follow)
      .catch(() => path);
  }

  private async planShown(
    { file, cwd }: { file: string; cwd: string },
    { planned }: Plan,
    folders: Folders | undefined
  ): Promise<boolean> {
    if (!folders) return true;
    const files = planned ? await this.backingOf(planned, file, cwd) : [];
    if (file.includes('/')) files.unshift(askedPath(cwd, file));
    const placed = files.map((path) => this.seen(folders).place(path, true));
    return (await Promise.allSettled(placed)).every(({ status }) => status === 'fulfilled');
  }

  private async execFile(
    file: string,
    cwd: string,
    g?: Guard,
    pid?: number,
    rootWalk?: ExecRootWalk
  ): Promise<ExecFile> {
    if (!file.includes('/') || COMMAND.test(file)) return { file, parentHops: 0 };
    const path = file.startsWith('/') ? file : `${cwd}/${file}`;
    if (this.swaps.active) await this.swaps.waitFor(await physicalPathAsync(this.base, path));
    const slash = path.lastIndexOf('/');
    const walked = { hops: 0, proc: false };
    const dir = await this.execDirectory(path.slice(0, slash), g, pid, walked, rootWalk);
    if (!walked.proc && !file.split('/').includes('..')) return { file, parentHops: 0 };
    return { file: joinName(dir, path.slice(slash + 1)), parentHops: walked.hops };
  }

  private procViewer(
    pid: number | undefined,
    guard: Readonly<Cred> | undefined,
    initial: ProcessInfo | undefined
  ): Readonly<Cred> {
    if (initial?.cred) return initial.cred;
    if (pid === undefined) return guard ?? ROOT;
    const caller = this.creds.get(pid)?.cred();
    if (!caller || (guard && !sameCred(caller, guard)))
      throw fsError('EACCES', 'proc planner credentials');
    return caller;
  }

  private async execDirectory(
    dir: string,
    g: Guard | undefined,
    pid?: number,
    budget?: { hops: number; proc?: boolean },
    rootWalk?: ExecRootWalk
  ): Promise<string> {
    const shown = pid === undefined ? undefined : this.jobs.shown(pid);
    let sys: SysTree | undefined;
    let proc: ProcTree | undefined;
    let pinned = g?.cred;
    let binfmts: BinfmtLine[] = [];
    const fs = g?.folders ? g.fs : this.fs;
    await execDirLink(fs, '/', g);
    const visit = async (part: string) => {
      rootWalk?.check(this.mounts.rootVersion);
      if (inSys(part))
        return (sys ??= new SysTree(() => this.devices.list(), undefined, this.dmi)).directoryLink(
          part
        );
      if (/^\/dev\/(?:fd$|(?:pts|serial)(?:\/|$)|tty(?:USB|ACM)\d+$)/.test(part))
        return execDevDirectory(
          part,
          () => this.devices.list(),
          () => this.ptys.numbers()
        );
      if (!inProc(part)) return execDirLink(fs, part, g);
      if (budget) budget.proc = true;
      const planning = rootWalk?.initial?.();
      const self = planning?.pid ?? shown;
      const viewer = this.procViewer(pid, pinned, planning);
      pinned = viewer;
      if (self && part === `/proc/${self}/fd`) return undefined;
      if (part.startsWith('/proc/sys/fs/binfmt_misc/')) binfmts = await this.binfmtLines(viewer);
      proc ??= new ProcTree(
        {
          plannerCred: viewer,
          procList: () => {
            const processes = this.list(viewer, self);
            if (planning) processes.push(planning);
            return { boot: this.boot, processes };
          },
          mountList: this.mounts.list.bind(this.mounts),
          binfmtList: () => binfmts,
        },
        self ?? 0
      );
      const link = proc.directoryLink(part);
      if (link?.startsWith('/')) await this.holdProcDirectory(part, link, proc, rootWalk);
      return link;
    };
    const result = await walkDir(dir, visit, budget);
    rootWalk?.check(this.mounts.rootVersion);
    return result;
  }

  private async holdProcDirectory(
    part: string,
    link: string,
    proc: ProcTree,
    rootWalk?: ExecRootWalk
  ): Promise<void> {
    const id = proc.linkTo(part)?.id;
    const version = this.mounts.rootVersion;
    const st = await this.fs.stat(link);
    if (!id || id !== directoryIdentity(st) || version !== this.mounts.rootVersion)
      throw fsError('ENOENT', part);
    if (part.endsWith('/root')) rootWalk?.hold(version);
  }

  private async ticketFile(req: ChildSpawnRequest, fds: FdTable): Promise<string> {
    if (req.file.startsWith('/')) return physicalPathAsync(this.base, req.file);
    await fds.closeAll();
    throw new SpawnError('EACCES');
  }

  private takeTicket(req: ChildSpawnRequest): Booked | null | undefined {
    if (!(TICKET_ENV in req.env)) return undefined;
    return this.sealed.tickets.take(req.env[TICKET_ENV] ?? '') ?? null;
  }

  private async redeemed(
    req: ChildSpawnRequest,
    who: Redeemer,
    planned: Planned,
    fds: FdTable
  ): Promise<Redeemed> {
    if (who.booked === undefined) return { env: req.env };
    try {
      const redeemed = await this.redeem(req, who, planned);
      if (redeemed.scrub) scrubStdio(fds, redeemed.scrub);
      return redeemed;
    } catch {
      await fds.closeAll();
      throw new SpawnError('EACCES');
    }
  }

  private async redeem(
    req: ChildSpawnRequest,
    { ppid, cred, scope, tags, booked, resolved, reserve }: Redeemer,
    planned: Planned
  ): Promise<Redeemed & { pid: number; cwd: string }> {
    const { [TICKET_ENV]: ticket = '', ...env } = req.env;
    const caller = this.jobs.shown(ppid);
    const named = typeof req.argv0 === 'string' && !planned.script && !planned.target.fixed;
    const argv = named ? [req.argv0 as string, ...req.argv.slice(1)] : req.argv;
    const exact =
      booked?.pid === caller &&
      resolved === booked.path &&
      (await physicalPathAsync(this.base, req.cwd)) === booked.cwd &&
      (await argvDigest(argv)) === booked.argv;
    if (!exact) throw new SpawnError('EACCES');
    const { requested: path, requestedCwd: cwd } = booked;
    const pid = reserve();
    const ids = { pid: req.exec ? caller : pid, ppid: caller };
    const stamp = await this.sealed.stamp(ids, cred, tags);
    const interpreters = await this.interpreterChain(planned, booked.cwd, scope);
    const trust = async (plan: Planned) =>
      this.usersMode === 'enforce' &&
      (req.file === resolved || (await this.sudoer.trustedThrough(req.file))) &&
      (await this.trustedFiles(plan, resolved, booked.cwd));
    const trusted = await trust(planned);
    const swap = await this.sealed.consume({
      ticket,
      stamp,
      path,
      resolved,
      argv,
      cwd,
      interpreters,
      trusted,
    });
    if (!swap) throw new SpawnError('EACCES');
    const secrets: ScrubSecret[] = [];
    for (const [name, placeholder] of Object.entries(swap.placeholders)) {
      const value = swap.values[name];
      if (value === undefined || env[name] !== placeholder) continue;
      env[name] = value;
      secrets.push({ name, value, placeholder });
    }
    const scrub = scrubberOf(secrets);
    const recheck = async (next: Planned) => {
      const same =
        sameList(planFiles(next), planFiles(planned)) &&
        sameList(await this.interpreterChain(next, booked.cwd, scope), interpreters) &&
        (await trust(next)) === trusted;
      if (!same) throw new SpawnError('EACCES');
    };
    return { env, pid, trusted, cwd: booked.cwd, ...(scrub ? { scrub } : {}), recheck };
  }

  private async interpreterChain(planned: Planned, cwd: string, scope: string): Promise<string[]> {
    const out: string[] = [];
    for (const entry of planned.walkedVia ?? []) {
      if (entry.includes('/')) {
        out.push(await physicalPathAsync(this.base, this.fs.resolvePath(cwd, entry)));
        continue;
      }
      const script = (await this.scriptCommand(entry, cwd, scope))?.script;
      out.push(
        await physicalPathAsync(this.base, script ?? (await this.commandFile(entry, cwd, scope)))
      );
    }
    return out;
  }

  private async commandFile(name: string, cwd: string, scope: string): Promise<string> {
    const scoped = await this.resolve(name, name, cwd, scope);
    const system = scope === '' ? scoped : await this.resolve(name, name, cwd, '');
    if (!scoped || system?.glue === scoped.glue) return `/usr/bin/${name}`;
    return scoped.glue;
  }

  private async trustedFiles(planned: Planned, file: string, cwd: string): Promise<boolean> {
    const files = await this.backingOf(planned, file, cwd);
    files.push(...(planned.target.variants ?? []).map((variant) => variant.wasm));
    for (const at of files) {
      if (!(await this.sudoer.trustedThrough(at))) return false;
      const path = at.split('/').includes('..') ? await physicalPathAsync(this.base, at, true) : at;
      if (!(await this.base.stat(path).catch(() => undefined))?.isFile) return false;
    }
    return true;
  }

  private async unchanged(
    planned: Planned,
    file: string,
    cwd: string,
    grant: SpawnGrant | undefined
  ): Promise<{ pinned?: SudoFiles }> {
    const approved = grant?.files;
    if (!approved) return {};
    const files = await this.backingOf(planned, file, cwd);
    const now = await (planned.reads as SudoReads).bind(
      [file, grant.asked ?? file, ...files],
      approved.rootEnvUnhashed && grant.caller.euid === 0
    );
    refuseChanged(approved.hashes, now.hashes);
    refuseChanged(approved.routes, now.routes);
    if (now.chainSha256 !== approved.chainSha256) throw new ChangedError();
    return { pinned: approved };
  }

  private approvedChain(
    planned: Planned,
    file: string,
    cwd: string,
    grant: SpawnGrant | undefined
  ): ((next: Planned) => Promise<void>) | undefined {
    if (!grant) return undefined;
    return async (next) => {
      const chain = (p: Planned) => [...(p.via ?? []), ...(p.binfmts ?? [])];
      if (!sameList(chain(next), chain(planned))) throw new ChangedError();
      await this.unchanged(next, file, cwd, grant);
    };
  }

  private async spawnReads({ grant, cred, ppid }: PlanContext, env: Record<string, string>) {
    const reads = grant?.files
      ? await this.scriptReads(grant.files, cred, ppid)
      : this.descendantReads(ppid);
    if (reads) reads.env = env;
    return reads;
  }

  private descendantReads(ppid: number): SudoReads | undefined {
    const tree = this.sudoTrees.get(ppid);
    if (!tree) return undefined;
    const reads = this.sudoer.reads();
    reads.descendant = true;
    let cache = this.descendantCatalogs.get(tree);
    if (!cache) {
      cache = new CatalogCache();
      this.descendantCatalogs.set(tree, cache);
    }
    this.planCatalogs.set(reads, cache);
    return reads;
  }

  private async scriptReads(
    files: SudoFiles,
    cred: Readonly<Cred>,
    pid: number
  ): Promise<SudoReads> {
    await this.swaps.waitFor(...Object.keys(files.routes), ...Object.values(files.routes));
    await this.checkRoutes(files);
    const snapshots = new Map<string, Uint8Array>();
    const reads = this.sudoer.reads(snapshots);
    const guard = { fs: this.sudoFs(reads), dac: this.dac as Dac, cred, pid, links: cred.euid };
    for (const path of files.scripts ?? []) {
      const real = files.routes[path] as string;
      const walked = await need(guard, 'open', path, R_OK, { directory: false });
      if (walked.missing || walked.path !== real) throw new ChangedError();
      if (!snapshots.has(real))
        snapshots.set(real, new Uint8Array(await this.noLinksFs.readFileBuffer(real)));
    }
    return reads;
  }

  private scriptArgs(planned: Planned, files: SudoFiles, fds: FdTable): Planned {
    const reads = planned.reads as SudoReads;
    const args = [...planned.args];
    for (const [fromEnd, path] of reads.operandsFromEnd) {
      const real = files.routes[path];
      if (real === undefined) continue;
      const bytes = reads.snapshots.get(real);
      if (!bytes) throw new ChangedError();
      args[args.length - fromEnd] = scriptFd(fds, bytes);
    }
    return { ...planned, args };
  }

  private async checkRoutes(files: SudoFiles): Promise<void> {
    if (await this.sudoer.moved(files)) throw new ChangedError();
  }

  private async pinOf(path: string, caller: LoadCaller): Promise<Record<string, string>> {
    const { pinned } = caller;
    if (!pinned) return {};
    const real = await this.sudoer.real(path);
    const approved = pinned.routes[path];
    if (approved !== real && (approved !== undefined || !(await this.sudoer.trustedThrough(path))))
      throw new ChangedError();
    const hex = pinned.hashes[real];
    return hex === undefined ? {} : { [real]: hex };
  }

  private async pinnedBytes(pin: Record<string, string>, bytes: Uint8Array): Promise<Uint8Array> {
    const [real = ''] = Object.keys(pin);
    refuseChanged(pin, { [real]: await sha256(bytes) });
    return bytes;
  }

  private async grantedCwd(caller: Cred, cwd: string): Promise<boolean> {
    const real = await physicalPathAsync(this.base, cwd).catch(() => undefined);
    return real === cwd && (await this.sudoer.reachable(caller, cwd));
  }

  private async backing(
    asked: string,
    cwd: string,
    reads: SudoReads,
    pid?: number
  ): Promise<string[] | undefined> {
    const rootWalk = new ExecRootWalk();
    const { file, parentHops } = await this.execFile(asked, cwd, undefined, pid, rootWalk);
    const { planned } = await this.plan(file, [file], cwd, '', {
      reads,
      pid,
      parentHops,
      rootWalk,
      env: reads.env ?? { PATH: SECURE_PATH },
    });
    const files = planned && (await this.backingOf(planned, file, cwd));
    rootWalk.check(this.mounts.rootVersion);
    return files;
  }

  private async backingOf(planned: Planned, file: string, cwd: string): Promise<string[]> {
    const { abi, glue, wasm, imports, copy } = planned.target;
    const files = abi === 'js' && wasm === REFUSED_PATH ? [] : [glue, wasm];
    if (imports) files.push(imports);
    const sources = planned.sources ?? [];
    for (const [i, name] of [file, ...(planned.via ?? [])].entries()) {
      if (name.includes('/') && !COMMAND.test(name)) files.push(askedPath(cwd, name));
      const source = sources[i];
      if (source !== undefined) files.push(source);
    }
    files.push(...(copy ? [copy] : []), ...(planned.binfmts ?? []));
    const roots = await this.roots();
    for (const at of [...files]) {
      const root = packageRootOf(at, roots) ?? PACKAGE_ROOT.exec(at)?.[1];
      const manifest = `${root}/package.json`;
      if (root !== undefined && (await this.entryThere(manifest))) files.push(manifest);
    }
    return [...new Set(files)].filter((path) => path !== '' && !IN_TREE.has(path));
  }

  private entryThere(path: string): Promise<boolean> {
    return this.base.lstat(path).then(
      () => true,
      (err: unknown) => !['ENOENT', 'ENOTDIR'].includes(String(codeOf(err)))
    );
  }

  private unrunnable(
    file: string,
    cwd: string,
    scope: string,
    reader: Readonly<Cred>,
    folders: Folders | undefined,
    depth = 0
  ): Promise<string> {
    const path = this.fs.resolvePath(cwd, file);
    const fs = folders ? this.seen(folders).fs : this.base;
    return unrunnable({
      directory: () => this.directory(file, path),
      read: () => this.base.readFileBuffer(path),
      binfmt: (head) => this.binfmtOf(path, head, scope, reader),
      interpreter: async (interp) => {
        await fs.stat(interp.startsWith('/') ? interp : `${cwd}/${interp}`);
        if (COMMAND.test(interp) || depth >= MAX_INTERPRETERS) return undefined;
        const may = { reader, folders };
        if (this.dac?.enforcing && !(await this.mayRun(askedPath(cwd, interp), may)))
          return 'EACCES';
        return this.unrunnable(interp, cwd, scope, reader, folders, depth + 1);
      },
    });
  }

  private async directory(file: string, path: string): Promise<boolean> {
    if (!file.includes('/') || COMMAND.test(file)) return false;
    return (await this.base.stat(path).catch(() => undefined))?.isDirectory === true;
  }

  verifiedFs(fs: KernelFs): KernelFs {
    const read = (path: string) => this.verified(path, KERNEL_CALLER, fs);
    return Object.assign(Object.create(fs) as KernelFs, {
      readFileBuffer: read,
      readFile: (path: string) =>
        this.integrity ? this.text(path, KERNEL_CALLER) : fs.readFile(path),
    });
  }

  private async cacheKey(path: string, asked?: string, fs = this.base): Promise<string> {
    const verified = await this.integrity?.key(path, asked);
    if (verified !== undefined) return verified;
    const st = await fs.stat(path);
    return `${path}:${st.dev ?? 0}:${st.size}:${st.mtime.getTime()}`;
  }

  private verified(path: string, caller: IntegrityCaller, fs = this.base): Promise<Uint8Array> {
    const plain = () => fs.readFileBuffer(path);
    return this.integrity ? this.integrity.read(path, caller, plain) : plain();
  }

  private keyed(
    path: string,
    caller: LoadCaller,
    asked?: string,
    destination?: string
  ): Promise<{ bytes: Uint8Array; key?: string | undefined }> {
    const fs = caller.view ?? this.base;
    const plain = async () => fs.readFileBuffer(destination ?? path);
    return this.integrity
      ? this.integrity.readKeyed(path, caller, plain, asked, destination)
      : plain().then((bytes) => ({ bytes }));
  }

  private cached<T>(
    cache: Map<string, Promise<T>>,
    key: string,
    load: () => Promise<{ value: T; key?: string | undefined }>
  ): Promise<T> {
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    const revocations = this.revocations;
    const loading = load();
    const found = loading.then(({ value }) => value);
    cache.set(key, found);
    const drop = () => {
      if (cache.get(key) === found) cache.delete(key);
    };
    loading.then((done) => {
      if (done.key === key || (done.key === undefined && !key.includes('\0'))) return;
      drop();
      if (done.key !== undefined && revocations === this.revocations) cache.set(done.key, found);
    }, drop);
    return found;
  }

  private async module(
    path: string,
    caller: LoadCaller,
    asked?: string,
    loops = false
  ): Promise<Compiled> {
    const pin = await this.pinOf(path, caller);
    const [destination] = Object.keys(pin);
    const sum = destination === undefined ? undefined : pin[destination];
    const key =
      sum === undefined ? await this.cacheKey(path, asked, caller.view) : `${path}:sha256:${sum}`;
    const checked = this.leaseImage ? await this.leaseImage.bytes(path) : undefined;
    const version = `:v${this.pathMarks.version(destination ?? path)}`;
    const seen = key + version;
    const loaded = this.cached(loops ? this.looped : this.compiled, seen, async () => {
      const { bytes: read, key: readKey } = checked
        ? { bytes: checked, key }
        : await this.keyed(path, caller, asked, destination);
      const bytes = sum === undefined ? read : await this.pinnedBytes(pin, read);
      const memory = importedMemory(bytes);
      const pathImports: boolean[] = [];
      const foreign = foreignImports(bytes, pathImports);
      const libc = libcVersionOf(bytes);
      const named = customSectionsOf(bytes, 'name', 1).length > 0;
      const source = loops ? loopSource(this.sourceOf(path)) : this.sourceOf(path);
      const image = loops ? loopChecked(bytes) : bytes;
      const compiled = this.compile
        ? await this.compile(image, key, source)
        : await WebAssembly.compile(image as BufferSource);
      if (libc !== undefined) this.libcs.set(compiled, libc);
      return {
        value: { module: compiled, ...(memory ? { memory } : {}), foreign, pathImports, named },
        key: sum !== undefined ? seen : readKey && readKey + version,
      };
    });
    const value = await loaded;
    this.imagePaths.set(value.module, await this.imagePath(path));
    return value;
  }

  private remounted(target: string): void {
    this.rootFs.refresh?.([target]);
    if (target === '/') {
      this.rootIdentity = undefined;
      this.changes.flush();
    }
    this.textBusy?.removed(target);
    this.watchers.reshaped();
    this.cwds.remounted(target);
  }

  private busyImages(fs: KernelFs): TextBusy {
    const busy = new TextBusy(fs, (path) => this.mounts.linksAt(path));
    this.watchers.onReshape(() => busy.reshaped());
    return busy;
  }

  private async imagePath(path: string): Promise<ImagePath> {
    const real = (await this.base.realpath?.(path, true).catch(() => undefined)) ?? path;
    const linked = this.mounts.linksAt(real);
    const st = linked ? await this.base.stat(real).catch(() => undefined) : undefined;
    const id = st?.ino === undefined ? undefined : `${st.dev ?? 0}:${st.ino}`;
    return { path, real, id };
  }

  private async checkedSources(
    planned: Planned,
    caller: LoadCaller,
    integrity: Integrity
  ): Promise<void> {
    const { target } = planned;
    const files = [
      target.wasm,
      target.glue,
      target.imports,
      target.asked,
      ...(planned.sources ?? []),
    ];
    const manifests = new Set<string>();
    for (const file of files) {
      const root = file === undefined ? undefined : PACKAGE_ROOT.exec(file)?.[1];
      if (root !== undefined) manifests.add(`${root}/package.json`);
    }
    for (const source of planned.sources ?? []) {
      const asked = planned.asked?.[source];
      const real = caller.pinned?.routes[source];
      const snapshot = real === undefined ? undefined : planned.reads?.snapshots.get(real);
      if (snapshot && real !== undefined) {
        await integrity.checkSnapshot(source, real, snapshot, caller, asked);
      } else await this.text(source, caller, asked);
    }
    for (const manifest of manifests) {
      if (await this.base.exists(manifest)) await this.text(manifest, caller);
    }
  }

  private async text(path: string, caller: LoadCaller, asked?: string): Promise<string> {
    const pin = await this.pinOf(path, caller);
    const [destination] = Object.keys(pin);
    if (destination !== undefined) {
      const { bytes } = await this.keyed(path, caller, asked, destination);
      return new TextDecoder().decode(await this.pinnedBytes(pin, bytes));
    }
    if (!this.integrity) return (caller.view ?? this.base).readFile(path);
    const key = await this.cacheKey(path, asked, caller.view);
    return this.cached(this.texts, key, async () => {
      const { bytes, key: read } = await this.keyed(path, caller, asked);
      return { value: new TextDecoder().decode(bytes), key: read };
    });
  }

  private urlFor(source: string): ModuleUrl {
    const known = this.moduleUrls.get(source);
    if (known) {
      this.moduleUrls.delete(source);
      this.moduleUrls.set(source, known);
      known.users++;
      return known.made;
    }
    const held: HeldUrl = {
      made: (this.moduleUrl ?? dataModuleUrl)(source),
      users: 1,
      evicted: false,
    };
    this.moduleUrls.set(source, held);
    this.urlsInUse.set(held.made.url, held);
    for (const [old, entry] of this.moduleUrls) {
      if (this.moduleUrls.size <= MODULE_URLS) break;
      this.moduleUrls.delete(old);
      entry.evicted = true;
      this.releaseUrl(entry);
    }
    return held.made;
  }

  private heldUrl(program: Program): () => void {
    const held = program.abi === 'js' && program.url ? this.urlsInUse.get(program.url) : undefined;
    if (!held) return () => {};
    return () => {
      held.users--;
      this.releaseUrl(held);
    };
  }

  private releaseUrl(held: HeldUrl): void {
    if (!held.evicted || held.users > 0) return;
    if (this.urlsInUse.get(held.made.url) === held) this.urlsInUse.delete(held.made.url);
    held.made.revoke();
  }

  private async names(path: string): Promise<string | undefined> {
    const beside = `${path}.names`;
    if (await this.base.exists(beside)) return beside;
    const root = PACKAGE_ROOT.exec(path)?.[1];
    if (root === undefined) return undefined;
    const optional = `${root}-names${beside.slice(root.length)}`;
    return (await this.base.exists(optional)) ? optional : undefined;
  }

  private loaded(
    target: Target,
    env: Record<string, string>,
    caller: LoadCaller
  ): Promise<[Program, { exeId?: string }]> {
    const read = () => this.program(target, env, caller);
    const id = () => this.exeId(target);
    return id().then((before) =>
      read().then((first) =>
        id().then(
          (after): Promise<[Program, { exeId?: string }]> | [Program, { exeId?: string }] => {
            if (after.exeId === before.exeId) return [first, after];
            const gone: [Program, { exeId?: string }] = [
              first,
              { exeId: `gone:${crypto.randomUUID()}` },
            ];
            if (after.exeId === undefined) return gone;
            return this.reread(target, read).then(
              (again) =>
                id().then(
                  (last) =>
                    [again, last.exeId === after.exeId ? last : gone[1]] as [
                      Program,
                      { exeId?: string },
                    ]
                ),
              () => gone
            );
          }
        )
      )
    );
  }

  private reread(target: Target, read: () => Promise<Program>): Promise<Program> {
    this.forgetCompiled(target.wasm);
    return read();
  }

  private forgetCompiled(path: string): void {
    for (const cache of [this.compiled, this.looped]) {
      for (const key of cache.keys()) {
        if (key.startsWith(`${path}:`) || key.startsWith(`${path}\0`)) cache.delete(key);
      }
    }
  }

  private sourceOf(path: string): ProgramSource {
    return {
      path,
      read: () => this.base.readFileBuffer(path),
      stale: () => this.forgetCompiled(path),
      kept: () =>
        this.keptCopies(path).map((at) => ({ path: at, read: () => this.base.readFileBuffer(at) })),
    };
  }

  private keptCopies(path: string): string[] {
    const out = new Set<string>();
    for (const hold of this.imageHolds.get(path) ?? []) {
      const kept = hold.holds;
      for (const key of kept?.held() ?? []) out.add(kept?.keptAt(key)?.hidden ?? key);
    }
    out.delete(path);
    return [...out];
  }

  private imageHeld(pid: number, req: StartRequest): <T>(status: T) => T {
    const release = this.holdImage(req.program);
    if (req.exec && req.ppid !== undefined) this.imageReleases.get(req.ppid)?.();
    this.imageReleases.set(pid, release);
    return (status) => {
      release();
      if (this.imageReleases.get(pid) === release) this.imageReleases.delete(pid);
      return status;
    };
  }

  private holdImage(program: Program): () => void {
    const module = program.abi === 'js' ? undefined : program.module;
    const image = module ? this.imagePaths.get(module) : undefined;
    if (!module || !image || this.mounts.readOnlyAt(image.path)) return () => undefined;
    const { path } = image;
    const holds = this.imageHolds.get(path) ?? new Set<ImageHold>();
    this.imageHolds.set(path, holds);
    let hold = [...holds].find((known) => known.module === module);
    if (!hold) {
      const kept = this.compile ? new HeldPaths() : undefined;
      kept?.hold(path, true, true);
      hold = { module, holds: kept, busy: this.textBusy.hold(image.real, image.id), users: 0 };
      holds.add(hold);
      if (kept) this.held.add(kept);
    }
    const mine = hold;
    mine.users++;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      if (--mine.users > 0) return;
      holds.delete(mine);
      if (holds.size === 0 && this.imageHolds.get(path) === holds) this.imageHolds.delete(path);
      if (mine.holds) this.held.delete(mine.holds);
      mine.busy();
    };
  }

  private exeId(target: Target): Promise<{ exeId?: string }> {
    if (target.abi !== 'wasi' || (target.copy ?? target.glue) !== target.wasm) {
      return Promise.resolve({});
    }
    const assign = this.mounts.locate(target.wasm) === undefined ? this.rootFs.fileId : undefined;
    return this.base.stat(target.wasm).then(
      async (st) => {
        const fid =
          st.fid ?? (await assign?.call(this.rootFs, target.wasm)?.catch(() => undefined));
        if (fid === undefined) return exeIdOf(fileIdentity(st.ino, st.mtime.getTime()));
        return { exeId: `fid:${fid}:${st.mtime.getTime()}` };
      },
      () => ({})
    );
  }

  private async kernelProgram(target: Target, caller: LoadCaller): Promise<Program> {
    const asked = target.asked && modulePath(target.asked);
    const { module, memory } = await this.module(target.wasm, caller, asked);
    const base = { abi: 'emscripten', emscripten: 'kernel', glue: '', module } as const;
    return { ...base, ...(memory ? { memory } : {}), path: target.glue };
  }

  private checkLeaseProgram(target: Target): void {
    if (this.cdp.leaseOnly && (target.abi !== 'wasi' || target.imports !== undefined)) {
      throw fsError(
        'EACCES',
        'a lease-only kernel runs only WASI modules without JavaScript imports'
      );
    }
  }

  private async program(
    target: Target,
    env: Record<string, string>,
    caller: LoadCaller
  ): Promise<Program> {
    this.checkLeaseProgram(target);
    if (target.abi === 'js' && target.wasm === SUDO_PATH) {
      return { abi: 'js', glue: SUDO_SOURCE, path: SUDO_PATH };
    }
    if (target.abi === 'js' && target.wasm === VISUDO_PATH) {
      return { abi: 'js', glue: VISUDO_SOURCE, path: VISUDO_PATH };
    }
    if (target.abi === 'js' && target.wasm === CRONTAB_PATH) {
      return { abi: 'js', glue: CRONTAB_SOURCE, path: CRONTAB_PATH };
    }
    if (target.abi === 'js' && target.wasm === SEALED_BIN) {
      return { abi: 'js', glue: SEALED_SOURCE, path: SEALED_BIN };
    }
    if (target.abi === 'js' && target.wasm === REFUSED_PATH) {
      return { abi: 'js', glue: REFUSED_SOURCE, path: REFUSED_PATH };
    }
    const { asked } = target;
    if (target.abi === 'js') {
      const { url, source } = this.urlFor(await this.text(target.wasm, caller, asked));
      return { abi: 'js', glue: '', url, path: target.wasm, ...(source ? { source } : {}) };
    }
    if (target.abi !== 'wasi' && this.emscripten === 'kernel') {
      return this.kernelProgram(target, caller);
    }
    if (target.abi !== 'wasi') {
      const [glue, { module, pathImports }] = await Promise.all([
        this.text(target.glue, caller, asked),
        this.module(target.wasm, caller, asked && modulePath(asked)),
      ]);
      return { glue, module, path: target.glue, pathImports };
    }
    const loops = target.loopSignals === true || this.loopSignals === true;
    const { module, memory, foreign, named } = await this.module(target.wasm, caller, asked, loops);
    const names =
      env.SLICC_WASM_BACKTRACE === '1' && !named ? await this.names(target.wasm) : undefined;
    const imports = target.imports ? await this.text(target.imports, caller) : undefined;
    return {
      abi: 'wasi',
      glue: '',
      module,
      ...(memory ? { memory } : {}),
      foreign,
      path: target.wasm,
      ...(names ? { names } : {}),
      ...(imports !== undefined ? { imports } : {}),
      ...(target.preopenRoot ? { preopenRoot: true } : {}),
    };
  }

  private async imageDumpable(planned: Planned, cred: Cred): Promise<boolean> {
    if (cred.ruid !== cred.euid || cred.rgid !== cred.egid) return false;
    if (!this.dac) return true;
    const { target } = planned;
    const paths = [
      target.glue,
      target.wasm,
      target.copy,
      target.imports,
      target.shim,
      ...(planned.sources ?? []),
    ];
    for (const path of new Set(paths)) {
      if (!path || IN_TREE.has(path) || path === REFUSED_PATH) continue;
      const checked = await access(this.fs, cred, path, R_OK).catch(() => undefined);
      if (!checked?.perm || checked.denied !== undefined) return false;
    }
    return true;
  }

  private async searchHeldDirectory(dir: HeldDirectory, guard: Guard | undefined): Promise<void> {
    const st = await dir.stat();
    if (guard && !permits(guard.cred, permOf(st), X_OK)) deny(guard, 'fchdir', dir.meta.dir);
  }

  private async launch(
    asked: Planned,
    req: Omit<StartRequest, 'program' | 'argv0' | 'args'>,
    reserved?: { pid?: number }
  ): Promise<WasmProcessHandle> {
    const inherited = req.cwdFrom;
    const cwd =
      this.cwds.location(inherited)?.path ??
      req.directory?.meta.dir ??
      (await physicalPathAsync(this.base, req.cwd));
    if (req.exactCwd && cwd !== req.cwd) {
      await req.fds.closeAll();
      throw sudoFailure('EACCES', `sudo: ${req.cwd} changed since it was requested`);
    }
    const seen = { ...req.env, HOSTNAME: this.hostname, cwd };
    await this.pnpmReady();
    let loaded: LoadedProgram;
    try {
      asked.rootWalk?.check(this.mounts.rootVersion);
      loaded = await this.loadedUnder(asked, (planned) => this.loadPlanned(planned, req, seen));
    } catch (err) {
      await req.fds.closeAll();
      throw err;
    }
    const { planned, env, program, exeId } = loaded;
    const { target, args } = planned;
    const done = this.heldUrl(program);
    try {
      const cwdSlot = inherited ?? (await this.cwds.hold(cwd));
      const rootId =
        req.rootId ?? (req.ppid === undefined ? await this.heldRoot() : req.parent?.rootId);
      const handle = await this.admitted(
        program,
        req.fds,
        async (fds, quietOom) => {
          const dumpable = await this.imageDumpable(planned, req.cred);
          if (req.directory)
            await this.searchHeldDirectory(req.directory, this.execGuard(req.cred, req.ppid ?? 0));
          await planned.execBinding?.verify();
          if (planned.cwdBinding) {
            await planned.cwdBinding.verify();
            planned.cwdBinding.check();
          }
          planned.execBinding?.check();
          asked.rootWalk?.check(this.mounts.rootVersion);
          planned.rootWalk?.check(this.mounts.rootVersion);
          return this.start({
            ...req,
            pid: reserved?.pid ?? req.pid,
            fds,
            quietOom,
            cwd: req.directory?.meta.dir ?? this.cwds.pathOf(cwdSlot) ?? cwd,
            program,
            argv0: target.argv0,
            exe: target.copy ?? target.glue,
            ...exeId,
            dumpable,
            ...(target.command !== undefined && target.copy === undefined
              ? { command: target.command }
              : {}),
            args,
            env,
            cwdSlot,
            rootId,
          });
        },
        req.ppid,
        req.link
      ).finally(() => {
        if (inherited === undefined) this.cwds.release(cwdSlot);
      });
      void handle.exited.finally(done);
      return handle;
    } catch (err) {
      done();
      throw err;
    }
  }

  private async loadPlanned(
    asked: Planned,
    req: Omit<StartRequest, 'program' | 'argv0' | 'args'>,
    seen: Record<string, string>
  ): Promise<LoadedProgram> {
    const given = { ...req.env, ...asked.vars };
    const env: Record<string, string> = {
      ...(asked.defaults ??
        expandDefaults(asked.target.env, { ...seen, ...asked.vars }, given, asked.target.unset)),
      ...req.env,
    };
    for (const key of asked.target.unset ?? []) delete env[key];
    Object.assign(env, asked.vars);
    delete env[TICKET_ENV];
    const own = env.HOSTNAME;
    if (asked.target.abi === 'wasi') env.HOSTNAME = this.hostname;
    const planned = chosen(asked, env);
    const { folders } = req.parent?.withheld ?? req.withheld ?? {};
    if (req.pinned) await this.checkRoutes(req.pinned);
    const g = this.execGuard(req.cred, req.ppid ?? 0, req.tags?.[0], folders);
    const caller = {
      pid: req.ppid ?? 0,
      uid: req.cred.euid,
      tag: req.tags?.[0],
      pinned: req.pinned,
      view: this.loadsAs(reachProgram(g), folders),
    };
    if (planned.rights) await this.mayLoad(planned.target, planned.rights, req, folders);
    if (this.integrity) await this.checkedSources(planned, caller, this.integrity);
    const [program, exeId] = await this.loaded(planned.target, env, caller);
    const libc = program.abi === 'js' ? undefined : this.libcs.get(program.module);
    if (readsEtcHostname(program, libc)) setOrDrop(env, 'HOSTNAME', own);
    const secure =
      req.pinned !== undefined ||
      req.cred.ruid !== req.cred.euid ||
      req.cred.rgid !== req.cred.egid;
    const image =
      program.abi === 'wasi' && (secure || req.trusted)
        ? { ...program, checkedLibraries: secure ? ('secure' as const) : (true as const) }
        : program;
    const ready =
      req.pinned && planned.script ? this.scriptArgs(planned, req.pinned, req.fds) : planned;
    return { planned: ready, env, program: image, exeId };
  }

  private loadsAs(may: Reach | undefined, folders: Folders | undefined): KernelFs | undefined {
    const view = folders && this.seen(folders).fs;
    if (!may) return view;
    const fs = view ?? this.base;
    const bytes = (path: string) => fs.readFileBuffer(path, { [reach]: may });
    return Object.assign(Object.create(fs) as KernelFs, {
      readFileBuffer: bytes,
      readFile: async (path: string) => decodeText(await bytes(path)),
      stat: (path: string) => fs.stat(path, { [reach]: may }),
    });
  }

  private async mayLoad(
    target: Target,
    rights: Rights,
    req: Pick<StartRequest, 'cred' | 'ppid' | 'tags'>,
    folders: Folders | undefined
  ): Promise<void> {
    const g = this.execGuard(req.cred, req.ppid ?? 0, req.tags?.[0], folders);
    const system = [this.modulesDir, ...this.appended, this.pnpmHome].map(normalizePath);
    for (const path of new Set([target.glue, target.wasm, target.imports])) {
      if (!g || !path?.startsWith('/') || path === target.file || path === REFUSED_PATH) continue;
      if (IN_TREE.has(path) || isProtected(system, normalizePath(path))) continue;
      const { path: real, links = [] } = await need(g, 'exec', path, R_OK, { directory: false });
      rights.paths.push(real, ...links);
    }
  }

  private packageRootIs(path: string): boolean {
    const at = normalizePath(path);
    const within = `${at}/`;
    const roots = [this.modulesDir, ...this.appended];
    const root = PACKAGE_ROOT.exec(within)?.[1] ?? packageRootOf(within, roots);
    return root === at;
  }

  private packageRoots(planned: Planned): string[] {
    const packages = [this.modulesDir, ...this.appended];
    const roots = new Set<string>();
    for (const file of planFiles(planned)) {
      if (!file.startsWith('/')) continue;
      const at = normalizePath(file);
      const root = PACKAGE_ROOT.exec(at)?.[1] ?? packageRootOf(at, packages);
      if (root !== undefined && root !== at) roots.add(root);
    }
    return [...roots].sort();
  }

  private async loadedAs<T>(
    given: Planned,
    { replan, recheck }: Pick<Planned, 'replan' | 'recheck'>,
    load: (planned: Planned) => Promise<T>
  ): Promise<T> {
    let planned = given;
    for (let tries = 1; ; tries++) {
      const loaded = await load(planned).catch((err: unknown) => {
        if (!isOutdated(err)) throw err;
        return undefined;
      });
      const { gen, paths } = planned.rights ?? { gen: 0, paths: [] };
      const changed = (path: string) =>
        BIN_ENTRY.test(path) ? this.pathMarks.moved(path, gen) : this.pathMarks.replaced(path, gen);
      if (loaded !== undefined && !paths.some(changed)) return loaded;
      if (!replan || tries >= LOAD_TRIES) throw fsError('ENOENT', planned.target.argv0);
      for (const path of paths) await this.pathMarks.landed(path);
      const next = await replan();
      if (!next) throw fsError('ENOENT', planned.target.argv0);
      planned = next;
      await recheck?.(planned);
    }
  }

  private async loadedUnder<T>(
    asked: Planned,
    loads: (planned: Planned) => Promise<T>
  ): Promise<T> {
    const { replan, recheck } = asked;
    const load = (planned: Planned) => this.loadedAs(planned, asked, loads);
    let planned = asked;
    let roots = this.packageRoots(planned);
    let stale = false;
    for (;;) {
      const held = roots;
      const done = await this.packageLocks.loading(held, async (waited) => {
        if (!waited && !stale) return { value: await load(planned) };
        this.rootFs.refresh?.(held);
        this.resetCatalogs();
        if (replan) planned = (await replan()) ?? planned;
        await recheck?.(planned);
        const now = this.packageRoots(planned);
        if (now.every((root) => held.includes(root))) return { value: await load(planned) };
        roots = [...new Set([...held, ...now])].sort();
        stale = true;
        return undefined;
      });
      if (done) return done.value;
    }
  }

  groupSession(pgid: number): number | undefined {
    return this.jobs.sessionOf(pgid);
  }

  private floored(options: LauncherOptions): RealmTransport {
    const { sealedFetch } = options;
    this.fill =
      sealedFetch && this.usersMode === 'enforce'
        ? sealedFetcher(sealedFetch, this.fills.signal)
        : undefined;
    if (this.fill) this.net.stampProxy(REALM_PROXY_PORT);
    return placeholderFloor(replayingHops(options.transport ?? missingTransport()), {
      known: () => this.placeholders,
      ...(this.fill ? { fill: this.fill } : {}),
    });
  }

  private offlineNet(): NonNullable<Launcher['offline']> {
    const net = new LoopbackNet(true);
    net.tlsClient = this.net.tlsClient;
    const hosts = hostsReader(this.base);
    const { routes, hostname } = this;
    return { net, resolver: new Resolver({ routes, hostname, hosts }) };
  }

  private networkFor(
    pid: number,
    withheld: Withheld | undefined
  ): Pick<SpawnWasmOptions, 'net' | 'http' | 'resolver' | 'mount' | 'umount'> {
    if (!withheld?.network) {
      return {
        net: this.net,
        http: this.httpFor(pid),
        resolver: this.resolver,
        mount: (call, signal) => this.processMount(pid, call, signal),
        umount: (target, flags) => this.processUmount(pid, target, flags),
      };
    }
    const refuse = async () => {
      throw fsError('EPERM', 'this connection may not mount or unmount file systems');
    };
    this.offline ??= this.offlineNet();
    const live = () => this.liveStamp(pid);
    const http = new HttpHandles(refusedTransport('ENETUNREACH'), pid, undefined, undefined, live);
    return { ...this.offline, http, mount: refuse, umount: refuse };
  }

  mountsFor(cred: Readonly<Cred>, folders?: Folders, all = this.mounts.list()) {
    const mounts = all.filter(({ target }) => folders?.shows(target) ?? true);
    return shownSources(mounts, this.execGuard(cred, 0, undefined, folders));
  }

  private shownWithin(
    folders: Folders | undefined
  ): Pick<
    SpawnWasmOptions,
    'mount' | 'umount' | 'mounts' | 'statfs' | 'renames' | 'binfmts' | 'messages' | 'messagesShown'
  > {
    const { messages } = this;
    if (!folders) return { messages, messagesShown: true };
    const refuse = async () => {
      throw fsError('EPERM', 'this connection may not mount or unmount file systems');
    };
    return {
      messages,
      mount: refuse,
      umount: refuse,
      mounts: (viewer) => this.mountsFor(viewer, folders),
      statfs: async (path) => {
        if (!folders.shows(path)) throw fsError('ENOENT', path);
        return this.mounts.statfs(path);
      },
      renames: (since, held) => {
        const { now, renames } = this.renameLog.since(since, held);
        return { now, renames: renames.filter((pair) => pair.every((at) => folders.shows(at))) };
      },
      binfmts: (viewer) => this.binfmtLines(viewer, folders),
    };
  }

  private httpFor(pid: number): HttpHandles {
    const live = () => this.liveStamp(pid);
    const stamp = this.fill ? live : undefined;
    return new HttpHandles(this.transport, pid, this.loopbackFor(pid), stamp, live);
  }

  private loopbackFor(pid: number): KernelLoopback {
    return new KernelLoopback(
      this.net,
      () => {
        const cred = this.credOf(pid);
        return { pid, uid: cred.euid, gid: cred.egid };
      },
      () => this.liveStamp(pid)
    );
  }

  private sourceCheck(
    pid: number,
    writer: boolean,
    view: Confined | undefined
  ): { source?: SourceCheck } {
    const { integrity } = this;
    if (!integrity?.readsChecked || writer) return {};
    const caller = (): IntegrityCaller => ({
      pid,
      uid: this.credOf(pid).euid,
      tag: this.tagOf(pid),
    });
    const placed = async (path: string) => view?.content(path, true) ?? path;
    return {
      source: {
        read: async (path, plain) => integrity.readSource(await placed(path), caller(), plain),
        open: async (path, real) => integrity.openSource(await placed(path), caller(), real),
      },
    };
  }

  private sealedOptions(req: StartRequest) {
    const secure = req.program.abi === 'wasi' && req.program.checkedLibraries === 'secure';
    const trusted = req.trusted || secure;
    return {
      sealed: this.sealed,
      dlAllowed: trusted
        ? (asked: string, real: string, effective: number, rootOnly: boolean) =>
            this.sudoer.trustedThrough(
              asked,
              real,
              undefined,
              secure && !req.trusted && !rootOnly ? effective : 0
            )
        : undefined,
    };
  }

  private contextOf(pid: number, req: StartRequest): LaunchContext {
    const { parent, links, scrub, rootId } = req;
    const scrubs = scrub ? [...(parent?.scrubs ?? []), scrub] : parent?.scrubs;
    const kept = req.pinned && !req.fork ? undefined : parent?.sudoTree;
    const session = req.session ?? parent?.session;
    return Object.freeze({
      tags: req.tags,
      tagBase: req.tagBase,
      session: session && Object.freeze({ ...session }),
      withheld: parent?.withheld ?? req.withheld,
      scrubs: scrubs && Object.freeze(scrubs),
      sealedScrubs: parent?.sealedScrubs ?? this.sealed.sessions.treeOf(pid),
      links,
      sudoTree: links === undefined ? undefined : (kept ?? {}),
      rootId,
    });
  }

  private marks(pid: number, req: StartRequest, context: LaunchContext): void {
    if (req.tags?.length) this.tags.set(pid, req.tags);
    if (context.session) this.sessions.set(pid, context.session);
    if (context.withheld) this.withheldFrom.set(pid, context.withheld);
    if (req.tagBase !== undefined) this.tagBases.set(pid, req.tagBase);
    if (context.links !== undefined) this.links.set(pid, context.links);
    if (context.sudoTree) this.sudoTrees.set(pid, context.sudoTree);
    if (req.command !== undefined) this.programs.set(pid, req.command);
    this.cwdPaths.set(pid, req.cwd);
  }

  private async reserved(
    program: Program,
    fds: FdTable,
    ppid: number | undefined
  ): Promise<() => void> {
    if (!this.admit) return () => {};
    try {
      return await this.admit(program, ppid === undefined ? {} : { ppid });
    } catch (err) {
      this.memories.ended();
      await fds.closeAll();
      throw err;
    }
  }

  private async admitted(
    program: Program,
    fds: FdTable,
    start: (fds: FdTable, quietOom?: boolean) => WasmProcessHandle | Promise<WasmProcessHandle>,
    ppid?: number,
    link?: Start
  ): Promise<WasmProcessHandle> {
    const wasm = program.abi !== 'js';
    const big = reserves(program);
    for (let tries = 0; ; tries++) {
      await this.memories.admit(link?.orphaned).catch(async (err) => {
        await fds.closeAll();
        throw err;
      });
      if (link?.mayTry(tries > 0) === false) {
        this.memories.ended();
        await fds.closeAll();
        throw new SpawnError('EINTR');
      }
      const release = await this.reserved(program, fds, ppid);
      const counted = (handle: WasmProcessHandle) => {
        void handle.exited.finally(() => this.memories.ended());
        void Promise.resolve(handle.ready).then(() => this.memories.started());
        return handle;
      };
      if (!wasm || !(big || this.memories.near())) {
        try {
          return counted(await start(fds));
        } catch (err) {
          this.memories.ended();
          throw err;
        } finally {
          release();
        }
      }
      const forked = fds.fork();
      const since = this.bigMemories.ends;
      const handle = await Promise.resolve()
        .then(() => start(forked, true))
        .then(counted)
        .catch(async (err) => {
          this.memories.ended();
          await forked.closeAll();
          throw err;
        })
        .finally(release);
      if (big) this.bigMemories.starting(handle.pid);
      const fit = await (handle.ready ?? true);
      if (fit) {
        this.traceAdmitted(handle.pid, true);
        if (big) this.bigMemories.began(handle.pid, handle.exited);
        await fds.closeAll();
        return handle;
      }
      await handle.exited;
      this.traceAdmitted(handle.pid, false);
      this.bigMemories.left(handle.pid);
      if (ppid !== undefined) this.reaped(handle.pid, ppid);
      await (big
        ? this.roomFor(ppid, since, link?.orphaned)
        : this.memories.refused(link?.orphaned)
      ).catch(async (err) => {
        await fds.closeAll();
        throw err;
      });
    }
  }

  private refusedMemory({ regain, program, quietOom }: StartRequest, unused?: Uint8Array): boolean {
    if (unused) regain?.(unused);
    if (!reserves(program)) this.memories.learn();
    return quietOom === true;
  }

  private async roomFor(
    ppid: number | undefined,
    since: number,
    orphaned?: AbortSignal
  ): Promise<void> {
    if (await this.bigMemories.freed(this.jobs.above(ppid), since, orphaned)) return;
    if (orphaned?.aborted) throw new SpawnError('EINTR');
    this.messages.told(
      'no room for the memory of another program: too many programs with a large memory at once'
    );
    throw new SpawnError('EAGAIN');
  }

  private mayStart(req: StartRequest): void {
    if (req.link?.mayTry(false) === false) throw new SpawnError('EINTR');
    if (this.leaseImage && req.cred.euid === 0)
      throw fsError('EACCES', 'lease CLI may not run as root');
    if (this.disposing) throw fsError('EACCES', 'lease job ended');
    if (req.pgid !== undefined && this.jobs.sessionOf(req.pgid) === undefined)
      throw new SpawnError('ESRCH');
  }

  private releaseLocations(pid: number): void {
    this.cwds.release(this.cwdSlots.get(pid));
    this.cwdSlots.delete(pid);
    this.cwdPaths.delete(pid);
    this.processRoots.delete(pid);
  }

  private async start(given: StartRequest): Promise<WasmProcessHandle> {
    const req = { ...given, ...tagsAtStart(given) };
    const program: UserProgram = { uids: new Set() };
    const counted = this.nproc.program(req.exec ? req.ppid : undefined);
    try {
      const uids = programUids(req, req.cred);
      await this.rootOnly(uids);
      const waiting = this.userPrograms.enter(program, uids);
      if (waiting !== undefined) await waiting;
      for (;;) {
        const place = this.nproc.enter(counted, req.cred.euid);
        if (place === undefined) break;
        await place;
      }
      this.userPrograms.check(program);
      const handle = this.startImage(req, program, counted);
      this.nproc.began(counted, handle.pid, req.cred.euid);
      program.end = () => handle.signal(SIG.KILL);
      void handle.exited.finally(() => {
        this.userPrograms.keep(program);
        this.nproc.ended(counted, handle.pid);
      });
      return handle;
    } catch (err) {
      this.userPrograms.keep(program);
      this.nproc.failed(counted);
      await req.fds.closeAll();
      throw err;
    }
  }

  private startImage(
    req: StartRequest,
    user: UserProgram,
    counted: CountedProgram
  ): WasmProcessHandle {
    this.mayStart(req);
    this.sampling();
    const pid = req.pid ?? this.reservePid();
    const cwdSlot = this.cwds.share(req.cwdSlot);
    this.cwdSlots.set(pid, cwdSlot);
    const context = this.contextOf(pid, req);
    const { scrubs, withheld } = context;
    const stack = this.stackFor(req.tags, req.tagBase);
    const folders = withheld?.folders;
    const files = this.filesFor(stack, withheld);
    const terminal = req.fds.stdioTerminal();
    const decided = decisionOn(req);
    const count = (byParent: boolean) => {
      this.identities.asked++;
      if (!byParent) this.identities.timedOut++;
    };
    let asked: Promise<void> | undefined;
    const handle = spawnWasmProcess({
      pid,
      identity: async () => {
        await (asked ??= decided.then(count));
        return this.identityOf(pid);
      },
      onSyscall: (call) => {
        this.decide(pid);
        this.settling.syscall(pid, call.op);
      },
      settling: () => this.settling.isSettling(pid),
      ...this.storing,
      entering: (cred) =>
        this.userPrograms.enter(user, programUids(req, cred)) ??
        this.nproc.switching(counted, cred.euid),
      entered: (cred) => {
        this.userPrograms.keep(user, programUids(req, cred));
        this.nproc.entered(counted, cred.euid);
      },
      ...(req.ignored ? { ignored: req.ignored } : {}),
      ...(req.dispositions ? { dispositions: req.dispositions } : {}),
      ...(anyBlocked(req.blocked) ? { blocked: req.blocked } : {}),
      ...processAttributes(req),
      ...(this.owners && req.program.abi === 'wasi'
        ? { fresh: (path: string, umask: number) => this.freshModules.add(path, umask, pid) }
        : {}),
      ...(this.owners ? { owners: true } : {}),
      ...this.sourceCheck(pid, stack.writer, files.confined),
      ...linksOf(req),
      ...this.sealedOptions(req),
      ...(scrubs ? { outputFilter: (file: OpenFile) => scrubbedAll(file, scrubs) } : {}),
      clipboard: this.clipboard,
      embedder: { broker: this.embedder, session: () => this.sessionOf(pid) },
      devices: this.devices,
      ...(this.dac ? { dac: this.dac } : {}),
      program: req.program,
      changes: this.changes.sab,
      atRoot: (version, run) => this.mounts.atRoot(version, run),
      ...this.machine(),
      ...this.heldFor(pid, cwdSlot, files.confined),
      argv0: req.argv0,
      args: req.args,
      env: req.env,
      cwd: req.cwd,
      fds: req.fds,
      ...files,
      createWorker: this.createWorker,
      admission: this.memories,
      onError: req.report,
      onOom: (unused) => this.refusedMemory(req, unused),
      spawner: this.spawner(pid, req.report, context),
      forker: this.forker(pid, req, context),
      kill: (target, sig, info) => this.kill(target, sig, handle.cred(), pid, info),
      prlimitTarget: (target) => this.prlimitTarget(pid, target),
      writesBack: (target) => this.processes.get(target)?.writesBack() === true,
      reservePid: this.reservePid,
      processes: (viewer, child) => ({
        boot: this.boot,
        processes: this.listForProcess(viewer, pid, child).map((info) => shownTo(folders, info)),
        load: this.loadAverage(),
        cpu: this.cpuTotal(),
        wasm: this.memories.count(),
        peers: Number(this.locks.shared?.() === true),
        fsCalls: servedFsCalls(),
        createParentRefreshes: this.changes.createParentRefreshes,
        opfsCalls: this.rootFs.opfsCalls?.() ?? 0,
        opfsOps: this.rootFs.opfsOps?.() ?? 0,
        meta: this.rootFs.metaTransactions?.(),
        cwdChecks: this.cwds.checks,
        renameAcks: this.rootFs.renameWaits?.(),
        swaps: this.swaps.counts(),
        staleFds: staleFdCount(),
        fileIds: this.rootFs.fileIdWrites?.() ?? 0,
        holds: folders ? undefined : this.rootFs.holdCounts?.(),
      }),
      ...this.ownCalls(pid, withheld),
      openFiles: this.openFiles,
      nodes: stack.nodes,
      held: this.held,
      unlinkGate: stack.unlinked.gate,
      replacements: stack.unlinked,
      holdsMount: (path) => this.mounts.holds(path),
      statfs: (path) => this.mounts.statfs(path),
      renames: (since, held) => this.renameLog.since(since, held),
      fileId: (path) => (this.locks.shared?.() === true ? this.rootFileId(path) : undefined),
      mountedExtent: (path, ino) => this.mounts.mountedExtent(path, ino),
      announceHold: (path, fid, created) =>
        this.locks.shared?.() === true && this.mounts.locate(path) === undefined
          ? this.rootFs.announceHolds?.([[path, fid]], [], !created)
          : undefined,
      renameSeq: (from, to) => this.renameLog.seqOf(from, to),
      mounts: (viewer) => this.mountsFor(viewer),
      binfmts: (viewer) => this.binfmtLines(viewer),
      jobs: this.jobs,
      ptys: this.ptys,
      ...this.networkFor(pid, withheld),
      ...this.shownWithin(folders),
      locks: this.locks,
      fifos: this.fifos,
      sems: this.sems,
      watches: this.watchSource(pid, folders),
      onReap: (child) => this.reaped(child, pid),
      ...(req.fork ? { fork: req.fork } : {}),
      ...this.shownIds(req),
    });
    this.processes.set(pid, handle);
    req.link?.tried(handle);
    this.sealed.sessions.join(pid, context.sealedScrubs);
    this.creds.set(pid, { cred: handle.cred, dumpable: handle.dumpable });
    this.marks(pid, req, context);
    if (req.ppid !== undefined && this.controlsJobs(req.ppid)) this.settling.started(pid, req.ppid);
    this.jobs.add(pid, req.ppid, (sig, info) => handle.signal(sig, info), terminal);
    if (req.exec && req.ppid !== undefined) this.jobs.exec(req.ppid, pid, true);
    this.startGroup(pid, req);
    if (req.rootId) this.processRoots.set(pid, req.rootId);
    this.described.set(pid, describe(req, terminal?.name ?? null));
    this.traceStarted(pid, req);
    handle.onState((state) =>
      state === 'stopped' ? this.stopped.add(pid) : this.stopped.delete(pid)
    );
    void handle.exited.then(this.imageHeld(pid, req)).then((status) => {
      this.traceEnded(pid, handle, status);
      this.releaseLocations(pid);
      this.freshModules.forget(pid);
      const spent = handle.times?.();
      if (spent) this.spent.set(pid, spent);
      if (spent) addTimes(this.imageTimes, this.jobs.shown(pid), spent);
      this.stopped.delete(pid);
      this.processes.delete(pid);
      this.sealed.sessions.drop(pid);
      if (this.processes.size === 0) {
        clearInterval(this.sampler);
        this.sampler = undefined;
        this.idleSince = Date.now();
      }
      this.settling.settled(pid);
      if (req.ppid === undefined || this.orphans.delete(pid)) this.forget(pid);
      else this.zombies.add(pid);
    });
    return handle;
  }

  private machine(): { hostname: string; boot: number; dmi: Dmi } {
    return { hostname: this.hostname, boot: this.boot, dmi: this.dmi };
  }

  private shownIds(req: StartRequest): { ppid?: number; shownPid?: number } {
    if (req.ppid === undefined) return {};
    if (!req.exec) return { ppid: this.jobs.shown(req.ppid) };
    const ppid = this.jobs.shownParent(req.ppid);
    return { shownPid: this.jobs.shown(req.ppid), ...(ppid !== undefined ? { ppid } : {}) };
  }

  private forget(pid: number): void {
    const image = this.jobs.list().find((m) => m.pid === pid)?.execParent;
    const described = this.described.get(pid);
    if (image !== undefined && described && this.described.has(image)) {
      this.described.set(image, described);
      const identity = this.creds.get(pid);
      if (identity) this.creds.set(image, identity);
    }
    this.jobs.remove(pid);
    this.described.delete(pid);
    this.programs.delete(pid);
    const spent = this.spent.get(pid);
    if (spent) {
      this.reapedTimes.utime += spent.utime;
      this.reapedTimes.stime += spent.stime;
    }
    this.spent.delete(pid);
    this.imageTimes.delete(pid);
    this.childTimes.delete(pid);
    this.creds.delete(pid);
    this.tags.delete(pid);
    this.sessions.delete(pid);
    this.tagBases.delete(pid);
    this.withheldFrom.delete(pid);
    this.links.delete(pid);
    this.sudoTrees.delete(pid);
    this.granted.delete(pid);
  }

  private reaped(pid: number, parent: number): void {
    const own = this.imageTimes.get(pid);
    const theirs = this.childTimes.get(pid);
    const into = this.jobs.shown(parent);
    if (own) addTimes(this.childTimes, into, own);
    if (theirs) addTimes(this.childTimes, into, theirs);
    this.imageTimes.delete(pid);
    this.childTimes.delete(pid);
    if (this.zombies.delete(pid)) this.forget(pid);
    else this.orphans.add(pid);
  }

  private load: [number, number, number] = [0, 0, 0];
  private sampler: ReturnType<typeof setInterval> | undefined;
  private readonly reapedTimes: CpuTimes = { utime: 0, stime: 0 };

  private readonly idleAt = { wall: this.boot, busy: 0, idle: 0 };

  cpuTotal(now = Date.now()): CpuTimes & { idle: number } {
    const total = { ...this.reapedTimes };
    const add = (t: CpuTimes | undefined) => {
      total.utime += t?.utime ?? 0;
      total.stime += t?.stime ?? 0;
    };
    for (const handle of this.processes.values()) add(handle.times?.());
    for (const t of this.spent.values()) add(t);
    const busy = total.utime + total.stime;
    const at = this.idleAt;
    at.idle += Math.max(0, now - at.wall - (busy - at.busy));
    at.wall = Math.max(at.wall, now);
    at.busy = Math.max(at.busy, busy);
    return { ...total, idle: at.idle };
  }

  loadAverage(): readonly [number, number, number] {
    return this.load;
  }

  private sampledAt = Date.now();

  sampleLoad(now = Date.now()): void {
    let running = 0;
    for (const handle of this.processes.values()) running += handle.running?.() ?? 0;
    const elapsed = Math.max(LOAD_SAMPLE_MS, now - this.sampledAt);
    this.sampledAt = Math.max(this.sampledAt, now);
    this.load = this.load.map((avg, i) => {
      const window = LOAD_WINDOWS_MS[i as 0 | 1 | 2];
      const fresh = 1 - Math.exp(-LOAD_SAMPLE_MS / window);
      return avg * Math.exp(-elapsed / window) + running * fresh;
    }) as [number, number, number];
  }

  private idleSince: number | undefined;

  private sampling(): void {
    if (this.sampler) return;
    if (this.idleSince !== undefined) {
      const empty = Math.max(0, Date.now() - this.idleSince);
      this.load = this.load.map(
        (avg, i) => avg * Math.exp(-empty / LOAD_WINDOWS_MS[i as 0 | 1 | 2])
      ) as [number, number, number];
    }
    this.sampledAt = Date.now();
    this.sampler = setInterval(() => this.sampleLoad(), LOAD_SAMPLE_MS);
    (this.sampler as { unref?: () => void }).unref?.();
  }

  private readonly spent = new Map<number, CpuTimes>();
  private readonly imageTimes = new Map<number, CpuTimes>();
  private readonly childTimes = new Map<number, CpuTimes>();
  private readonly stopped = new Set<number>();

  readonly traces = new TraceHub();
  private readonly traceHeld = new Map<number, HeldTrace>();
  private readonly replacedImages = new Set<number>();

  private traceStarted(pid: number, req: StartRequest): void {
    const replaces = req.exec ? req.ppid : undefined;
    if (req.quietOom) this.traceHeld.set(pid, { replaces, events: [] });
    else if (replaces !== undefined) this.replacedImages.add(replaces);
    this.traceEmit(pid, () => {
      const { pid: shown, ppid } = this.identityOf(pid);
      const described = this.described.get(pid) as ReturnType<typeof describe>;
      const { argv, started, tty: _tty, exeId: _exeId, ...exe } = described;
      return {
        type: req.fork ? 'fork' : 'exec',
        pid: shown,
        ppid,
        pgid: this.jobs.pgidOf(pid) as number,
        argv: [...argv],
        ...exe,
        uid: this.credOf(pid).euid,
        at: started,
        ...(req.exec ? { replaced: true as const } : {}),
      };
    });
  }

  private traceEnded(pid: number, handle: WasmProcessHandle, status: number): void {
    if (this.replacedImages.delete(pid)) return;
    this.traceEmit(pid, () => ({
      type: 'exit',
      pid: this.jobs.idOf(pid),
      status,
      ...signalField(handle.termsig()),
      ...this.chainTimes(pid),
      at: Date.now(),
    }));
  }

  private traceEmit(pid: number, build: () => TraceDraft): void {
    if (this.traces.idle) return;
    const tags = this.tagsOf(pid);
    const cred = this.knownCred(pid);
    if (!cred || !this.traces.wants(tags, cred)) return;
    const held = this.traceHeld.get(pid);
    if (held) held.events.push({ tags, cred: copyCred(cred), draft: build() });
    else this.traces.publish(tags, cred, build());
  }

  private traceAdmitted(pid: number, fit: boolean): void {
    const held = this.traceHeld.get(pid);
    if (!held) return;
    this.traceHeld.delete(pid);
    if (!fit) return;
    if (held.replaces !== undefined) this.replacedImages.add(held.replaces);
    for (const { tags, cred, draft } of held.events) this.traces.publish(tags, cred, draft);
  }

  private chainCpu(pid: number): number {
    const { utime = 0, stime = 0 } = this.chainTimes(pid);
    return utime + stime;
  }

  private chainTimes(pid: number): { utime?: number; stime?: number } {
    let utime = 0;
    let stime = 0;
    let timed = false;
    for (let at: number | undefined = pid; at !== undefined; at = this.jobs.execParentOf(at)) {
      const t = this.timesAt(at);
      if (!t) continue;
      timed = true;
      utime += t.utime;
      stime += t.stime;
    }
    return timed ? { utime, stime } : {};
  }

  private stateOf(pid: number): ProcessInfo['state'] {
    if (!this.processes.has(pid)) return 'Z';
    return this.stopped.has(pid) ? 'T' : 'S';
  }

  private childrenOf(pid: number): { cutime?: number; cstime?: number } {
    const t = this.childTimes.get(pid);
    return t ? { cutime: t.utime, cstime: t.stime } : {};
  }

  private timesAt(pid: number): CpuTimes | undefined {
    return this.processes.get(pid)?.times?.() ?? this.spent.get(pid);
  }

  private timesOf(
    member: JobMember,
    members: Map<number, JobMember>
  ): { utime?: number; stime?: number } {
    let utime = 0;
    let stime = 0;
    let timed = false;
    for (let at: JobMember | undefined = member; at; at = members.get(at.execParent ?? -1)) {
      const t = this.timesAt(at.pid);
      if (!t) continue;
      timed = true;
      utime += t.utime;
      stime += t.stime;
    }
    return timed ? { utime, stime } : {};
  }

  list(viewer: Readonly<Cred> = ROOT, caller?: number): ProcessInfo[] {
    const members = new Map(this.jobs.list().map((member) => [member.pid, member]));
    const rootOf = (member: JobMember): JobMember => {
      let root = member;
      for (let up = members.get(root.execParent ?? -1); up; up = members.get(up.execParent ?? -1)) {
        root = up;
      }
      return root;
    };
    const self = caller === undefined ? undefined : this.jobs.shown(caller);
    const shown = (pid: number | undefined): number => {
      const member = pid === undefined ? undefined : members.get(pid);
      const root = member && rootOf(member).pid;
      return root !== undefined && this.running(root) ? root : INIT_PID;
    };
    const superseded = new Set([...members.values()].map((m) => m.execParent));
    const listed: ProcessInfo[] = [];
    for (const member of members.values()) {
      const described = this.described.get(member.pid);
      if ((member.execed && superseded.has(member.pid)) || !described) continue;
      const cred = this.knownCred(member.pid);
      if (!cred || !maySee(viewer, cred)) continue;
      const root = rootOf(member);
      const tags = this.tagsOf(member.pid) ?? this.tagsOf(root.pid);
      listed.push({
        pid: root.pid,
        tid: member.pid,
        ppid: shown(root.ppid),
        pgid: member.pgid,
        sid: member.sid,
        tpgid: this.jobs.foregroundOf(member.pid),
        ...this.procLinks(member.pid, described, viewer, cred, self === root.pid),
        started: (this.described.get(root.pid) ?? described).started,
        state: this.stateOf(member.pid),
        ...this.threadsOf(member.pid),
        memory: this.processes.get(member.pid)?.memory() ?? 0,
        ...this.timesOf(member, members),
        ...this.childrenOf(root.pid),
        umask: this.umaskOf(member.pid),
        cred,
        ...this.signalMasksOf(member.pid),
        ...tagFields(tags),
      });
    }
    return listed;
  }

  private threadsOf(pid: number): Pick<ProcessInfo, 'threads'> {
    const threads = this.stateOf(pid) === 'S' ? this.processes.get(pid)?.threads?.() : undefined;
    return threads ? { threads } : {};
  }

  private cronTables(): Crontabs {
    this.crontabs ??= new Crontabs({
      fs: this.fs,
      owners: this.owners,
      lookup: (user) => this.users.lookup(user),
      serial: (work) => this.users.serial(work),
    });
    return this.crontabs;
  }

  private crontab(
    pid: number,
    call: CrontabCall,
    withheld: Withheld | undefined
  ): Promise<CrontabResult> {
    if (withheld?.folders)
      return Promise.resolve({ error: 'crontab: not allowed: this connection has only folders' });
    return this.cronTables().request(this.credOf(pid), call, {
      tags: this.tagsOf(pid),
      base: this.tagBases.get(pid),
      withheld: withheld !== undefined,
    });
  }

  private sudo(
    pid: number,
    call: SudoCall,
    signal: AbortSignal,
    stdin: SudoStdin,
    report: ((line: string) => Promise<void>) | undefined,
    withheld: Withheld | undefined
  ): Promise<SudoResult> {
    const caller = {
      cred: this.credOf(pid),
      pid: this.jobs.shown(pid),
      tags: this.tagsOf(pid),
      tty: this.described.get(pid)?.tty,
      ...this.timestampOwner(pid),
      stdin,
      report,
      withheld: withheld?.sudo === true,
      offline: withheld?.network === true,
      folders: withheld?.folders,
    };
    return this.sudoer.request(caller, call, signal);
  }

  private timestampOwner(pid: number): Pick<SudoCaller, 'terminal' | 'parent'> {
    const sid = this.jobs.sidOf(pid);
    const tty = this.jobs.controllingTerminal(pid)?.name;
    const leader = sid === undefined ? undefined : this.startedOf(sid);
    const host = this.jobs.shownParent(pid) ?? this.jobs.shown(pid);
    const started = this.startedOf(host);
    return {
      ...(tty && sid !== undefined && leader !== undefined
        ? { terminal: { tty, sid, started: leader } }
        : {}),
      ...(started === undefined ? {} : { parent: { pid: host, started } }),
    };
  }

  private startedOf(shown: number): number | undefined {
    return this.running(shown) ? this.described.get(shown)?.started : undefined;
  }

  private filesFor(
    stack: WriterStack,
    withheld: Withheld | undefined
  ): Pick<SpawnWasmOptions, 'fs' | 'noLinks' | 'readonlyAt' | 'confined' | 'acts' | 'claims'> {
    const view =
      withheld?.folders && confined(withheld.folders, this.swaps.atLaunch(stack.noLinks));
    const fs = view?.fs ?? this.swaps.atLaunch(stack.fs);
    const noLinks = view?.fs ?? this.swaps.atLaunch(stack.noLinks);
    const prefixes = stack.writer ? [] : this.prefixes;
    const shared = {
      acts: stack.acts,
      claims: this.pathMarks,
      ...(view && { confined: view }),
    };
    if (withheld && !this.dac) {
      return {
        fs: CRON_FENCE.view(fs),
        noLinks: CRON_FENCE.view(noLinks),
        ...shared,
        readonlyAt: (path) => isProtected(CRON_PATHS, path) || isProtected(prefixes, path),
      };
    }
    if (prefixes.length === 0) return { fs, noLinks, ...shared };
    return {
      fs,
      noLinks,
      ...shared,
      readonlyAt: (path) => isProtected(prefixes, path),
    };
  }

  private ownCalls(
    pid: number,
    withheld: Withheld | undefined
  ): Pick<SpawnWasmOptions, 'sudo' | 'visudo' | 'crontab' | 'unsettled'> {
    return {
      unsettled: this.mounts.unsettled,
      sudo: (call, signal, stdin, report) => this.sudo(pid, call, signal, stdin, report, withheld),
      visudo: (call) => this.visudo(pid, call, withheld?.folders),
      crontab: (call) => this.crontab(pid, call, withheld),
    };
  }

  private async visudo(
    pid: number,
    call: VisudoCall,
    folders: Folders | undefined
  ): Promise<VisudoResult> {
    if (folders && !folders.has(SUDOERS) && call.files === undefined)
      return { lines: [[2, `visudo: ${SUDOERS}: No such file or directory`]], ok: false };
    return this.sudoer.check(this.credOf(pid), call, folders && this.seen(folders).fs);
  }

  private async generatedStands(path: string, initial?: InitialProcess): Promise<boolean> {
    const walk = new ExecRootWalk(initial);
    const at = this.execDirectory(path, undefined, undefined, undefined, walk);
    return (await at.catch(() => undefined)) === path;
  }

  private async holdSpawnCwd(
    req: ChildSpawnRequest,
    cwd: { slot: number | undefined },
    guard: Guard | undefined,
    ppid: number,
    initial: InitialProcess | undefined
  ): Promise<void> {
    if (!req.chdir || req.directory || cwd.slot !== undefined) return;
    let at = await physicalPathAsync(this.base, req.cwd);
    if (generated(at)) {
      const walk = new ExecRootWalk(initial);
      at = await this.execDirectory(req.cwd, guard, ppid, undefined, walk).catch(() => at);
    }
    cwd.slot = await this.cwds.hold(at);
  }

  private spawner(
    ppid: number,
    report: (message: string) => void,
    own: LaunchContext
  ): ChildSpawner {
    const spawn = async (
      cwd: { slot: number | undefined; exec?: number },
      cred: Readonly<Cred>,
      ...[req, fds, grant, prepared]: Parameters<ChildSpawner>
    ) => {
      const folders = own.withheld?.folders;
      const limits = this.limitsOf(ppid);
      const umask = this.umaskOf(ppid);
      const booked = this.takeTicket(req);
      const { reserve, reserved, initial } = this.planningChild(ppid, req, cred, cwd, grant);
      const stands = (path: string) => this.generatedStands(path, initial);
      const inherited = this.cwds.bindingFor(cwd.slot, stands);
      req = { ...req, cwd: req.directory?.meta.dir ?? inherited?.path ?? req.cwd };
      if (grant && !(await this.grantedCwd(grant.caller, req.cwd))) {
        await fds.closeAll();
        throw new SpawnError('EACCES');
      }
      const group = await this.spawnGroup(ppid, req, fds, prepared);
      const g = this.execGuard(cred, ppid, undefined, folders);
      if (req.chdir && !grant) {
        await this.enterable(g, req.cwd, req.directory).catch(async (err: unknown) => {
          await fds.closeAll();
          throw err;
        });
      }
      if (req.directory) await this.cwds.noticeGenerated(cwd.slot);
      await this.holdSpawnCwd(req, cwd, g, ppid, initial);
      const cwdBinding = inherited ?? this.cwds.bindingFor(cwd.slot, stands);
      const cwdFrom = cwd.slot;
      const scope = grant ? '' : await this.scopeOf(cred.euid);
      const file = booked === undefined ? req.file : await this.ticketFile(req, fds);
      const execBinding = this.cwds.bindingFor(cwd.exec, stands);
      const ctx = { ppid, cred, scope, grant, cwdBinding, initial, execBinding, folders };
      const planned = await this.checkedPlan({ ...req, file }, ctx, fds);
      const pin = await this.unchanged(planned, file, req.cwd, grant);
      const { recheck, ...redeemed } = await this.redeemed(
        req,
        { ppid, cred, scope, tags: own.tags, booked, resolved: file, reserve },
        planned,
        fds
      );
      const exec = req.exec ? { exec: true, cpuSpent: this.chainCpu(ppid) } : {};
      const deciding = req.exec ? undefined : this.undecided(ppid);
      const replan = () => this.planOrSearch({ ...req, file }, ctx);
      const approved = this.approvedChain(planned, file, req.cwd, grant);
      const again = { ...planned, replan, recheck: both(recheck, approved) };
      const handle = await this.launch(
        again,
        {
          cwdFrom,
          ...pin,
          ...(deciding ? { decided: deciding.promise } : {}),
          cwd: req.cwd,
          directory: req.directory,
          link: req.start,
          ...redeemed,
          fds,
          report,
          ppid,
          ...this.spawnSignals(ppid, req),
          umask,
          limits,
          cred,
          tags: own.tags,
          tagBase: own.tagBase,
          parent: own,
          links: grant ? grant.cred.euid : own.links,
          ...group,
          terminalClaim: req.terminalClaim,
          ...exec,
        },
        reserved
      );
      deciding?.attach();
      if (grant) this.granted.set(handle.pid, ppid);
      return childHandle(handle);
    };
    return async (...args) => {
      const [{ directory, chdir, execDirectory }, fds, grant, prepared] = args;
      const cred = grant?.cred ?? prepared ?? this.knownCred(ppid);
      if (!cred) {
        await fds.closeAll();
        throw new SpawnError('ESRCH');
      }
      const slot = inheritedCwd(chdir, this.cwdSlots.get(ppid));
      const cwd: { slot: number | undefined; exec?: number } = { slot: undefined };
      try {
        if (execDirectory) cwd.exec = this.cwds.holdDirectory(execDirectory);
        cwd.slot = directory
          ? this.cwds.holdDirectory(directory)
          : slot === undefined
            ? undefined
            : this.cwds.share(slot);
      } catch (err) {
        this.cwds.release(cwd.exec);
        await fds.closeAll();
        return spawnFailure(err);
      }
      return spawn(cwd, copyCred(cred), ...args)
        .catch(spawnFailure)
        .finally(() => {
          this.cwds.release(cwd.slot);
          this.cwds.release(cwd.exec);
        });
    };
  }

  private startGroup(pid: number, req: StartRequest): void {
    if (req.pgid !== undefined) this.jobs.join(pid, req.pgid);
    if (req.group === 'lead') this.jobs.lead(pid);
    if (req.group === 'session') {
      this.jobs.setsid(pid);
      req.terminalClaim?.attach(pid);
    }
  }

  private async spawnGroup(ppid: number, req: ChildSpawnRequest, fds: FdTable, prepared?: Cred) {
    const group = childGroup(this.jobs, ppid, req);
    if (typeof group !== 'string') return group;
    await fds.closeAll();
    throw new SpawnError(prepared && group === 'ESRCH' ? 'EPERM' : group);
  }

  private spawnSignals(
    ppid: number,
    req: ChildSpawnRequest
  ): { ignored: number; blocked: BlockedMask } {
    const allowed = ~(sigbit(SIG.KILL) | sigbit(SIG.STOP));
    const { dispositions: d } = req;
    const inherited = this.ignoredBy(ppid);
    return {
      ignored: d ? ((inherited & ~d.defaults) | d.ignored) & allowed : inherited,
      blocked: req.blocked ? [req.blocked[0] & allowed, req.blocked[1]] : this.blockedBy(ppid),
    };
  }

  private undecided(ppid: number) {
    const decided = Promise.withResolvers<boolean>();
    return {
      promise: decided.promise,
      attach: () => {
        const timer = setTimeout(() => decided.resolve(false), DECIDE_MS);
        void decided.promise.then(() => clearTimeout(timer));
        const waiting = this.deciding.get(ppid) ?? new Set();
        waiting.add(decided.resolve);
        this.deciding.set(ppid, waiting);
      },
    };
  }

  connectorStamp(pid: number): Promise<SealedCaller> {
    return this.sealed.stamp(this.identityOf(pid), this.credOf(pid), this.tagsOf(pid));
  }

  async liveStamp(pid: number): Promise<SealedCaller | undefined> {
    if (!this.creds.has(pid) || this.zombies.has(pid)) return undefined;
    return this.connectorStamp(pid);
  }

  setPlaceholders(list: readonly string[]): void {
    if (!Array.isArray(list) || !list.every((p) => typeof p === 'string' && p !== '')) {
      throw fsError('EINVAL', 'setPlaceholders takes a list of non-empty strings');
    }
    this.placeholders = [...list];
  }

  endFills(): void {
    this.fills.abort('terminated');
  }

  private identityOf(pid: number): { pid: number; ppid: number } {
    const parent = this.jobs.shownParent(pid);
    const alive = parent !== undefined && this.running(parent);
    return { pid: this.jobs.shown(pid), ppid: alive ? parent : INIT_PID };
  }

  private running(shown: number): boolean {
    return this.jobs
      .list()
      .some((member) => !this.zombies.has(member.pid) && this.jobs.shown(member.pid) === shown);
  }

  private decide(ppid: number): void {
    const waiting = this.deciding.get(ppid);
    if (!waiting) return;
    this.deciding.delete(ppid);
    setTimeout(() => {
      for (const resolve of waiting) resolve(true);
    }, 0);
  }

  private procRoot(pid: number, allowed: boolean): Pick<ProcessInfo, 'root'> {
    const id = this.processRoots.get(pid);
    if (!id) return {};
    return {
      root: allowed ? { id, version: this.mounts.rootVersion } : { denied: true },
    };
  }

  private procLinks(
    pid: number,
    described: ReturnType<typeof describe>,
    viewer: Readonly<Cred>,
    cred: Readonly<Cred>,
    own: boolean
  ) {
    const dumpable = this.creds.get(pid)?.dumpable() ?? false;
    const allowed = own || traceCredentials(viewer, cred, dumpable);
    const { exe, exeId, ...rest } = described;
    const image = !allowed && exe !== undefined ? { ...rest, exeDenied: true as const } : described;
    return {
      ...image,
      ...(!dumpable && { dumpable: false as const }),
      ...this.procCwd(pid, allowed),
      ...this.procRoot(pid, allowed),
    };
  }

  private listForProcess(cred: Cred, pid: number, child?: PlanningChild): ProcessInfo[] {
    if (!child) return this.list(cred, pid);
    const inherited = child.moved ? undefined : this.cwdSlots.get(pid);
    return [
      ...this.list(cred, child.pid),
      {
        ...this.childInfo(child.pid, pid, cred, inherited, child.directory),
        ...this.childJob(child, pid),
        ...(!child.dumpable && { dumpable: false as const }),
      },
    ];
  }

  private childJob(
    { pid, attrs }: PlanningChild,
    ppid: number
  ): Partial<Pick<ProcessInfo, 'pgid' | 'sid' | 'tpgid'>> {
    if (attrs.session) return {};
    const pgid = attrs.pgid === undefined ? this.jobs.pgidOf(ppid) : attrs.pgid || pid;
    return { pgid, sid: this.jobs.sidOf(ppid), tpgid: this.jobs.foregroundOf(ppid) };
  }

  private planningChild(
    ppid: number,
    req: ChildSpawnRequest,
    cred: Cred,
    cwd: { slot: number | undefined },
    grant?: SpawnGrant
  ) {
    const reserved: { pid?: number } = req.childPid === undefined ? {} : { pid: req.childPid };
    const reserve = () => (reserved.pid ??= this.reservePid());
    const initial =
      req.exec && !grant
        ? undefined
        : () => {
            const slot = cwd.slot ?? this.cwdSlots.get(ppid);
            return this.childInfo(reserve(), ppid, cred, slot, req.directory);
          };
    return { reserve, reserved, initial };
  }

  private childInfo(
    pid: number,
    ppid: number,
    cred: Readonly<Cred>,
    slot: number | undefined,
    dir: HeldDirectory | undefined
  ): ProcessInfo {
    const cwd = dir
      ? {
          cwd: {
            path: dir.meta.dir,
            id: 'dir:' + dir.id,
            ...(dir.meta.detached && { dead: true as const }),
          },
        }
      : this.heldCwdInfo(slot, true);
    return {
      ...initialInfo(pid, cred, undefined),
      ...this.procRoot(ppid, true),
      ...this.described.get(ppid),
      ppid: this.jobs.shown(ppid),
      ...cwd,
    };
  }

  private procCwd(pid: number, allowed: boolean): Pick<ProcessInfo, 'cwd'> {
    return this.heldCwdInfo(this.cwdSlots.get(pid), allowed);
  }

  private heldCwdInfo(slot: number | undefined, allowed: boolean): Pick<ProcessInfo, 'cwd'> {
    const held = this.cwds.location(slot);
    if (!held || typeof held.ino !== 'string') return {};
    if (!allowed) return { cwd: { denied: true } };
    const stat = held.dead && held.stat ? { ...statJson(held.stat), nlink: 0 } : undefined;
    return {
      cwd: {
        path: held.path,
        id: 'dir:' + held.ino,
        ...(held.dead && { dead: true }),
        ...(stat && { stat }),
      },
    };
  }

  private heldFor(pid: number, slot: number, view: Confined | undefined): HeldOptions {
    return {
      cwds: this.cwds.sab,
      trackDirectory: (...args) => this.cwds.trackDirectory(...args),
      cwdSlot: slot,
      cwdState: this.cwds.stateOf(slot),
      atDirectory: (root, path, op) =>
        this.pathMarks.claimed(
          [],
          [this.rootFs.rootName === undefined ? root : DIRECTORY_NAMESPACE, path],
          () =>
            this.mounts.atDirectory([root, path], () =>
              this.rootFs.withoutDirectoryChanges ? this.rootFs.withoutDirectoryChanges(op) : op()
            )
        ),
      directoryParent: (dir, search, blocking) =>
        this.cwds.directoryParent(dir, (at) => this.base.lstat(at), search, blocking),
      cwdParent: (search, blocking) =>
        this.cwds.departedParent(this.cwdSlots.get(pid), search, blocking),
      cwdUp: (search, blocking) =>
        this.cwds.enterParent(
          () => this.cwdSlots.get(pid),
          (at) => this.base.lstat(at),
          search,
          (next, at) => this.installCwd(pid, next, at),
          blocking
        ),
      cwdRoute: () => {
        const loc = this.cwds.location(this.cwdSlots.get(pid));
        const shown = loc && (view?.folders.shows(loc.path) ?? true);
        return shown && !loc.dead && typeof loc.ino === 'string'
          ? { root: loc.path, id: loc.ino, ...(loc.key !== undefined && { key: loc.key }) }
          : null;
      },
      cwdCheck: async () => {
        const current = this.cwdSlots.get(pid) as number;
        const answer = await this.cwds.check(current);
        const st = !answer.alive && this.cwds.location(current)?.stat;
        return { ...answer, slot: current, ...(st && { stat: { ...statJson(st), nlink: 0 } }) };
      },
      cwdChdir: async (path, directory) => {
        const named = view && !directory && !generated(path);
        return this.chdirHeld(pid, named ? await view.place(path, true) : path, directory);
      },
    };
  }

  private async processFacts(pid: number): Promise<SealedProcessFacts | undefined> {
    const described = this.described.get(pid);
    const cwd = this.cwdPaths.get(pid);
    if (!described || described.exe === undefined || cwd === undefined) return undefined;
    const real = (path: string) => physicalPathAsync(this.base, path).catch(() => path);
    const command = this.programs.get(pid);
    return {
      exe: command !== undefined ? `/usr/bin/${command}` : await real(described.exe),
      argv: [...described.argv],
      cwd: await real(cwd),
      tty: described.tty,
    };
  }

  private async chdirHeld(pid: number, path: string, dir?: HeldDirectory): Promise<HeldCwdReply> {
    const slot = dir ? this.cwds.holdDirectory(dir) : await this.cwds.hold(path);
    if (dir) await this.cwds.noticeGenerated(slot);
    return this.installCwd(pid, slot, dir?.meta.dir ?? path);
  }

  private installCwd(pid: number, slot: number, at: string): HeldCwdReply {
    this.cwdPaths.set(pid, at);
    this.cwds.release(this.cwdSlots.get(pid));
    this.cwdSlots.set(pid, slot);
    return { slot, path: at, ...this.cwds.stateOf(slot) };
  }

  private forker(ppid: number, parent: StartRequest, own: LaunchContext): ChildForker {
    const {
      exec: _exec,
      pgid: _pgid,
      group: _group,
      terminalClaim: _claim,
      pid: _pid,
      scrub: _scrub,
      cpuSpent: _spent,
      ...image
    } = parent;
    return async (state, given, link) => {
      const limits = this.limitsOf(ppid);
      const umask = this.umaskOf(ppid);
      const dumpable = this.creds.get(ppid)?.dumpable() ?? false;
      const cred = this.credOf(ppid);
      const slot = this.cwds.share(this.cwdSlots.get(ppid));
      const fresh = (fds: FdTable, quietOom?: boolean) => {
        const cwd = this.cwds.pathOf(slot) ?? state.cwd ?? parent.cwd;
        return this.start({
          ...image,
          quietOom,
          cwd,
          cwdSlot: slot,
          fds,
          ppid,
          fork: forkInCwd(state, cwd),
          link,
          regain: (memory) => {
            state.memory = memory;
          },
          ignored: this.ignoredBy(ppid, true),
          dispositions: this.processes.get(ppid)?.dispositions?.(),
          blocked: this.blockedBy(ppid),
          umask,
          limits,
          cred,
          dumpable,
          session: own.session,
          parent: own,
          rootId: own.rootId,
          links: own.links,
        });
      };
      try {
        return childHandle(await this.admitted(parent.program, given, fresh, ppid, link));
      } finally {
        this.cwds.release(slot);
      }
    };
  }

  private keySignal(tty: KernelTty, fallback: number, sig: number, send: () => void): void {
    const pgid = this.jobs.tcgetpgrp(tty, fallback);
    const foreground = () => this.jobs.tcgetpgrp(tty, fallback);
    const keyed = () => this.jobs.fromKeyboard(send);
    this.settling.deliver(sig, pgid, keyed, tty.reading ? undefined : foreground);
  }

  private async resolvePrefixes(): Promise<void> {
    for (const prefix of [...this.prefixes]) {
      const real = await this.base.realpath?.(prefix, true).catch(() => undefined);
      if (real !== undefined && !this.prefixes.includes(real)) this.prefixes.push(real);
    }
  }

  private guardMount(target: string): void {
    const at = normalizePath(target);
    if (isProtected(this.prefixes, at) || holdsProtected(this.prefixes, at)) {
      throw fsError('EROFS', at);
    }
  }

  private umaskOf(pid: number): number {
    return this.processes.get(pid)?.umask?.() ?? DEFAULT_UMASK;
  }

  private limitsOf(pid: number): Rlimits | undefined {
    const live = this.processes.get(pid)?.limits?.();
    return live && new Rlimits(live);
  }

  private prlimitTarget(from: number, pid: number): LimitTarget | undefined {
    if (!Number.isInteger(pid) || pid <= 0) return undefined;
    const image = this.imageOf(pid);
    const limits = this.processes.get(image)?.limits?.();
    const cred = this.knownCred(image);
    if (!limits || !cred) return undefined;
    return { limits, cred, self: image === this.imageOf(from) };
  }

  private imageOf(pid: number): number {
    const members = this.jobs.list();
    let image = pid;
    for (;;) {
      const next = members.find((m) => m.execParent === image);
      if (!next) return image;
      image = next.pid;
    }
  }

  private knownCred(pid: number): Cred | undefined {
    return this.creds.get(pid)?.cred();
  }

  credOf(pid: number): Cred {
    const cred = this.knownCred(pid);
    if (!cred) throw new KernelError('ESRCH');
    return cred;
  }

  private wireSealed(): void {
    this.sealed.tickets.normalise = (path) => physicalPathAsync(this.base, path);
    this.sealed.userOf = async (uid) => (await this.users.lookup(uid))?.name;
    this.sealed.factsOf = (pid) => this.processFacts(pid);
  }

  private deviceNodes(hook: DeviceHook | undefined): DeviceNodes {
    const nodes = new DeviceNodes(this.usersMode, {
      groupId: async (name) => (await this.users.groups()).find((g) => g.name === name)?.gid,
      userId: async (name) => (await this.users.lookup(name))?.uid,
    });
    if (hook) nodes.register(0, hook);
    return nodes;
  }

  private embedderBroker(hook: EmbedderHook | undefined): EmbedderBroker {
    const broker = new EmbedderBroker(
      this.usersMode,
      {
        groupId: async (name) => (await this.users.groups()).find((g) => g.name === name)?.gid,
        userId: async (name) => (await this.users.lookup(name))?.uid,
      },
      (pid) => this.tagsOf(pid)
    );
    broker.register(0, hook);
    return broker;
  }

  sessionOf(pid: number): EmbedderSession {
    return this.sessions.get(pid) ?? NO_SESSION;
  }

  tagOf(pid: number): string | undefined {
    return this.tags.get(pid)?.[0];
  }

  tagsOf(pid: number): readonly string[] | undefined {
    return this.tags.get(pid);
  }

  private wireDac(dac: Dac): void {
    dac.tagOf = (pid) => this.tagOf(pid);
    dac.settled = (path) => this.mounts.unsettled.settled(path);
    dac.fenced = (pid, path) =>
      ((this.tags.has(pid) || this.withheldFrom.has(pid)) && cronPath(path)) ||
      (this.withheldFrom.get(pid)?.folders !== undefined && laterPath(path));
    dac.otherGroups = async (uid) => {
      const others = await this.users.otherGroups(uid);
      for (const process of this.creds.values()) {
        const c = process.cred();
        if ([c.ruid, c.euid, c.suid].every((id) => id === 0 || id === uid)) continue;
        for (const gid of [c.rgid, c.egid, c.sgid, ...c.groups]) others.add(gid);
      }
      return others;
    };
  }

  private released(path: string): void {
    const at = normalizePath(path);
    this.unlinked.closed(at);
    this.writers?.unlinked.closed(at);
    const holding =
      [...this.held].some((holds) => holds.holding(at)) ||
      [...this.openFiles].some((open) => open.holdsAt(at));
    if (!holding) {
      void this.rootFs.announceHolds?.([], [at], false);
      const settle = this.rootFs.unstored?.(at);
      if (settle) void this.pathMarks.namingOperation([at], settle).catch(() => undefined);
    }
    if (!this.writing(at)) void this.mounts.commit(at).catch(() => undefined);
  }

  private written(at: string): boolean {
    return [...this.openFiles].some((nodes) => nodes.writes(at)) || heldUnder(this.held, at);
  }

  private writing(at: string): boolean {
    return this.written(at) || this.held.writes(at);
  }

  private saved(path: string): Promise<void> | undefined {
    const at = normalizePath(path);
    return this.written(at) ? undefined : this.synced(at);
  }

  private get storing() {
    return { durable: this.durable, synced: (path: string) => this.synced(normalizePath(path)) };
  }

  private synced(path: string): Promise<void> | undefined {
    return this.mounts.locate(path) === undefined ? undefined : this.mounts.saved(path);
  }

  private signalMasksOf(
    pid: number
  ): Pick<ProcessInfo, 'sigIgn' | 'sigCgt' | 'sigBlk' | 'sigBlkHi'> {
    const masks = this.processes.get(pid)?.signalMasks?.();
    const [low, high] = this.blockedBy(pid);
    return {
      ...(masks ? { sigIgn: masks.ignored, sigCgt: masks.caught } : {}),
      ...(low ? { sigBlk: low } : {}),
      ...(high ? { sigBlkHi: high } : {}),
    };
  }

  private controlsJobs(pid: number): boolean {
    return this.settling.isSettling(pid) || (this.ignoredBy(pid) & sigbit(SIG.TTOU)) !== 0;
  }

  private blockedBy(pid: number): BlockedMask {
    return this.processes.get(pid)?.blockedSignals?.() ?? [0, 0];
  }

  private ignoredBy(pid: number, fork = false): number {
    return this.processes.get(pid)?.ignoredSignals(fork) ?? 0;
  }

  kill(
    pid: number,
    sig: number,
    sender?: Readonly<Cred>,
    from?: number,
    forwarded?: SigInfo
  ): boolean {
    const info = forwarded ?? this.senderInfo(sender, from);
    const session = from === undefined ? undefined : this.jobs.sidOf(from);
    const may = (target: number) => {
      const cred = this.knownCred(target);
      return !sender || (cred !== undefined && maySignal(sender, cred)) || related(target);
    };
    const related = (target: number) =>
      (sig === SIG.CONT && session !== undefined && this.jobs.sidOf(target) === session) ||
      (from !== undefined && this.imageOf(from) === this.imageOf(target)) ||
      (from !== undefined && this.granted.get(this.jobs.shown(target)) === from) ||
      (from !== undefined && this.granted.get(this.jobs.pgidOf(target) ?? 0) === from);
    if (pid === -1) {
      const sender = from === undefined ? undefined : this.imageOf(from);
      return this.killAll(sig, (member) => this.imageOf(member) !== sender, may, info);
    }
    if (pid < 0) return this.jobs.killGroup(-pid, sig, (member) => may(this.imageOf(member)), info);
    const handle = this.processes.get(pid);
    if (!handle && !this.zombies.has(pid)) return false;
    if (!may(this.imageOf(pid))) throw fsError('EPERM', `pid ${pid}`);
    if (sig !== 0) handle?.signal(sig, info);
    return true;
  }

  private senderInfo(sender?: Readonly<Cred>, from?: number): SigInfo | undefined {
    if (from === undefined) return undefined;
    return { code: SI.USER, pid: this.jobs.shown(from), uid: sender?.ruid ?? 0, status: 0 };
  }

  private killAll(
    sig: number,
    other: (pid: number) => boolean,
    may: (pid: number) => boolean,
    info?: SigInfo
  ): boolean {
    const allowed = (pid: number) => may(this.imageOf(pid));
    const candidates = [...this.processes].filter(([pid]) => pid !== 1 && other(pid));
    const targets = candidates.filter(([pid]) => allowed(pid));
    const ended = [...this.zombies].filter(other);
    const found = targets.length > 0 || ended.some(allowed);
    if (!found && candidates.length + ended.length > 0) throw fsError('EPERM', 'kill -1');
    const pids = new Set(targets.map(([pid]) => pid));
    const parents = new Map(this.jobs.list().map((m) => [m.pid, m.execParent]));
    for (const [pid, handle] of targets) {
      const parent = parents.get(pid);
      if (sig !== 0 && (parent === undefined || !pids.has(parent))) handle.signal(sig, info);
    }
    return found;
  }

  private async driver(type: string, spec: MountSpec): Promise<OpenedDriver> {
    const inProcess = openInProcess(spec, this.ports);
    if (inProcess) return inProcess;
    if (type === 'fsa') return this.fsaDriver(spec);
    if (type === 'hostfs') {
      const { hostfs, hostfsTiming } = this.hostfs;
      if (!hostfs)
        throw fsError('ENODEV', 'this kernel has no hostfs hook (createKernel({ hostfs }))');
      const { origins } = this;
      if (!origins)
        return openHostfs(spec, grantConnect(hostfs, hostfsTiming), hostfsTiming, this.ports);
      const use = useOf(spec);
      const connect = grantConnect(origins.asking(use), hostfsTiming);
      return openHostfs(spec, connect, hostfsTiming, this.ports, () => {
        use.refused = true;
        void this.refusedLater(spec, use);
      });
    }
    if (type === 'tmpfs') {
      const { port1, port2 } = this.ports();
      serveFilesystem(
        port2,
        tmpfs(),
        {
          checkedMkdir: true,
          checkedCreate: true,
          symlinks: true,
          links: true,
          fifos: true,
          chmod: true,
          owners: true,
          linkTimes: true,
          ranges: true,
          growth: true,
          attrTtl: 0,
        },
        { owned: true }
      );
      if (spec.target === SHM) (port2 as { unref?: () => void }).unref?.();
      return {
        port: port1,
        ...(spec.target === SHM ? { idle: true as const } : {}),
        dispose: () => {
          port1.close();
          port2.close();
        },
      };
    }
    const module = (await scanFilesystems(this.scanned, await this.roots())).get(type);
    if (!module) throw fsError('ENODEV', `unknown file system type ${type}`);
    if (!this.createDriverWorker)
      throw fsError('ENODEV', `this kernel cannot start ${type} drivers`);
    const root = PACKAGE_ROOT.exec(module)?.[1];
    if (this.integrity && root !== undefined)
      await this.text(`${root}/package.json`, KERNEL_CALLER);
    const code = new TextDecoder().decode(await this.verified(module, KERNEL_CALLER));
    const worker = this.createDriverWorker();
    const driver = new MessageChannel();
    const client = new MessageChannel();
    const served = serveClient(client.port1, {
      launcher: async () => this,
      scope: 'transport',
    });
    worker.postMessage({ code, driver: driver.port2, client: client.port2 }, [
      driver.port2,
      client.port2,
    ]);
    return {
      port: driver.port1,
      callsBack: true,
      dispose: () => {
        void worker.terminate();
        served.detach();
        driver.port1.close();
      },
      onCrash: (listener) =>
        worker.addEventListener('error', (event) => {
          (event as { preventDefault?: () => void }).preventDefault?.();
          listener(new Error(String((event as { message?: unknown }).message)));
        }),
    };
  }

  private async fsaDriver(spec: MountSpec): Promise<OpenedDriver> {
    const { target, source } = spec;
    const ask = (handle?: MediumHandle) =>
      this.onMountPending?.({ target, source, ...(handle ? { handle } : {}) });
    const changed = () => slot.served.invalidate(true);
    const medium = removableMedium(
      (handle) => {
        if (this.removable.get(target)?.medium !== medium) return;
        this.mounts.replaceMedium(target, false);
        changed();
        ask(handle);
      },
      { renames: this.media.renames, changed }
    );
    let close = () => {};
    const serve = () => {
      const { port1, port2 } = this.ports();
      close = () => {
        port1.close();
        port2.close();
      };
      const served = serveFilesystem(port2, medium.handlers, fsaCapabilities(), {
        before: () => slot.before,
      });
      return { port: port1, served };
    };
    const id = source.slice('fsa:'.length);
    const over = Promise.withResolvers<void>();
    const { port, served } = serve();
    const slot: Removable = { id, medium, served, target, handles: new Set(), over };
    this.removable.set(target, slot);
    this.drives.add(slot);
    const stored = this.inserted.get(id) ?? (await this.media.get(id));
    if (stored) slot.handle = stored;
    if (stored && (await granted(stored))) this.putIn(slot, stored);
    else ask(stored);
    return {
      port,
      present: () => medium.present(),
      leftRenames: () => medium.leftRenames(),
      again: async () => {
        await slot.served.ended();
        const { handle } = slot;
        const refused = handle && medium.present() && !(await granted(handle));
        if (this.removable.get(target) !== slot) return undefined;
        close();
        const next = serve();
        slot.served = next.served;
        const empty = refused && slot.handle === handle;
        if (empty) medium.eject();
        return {
          port: next.port,
          back(kept) {
            medium.keepOnly(kept);
            if (empty) ask(handle);
          },
        };
      },
      dispose: () => {
        if (this.removable.get(target) === slot) this.removable.delete(target);
        void slot.served.ended().then(() => {
          this.drives.delete(slot);
          over.resolve();
        });
        close();
      },
    };
  }

  private putIn(slot: Removable, handle: MediumHandle): void {
    const before = this.earlier(slot, handle).finally(() => {
      if (slot.before === before) slot.before = undefined;
    });
    slot.before = before;
    slot.handles.add(handle);
    slot.medium.insert(handle);
  }

  private async earlier(slot: Removable, handle: MediumHandle): Promise<void> {
    const ending = [...this.drives].map(async (drive) => {
      if (drive === slot) return;
      const mounted =
        this.removable.get(drive.target) === drive && this.mounts.mounted(drive.target);
      if (mounted && mounted.state !== 'failed') return;
      for (const other of drive.handles) {
        if (!(await overlap(other, handle).catch(() => true))) continue;
        return mounted ? drive.served.ended() : drive.over.promise;
      }
    });
    await Promise.all(ending);
  }

  async revokeIntegrity(path?: string): Promise<void> {
    if (path !== undefined && (typeof path !== 'string' || !path.startsWith('/'))) {
      throw new TypeError('integrity.revoke takes an absolute path');
    }
    if (!this.integrity) return;
    const at = path === undefined ? undefined : normalizePath(path);
    const real = at && (await this.base.realpath?.(at, true).catch(() => undefined));
    const roots = [at, real].filter((p): p is string => p !== undefined);
    this.revocations++;
    const hit = (key: string) =>
      key.includes('\0') &&
      (at === undefined ||
        key
          .split('\0')
          .slice(0, 2)
          .some((part) => isProtected(roots, part)));
    for (const cache of [this.compiled, this.looped, this.texts] as Map<string, unknown>[]) {
      for (const key of [...cache.keys()]) if (hit(key)) cache.delete(key);
    }
    if (at === undefined) this.integrity.forget();
    for (const root of roots) this.integrity.forget(root);
    this.resetCatalogs();
  }

  attest(path: string, options: AttestOptions = {}): Promise<Attestation | AttestTombstone> {
    return attest(this.rootFs, path, {
      ...options,
      ...(this.leaseImage && path === CLI_FILE ? { maxBytes: CLI_MAX } : {}),
      users: this.usersMode,
      mounts: this.mounts
        .list()
        .map((entry) => entry.target)
        .filter((target) => this.mounts.mounted(target) !== undefined),
    }).then((record) => {
      this.leaseImage?.attest(record);
      return record;
    });
  }

  private watchSource(pid: number, folders: Folders | undefined): WatchSource {
    return {
      open: async (path, recursive) => {
        const at = normalizePath(path);
        const g = this.execGuard(this.credOf(pid), pid, undefined, folders);
        if (g) await readable(g, 'watch', at);
        const view = folders && this.seen(folders);
        const st = await (view?.fs ?? this.fs).stat(at);
        const real = view
          ? await view.place(at, true)
          : ((await this.fs.realpath?.(at, true).catch(() => at)) ?? at);
        const typed = this.watchers.typedWatch(
          real,
          recursive && st.isDirectory,
          at,
          st.isDirectory
        );
        const watch = folders ? namedWithin(typed, real, folders) : typed;
        if (!g || g.cred.euid === 0) return watch;
        return visibleTo(watch, real, async (dir) => {
          const walked = await access(g.fs, g.cred, dir, R_OK | X_OK, { directory: true });
          return walked.denied === undefined && walked.missing !== true;
        });
      },
    };
  }

  watchFiles(paths: readonly string[], notify: (path: string) => void): Promise<() => void> {
    this.fileWatches ??= new FileWatches(this.watchers, this.rootFs as RemoteFs);
    return this.fileWatches.watch(paths, notify);
  }

  async mount(spec: MountSpec, how?: HostfsMountOrigin): Promise<PageMountEntry> {
    const at = { ...spec, target: await this.physicalMount(spec.target) };
    const { origins } = this;
    if (origins && spec.type === 'hostfs') {
      const target = normalizePath(at.target);
      if (this.mounts.mounted(target)) throw fsError('EBUSY', `${target} is already mounted`);
      const begin = await origins.fromPage(at, spec.target, how);
      return origins.shown(await this.attachHostfs(origins, at, begin));
    }
    if (how !== undefined)
      throw fsError('EINVAL', 'only a hostfs mount of a page with hostfsOrigins has an origin');
    return this.attachMount(at);
  }

  pageMounts(): PageMountEntry[] {
    return this.mounts.listed().map((entry) => this.origins?.shown(entry) ?? entry);
  }

  private async mountLine(spec: MountSpec): Promise<MountEntry> {
    const at = { ...spec, target: await this.physicalMount(spec.target) };
    const { origins } = this;
    if (!origins || spec.type !== 'hostfs') return this.attachMount(at);
    return this.attachHostfs(origins, at, async () => origins.fromFstab());
  }

  private async attachFor(
    spec: MountSpec,
    originOf: () => Promise<HostfsOrigin>,
    known: () => void = () => undefined
  ): Promise<MountEntry> {
    const { origins } = this;
    if (!origins || spec.type !== 'hostfs') return this.attachMount(spec);
    const begin = async () => origins.record(spec, await originOf());
    return this.attachHostfs(origins, spec, begin, known);
  }

  private attachHostfs(
    origins: HostfsOrigins,
    spec: MountSpec,
    begin: () => Promise<HostfsUse>,
    known: () => void = () => undefined
  ): Promise<MountEntry> {
    return this.mounts.exclusive(spec.target, async (attach) => {
      const use = await begin();
      let entry: MountEntry;
      try {
        known();
        entry = await this.attachMount(withUse(spec, use), attach);
      } catch (err) {
        await origins.failed(use, spec, err);
        throw err;
      }
      origins.attach(entry.target, use);
      if (use.refused) {
        await this.refusedLater(spec, use);
        throw new HostfsRefused(spec.source);
      }
      return entry;
    });
  }

  private async refusedLater(spec: MountSpec, use: HostfsUse): Promise<void> {
    const { origins } = this;
    const target = normalizePath(spec.target);
    if (origins?.at(target) !== use) return;
    this.unmountAt(target, true);
    await origins.refused(use, spec).catch((err: unknown) => console.warn(String(err)));
  }

  private async processOrigin(pid: number): Promise<HostfsOrigin> {
    const tags = [...(this.tagsOf(pid) ?? [])];
    const caller = await this.liveStamp(pid);
    if (!caller) throw new KernelError('ESRCH');
    const { tag: _, tags: __, ...who } = caller;
    return { kind: 'process', ...who, tags };
  }

  private async physicalMount(target: string, follow = true): Promise<string> {
    this.guardMount(target);
    const at = follow
      ? await realDir(this.fs, target)
      : joinName(await realDir(this.fs, parentOf(target)), baseName(target));
    this.guardMount(at);
    return at;
  }

  private async attachMount(
    spec: MountSpec,
    attach: AttachMount = (at, fs) => this.mounts.mount(at, fs)
  ): Promise<MountEntry> {
    if (this.cdp.leaseOnly)
      throw fsError('EACCES', 'a lease-only kernel cannot mount host services');
    const fsa = spec.type === 'fsa' && !spec.source.startsWith('fsa:');
    const entry = await attach(
      fsa ? { ...spec, source: `fsa:${crypto.randomUUID()}` } : spec,
      this.fs
    );
    void this.unlinked.sweep(entry.target);
    this.pnpmStale();
    return entry;
  }

  private async mountShm(): Promise<void> {
    await this.base.mkdir(SHM, { recursive: true });
    if (!this.leaseImage)
      await this.mounts.mountSystem({ type: 'tmpfs', source: 'shm', target: SHM }, this.fs);
    await this.fs.chmod(SHM, 0o1777);
  }

  private async ownTmp(): Promise<void> {
    const real = await this.realLayoutPath('/tmp');
    const st = real === undefined ? undefined : await this.base.lstat(real).catch(() => undefined);
    if (
      real !== undefined &&
      st?.isDirectory &&
      this.base.hasOwner &&
      !(await this.base.hasOwner(real))
    ) {
      const names = await this.base.readdir(real).catch(() => undefined);
      let removed = 0;
      let left = names === undefined ? 1 : 0;
      for (const name of names ?? []) {
        const path = joinName(real, name);
        if (await this.base.hasOwner(path)) continue;
        const failed = this.inUse(path)
          ? 'busy'
          : await this.base.rm(path, { recursive: true, force: true }).catch(String);
        if (failed === undefined) removed++;
        else left++;
      }
      if (removed > 0) {
        console.warn(`slicc-kernel users: removed ${removed} entries from /tmp that had no owner`);
      }
      if (left === 0) {
        await this.rights(real, { uid: 0, gid: 0, mode: TMP_MODE });
        return;
      }
    }
    if (real === undefined || !st?.isDirectory) return;
    if (st.uid === 0 && (st.mode & TMP_NEEDS) === TMP_NEEDS) return;
    await this.rights(real, { mode: TMP_MODE });
  }

  private async rights(path: string, change: OwnerChange, fs = this.base): Promise<boolean> {
    const { uid, mode } = change;
    try {
      if (uid !== undefined) await fs.chown?.(path, { ...change, follow: false });
      else if (mode !== undefined) await fs.chmod(path, mode);
      return true;
    } catch (err) {
      const onRoot = this.mounts.locate(path) === undefined;
      if (!onRoot || !(await this.rootFs.keepRights?.(path, change))) throw err;
      const what = `${uid === undefined ? 'mode' : 'owner'} of ${path}`;
      if (!this.warned.has(what))
        console.warn(
          `slicc-kernel users: the ${what} could not be stored, so it holds only until this kernel ends: ${String(err)}`
        );
      this.warned.add(what);
      return false;
    }
  }

  private async made(what: string, step: () => Promise<unknown>): Promise<void> {
    try {
      await step();
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      if (code !== 'ENOSPC' && !(this.unmade && code === 'ENOENT')) throw err;
      this.unmade = true;
      if (!this.warned.has(`made ${what}`))
        console.warn(`slicc-kernel: ${what} could not be made: ${String(err)}`);
      this.warned.add(`made ${what}`);
    }
  }

  private async privateRoot(): Promise<void> {
    if (!(await this.base.exists(ROOT_HOME)))
      await this.made(ROOT_HOME, () => this.base.mkdir(ROOT_HOME, { recursive: true }));
    this.rootOpen = !(await this.base.exists(ROOT_HOME));
    if (this.rootOpen) return;
    if (isProtected(this.prefixes, ROOT_HOME) || (await this.base.hasMode?.(ROOT_HOME))) return;
    if (!(await this.base.lstat(ROOT_HOME)).isDirectory) return;
    this.rootOpen = !(await this.rights(ROOT_HOME, { mode: 0o700 }));
  }

  private async rootOnly(uids: readonly number[]): Promise<void> {
    if (!this.rootOpen || uids.every((uid) => uid === 0)) return;
    await this.privateRoot();
    if (this.rootOpen)
      throw fsError('EACCES', `${ROOT_HOME} could not be made private: only root may run programs`);
  }

  private inUse(path: string): boolean {
    return [...this.openFiles].some((nodes) => nodes.holds(path)) || heldUnder(this.held, path);
  }

  private async resolvConf(): Promise<void> {
    if (isProtected(this.prefixes, RESOLV_CONF_PATH)) return;
    try {
      const there = await this.base.lstat(RESOLV_CONF_PATH).then(
        () => true,
        () => false
      );
      if (!there) await writeNew(this.base, RESOLV_CONF_PATH, RESOLV_CONF);
    } catch {
      return;
    }
  }

  private async stampLayout(): Promise<boolean> {
    let stored = true;
    const layout: Array<[string, number]> = [
      ...LAYOUT,
      [this.modulesDir, 0o755],
      [this.pnpmHome, 0o755],
      [`/${UNLINKED_DIR}`, 0o700],
    ];
    for (const [path, mode] of layout) {
      if (isProtected(this.prefixes, normalizePath(path))) continue;
      const real = await this.realLayoutPath(path);
      const fresh = real !== undefined && !(await this.base.hasOwner?.(real));
      if (!fresh) continue;
      if (!(await this.rights(real, { uid: 0, gid: 0, mode }))) stored = false;
    }
    return stored;
  }

  private async realLayoutPath(given: string): Promise<string | undefined> {
    const path = normalizePath(given);
    if (!(await this.base.exists(path))) return undefined;
    if (path === '/') return path;
    return joinName(await realDir(this.base, parentOf(path)), baseName(path));
  }

  private pnpmReady(): Promise<void> {
    if (this.pnpmMade !== undefined) return this.pnpmMade;
    const epoch = this.pnpmEpoch;
    const made = this.base
      .mkdir(this.pnpmHome, { recursive: true })
      .then(() => (this.owners ? this.stampLayout() : true))
      .catch(() => false)
      .then((stored) => {
        if (!stored && this.pnpmEpoch === epoch) this.pnpmMade = undefined;
      });
    this.pnpmMade = made;
    return made;
  }

  private pnpmStale(): void {
    this.pnpmEpoch++;
    this.pnpmMade = undefined;
  }

  private mountedBy(spec: MountSpec, cred: Cred): MountSpec {
    if (!this.owners || (cred.euid === 0 && cred.egid === 0)) return spec;
    const ids = { uid: String(cred.euid), gid: String(cred.egid) };
    const options = cred.euid === 0 ? { ...ids, ...spec.options } : { ...spec.options, ...ids };
    return { ...spec, options };
  }

  private mountRoot(path: string): string {
    let root = '/';
    for (const { target } of this.mounts.list()) {
      if (target.length > root.length && (path === target || path.startsWith(`${target}/`))) {
        root = target;
      }
    }
    return root;
  }

  async insert(target: string, handle: MediumHandle, source?: string): Promise<void> {
    const at = normalizePath(target);
    const slot = this.removable.get(at);
    if (!slot) throw fsError('EINVAL', `${at} is not a removable mount`);
    if (source !== undefined && source !== `fsa:${slot.id}`) {
      throw fsError('EINVAL', `${at} is no longer the drive ${source}`);
    }
    if (!(await granted(handle))) throw fsError('EACCES', `${at}: no permission for this folder`);
    for (;;) {
      const previous = slot.handle;
      const same = previous === handle || (previous && (await previous.isSameEntry?.(handle)));
      if (this.removable.get(at) !== slot) throw fsError('EINVAL', at);
      if (previous !== slot.handle) continue;
      this.mounts.replaceMedium(at, !same);
      slot.handle = handle;
      this.putIn(slot, handle);
      this.inserted.set(slot.id, handle);
      break;
    }
    slot.served.invalidate(true);
    void this.unlinked.sweep(at);
    await this.media.put(slot.id, handle);
  }

  async umount(target: string, detach = false): Promise<void> {
    await this.unmountFor(await realDir(this.fs, target), detach);
  }

  private async unmountFor(at: string, detach = false): Promise<void> {
    const use = this.origins?.at(normalizePath(at));
    this.unmountAt(at, detach);
    await this.origins?.forget(use);
  }

  private unmountAt(at: string, detach = false): void {
    this.mounts.umount(at, detach);
    this.origins?.detach(normalizePath(at));
    this.pnpmStale();
    if (!detach) return;
    for (const nodes of this.openFiles) nodes.revoke(at);
    for (const holds of this.held) holds.revoke(at);
  }

  endLeaseProcesses(): void {
    this.disposing = true;
    this.leaseImage?.close();
    this.cdp.close();
    for (const process of this.processes.values()) process.kill();
  }

  unmountAll(): void {
    this.cron.stop();
    this.locks.close?.();
    this.userPrograms.close();
    this.nproc.close();
    this.booting.abort();
    const targets = this.mounts.list().map((m) => m.target);
    for (const target of targets.sort((a, b) => b.length - a.length)) this.unmountAt(target, true);
  }

  private async permit(
    image: number,
    req: Omit<ProcessMountRequest, 'pid' | 'caller'>
  ): Promise<void> {
    const policy = !this.cdp.leaseOnly && this.processMounts;
    const allowed =
      typeof policy === 'function'
        ? await policy({ ...req, ...(await this.mountCaller(image)) })
        : policy;
    const pid = this.jobs.shown(image);
    if (!allowed) throw fsError('EPERM', `process ${pid} may not ${req.op} ${req.target}`);
  }

  private async mountCaller(image: number): Promise<Pick<ProcessMountRequest, 'pid' | 'caller'>> {
    const caller = await this.liveStamp(image);
    if (!caller || !this.knownCred(image)) throw new KernelError('ESRCH');
    return { pid: caller.pid, caller };
  }

  private async processMount(pid: number, call: MountCall, signal: AbortSignal): Promise<void> {
    this.credOf(pid);
    const spec = mountCall(call);
    spec.target = await this.physicalMount(spec.target);
    refusedTarget(spec.target);
    await this.permit(pid, { op: 'mount', ...spec, options: { ...spec.options } });
    await this.mountsOwn(
      this.credOf(pid),
      spec.target,
      async () => (await this.fs.stat(spec.target)).uid
    );
    const entry = await this.attachFor(
      this.mountedBy(spec, this.credOf(pid)),
      () => this.processOrigin(pid),
      () => void this.credOf(pid)
    );
    if (signal.aborted) await this.unmountFor(entry.target, true);
  }

  async mountAs(cred: Cred, spec: MountSpec, origin: HostfsOrigin): Promise<MountEntry> {
    const target = await this.physicalMount(spec.target);
    await this.mountsOwn(cred, target, async () => (await this.fs.stat(target)).uid);
    return this.attachFor(this.mountedBy({ ...spec, target }, cred), async () => origin);
  }

  async umountAs(cred: Cred, target: string): Promise<void> {
    const at = await this.physicalMount(target);
    await this.mountsOwn(cred, at, async () => Number(this.mounts.mounted(at)?.options.uid));
    await this.unmountFor(at);
  }

  private async mountsOwn(cred: Cred, target: string, owner: () => Promise<unknown>) {
    const { euid } = cred;
    if (this.usersMode !== 'enforce' || euid === 0) return;
    if ((await owner().catch(() => undefined)) !== euid) {
      throw fsError('EPERM', `${target} is not the caller's to mount or unmount`);
    }
  }

  private async processUmount(pid: number, target: string, flags: number): Promise<void> {
    this.credOf(pid);
    const call = umountCall(target, flags);
    let mounted: MountEntry | undefined;
    call.target = await this.physicalMount(call.target, !(flags & UMOUNT_NOFOLLOW));
    refusedTarget(call.target);
    for (;;) {
      mounted = this.mounts.mounted(call.target);
      await this.permit(pid, {
        op: 'umount',
        target: call.target,
        ...(mounted ? { type: mounted.type, source: mounted.source } : {}),
      });
      if (this.mounts.mounted(call.target) === mounted) break;
    }
    await this.mountsOwn(this.credOf(pid), call.target, async () => Number(mounted?.options.uid));
    await this.unmountFor(call.target, call.detach);
  }

  async prepare(): Promise<void> {
    await this.resolvePrefixes();
    const make: MakeStep = (what, step) => this.made(what, step);
    for (const dir of SHARED_DIRS) await make(dir, () => this.base.mkdir(dir, { recursive: true }));
    if (this.owners) await this.ownTmp();
    await make(SHM, () => this.mountShm());
    await this.pnpmReady();
    await this.users.ensure(make);
    await this.privateRoot();
    await this.resolvConf();
    if (this.owners) await this.sudoer.provision(make);
    await this.cron.provision().catch(() => undefined);
    if (this.owners) await this.stampLayout();
    await writeCaFile(this.base, this.ca).catch(() => undefined);
    this.fstab = this.mountFstab();
    if (!this.leaseImage) void this.cron.start();
  }

  private async mountFstab(): Promise<FstabResult[]> {
    const text = await this.base.readFile(FSTAB_PATH, true).catch(() => '');
    const lines = parseFstab(text);
    for (const { spec } of lines) this.mounts.note(spec, 'pending');
    return mountFstab(
      lines,
      (spec) =>
        this.mountLine(spec).catch((err: unknown) => {
          this.mounts.note(spec, 'pending', (err as Error)?.message ?? String(err));
          throw err;
        }),
      this.booting.signal,
      this.fstabRetries,
      (entry) => this.unmountAt(entry.target, true),
      ({ spec }, result) => {
        if (!result.code || result.code === 'ECANCELED' || this.booting.signal.aborted) {
          this.mounts.unnote(spec.target);
        } else this.mounts.note(spec, 'failed', result.error);
      }
    );
  }

  private environment(
    cwd: string,
    extra: Record<string, string> | undefined,
    account: Account,
    session: number | undefined,
    login = false
  ) {
    const env: Record<string, string> = {
      ...(login
        ? { ...networkEnv(this.hostname), HOSTNAME: this.hostname, TZ: this.timeZone }
        : this.env),
      ...userEnv(account, this.pnpmHome),
      ...(this.cdp.leaseOnly ? this.cdp.env(session) : {}),
      PWD: cwd,
      ...extra,
    };
    delete env[TICKET_ENV];
    return sameBytesEnv(env);
  }

  private async account(user: string | number | Account | undefined): Promise<Account> {
    if (typeof user === 'object') return user;
    return (await this.terminalAccount(user)).account;
  }

  private async terminalAccount(
    user: string | number | Account | undefined
  ): Promise<{ account: Account; tty: number | undefined }> {
    if (typeof user === 'object')
      return { account: user, tty: this.owners ? await this.users.ttyGroup() : undefined };
    const found = await this.users.lookupTerminal(user ?? 0);
    if (!found) throw fsError('ENOENT', `no user ${String(user)}`);
    return found;
  }

  private identity(
    account: Account,
    given: {
      tags: readonly string[] | undefined;
      tagBase: number;
      withheld?: Withheld | undefined;
    },
    session = 0
  ): Pick<StartRequest, 'cred' | 'umask' | 'tags' | 'tagBase' | 'withheld' | 'session'> {
    return {
      ...given,
      session: { client: session, uid: account.uid },
      cred: credOf(account),
      ...(account.umask !== undefined ? { umask: account.umask } : {}),
    };
  }

  readRegular(path: string, given?: Guard, folders?: Folders): Promise<Uint8Array> {
    const g = operationGuard(given);
    const view = folders && this.seen(folders).fs;
    const files = {
      fs: view ?? this.fs,
      noLinks: view ?? this.noLinksFs,
      marks: this.pathMarks,
      mountType: (at: string) => this.mounts.locate(at)?.mount.type,
      shared: () => this.locks.shared?.() === true,
    };
    return readRegular(files, path, async (at) => g && readable(g, 'read', at));
  }

  fsFor(tag: string | undefined, folders?: Folders): KernelFs {
    const stack = this.stackFor(withTag(undefined, tag));
    return folders ? confined(folders, stack.noLinks, { dev: false }).fs : stack.fs;
  }

  claimedFor(tag: string | undefined, folders?: Folders): FileViews {
    const { noLinks, acts } = this.stackFor(withTag(undefined, tag));
    const looks = folders ? confined(folders, noLinks, { dev: false }).fs : noLinks;
    return { looks, acts, claims: this.pathMarks };
  }

  isWriter(tags: readonly string[] | undefined, base = tags?.length ?? 0): boolean {
    if (!tags?.length || base === 0 || this.prefixes.length === 0) return false;
    return tags.every((tag) => this.writerTags.has(tag));
  }

  private stackFor(tags: readonly string[] | undefined, base?: number): WriterStack {
    if (!this.isWriter(tags, base)) {
      return {
        fs: this.processFs,
        noLinks: this.noLinksFs,
        acts: this.actsFs,
        nodes: this.nodes,
        unlinked: this.unlinked,
        writer: false,
      };
    }
    this.writers ??= this.writerStack();
    return this.writers;
  }

  private readonly peerGates = new Map<string, Array<Promise<() => void>>>();

  private readonly releaseGates = new ReleaseGates();

  private joinedRelease(path: string, ended: Promise<void>): void {
    const gate = new ReleaseGate(normalizePath(path));
    this.releaseGates.hold(gate.path, gate);
    void ended.then(() => gate.end());
  }

  private async releasing(path: string): Promise<(replaced: boolean) => void> {
    const at = normalizePath(path);
    const gate = new ReleaseGate(at);
    this.releaseGates.hold(at, gate);
    let resume: ((replaced: boolean) => void) | undefined;
    try {
      for (const nodes of this.openFiles) await nodes.flush(at).catch(() => undefined);
      await this.rootFs.writesLanded?.(at);
      resume = await this.rootFs.pauseHolds?.(at);
    } catch (err) {
      gate.end();
      throw err;
    }
    return (replaced) => {
      if (replaced) {
        this.held.replace(at);
        for (const nodes of this.openFiles) nodes.revoke(at, 'ESTALE');
      }
      resume?.(replaced);
      gate.end();
    };
  }

  private retiring(path: string): () => boolean {
    const retire = this.held.retiring(path);
    return () => {
      if (this.peerKeeping(path) || this.pathMarks.inFlight(path)) return false;
      retire();
      return true;
    };
  }

  private peerKeeping(path: string): boolean {
    for (const key of this.peerGates.keys()) if (key.endsWith(`\0${path}`)) return true;
    return false;
  }

  private peerOptions(fs: KernelFs): {
    peers?: PeerKeeps;
    dirOwner?: NewOwner;
    releases: ReleaseGates;
  } {
    const peers = fs.peerKeeps?.();
    queueMicrotask(() => fs.servePeerKeeps?.(this.unlinked.id, this.peerKept()));
    fs.onRelease?.((path) => this.releasing(path));
    const seen = fs.joinReleases?.((path, ended) => this.joinedRelease(path, ended));
    if (seen !== undefined) this.releaseGates.awaiting(seen);
    return {
      ...(peers ? { peers } : {}),
      ...(this.owners ? { dirOwner: { uid: 0, gid: 0, mode: 0o700 } } : {}),
      releases: this.releaseGates,
    };
  }

  private peerKept() {
    const gates = this.peerGates;
    const gone = new Set<string>();
    const instance = this.unlinked.id;
    const ours = (hidden: string) =>
      hidden.startsWith(`/${UNLINKED_DIR}/${instance}.p`) &&
      /^[0-9a-f]+$/.test(hidden.slice(`/${UNLINKED_DIR}/${instance}.p`.length));
    const gate = async (tab: string, path: string): Promise<() => void> => {
      const release = await this.unlinked.gate.acquire(path);
      let done = false;
      const once = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        release();
      };
      const timer = setTimeout(once, PEER_GATE_MS);
      if (gone.has(tab)) once();
      return once;
    };
    const open = async (tab: string, paths?: readonly string[], all = false) => {
      for (const [key, queue] of [...gates]) {
        const [owner, path] = key.split('\0') as [string, string];
        if (owner !== tab || (paths && !paths.includes(path))) continue;
        const taken = all ? queue.splice(0) : queue.splice(0, 1);
        if (queue.length === 0) gates.delete(key);
        for (const entry of taken) (await entry)();
      }
    };
    return {
      keeping: async (tab: string, paths: readonly string[]) => {
        if (gone.has(tab)) return;
        const mine = paths.map((path) => {
          const key = `${tab}\0${path}`;
          const entry = gate(tab, path);
          gates.set(key, [...(gates.get(key) ?? []), entry]);
          return entry;
        });
        await Promise.all(mine);
      },
      kept: async (
        tab: string,
        items: ReadonlyArray<{
          path: string;
          hidden: string | undefined;
          fid: string | undefined;
        }>,
        paths: readonly string[]
      ) => {
        for (const { path, hidden, fid } of items) {
          if (hidden !== undefined && sharedKept(hidden)) await this.adoptShared(path, hidden, fid);
          else await this.adoptKept(path, hidden, fid, ours);
        }
        await open(tab, paths);
      },
      left: (tab: string) => {
        gone.add(tab);
        void open(tab, undefined, true);
      },
    };
  }

  private async keptIds(
    hidden: string,
    fid: string | undefined
  ): Promise<Array<string | undefined>> {
    if (fid !== undefined) return [fid];
    const st = await this.rootFs.lstat(hidden).catch(() => undefined);
    return st?.fid === undefined ? [undefined] : [undefined, st.fid];
  }

  private boundTo(path: string, hidden: string, fids: ReadonlyArray<string | undefined>) {
    const keeping = [...this.held]
      .map(
        (holds) =>
          [
            holds,
            fids.flatMap((fid) => [...holds.boundAt(path, fid), ...holds.boundAt(hidden, fid)]),
          ] as const
      )
      .filter(([, ids]) => ids.length > 0);
    const nodes = [...this.openFiles].filter((open) =>
      [path, hidden].some((at) => open.holdsAt(at))
    );
    const keep = (file: KeptFile) => {
      const kept = nodes.filter((open) =>
        fids.some((fid) => open.keepBound([hidden, path], fid, file))
      ).length;
      for (let i = kept; i < nodes.length; i++) file.release();
      for (const [holds, ids] of keeping) holds.keepBound(ids, path, file);
      void this.rootFs.announceHolds?.([], [path, hidden], false);
    };
    return { keeping, nodes, keep };
  }

  private async adoptShared(path: string, hidden: string, fid: string | undefined): Promise<void> {
    const { keeping, nodes, keep } = this.boundTo(path, hidden, await this.keptIds(hidden, fid));
    const refs = keeping.length + nodes.length;
    if (refs === 0) {
      this.held.doubt([path]);
      return;
    }
    const file = await this.unlinked.sharedFile(hidden, refs);
    if (
      !(await this.rootFs.lstat(hidden).then(
        () => true,
        () => false
      ))
    ) {
      for (let i = 0; i < refs; i++) file.release();
      this.held.doubt([path]);
      return;
    }
    keep(file);
  }

  private async adoptKept(
    path: string,
    hidden: string | undefined,
    fid: string | undefined,
    ours: (hidden: string) => boolean
  ): Promise<void> {
    if (hidden === undefined || !ours(hidden)) {
      this.held.doubt([path]);
      return;
    }
    const { keeping, nodes, keep } = this.boundTo(path, hidden, await this.keptIds(hidden, fid));
    const file = this.unlinked.adopt(hidden, Math.max(keeping.length + nodes.length, 1));
    if (keeping.length === 0 && nodes.length === 0) file.release();
    keep(file);
  }

  private openNodes(fs: VfsFileFs, entries?: Map<string, Promise<unknown>>): VfsNodes {
    const nodes = new VfsNodes(fs, (path) => this.released(path), entries);
    nodes.saving = (path) => this.saved(path);
    nodes.syncing = (path) => this.synced(path);
    nodes.refused = (path) => this.mounts.refused(path);
    nodes.opened = (node) => this.nodeOpened(node);
    nodes.writing = (node, on) => this.nodeWriting(node, on);
    nodes.crowded = (path) => this.peerHeldPaths.has(path);
    nodes.retiring = (path) => this.retiring(path);
    nodes.others = () => this.openFiles;
    nodes.gated = (path) => this.unlinked.released(path);
    nodes.claims = this.pathMarks;
    return nodes;
  }

  private nodeOpened(node: VfsNode): void {
    const path = node.path;
    if (this.locks.shared?.() !== true || this.mounts.locate(path) !== undefined) return;
    void (async () => {
      node.fid ??= await this.rootFileId(path)?.catch(() => undefined);
      if (node.opens > 0) await this.rootFs.announceHolds?.([[node.path, node.fid]], [], false);
    })();
  }

  private announceHeld(): Promise<void> | undefined {
    const nodes = [...this.openFiles].flatMap((open) => open.heldIds());
    const held = [...this.held.heldIds(), ...nodes].filter(
      ([path]) => this.mounts.locate(path) === undefined && !path.startsWith(`/${UNLINKED_DIR}/`)
    );
    return held.length === 0 ? undefined : this.rootFs.announceHolds?.(held, [], false);
  }

  private rootFileId(path: string): Promise<string | undefined> | undefined {
    return this.mounts.locate(path) === undefined ? this.rootFs.bindId?.(path) : undefined;
  }

  private flushingPeers(fs: KernelFs): Peers | undefined {
    fs.peerHolds?.((paths) => {
      this.peerHeldPaths = new Set(paths);
      this.changes.peerHeld(paths);
    });
    const peers = fs.peers?.();
    if (!peers) return undefined;
    peers.watch((crowded) => {
      this.changes.flush();
      this.changes.foreign(crowded);
      if (crowded) {
        void this.announceHeld();
        void this.held
          .bindIds((path) => this.rootFileId(path))
          .then(() =>
            Promise.all([...this.openFiles].map((open) => open.bindIds((p) => this.rootFileId(p))))
          )
          .then(() => this.announceHeld());
        for (const nodes of this.openFiles) nodes.shared();
      }
    });
    return {
      ...peers,
      fresh: () => {
        this.changes.flush();
        peers.fresh?.();
      },
    };
  }

  private rewritten(paths: readonly string[], trees: readonly string[] = []): void {
    for (const nodes of this.openFiles) {
      for (const path of paths) nodes.rewritten(path);
      for (const tree of trees) nodes.rewrittenUnder(tree);
    }
    this.changes.publish(...paths);
  }

  private async flushOpen(): Promise<void> {
    for (const nodes of this.openFiles) await nodes.flush('/').catch(() => undefined);
  }

  private writerStack(): WriterStack {
    const mounted = this.mounts.wrap(this.unguardedRoot);
    const fs = this.commandFs(this.rooted(mounted));
    const nodes = this.openNodes(fs, this.nodes.entries);
    nodes.keepsOnDisk = true;
    this.openFiles.add(nodes);
    const noLinks = this.commandFs(this.rooted(this.noLinksOf(mounted)));
    const unlinked = new UnlinkedKeeper(
      noLinks,
      { [Symbol.iterator]: () => [this.held, this.openFiles].flatMap((set) => [...set]).values() },
      (path) => this.mountRoot(path),
      {
        locks: webLocks(),
        releases: this.releaseGates,
        busy: (path) => [...this.openFiles].some((open) => open.holds(path)),
        owner: this.unlinkOwnerOption,
        marks: this.pathMarks,
        peers: this.rootFs.peerKeeps?.(),
        ...(this.owners ? { dirOwner: { uid: 0, gid: 0, mode: 0o700 } } : {}),
      }
    );
    return {
      fs: this.processChain(fs, nodes, unlinked),
      noLinks: this.processChain(noLinks, straightKeys(nodes), unlinked),
      acts: this.processView(noLinks, straightKeys(nodes), unlinked, true),
      nodes,
      unlinked,
      writer: true,
    };
  }

  private noLinksOf(mounted: KernelFs): KernelFs {
    return (mounted.noLinks as () => KernelFs).call(mounted);
  }

  private rooted(mounted: KernelFs): KernelFs {
    const watched = this.watchers.wrap(mounted, (path, replacing) =>
      this.cwds.retiring(path, (p) => mounted.lstat(p), replacing)
    );
    return this.owners ? this.freshModules.wrap(watched) : watched;
  }

  private commandFs(root: KernelFs, reads?: SudoReads): KernelFs {
    return withCommandDirs(
      withEtcFiles(root, new Map([[HOSTNAME_PATH, () => `${this.hostname}\n`]])),
      async () => this.commandNames(await this.commands('', reads)),
      (dir) => this.userCommandDir(dir, reads),
      this.owners,
      (path) => this.entryTarget(path, reads)
    );
  }

  private readonly named = new WeakMap<Map<string, Command>, ReadonlySet<string>>();

  private commandNames(commands: Map<string, Command>): ReadonlySet<string> {
    let names = this.named.get(commands);
    if (!names) {
      names = new Set(commands.keys());
      this.named.set(commands, names);
    }
    return names;
  }

  private async entryTarget(path: string, reads?: SudoReads): Promise<EntryTarget | undefined> {
    const system = COMMAND.exec(path)?.[1];
    const slash = path.lastIndexOf('/');
    const scopes = await this.userScopes();
    const scope = system === undefined ? scopes.byBin.get(path.slice(0, slash)) : '';
    const name = system ?? path.slice(slash + 1);
    const command = scope === undefined ? undefined : (await this.commands(scope, reads)).get(name);
    const owner = scope ? scopes.owners?.get(scope) : undefined;
    reads?.include(command?.manifests);
    const target = command && (command.shows ?? command.script ?? command.wasm);
    return target === undefined ? undefined : { path: target, ...(owner ? { owner } : {}) };
  }

  private moved(from: string, to: string, source?: VfsNodes): void {
    this.cwds.renamed(from, to);
    this.renameLog.add(from, to);
    for (const [pid, at] of this.cwdPaths) {
      if (at === from || at.startsWith(`${from}/`))
        this.cwdPaths.set(pid, to + at.slice(from.length));
    }
    for (const holds of this.held) holds.renamed(from, to);
    this.textBusy.renamed(from, to);
    if (source) return;
    for (const nodes of this.openFiles) nodes.renamed(from, to);
    this.watchers.moved(from, to);
  }

  private processChain(fs: KernelFs, nodes: VfsNodes, unlinked: UnlinkedKeeper): KernelFs {
    nodes.changed = (path) => this.changes.publish(path);
    nodes.movedAway = (from, to) => this.moved(from, to, nodes);
    nodes.dirtied = (delta) => this.changes.dirtied(delta);
    return this.processView(fs, nodes, unlinked);
  }

  private guestChain(fs: KernelFs, nodes = this.nodes): KernelFs {
    return this.processChain(fs, nodes, this.unlinked);
  }

  private straightViews(noLinks: KernelFs): [KernelFs, KernelFs] {
    const nodes = straightKeys(this.nodes);
    const acts = this.processView(noLinks, nodes, this.unlinked, true);
    return [this.guestChain(noLinks, nodes), acts].map((fs) => this.shielded(fs)) as [
      KernelFs,
      KernelFs,
    ];
  }

  private shielded(fs: KernelFs): KernelFs {
    return this.protection?.view(fs) ?? fs;
  }

  private processView(
    fs: KernelFs,
    nodes: VfsNodes,
    unlinked: UnlinkedKeeper,
    claimed = false
  ): KernelFs {
    const kept = keepingOpen(fs, nodes, (path) => this.changes.publish(path));
    const wrapped = unlinked.wrap(kept, (p) => nodes.entryKey(p), claimed);
    return this.textBusy.view(this.swaps.wrap(wrapped));
  }

  private async startingDirectory(
    dir: string,
    guard: Guard | undefined,
    tags: readonly string[] | undefined,
    base: number | undefined,
    missing: CwdMissing,
    folders: Folders | undefined,
    generatedAt: (path: string) => Promise<string>
  ): Promise<string> {
    for (;;) {
      const cwd =
        folders && !(generated(dir) && !dir.split('/').includes('..'))
          ? await this.seen(folders).place(dir, true)
          : await physicalPathAsync(this.base, dir);
      if (generated(cwd)) {
        dir = await generatedAt(cwd).catch((err: unknown) => {
          throw refusedCwd(cwd, codeOf(err) as string | undefined);
        });
        if (generated(dir)) return dir;
        continue;
      }
      const waiting = this.swaps.waitFor(cwd);
      if (waiting !== undefined) {
        await waiting;
        continue;
      }
      await this.enterable(guard, cwd);
      if (await this.base.exists(cwd)) return cwd;
      const moved = this.swaps.waitFor(cwd);
      if (moved !== undefined) {
        await moved;
        continue;
      }
      if (missing === 'error') throw refusedCwd(cwd, 'ENOENT');
      const { fs, noLinks } = this.stackFor(tags, base);
      await (folders ? confined(folders, noLinks).fs : fs).mkdir(cwd, { recursive: true });
      return cwd;
    }
  }

  private async starting(
    argv: string[],
    dir: string | undefined,
    account: Account,
    tags?: readonly string[],
    base?: number,
    missing: CwdMissing = 'create',
    folders?: Folders,
    envIn: (cwd: string) => Record<string, string> = () => ({})
  ) {
    const tag = tags?.[0];
    if (!this.swaps.active) this.resetCatalogs();
    const scope = account.uid === 0 ? '' : pnpmHomeOf(account, this.pnpmHome);
    const guard = this.execGuard(credOf(account), 0, tag, folders);
    const at = '/' + (dir ?? '');
    const rootId = await this.heldRoot();
    const reserved: { pid?: number; rootId?: string | undefined } = { rootId };
    let planning: ProcessInfo | undefined;
    const rootWalk = new ExecRootWalk(
      () =>
        (planning ??= initialInfo((reserved.pid ??= this.reservePid()), credOf(account), rootId))
    );
    const cwd = await this.startingDirectory(at, guard, tags, base, missing, folders, (path) =>
      this.execDirectory(path, guard, reserved.pid, undefined, rootWalk)
    );
    const asked = argv[0] ?? '';
    if (!namesItself(asked)) throw nameError(asked);
    let entry: ExecFile;
    try {
      await checkSpelling(asked, {
        searchable: (parent) =>
          this.execDirectory(
            parent.startsWith('/') ? parent : `${cwd}/${parent}`,
            guard,
            reserved.pid,
            undefined,
            rootWalk
          ),
      });
      entry = await this.execFile(asked, cwd, guard, reserved.pid, rootWalk);
    } catch (err) {
      const code = codeOf(err);
      if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ENAMETOOLONG') throw err;
      return {
        cwd,
        file: asked,
        planned: undefined,
        missingFile: true,
        failed: undefined,
        tooLong: code === 'ENAMETOOLONG',
        reserved,
      };
    }
    const { file, parentHops } = entry;
    const plan = async () => {
      const gen = this.pathMarks.generation();
      const found = await this.plan(file, sameBytesArgs(argv), cwd, scope, {
        reader: credOf(account),
        may: reachProgram(guard),
        pid: reserved.pid,
        parentHops,
        rootWalk,
        folders,
        env: envIn(cwd),
      });
      if (!(await this.planShown({ file, cwd }, found, folders))) return undefined;
      const who = { file, cwd, pid: 0, tag, folders };
      const rights = await this.mayExec(credOf(account), who, found, gen);
      rootWalk.check(this.mounts.rootVersion);
      return found.planned && { ...found.planned, rootWalk, rights };
    };
    const planned = await plan();
    const missingFile = !planned && !(await this.planShown({ file, cwd }, {}, folders));
    const failed =
      !planned && !missingFile && file.includes('/')
        ? await this.unrunnable(file, cwd, scope, credOf(account), folders)
        : undefined;
    const started = planned && { ...planned, replan: plan };
    return { cwd, file, planned: started, missingFile, failed, reserved };
  }

  async openTerminal(argv: string[], options: TerminalOptions): Promise<TerminalSession> {
    const tagged = tagsOption(options);
    const missing = cwdMissingOption(options.cwdMissing);
    const { tags } = tagged;
    const { account, tty: ttyGroup } = await this.terminalAccount(options.user);
    const { cwd, file, planned, failed, reserved, tooLong } = await this.starting(
      argv,
      options.cwd,
      account,
      tags,
      tagged.tagBase,
      missing,
      tagged.withheld?.folders,
      (at) => this.environment(at, options.env, account, options.session)
    );
    if (tooLong) throw new SpawnError('ENAMETOOLONG');
    if (failed === 'ENOEXEC')
      throw Object.assign(new Error(`${file}: ${ERRNO_TEXT[failed]}`), { code: failed });
    if (!planned) throw new Error(`${file}: command not found`);
    let leader = 0;
    const tty: KernelTty = new KernelTty(
      { write: (bytes) => options.onData(bytes.slice()) },
      (sig) => this.keySignal(tty, leader, sig, () => this.jobs.signalForeground(tty, leader, sig))
    );
    tty.onRead = () => this.settling.reading(this.jobs.tcgetpgrp(tty, leader));
    tty.name = `/dev/tty${++this.terminals}`;
    if (this.owners) tty.owner = { uid: account.uid, gid: ttyGroup ?? account.gid, mode: TTY_MODE };
    tty.setSize(options.cols ?? 80, options.rows ?? 24);
    const fds = new FdTable();
    const stdio = tty.file();
    fds.installAt(0, stdio);
    fds.installAt(1, stdio.retain());
    fds.installAt(2, stdio.retain());
    const env = this.environment(
      cwd,
      {
        TERM: 'xterm-256color',
        COLORTERM: 'truecolor',
        ...options.env,
      },
      account,
      options.session
    );
    const report = (message: string) => options.onData(encoder.encode(`${message}\r\n`));
    const handle = await this.launch(planned, {
      ...reserved,
      env,
      cwd,
      fds,
      report,
      ...this.identity(account, tagged, options.session),
    });
    leader = handle.pid;
    void handle.exited.then(() => tty.hangup());
    return {
      pid: handle.pid,
      exited: handle.exited,
      termsig: () => handle.termsig(),
      write: (bytes) => tty.receive(bytes),
      resize: (cols, rows) => tty.resize(cols, rows),
      signal: (sig) => this.jobs.signalForeground(tty, leader, sig),
      close: () => {
        tty.signalHangup();
        tty.hangup();
      },
    };
  }

  async run(argv: string[], options: RunOptions = {}): Promise<RunResult> {
    const tagged = tagsOption(options);
    const missing = cwdMissingOption(options.cwdMissing);
    const { tags } = tagged;
    const account = await this.account(options.user);
    const { cwd, file, planned, missingFile, failed, reserved, tooLong } = await this.starting(
      argv,
      options.cwd,
      account,
      tags,
      tagged.tagBase,
      missing,
      tagged.withheld?.folders,
      (at) => this.environment(at, options.env, account, options.session, options.login)
    );
    const env = this.environment(cwd, options.env, account, options.session, options.login);
    const out: Uint8Array[] = [];
    const err: Uint8Array[] = [];
    const keep = options.collect !== false;
    const collect =
      (chunks: Uint8Array[], tee?: (bytes: Uint8Array) => void) => (bytes: Uint8Array) => {
        if (keep) chunks.push(bytes);
        tee?.(bytes);
      };
    const stdout = collect(out, options.onStdout);
    const stderr = collect(err, options.onStderr);
    const report = (message: string) => stderr(encoder.encode(`${message}\n`));
    if (!planned) {
      const directory =
        !missingFile && (await this.directory(file, this.fs.resolvePath(cwd, file)));
      const pathTooLong = tooLong && file.includes('/');
      const why = pathTooLong
        ? 'File name too long'
        : directory
          ? 'Is a directory'
          : failed === 'ENOEXEC'
            ? ERRNO_TEXT[failed]
            : 'command not found';
      report(`${file}: ${why}`);
      const there = pathTooLong || directory || failed === 'ENOEXEC';
      const status = there ? NOT_EXECUTABLE : NOT_FOUND;
      return { status, ...(failed && { failed }), stdout: concat(out), stderr: concat(err) };
    }
    const fds = new FdTable();
    fds.installAt(0, options.stdin ? bytesSource(options.stdin) : deviceFile('null'));
    fds.installAt(1, sinkFile(stdout));
    fds.installAt(2, sinkFile(stderr));
    const group = options.pgid !== undefined ? { pgid: options.pgid } : {};
    const handle = await this.launch(planned, {
      env,
      cwd,
      fds,
      report,
      ...group,
      ...reserved,
      ...this.identity(account, tagged, options.session),
    }).catch((cause: unknown) => {
      if (cause instanceof CatalogPathError) return cause;
      throw cause;
    });
    if (handle instanceof CatalogPathError) {
      const launchRefusal = `${argv[0]}: ${handle.message}`;
      report(launchRefusal);
      return { status: NOT_EXECUTABLE, launchRefusal, stdout: concat(out), stderr: concat(err) };
    }
    options.onStarted?.(handle.pid);
    const status = await handle.exited;
    const signal = handle.termsig();
    return { status, ...(signal ? { signal } : {}), stdout: concat(out), stderr: concat(err) };
  }

  sudoAudit(): string[] {
    return this.sudoer.audit.snapshot();
  }

  async sudoRun(replay: unknown, options: SudoRunRequest = {}): Promise<SudoRunning> {
    const added = tagList(options.tag);
    const given = options.withheld?.folders;
    const replayed = await this.sudoer.replay(replay, options.withheld?.sudo === true, given);
    if ('error' in replayed) throw sudoFailure(replayed.errno, replayed.error);
    const { grant, caller, target, folders } = replayed;
    const network = replayed.offline || options.withheld?.network === true;
    const withheld =
      network || folders
        ? { ...(network && { network: true as const }), ...(folders && { folders }) }
        : undefined;
    let tags = withTag(undefined, options.base);
    for (const tag of [...replayed.tags, ...added]) tags = withTag(tags, tag);
    const tagged = { tags, tagBase: options.base === undefined ? 0 : 1, withheld };
    if (!this.swaps.active) this.resetCatalogs();
    const req = { file: grant.file, argv: grant.argv, env: grant.env, cwd: grant.cwd };
    const ctx = { ppid: 0, cred: grant.cred, scope: '', grant, folders };
    const requested = async (err: unknown): Promise<never> => {
      if (err instanceof ChangedError) throw sudoFailure(err.code, await requestedText(grant.argv));
      throw err;
    };
    const planned = await this.planOne(req, ctx).catch(async (err: unknown) => {
      if (err instanceof ChangedError) return requested(err);
      const code = sudoCause(err);
      const reason = code === 'ENOENT' ? 'command not found' : (ERRNO_TEXT[code] ?? code);
      throw sudoFailure(code, await wordDisplay(grant.argv, ': ' + reason));
    });
    const pin = await this.unchanged(planned, grant.file, grant.cwd, grant).catch(requested);
    const stack = this.stackFor(tags, tagged.tagBase);
    const fds = await this.sudoOutputs(options, caller, stack, given);
    const err = fds.get(2).file;
    const report = (message: string) =>
      void Promise.resolve(err.write?.(encoder.encode(`${message}\n`))).catch(() => undefined);
    const replan = () => this.planOne(req, ctx);
    const recheck = this.approvedChain(planned, grant.file, grant.cwd, grant);
    if (!(await this.grantedCwd(grant.caller, grant.cwd))) {
      await fds.closeAll();
      throw sudoFailure('EACCES', `sudo: ${grant.cwd} changed since it was requested`);
    }
    const handle = await this.launch(
      { ...planned, replan, recheck },
      {
        ...pin,
        env: grant.env,
        cwd: grant.cwd,
        fds,
        report,
        ...this.identity(target, tagged, options.session),
        ...(caller.umask !== undefined ? { umask: caller.umask } : {}),
        links: grant.cred.euid,
        exactCwd: true,
      }
    ).catch(requested);
    const ended = handle.exited.then((status) => {
      const signal = handle.termsig();
      return { status, ...(signal ? { signal } : {}) };
    });
    return { pid: handle.pid, ended };
  }

  private async sudoOutputs(
    options: SudoRunRequest,
    caller: Account,
    stack: WriterStack,
    folders: Folders | undefined
  ): Promise<FdTable> {
    const fds = new FdTable();
    const opened = new Map<string, OpenFile>();
    fds.installAt(0, deviceFile('null'));
    try {
      fds.installAt(1, await this.sudoOutput(options.stdout, caller, stack, opened, folders));
      fds.installAt(2, await this.sudoOutput(options.stderr, caller, stack, opened, folders));
    } catch (err) {
      await fds.closeAll();
      throw err;
    }
    return fds;
  }

  private async sudoOutput(
    path: unknown,
    caller: Account,
    stack: WriterStack,
    opened: Map<string, OpenFile>,
    folders: Folders | undefined
  ): Promise<OpenFile> {
    if (path === undefined) return deviceFile('null');
    if (typeof path !== 'string' || !path.startsWith('/')) {
      throw sudoFailure('EINVAL', `sudo: ${String(path)} is not an absolute path`);
    }
    const cred = credOf(caller);
    const g = { ...(this.execGuard(cred, 0, undefined, folders) as Guard), links: caller.uid };
    const owner = { uid: caller.uid, gid: caller.gid, mode: OUTPUT_MODE };
    const check = async () => {
      const walked = await walk(g.fs, cred, normalizePath(path), true, caller.uid);
      if (walked.denied !== undefined) throw fsError('EACCES', path);
      const { path: at } = await writable(g, 'open', walked.path);
      if (folders && !folders.has(at)) throw fsError('ENOENT', path);
      return { names: [at] };
    };
    const open = async ({ names: [at = ''] }: { names: string[] }) => {
      const same = opened.get(at);
      if (same) return same.retain();
      await stack.acts.writeFile(at, new Uint8Array(0), owner);
      if (!(await stack.noLinks.lstat(at)).isFile) throw fsError('EACCES', path);
      const file = vfsFile(stack.noLinks, { path: at, flags: O_WRONLY, position: 0 }, stack.nodes);
      opened.set(at, file);
      return file;
    };
    try {
      return await acting(this.pathMarks, [normalizePath(path)], check, open);
    } catch (err) {
      const code = sudoCause(err);
      throw sudoFailure(code, `sudo: ${path}: ${ERRNO_TEXT[code] ?? code}`);
    }
  }
}

export type { ProcessInfo, ProcessListing } from './kernel/proc-info.ts';

function cronLocks(): CronLocks | undefined {
  return (globalThis as { navigator?: { locks?: CronLocks } }).navigator?.locks;
}

function codeOf(err: unknown): unknown {
  return (err as { code?: unknown } | null)?.code;
}
