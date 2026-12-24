import { HOST_SOURCE, PROCESS_SOURCE } from 'slicc:cloudflare-sources';
import { remoteWorker } from './async/remote-worker.ts';
import { kernelSupports, supported, usersSupport } from './capabilities.ts';
import { checkedLease, leaseHook } from './cdp/lease.ts';
import type { MessagePortLike } from './client/protocol.ts';
import { type ServedClient, serveClient } from './client/serve-client.ts';
import { tick } from './cloudflare/clock-skew.ts';
import { flushOf, settled } from './cloudflare/durable.ts';
import { Images } from './cloudflare/images.ts';
import { ISOLATE_WAIT_MS, IsolateGate, MAX_ISOLATES } from './cloudflare/isolates.ts';
import {
  cloudflareProcesses,
  type IsolateMemory,
  type Processes,
  type ProcessHostCode,
} from './cloudflare/loader.ts';
import type { CloudflareKernel, CloudflareKernelOptions } from './cloudflare/options.ts';
import { PIECE_BYTES } from './cloudflare/rpc-pack.ts';
import { sqliteMeta } from './cloudflare/sqlite-meta.ts';
import { sqliteRoot } from './cloudflare/sqlite-root.ts';
import { OpfsFs } from './fs/opfs.ts';
import { DEFAULT_USERS, emptyWithMode, fsError, modeOption } from './fs/types.ts';
import type { ConnectOptions } from './index.ts';
import { dmiOption } from './kernel/dmi.ts';
import { type EmbedderHook, kindsOf } from './kernel/embedder.ts';
import type { WasmWorkerLike } from './kernel/host.ts';
import { sealedHooks } from './kernel/net/sealed-fetch.ts';
import { quiet, signalField } from './kernel/signals.ts';
import { Launcher, type ModuleUrl, tagOption } from './launcher.ts';
import { isMemoryRoot, memoryRoot } from './node/memory-root.ts';
import { localPorts } from './ports.ts';
import { signalNumber } from './serve.ts';
import { withheldBy } from './withheld.ts';

export {
  CDP_LEASE_VERSION,
  type CdpLeaseAction,
  type CdpLeaseAdapter,
  type CdpLeaseContext,
  type CdpLeaseOptions,
  type CdpLeaseRequest,
} from './cdp/lease.ts';
export type { CdpConnection, CdpHook, CdpRequest } from './cdp/types.ts';
export { attachKernel, type KernelClient } from './client/attach.ts';
export { connectLeaseBroker } from './cloudflare/broker-tls.ts';
export {
  type ExecEvent,
  type KillSignalName,
  type ShellExecInput,
  type SliccBackend,
  type SliccBackendHandle,
  type SliccBackendHost,
  type SliccBackendOptions,
  type SliccKernelLike,
  sliccBackend,
  type WorkspaceDatabaseLike,
  type WorkspaceDirentLike,
  type WorkspaceDriver,
  type WorkspaceDriverOptions,
  type WorkspaceFilesystemLike,
  type WorkspaceStatLike,
  workspaceDriver,
} from './cloudflare/computer.ts';
export { type ImageHandle, Images } from './cloudflare/images.ts';
export { ISOLATE_WAIT_MS, IsolateGate, MAX_ISOLATES } from './cloudflare/isolates.ts';
export {
  cloudflareProcesses,
  type Processes,
  type ProcessHostCode,
  type WorkerCode,
  type WorkerLoaderLike,
} from './cloudflare/loader.ts';
export type { CloudflareKernel, CloudflareKernelOptions } from './cloudflare/options.ts';
export { sqliteMeta } from './cloudflare/sqlite-meta.ts';
export { isSqliteRoot, sqliteRoot } from './cloudflare/sqlite-root.ts';
export type {
  FlushStats,
  SqlCursorLike,
  SqliteOptions,
  SqlStorageLike,
  WriteBehindOptions,
} from './cloudflare/sqlite-store.ts';
export { sqliteFlush } from './cloudflare/sqlite-store.ts';
export {
  compiledTlsEngine,
  type TlsEngineFactory,
  type TlsEngineModule,
} from './cloudflare/tls.ts';
export type {
  FacadeConnection,
  FacadeHook,
  FacadeInfo,
  FacadeSpec,
  FacadeSpecs,
} from './facade/types.ts';
export type { Dmi } from './kernel/dmi.ts';
export type { FilesystemHandlers, OpenFlags, ServedFilesystem } from './mount/driver.ts';
export { fsError } from './mount/driver.ts';
export { type InProcessDriver, inProcessMount } from './mount/in-process.ts';
export type { MountEntry, MountSpec } from './mount/mount-fs.ts';
export type { DriverAttr, DriverCapabilities, DriverEntry } from './mount/protocol.ts';
export { type FetchTransportOptions, fetchTransport, type NetworkTransport } from './transport.ts';
export { memoryRoot };
export const PROCESS_HOST_SOURCE: string = HOST_SOURCE;
export const ASYNC_PROCESS_SOURCE: string | undefined = PROCESS_SOURCE;

const TERMINATED = 'the kernel is terminated';
const NO_PROCESS_HOST =
  'createCloudflareKernel: the async process host (dist/async-process.js) is not built';

function textOf(on: ((text: string) => void) | undefined) {
  if (!on) return undefined;
  const decoder = new TextDecoder();
  return (bytes: Uint8Array) => on(decoder.decode(bytes, { stream: true }));
}

function checkedRequests(hook: EmbedderHook): EmbedderHook {
  const kinds = kindsOf(hook);
  return { kinds, handle: (request) => hook.handle(request) };
}

function embedderHooks({ requests, approve, cdp }: CloudflareKernelOptions) {
  return {
    ...(requests ? { embedder: checkedRequests(requests) } : {}),
    ...(approve ? { approve } : {}),
    ...(cdp ? { cdp } : {}),
  };
}

function sourceModule(source: string): ModuleUrl {
  return { url: 'slicc-module:cloudflare', source, revoke: () => {} };
}

function hostCode(options: CloudflareKernelOptions): ProcessHostCode {
  const process = options.processHost?.process ?? PROCESS_SOURCE;
  return {
    host: options.processHost?.host ?? HOST_SOURCE,
    process: process ?? `throw new Error(${JSON.stringify(NO_PROCESS_HOST)});`,
    ...(options.processHost?.compatibilityDate
      ? { compatibilityDate: options.processHost.compatibilityDate }
      : {}),
    ...(options.processHost?.compatibilityFlags
      ? { compatibilityFlags: options.processHost.compatibilityFlags }
      : {}),
    ...(options.processHost?.localForks === false ? { localForks: false } : {}),
  };
}

function rootFs(options: CloudflareKernelOptions): { root: FileSystemDirectoryHandle; fs: OpfsFs } {
  const { sql } = options;
  if (sql && (options.root || options.meta)) {
    throw new TypeError('createCloudflareKernel: give either sql or root and meta');
  }
  const sqlite = { writeBehind: true, ...options.sqlite };
  const root = options.root ?? (sql ? sqliteRoot(sql, sqlite) : memoryRoot());
  const meta = options.meta ?? (sql ? sqliteMeta(sql, sqlite) : undefined);
  const ranged = options.ranged ?? (sql !== undefined || isMemoryRoot(root));
  return { root, fs: new OpfsFs(root, meta, undefined, { ranged }) };
}

function isolateGate(options: CloudflareKernelOptions): IsolateGate {
  return new IsolateGate(
    options.isolates?.max ?? MAX_ISOLATES,
    options.isolates?.waitMs ?? options.wasmMemories?.idleMs ?? ISOLATE_WAIT_MS
  );
}

function isolateMemory(options: CloudflareKernelOptions): IsolateMemory {
  const { memory, perInstance } = options.isolates ?? {};
  return {
    ...(memory !== undefined ? { budget: memory } : {}),
    ...(perInstance !== undefined ? { perInstance } : {}),
    clock: options.clock ?? tick,
  };
}

function trackedWorker(
  processes: Processes,
  live: Set<{ terminate(): void }>,
  terminated: boolean
): WasmWorkerLike {
  const worker = remoteWorker((init) => processes.open(init), {
    maxMessageBytes: PIECE_BYTES,
    snapshot: (token, offset, max) => processes.forks.read(token, offset, max),
  });
  const tracked = {
    ...worker,
    terminate() {
      live.delete(tracked);
      worker.terminate();
    },
  };
  live.add(tracked);
  if (terminated) queueMicrotask(() => tracked.terminate());
  return tracked;
}

let sessions = 0;

function client(
  launcher: Launcher,
  clients: Set<ServedClient>,
  { user, tag, requests, devices, ...limits }: ConnectOptions,
  flush: () => void
): MessagePort {
  tagOption(tag);
  supported(limits, kernelSupports);
  const withheld = withheldBy({ ...limits, requests, devices });
  const session = ++sessions;
  const endLease = launcher.cdp.bindClient(session, tag, requests || devices);
  const ports = launcher.ports();
  const port1 = settled(ports.port1, flush);
  const { port2 } = ports;
  const served = serveClient(port1 as unknown as MessagePortLike, {
    launcher: async () => launcher,
    signal: signalNumber,
    session,
    withheld,
    ...(requests === 'attach' ? { attachRequests: true } : {}),
    ...(user !== undefined ? { user } : {}),
    ...(tag !== undefined ? { tag } : {}),
  });
  clients.add(served);
  const unbind =
    requests && requests !== 'attach'
      ? launcher.embedder.register(session, checkedRequests(requests))
      : undefined;
  void served.closed.then(() => {
    endLease?.();
    clients.delete(served);
    unbind?.();
  });
  return port2;
}

export async function createCloudflareKernel(
  options: CloudflareKernelOptions
): Promise<CloudflareKernel> {
  if (!options?.loader) throw new TypeError('createCloudflareKernel: loader is required');
  const lease = checkedLease(options, 'cloudflare');
  const hooks = sealedHooks(options.sealed);
  const { root, fs } = rootFs(options);
  const flush = flushOf(options.sql);
  await fs.reconcile();
  const images = new Images();
  const gate = isolateGate(options);
  const processes = cloudflareProcesses(
    options.loader,
    images,
    gate,
    hostCode(options),
    isolateMemory(options)
  );
  const live = new Set<{ terminate(): void }>();
  const pending = new Set<(err: Error) => void>();
  const clients = new Set<ServedClient>();
  let terminated = false;
  const transport = options.network?.transport;
  const launcher = new Launcher({
    fs,
    moduleUrl: sourceModule,
    compile: images.compile,
    ...(options.sql ? { durable: flush } : {}),
    ports: localPorts,
    emscripten: 'kernel',
    admit: (program, from) =>
      program.abi === 'js'
        ? processes.admit(undefined, from)
        : processes.admit(program.module, from, program.imports),
    createWorker: () => trackedWorker(processes, live, terminated),
    ...(options.modules ? { modules: options.modules } : {}),
    ...(options.commands ? { commands: options.commands } : {}),
    ...(options.facades ? { facades: options.facades } : {}),
    ...(options.env ? { env: options.env } : {}),
    ...(transport ? { transport } : {}),
    ...(options.network?.uplink ? { uplink: options.network.uplink } : {}),
    ...(options.network?.doh !== undefined ? { doh: options.network.doh } : {}),
    ...(options.network?.tlsEngine ? { tlsEngine: options.network.tlsEngine } : {}),
    ...(options.processMounts !== undefined ? { processMounts: options.processMounts } : {}),
    ...(options.hostname !== undefined ? { hostname: options.hostname } : {}),
    ...dmiOption(options.dmi),
    ...(options.timeZone !== undefined ? { timeZone: options.timeZone } : {}),
    users: options.users === undefined ? DEFAULT_USERS : options.users,
    ...(options.onDenial ? { onDenial: options.onDenial } : {}),
    ...(options.protect ? { protect: options.protect } : {}),
    ...(hooks.request ? { sealed: hooks.request } : {}),
    ...(hooks.fetch ? { sealedFetch: hooks.fetch } : {}),
    ...(lease ? { leaseTag: lease.tag, cdp: leaseHook(lease) } : embedderHooks(options)),
    ...(options.wasmMemories ? { wasmMemories: options.wasmMemories } : {}),
    ...(options.loopSignals === true ? { loopSignals: true } : {}),
    cron: { poll: false, ...options.cron },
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
    images,
    isolates: gate,
    processes,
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
      ).finally(flush);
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
        exited: quiet(guard(() => session.exited.finally(flush))),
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
    async writeFile(path, data, writeOptions = {}) {
      const mode = writeOptions.mode === undefined ? undefined : modeOption(writeOptions.mode);
      const parent = path.slice(0, path.lastIndexOf('/')) || '/';
      await launcher.fs.mkdir(parent, { recursive: true });
      if (mode !== undefined) await emptyWithMode(launcher.fs, path, mode);
      await launcher.fs.writeFile(path, data).finally(flush);
    },
    chmod: async (path, mode) => launcher.fs.chmod(path, modeOption(mode)).finally(flush),
    readFile: async (path) => launcher.fs.readFileBuffer(path),
    mount: (spec) => guard(() => launcher.mount(spec)),
    umount: (target) => guard(async () => launcher.umount(target)),
    mounts: async () => launcher.mounts.listed(),
    setRoutes: (routes) => guard(async () => launcher.setRoutes(routes)),
    users: {
      mode: launcher.usersMode,
      add: (user) => guard(() => launcher.users.add(user)),
      remove: (name, removeOptions) => guard(() => launcher.users.remove(name, removeOptions)),
      setQuota: (name, bytes) => guard(() => launcher.users.setQuota(name, bytes)),
      quota: (name) => guard(() => launcher.users.quota(name)),
      list: () => guard(() => launcher.users.list()),
    },
    groups: {
      list: () => guard(() => launcher.users.groups()),
      add: (name, groupOptions) => guard(() => launcher.users.addGroup(name, groupOptions?.gid)),
      addMember: (group, user) => guard(() => launcher.users.addMember(group, user)),
      removeMember: (group, user) => guard(() => launcher.users.removeMember(group, user)),
    },
    supports: (name) => !terminated && usersSupport(kernelSupports, launcher.usersMode)(name),
    async connect(connectOptions = {}) {
      if (terminated) throw new Error(TERMINATED);
      const { user } = connectOptions;
      if (user !== undefined && !(await guard(() => launcher.users.lookup(user)))) {
        throw fsError('ENOENT', `no user ${String(user)}`);
      }
      return client(launcher, clients, connectOptions, flush);
    },
    terminate() {
      terminated = true;
      for (const served of [...clients]) served.detach();
      for (const reject of [...pending]) reject(new Error(TERMINATED));
      for (const worker of [...live]) worker.terminate();
      launcher.cdp.close();
      launcher.endFills();
      launcher.unmountAll();
      processes.forks.clear();
    },
  };
}
