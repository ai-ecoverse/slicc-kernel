import { encodeName } from '../../fs/name-bytes.ts';
import { physicalPath } from '../../fs/physical-path.ts';
import type { DeviceNodeInfo } from '../../kernel/devices.ts';
import { type CwdAnswer, HeldCwd } from '../../kernel/held-cwd.ts';
import type { BinfmtLine, MountLine, ProcessListing } from '../../kernel/proc-info.ts';
import type { WasmSyscall } from '../../kernel/process.ts';
import {
  type ForkState,
  type HeldCwdInit,
  WASM_PROCESS_EXIT,
  WASM_PROCESS_READY,
  WASM_SETTLE,
  type WasmProcessInitMsg,
  type WasmProgram,
  type WasmThreadInitMsg,
} from '../../kernel/protocol.ts';
import { defaultAction } from '../../kernel/signals.ts';
import type { SpawnOperand, SpawnSetupCall } from '../../kernel/spawn-setup.ts';
import type { SyncFsResult } from '../../realm/sync-fs-wire.ts';
import {
  createSyncFsSabBridge,
  createSyncSabTransport,
  type SabPostLike,
  type SyncSabTransport,
} from '../../realm/sync-sab-bridge.ts';
import { loadBlocked, publishMemory, SAB_HEADER_I32 } from '../../realm/sync-sab-wire.ts';
import { SyscallError } from '../kernel-streams.ts';
import { ProcRootWalk } from '../proc-root-walk.ts';
import { identify, kernelSys } from '../process-runtime.ts';
import { SignalGate, type SignalHooks } from '../process-signals.ts';
import { rawStack } from '../raw-stack.ts';
import { dylinkInfo } from './dylink.ts';
import { LOOP_CHECK, withLoopChecks } from './loop-checks.ts';
import { cachingBridge, physical, realFile } from './wasi-files.ts';
import type { Futexes } from './wasi-futex.ts';
import { WasiExit, type WasiFunction, WasiHost, type WasiHostOptions } from './wasi-host.ts';
import {
  type CreateImports,
  importsContext,
  loadImports,
  type ProgramImports,
  type Raw,
} from './wasi-imports.ts';
import type { WasiMemory } from './wasi-memory.ts';
import { type ForeignResults, type ImportedMemory, RESERVED_NAMESPACES } from './wasi-module.ts';
import { ProcTree, procfsBridge } from './wasi-procfs.ts';
import { ptsBridge } from './wasi-ptsfs.ts';
import { WasiSigmask } from './wasi-sigmask.ts';
import { type WasiSignalState, WasiSignals } from './wasi-signals.ts';
import { WasiStats } from './wasi-stats.ts';
import { sysfsBridge } from './wasi-sysfs.ts';
import { MAIN_TID, ThreadExit, threadCap, WasiThreads } from './wasi-threads.ts';
import { AsyncifyDriver, type WasiForkState } from './wasix-fork.ts';
import { WasixHost } from './wasix-host.ts';
import {
  type LinkerHost,
  type LinkRecord,
  libraryPath,
  StartupDlError,
  TABLE_BASE,
  WasixLinker,
} from './wasix-linker.ts';
import { breathe } from './wasm-breathe.ts';
import { definedFunctions, mainModule, nameFrame, sidecarNames } from './wasm-names.ts';
import { reentered } from './wasm-reentry.ts';

type ProgramOption = (
  memory: () => WebAssembly.Memory,
  instance: () => WebAssembly.Instance | undefined
) => ProgramImports;

const TRAPPED = 134;

const PREVIEW1 = 'wasi_snapshot_preview1';
const WASIX = 'wasix_32v1';
const SLICC = 'slicc';

const SIGNAL_CALLBACK = '__wasm_signal';

const takeDefault =
  (call: (req: WasmSyscall) => unknown, pid: number) =>
  (sig: number): void => {
    call({ op: 'proc-kill', pid, sig });
    if (defaultAction(sig) === 'terminate') throw new WasiExit(128 + sig);
  };

export const takeThreadDefault =
  (call: (req: WasmSyscall) => unknown, pid: number) =>
  (sig: number): void => {
    if (defaultAction(sig) !== 'terminate') {
      call({ op: 'proc-kill', pid, sig });
      return;
    }
    try {
      call({ op: 'proc-kill-self', sig });
    } catch {}
    throw new WasiExit(128 + sig);
  };

const SLICC_FS = 'slicc_fs';
const SLICC_TTY = 'slicc_tty';

const RESERVED = RESERVED_NAMESPACES;

export const UNDELIVERED: Readonly<Record<string, readonly string[]>> = {
  [PREVIEW1]: ['proc_exit', 'clock_time_get'],
  [WASIX]: ['proc_exit2', 'thread_exit', 'thread_spawn_v2', 'callback_signal'],
  [SLICC]: ['sigaction_set', 'siginfo_take', LOOP_CHECK],
  wasi: ['thread-spawn'],
};

const WAKES = new Set(['futex_wake', 'futex_wake_all']);

const DELIVERED = [PREVIEW1, WASIX, SLICC, SLICC_FS, SLICC_TTY];

export function wireSignals(host: WasiHost, gate: SignalGate): void {
  host.interrupted = (own) => gate.interrupt(own);
  host.dispositions = () => gate.reportDispositions();
  host.raisedOnEntry = () => gate.raisedOnEntry();
  host.quietly = (fn) => gate.quiet(fn);
  host.deliverDue = () => void gate.interrupt();
  host.fds.restartable = () => gate.restartable();
}

export function loopCheck(
  host: WasiHost,
  driver: AsyncifyDriver,
  before?: () => void
): WasiFunction {
  return () => {
    if (driver.idle) {
      breathe();
      before?.();
      host.interrupted?.();
    }
    return undefined;
  };
}

const importsLoopCheck = (module: WebAssembly.Module): boolean =>
  WebAssembly.Module.imports(module).some((i) => i.module === SLICC && i.name === LOOP_CHECK);

export function catchUpFirst(
  host: WasiHost,
  sync: { current(): void } | undefined
): (() => void) | undefined {
  return sync && (() => host.quietly(() => sync.current()));
}

function deliverAll(
  imports: WebAssembly.Imports,
  host: WasiHost,
  driver: AsyncifyDriver,
  before?: () => void
): void {
  for (const ns of DELIVERED) {
    const table = imports[ns];
    if (table) {
      const delivered = delivering(ns, table, host, driver, before);
      imports[ns] = host.o.rootWalk?.imports(delivered) ?? delivered;
    }
  }
}

export function delivering(
  ns: string,
  table: WebAssembly.ModuleImports,
  host: WasiHost,
  driver: AsyncifyDriver,
  before?: () => void
): WebAssembly.ModuleImports {
  const exempt = new Set(UNDELIVERED[ns]);
  const out: WebAssembly.ModuleImports = {};
  for (const [name, value] of Object.entries(table)) {
    if (exempt.has(name) || typeof value !== 'function') {
      out[name] = value;
      continue;
    }
    const fn = value as (...args: unknown[]) => unknown;
    out[name] = (...args: unknown[]) => {
      host.entered = false;
      if (driver.idle) {
        before?.();
        host.entered = host.interrupted?.(WAKES.has(name)) === true;
        host.enteredSignals = host.entered ? (host.raisedOnEntry?.() ?? -1) : 0;
      }
      return fn(...args);
    };
  }
  return out;
}

const importsSlicc = (module: WebAssembly.Module, name: string): boolean =>
  WebAssembly.Module.imports(module).some((i) => i.module === SLICC && i.name === name);

const importsSigactionHook = (module: WebAssembly.Module): boolean =>
  importsSlicc(module, 'sigaction_set');

export function sigmaskOf(
  module: WebAssembly.Module,
  sab: SharedArrayBuffer,
  gate: Pick<SignalGate, 'deliver'>,
  threads: WasiThreads | undefined,
  process?: SharedArrayBuffer,
  published?: () => void
): WasiSigmask | undefined {
  const header = new Int32Array(sab, 0, SAB_HEADER_I32);
  if (!importsSlicc(module, 'sigmask_set')) {
    WasiSigmask.unsupported(header);
    return undefined;
  }
  if (threads) threads.blocked = () => loadBlocked(header);
  const shared = process && new Int32Array(process, 0, SAB_HEADER_I32);
  return new WasiSigmask(header, () => gate.deliver(), shared, threads?.tid ?? MAIN_TID, published);
}

const noErrno = (key: string) =>
  `imports ${key}: its result cannot carry ENOSYS, and this host does not provide it`;

function enosys(module: string, name: string, foreign: ForeignResults | undefined) {
  const type = foreign?.[module]?.[name];
  if (type === 'other') throw new Error(noErrno(`${module}.${name}`));
  if (type === 'none') return () => undefined;
  if (type === 'i64') return () => 52n;
  return () => 52;
}

function firstOther(foreign: ForeignResults): string | undefined {
  for (const [module, fields] of Object.entries(foreign)) {
    const name = Object.keys(fields).find((field) => fields[field] === 'other');
    if (name !== undefined) return `${module}.${name}`;
  }
  return undefined;
}

interface ImportScope {
  extended: boolean;
  wasi: boolean;
  wasix: boolean;
  pie: boolean;
  memory: ImportedMemory | undefined;
}

function accepted(imp: WebAssembly.ModuleImportDescriptor, scope: ImportScope): boolean {
  const { module, name, kind } = imp;
  if (module === PREVIEW1 || module === WASIX) return true;
  if (!RESERVED.has(module) && (scope.extended || (scope.wasi && kind === 'function'))) return true;
  if (scope.pie && (module === 'GOT.mem' || module === 'GOT.func')) return true;
  if (scope.pie && module === 'env' && kind !== 'memory') return true;
  if (kind === 'memory' && scope.memory?.module === module && scope.memory.name === name)
    return true;
  return module === 'wasi' && name === 'thread-spawn' && (scope.wasix || !!scope.memory?.shared);
}

export function unsupportedImport(
  module: WebAssembly.Module,
  memory?: ImportedMemory,
  extended = false,
  foreign: ForeignResults = {}
): string | undefined {
  const imports = WebAssembly.Module.imports(module);
  const wasix = imports.some((i) => i.module === WASIX);
  const wasi = wasix || imports.some((i) => i.module === PREVIEW1);
  const scope = { extended, wasi, wasix, pie: dylinkInfo(module) !== undefined, memory };
  const refused = imports.find((imp) => !accepted(imp, scope));
  if (refused) {
    if (refused.kind === 'memory' || refused.module === 'wasi') {
      return `imports ${refused.module}.${refused.name}: no WASI program this host runs`;
    }
    return `imports ${refused.module}.${refused.name}: no WASI preview1 program (an Emscripten one runs with its glue)`;
  }
  const unanswerable = extended ? undefined : firstOther(foreign);
  if (unanswerable) return noErrno(unanswerable);
  if (!WebAssembly.Module.exports(module).some((e) => e.name === '_start')) {
    return 'no WASI command (it exports no _start)';
  }
  return undefined;
}

export function linkImports(
  module: WebAssembly.Module,
  preview1: Record<string, WasiFunction>,
  wasix: Record<string, WasiFunction> | undefined,
  memory: WebAssembly.Memory | undefined,
  threads: WasiThreads | undefined,
  program: ProgramImports = {},
  foreign?: ForeignResults,
  slicc: Record<string, WasiFunction> = {},
  sliccFs: Record<string, WasiFunction> = {},
  sliccTty: Record<string, WasiFunction> = {}
): WebAssembly.Imports {
  for (const ns of Object.keys(program)) {
    if (RESERVED.has(ns) || ns === SLICC || ns === SLICC_FS || ns === SLICC_TTY)
      throw new Error(`the imports module may not define ${ns}`);
  }
  const imports: Record<string, Record<string, WebAssembly.ImportValue>> = Object.assign(
    Object.create(null),
    program,
    {
      [SLICC]: { ...slicc },
      [SLICC_FS]: { ...sliccFs },
      [SLICC_TTY]: { ...sliccTty },
      [PREVIEW1]: preview1,
      ...(wasix ? { [WASIX]: { ...wasix } } : {}),
      ...(threads ? { wasi: { 'thread-spawn': (arg: number) => threads.spawn(arg) } } : {}),
    }
  );
  for (const imp of WebAssembly.Module.imports(module)) {
    const ns = (imports[imp.module] ??= Object.create(null));
    if (imp.name in ns) continue;
    if (imp.kind === 'memory' && memory) ns[imp.name] = memory;
    else if (imp.module === 'wasi' && imp.name === 'thread-spawn') ns[imp.name] = () => -1;
    else if (imp.kind === 'function') ns[imp.name] = enosys(imp.module, imp.name, foreign);
  }
  return imports;
}

export const LEAST_MAXIMUM_PAGES = 16384;

function newImportedMemory({ initial, shared, ...spec }: ImportedMemory): WebAssembly.Memory {
  for (let maximum = spec.maximum ?? 65536; ; maximum = Math.ceil(maximum / 2)) {
    try {
      return new WebAssembly.Memory({ initial, maximum, shared });
    } catch (err) {
      if (!(err instanceof RangeError)) throw err;
      const half = maximum / 2;
      if (half < LEAST_MAXIMUM_PAGES || half < initial)
        throw new RangeError(`Cannot allocate Wasm memory (${err.message})`);
    }
  }
}

export function createImportedMemory(
  spec: ImportedMemory | undefined,
  copy?: Uint8Array
): WebAssembly.Memory | undefined {
  if (!spec) return undefined;
  const memory = newImportedMemory(spec);
  if (copy) fillMemory(memory, copy);
  return memory;
}

function restoreExportedMemory(
  instance: WebAssembly.Instance,
  imported: WebAssembly.Memory | undefined,
  init: WasmProcessInitMsg
): void {
  if (imported || !init.fork?.wasi) return;
  fillMemory(instance.exports.memory as WebAssembly.Memory, init.fork.memory);
  init.fork.memory = new Uint8Array(0);
}

function fillMemory(memory: WebAssembly.Memory, copy: Uint8Array): void {
  const pages = copy.byteLength / 65536 - memory.buffer.byteLength / 65536;
  if (pages > 0) memory.grow(pages);
  new Uint8Array(memory.buffer).set(copy);
}

function sizeOf(main: { memory?: WebAssembly.Memory }): () => number {
  return () => main.memory?.buffer.byteLength ?? 0;
}

function memoryOf(
  instance: WebAssembly.Instance,
  imported: WebAssembly.Memory | undefined
): WebAssembly.Memory | undefined {
  return imported ?? (instance.exports.memory as WebAssembly.Memory | undefined);
}

export type TransportFactory = (
  sab: SharedArrayBuffer,
  port: SabPostLike,
  memory?: () => number
) => SyncSabTransport;

const sabTransport: TransportFactory = (sab, port, memory) =>
  createSyncSabTransport(sab, port, memory ? { memory } : {});

function kernelOf(
  init: {
    sab: SharedArrayBuffer;
    argv0: string;
    fork?: ForkState;
    signals?: SharedArrayBuffer;
  },
  port: SabPostLike,

  hooks: SignalHooks = { masks: () => null, raise: () => {} },
  memory?: () => number,
  transports: TransportFactory = sabTransport
) {
  const raw = transports(init.sab, port, memory);
  const header = new Int32Array(init.sab, 0, SAB_HEADER_I32);
  const held = 'thread' in init || init.fork !== undefined;
  const process = init.signals && new Int32Array(init.signals, 0, SAB_HEADER_I32);
  const gate = new SignalGate(raw, header, hooks, held, process);
  const rootWalk = new ProcRootWalk(gate.transport());
  const transport = rootWalk.transport;
  const sys = kernelSys(transport);
  const call = (req: WasmSyscall) => kernelResult(transport, req);
  const say = (text: string) => sys.write(2, encodeName(`${init.argv0}: ${text}\n`));
  const published = raw.publish && (() => raw.publish?.());
  return { transport, sys, call, say, gate, published, rootWalk };
}

function kernelResult(transport: SyncSabTransport, req: WasmSyscall | SpawnSetupCall): unknown {
  const r: SyncFsResult = transport.call(req, Infinity, req.op);
  if (!r.ok) throw new SyscallError(r.errno);
  return r.kind === 'json' ? r.json : r.kind === 'bytes' ? r.bytes : undefined;
}

function processFs(
  transport: SyncSabTransport,
  init: Parameters<typeof ownersOf>[0],
  call: (req: WasmSyscall) => unknown,
  pid: number,
  rootWalk: ProcRootWalk | undefined,
  ids?: Int32Array,
  stats?: WasiStats
) {
  const fs = traced(
    stats,
    'fs',
    createSyncFsSabBridge(transport, { ...ownersOf(init), direct: true })
  );
  return ptsBridge(
    sysfsBridge(
      procfsBridge(cachingBridge(fs, undefined, ids), procTree(call, pid), undefined, rootWalk),
      devNodes(call)
    ),
    call
  );
}

export function wireSpawnSetup(
  host: WasiHost,
  transport: SyncSabTransport,
  init: Parameters<typeof ownersOf>[0]
) {
  host.spawnSetup = (attrs, cwd) => {
    const scoped: SyncSabTransport = {
      call: (step, timeout, label, transfer, sink) =>
        transport.call({ op: 'spawn-step', step }, timeout, label, transfer, sink),
    };
    const call = (req: WasmSyscall) => kernelResult(scoped, req);
    const { args, env } = host.o;
    const pid = kernelResult(transport, { op: 'spawn-enter', attrs, cwd }) as number;
    const close = () => void kernelResult(transport, { op: 'spawn-leave' });
    try {
      const view = new WasiHost({
        args,
        env,
        cwd,
        pid,
        kernel: { sys: kernelSys(scoped), call },
        fs: processFs(scoped, init, call, pid, host.o.rootWalk),
      });
      view.spawnOperand = (path, purpose) =>
        kernelResult(transport, {
          op: 'spawn-step',
          step: { op: 'spawn-operand', path, purpose },
        }) as SpawnOperand;
      view.spawnSelect = () =>
        void kernelResult(transport, { op: 'spawn-step', step: { op: 'spawn-select' } });
      return {
        host: view,
        directory: (next, live) =>
          kernelResult(transport, {
            op: 'spawn-step',
            step: { op: 'spawn-directory', ...(next ? { next } : {}), ...(live && { live: true }) },
          }) as string,
        close,
      };
    } catch (err) {
      close();
      throw err;
    }
  };
}

function traced<T extends object>(stats: WasiStats | undefined, tag: string, table: T): T {
  return stats ? stats.wrap(tag, table) : table;
}

function timedCalls(stats: WasiStats, call: (req: WasmSyscall) => unknown) {
  return (req: WasmSyscall): unknown => stats.time(`kernel.${req.op}`, () => call(req));
}

function report(stats: WasiStats, sys: { write(fd: number, bytes: Uint8Array): unknown }): void {
  stats.phase('run');
  try {
    sys.write(2, new TextEncoder().encode(stats.report()));
  } catch {}
}

const START_STACK = 0;
const START_STACK_SIZE = 56;

const importsFrom = (module: WebAssembly.Module, name: string): boolean =>
  WebAssembly.Module.imports(module).some((i) => i.module === name);

function settlingOf(module: WebAssembly.Module, port: SabPostLike): WasiHost['settle'] {
  if (!isWasix(module) && !importsFrom(module, 'slicc_fs')) return undefined;
  return (id, how) => port.postMessage({ type: WASM_SETTLE, id, how });
}

function isWasix(module: WebAssembly.Module): boolean {
  return importsFrom(module, WASIX);
}

function settlePwd(
  host: WasiHost,
  module: WebAssembly.Module,
  fork: WasiForkState | undefined,
  threads: WasiThreads | undefined
): void {
  const names = new Set(WebAssembly.Module.imports(module).map((i) => i.name));
  if (!names.has('environ_get') && !names.has('environ_sizes_get')) return;
  host.pwd = fork ? fork.pwd : host.startPwd(names.has('getcwd'));
  if (threads) threads.pwd = host.pwd;
}

const MIN_THREAD_STACK = 4096;
const START_ARGS_SLACK = 64;

export function threadStackLow(
  mem: Pick<WasiMemory, 'reaches' | 'view'>,
  start: number
): number | undefined {
  if (start < 0 || !mem.reaches(start + START_ARGS_SLACK)) return undefined;
  const memory = mem.view();
  const stack = memory.getUint32(start + START_STACK, true);
  const size = memory.getUint32(start + START_STACK_SIZE, true);
  if (size < MIN_THREAD_STACK || size > stack) return undefined;
  if (stack % 16 !== 0 || stack > start + START_ARGS_SLACK || stack + START_ARGS_SLACK < start) {
    return undefined;
  }
  return stack - size;
}

function ownStack(
  driver: AsyncifyDriver,
  instance: WebAssembly.Instance,
  linked: WebAssembly.Global | undefined,
  low: number
): boolean {
  const own = instance.exports.__stack_pointer;
  const pointer = own instanceof WebAssembly.Global ? own : linked;
  if (!pointer) return false;
  driver.useThreadStack(pointer, low);
  return true;
}

function untilDone(run: () => void, driver: AsyncifyDriver): void {
  do run();
  while (driver.resume());
}

function threadStart(instance: WebAssembly.Instance): (tid: number, arg: number) => void {
  return reentered(instance.exports.wasi_thread_start as (tid: number, arg: number) => void);
}

function spawnsThreads(module: WebAssembly.Module): boolean {
  return WebAssembly.Module.imports(module).some(
    (i) =>
      (i.module === 'wasi' && i.name === 'thread-spawn') ||
      (i.module === WASIX && i.name === 'thread_spawn_v2')
  );
}

async function instantiate(
  host: WasiHost,
  module: WebAssembly.Module,
  memory: WebAssembly.Memory | undefined,
  threads: WasiThreads | undefined,
  {
    thread = false,
    forked,
    stats,
    signals,
    program,
    foreign,
    path,
  }: {
    thread?: boolean;
    forked?: Pick<WasiForkState, 'tls' | 'modules'> | undefined;
    stats?: WasiStats;
    signals?: WasiSignals;
    program?: ProgramOption;
    foreign?: ForeignResults | undefined;
    path?: string | undefined;
  } = {}
): Promise<{
  instance: WebAssembly.Instance;
  driver: AsyncifyDriver;
  linkedStack: WebAssembly.Global | undefined;
}> {
  const driver = new AsyncifyDriver(host.mem);
  const wasixHost = isWasix(module) ? new WasixHost(host, driver, module) : undefined;
  if (wasixHost) {
    wasixHost.threads = threads;
    wasixHost.signals = signals;
  }
  let preview1: Record<string, WasiFunction> = traced(stats, 'wasi', {
    ...host.imports(),
    ...wasixHost?.preview1(),
  });
  let wasix = wasixHost && traced(stats, 'wasix', wasixHost.imports());

  const info = dylinkInfo(module);
  const sync: LinkSync | undefined =
    info && memory
      ? new LinkSync(
          new WasixLinker(
            memory,
            info,
            linkerHost(host, (): WebAssembly.Imports => imports),
            thread
          ),
          (req) => host.o.kernel.call(req),
          threads
        )
      : undefined;
  if (sync) {
    ({ preview1, wasix } = sync.guard(preview1, wasix));
    if (wasixHost) {
      wasixHost.linker = sync.linker;
      wasixHost.types = sync.linker.types;
    }

    if (threads) {
      sync.linker.cache = threads.received;
      threads.modules = () => sync.linker.compiled();
    }
  }
  let instance: WebAssembly.Instance | undefined;
  const extra = program?.(
    () => memory ?? (instance?.exports.memory as WebAssembly.Memory),
    () => instance
  );
  const slicc = traced(stats, 'slicc', {
    ...host.sliccImports(),
    ...wasixHost?.sliccSpawn(),
    ...(importsLoopCheck(module)
      ? { [LOOP_CHECK]: loopCheck(host, driver, catchUpFirst(host, sync)) }
      : {}),
  });
  const sliccFs = traced(stats, 'slicc_fs', host.sliccFsImports());
  const sliccTty = traced(stats, 'slicc_tty', host.sliccTtyImports());
  const hostImports = linkImports(
    module,
    preview1,
    wasix,
    memory,
    threads,
    extra,
    foreign,
    slicc,
    sliccFs,
    sliccTty
  );
  deliverAll(hostImports, host, driver, catchUpFirst(host, sync));
  const imports: WebAssembly.Imports = sync
    ? merge(hostImports, sync.linker.mainImports(module))
    : hostImports;
  instance = await WebAssembly.instantiate(module, imports);
  stats?.phase('instantiate');
  const exports = instance.exports as { memory?: WebAssembly.Memory };
  host.mem.bind(memory ?? (exports.memory as WebAssembly.Memory));
  if (wasixHost) {
    const table = sync?.linker.table ?? exportedTable(instance);
    wasixHost.table = table;
    if (path !== undefined) {
      const read = linkerHost(host, () => ({})).read;
      wasixHost.types.register(() => read(path), instance, table, sync ? TABLE_BASE : 0);
    }
  }
  if (sync) bindLinker(host, sync, instance, { thread, forked, path });
  if (sync && !thread) driver.useStack(sync.linker.stackPointer, sync.linker.stackLow);
  return { instance, driver, linkedStack: sync?.linker.stackPointer };
}

function bindLinker(
  host: WasiHost,
  sync: LinkSync,
  instance: WebAssembly.Instance,
  at: {
    thread: boolean;
    forked: Pick<WasiForkState, 'tls' | 'modules'> | undefined;
    path: string | undefined;
  }
): void {
  sync.linker.bindMain(
    instance,
    !at.thread && !at.forked,
    host.workingDir(),
    at.path,
    libraryPath(host.o.env.LD_LIBRARY_PATH)
  );
  host.linkedTls = () => sync.linker.tlsBases();
  host.linkedModules = () => sync.linker.compiled();
  if (at.forked) {
    sync.linker.forkedTls = new Map(at.forked.tls ?? []);
    sync.linker.cache = at.forked.modules;
  }
  if (at.thread || at.forked) {
    sync.catchUp();
    sync.linker.bindReplay();
  }
}

export function procTree(call: (req: WasmSyscall) => unknown, pid: number): ProcTree {
  return new ProcTree(
    {
      fdList: () => (call({ op: 'fd-list' }) as { fd: number }[]).map(({ fd }) => fd),
      procList: (messages) =>
        call({ op: 'proc-list', ...(messages && { messages }) }) as ProcessListing,
      mountList: () => call({ op: 'mount-list' }) as MountLine[],
      binfmtList: () => call({ op: 'binfmt-list' }) as BinfmtLine[],
    },
    pid
  );
}

function devNodes(call: (req: WasmSyscall) => unknown): () => DeviceNodeInfo[] {
  return () => call({ op: 'fd-dev-nodes' }) as DeviceNodeInfo[];
}

function exportedTable(instance: WebAssembly.Instance): WebAssembly.Table | undefined {
  const table = instance.exports.__indirect_function_table;
  return table instanceof WebAssembly.Table ? table : undefined;
}

export function linkerHost(host: WasiHost, imports: () => WebAssembly.Imports): LinkerHost {
  const open = (path: string) => host.o.fs.readFile(path) as Uint8Array<ArrayBuffer>;
  return {
    secure: host.o.checkedLibraries === 'secure',
    image: (bytes) =>
      LOOP_CHECK in (imports()[SLICC] ?? {}) ? (withLoopChecks(bytes) ?? bytes) : bytes,
    read: (path) => {
      try {
        return open(path);
      } catch {
        return undefined;
      }
    },
    open,
    hostImports: () => {
      const { env: _env, 'GOT.mem': _mem, 'GOT.func': _func, ...rest } = imports();
      return rest;
    },
    real: (path) => physicalPath(host.o.fs, path),
    resolve: (path) => realFile(host.o.fs, path),
    isDirectory: (path) => {
      try {
        return host.o.fs.stat(physical(host.o.fs, path, true)).isDirectory === true;
      } catch {
        return false;
      }
    },
    allowed: (asked, real, rootOnly) =>
      !host.o.checkedLibraries ||
      host.o.kernel.call({
        op: 'dl-allowed',
        asked,
        real,
        ...(rootOnly ? { rootOnly: true as const } : {}),
      }) === true,
  };
}

function merge(
  base: WebAssembly.Imports,
  extra: Record<string, Record<string, WebAssembly.ImportValue>>
): WebAssembly.Imports {
  const out: WebAssembly.Imports = { ...base };
  for (const [ns, values] of Object.entries(extra)) out[ns] = { ...base[ns], ...values };
  return out;
}

export class LinkSync {
  private count = 0;
  private gen = 0;
  private readonly own = new Set<number>();

  readonly linker: WasixLinker;
  private readonly call: (req: WasmSyscall) => unknown;
  private readonly ids: Int32Array | undefined;
  private readonly owner: number;
  constructor(
    linker: WasixLinker,
    call: (req: WasmSyscall) => unknown,
    threads: Pick<WasiThreads, 'ids' | 'tid'> | undefined
  ) {
    this.linker = linker;
    this.call = call;
    this.ids = threads?.ids;
    this.owner = threads?.tid ?? 0;
    linker.publisher = (record) => this.publish(record);
    linker.indices = {
      reserve: (floor, size) => this.call({ op: 'dl-reserve', floor, size }) as number,
      load: (floor, size) =>
        this.call({ op: 'dl-load-reserve', floor, size }) as { base: number; handle: number },
      lock: () => {
        this.call({ op: 'dl-lock', owner: this.owner });
        try {
          this.catchUp();
        } catch (e) {
          this.call({ op: 'dl-unlock', owner: this.owner });
          throw e;
        }
      },
      unlock: () => this.call({ op: 'dl-unlock', owner: this.owner }),
      allocate: (floor) => {
        const index = this.call({ op: 'dl-closure', floor }) as number;
        this.catchUp();
        this.bump();
        return index;
      },
      free: (index) => {
        this.call({ op: 'dl-closure-free', index });
        this.bump();
      },
    };
  }

  private bump(): void {
    if (this.ids) Atomics.add(this.ids, DL_GEN, 1);
  }

  private publish(record: LinkRecord): void {
    const from = this.count;
    const since = this.call({ op: 'dl-log', append: record, from }) as LinkRecord[];
    this.own.add(from + since.length - 1);
    this.apply(since, from);
    this.bump();
    this.catchUp();
  }

  private apply(records: readonly LinkRecord[], from: number): void {
    for (const [i, record] of records.entries()) {
      const at = from + i;
      if (at < this.count) continue;
      if (!this.own.delete(at)) this.linker.replay(record);
      this.count = Math.max(this.count, at + 1);
    }
  }

  current(): void {
    if (this.ids && Atomics.load(this.ids, DL_GEN) !== this.gen) this.catchUp();
  }

  catchUp(): void {
    for (;;) {
      const gen = this.ids ? Atomics.load(this.ids, DL_GEN) : 0;
      const from = this.count;
      this.apply(this.call({ op: 'dl-log', from }) as LinkRecord[], from);
      if (!this.ids || Atomics.load(this.ids, DL_GEN) === gen) {
        this.gen = gen;
        return;
      }
    }
  }

  guard(
    preview1: Record<string, WasiFunction>,
    wasix: Record<string, WasiFunction> | undefined
  ): { preview1: Record<string, WasiFunction>; wasix: Record<string, WasiFunction> | undefined } {
    const ids = this.ids;
    if (!ids) return { preview1, wasix };
    const wrap = (table: Record<string, WasiFunction>) =>
      Object.fromEntries(
        Object.entries(table).map(([name, fn]) => [
          name,
          ((...args: never[]) => {
            this.current();
            const result = fn(...args);
            this.current();
            return result;
          }) as WasiFunction,
        ])
      );
    return { preview1: wrap(preview1), wasix: wasix && wrap(wasix) };
  }
}

const DL_GEN = 3;

function descriptors(
  init: WasmProcessInitMsg,
  fork: WasiForkState | undefined,
  threads: WasiThreads | undefined
): Pick<WasiHostOptions, 'shared' | 'forked' | 'inherited' | 'preopenRoot'> {
  if (fork?.shared && threads) return { shared: threads.ids };
  if (fork) return { forked: { fds: fork.fds, cloexec: fork.cloexec } };
  return { inherited: init.fds ?? [], ...(init.program.preopenRoot ? { preopenRoot: true } : {}) };
}

function ownersOf(init: { owners?: boolean; links?: boolean; changes?: SharedArrayBuffer }): {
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

function heldOf(
  init: { held?: HeldCwdInit; cwd: string },
  call: (req: WasmSyscall) => unknown
): { held?: HeldCwd } {
  const { held } = init;
  if (!held) return {};
  const ask = () => call({ op: 'cwd-check' }) as CwdAnswer;
  return { held: new HeldCwd(held.sab, held.slot, ask, { ...held, path: init.cwd }) };
}

function mainThreads(
  port: SabPostLike,
  module: WebAssembly.Module,
  memory: WebAssembly.Memory | undefined,
  cap: number,
  signals: WasiSignals
): WasiThreads | undefined {
  if (!(memory?.buffer instanceof SharedArrayBuffer) || !spawnsThreads(module)) return undefined;
  const threads = new WasiThreads(port, memory, cap, MAIN_TID);
  signals.share(threads.ids);
  return threads;
}

function startupFailure(error: unknown, say: (message: string) => void): undefined {
  if (!(error instanceof StartupDlError)) throw error;
  say(error.message);
  return undefined;
}

export interface WasiProcessHost {
  transport?: TransportFactory;
  threadCap?: number;
  futexes?: Futexes;
  imports?: CreateImports;
}

function restoreSignals(signals: WasiSignals, state: WasiSignalState | undefined): void {
  if (!state) return;
  signals.restore(state);
  signals.startedIgnoring = state.startedIgnoring ?? 0;
}

function sharedMemory(init: WasmProcessInitMsg, port: SabPostLike): WebAssembly.Memory | undefined {
  const { fork } = init;
  const memory = createImportedMemory(init.program.memory, fork?.wasi ? fork.memory : undefined);
  if (memory && fork) fork.memory = new Uint8Array(0);
  if (memory) port.postMessage({ type: WASM_PROCESS_READY });
  return memory;
}

export async function runWasiProcess(
  init: WasmProcessInitMsg,
  port: SabPostLike,
  given: WasiProcessHost = {}
): Promise<number> {
  captureBacktraces(init.env);

  const signals = new WasiSignals(
    takeDefault((req) => call(req), init.pid),
    (code) => {
      throw new WasiExit(code);
    }
  );
  const main: { memory?: WebAssembly.Memory } = {};
  const {
    transport,
    sys,
    call: kernelCall,
    say,
    gate,
    published,
    rootWalk,
  } = kernelOf(init, port, signals, sizeOf(main), given.transport);
  const { module } = init.program;
  const refused = unsupportedImport(
    module,
    init.program.memory,
    init.program.imports !== undefined,
    init.program.foreign
  );
  if (refused) {
    say(refused);
    return 126;
  }
  const fork = init.fork?.wasi;
  const memory = sharedMemory(init, port);
  const id = identify(transport, init);

  const stats = init.env.SLICC_WASI_STATS === '1' ? new WasiStats() : undefined;
  const call = stats ? timedCalls(stats, kernelCall) : kernelCall;
  const cap = given.threadCap ?? threadCap(init.env);
  const threads = mainThreads(port, module, memory, cap, signals);
  const host = new WasiHost({
    args: [init.argv0, ...init.args],
    env: init.env,
    cwd: fork?.cwd ?? init.cwd,
    checkedLibraries: init.program.checkedLibraries,
    pid: id.pid,
    ppid: id.ppid,
    parent: () => identify(transport, init).ppid,
    kernel: { sys: traced(stats, 'kernel', sys), call },
    rootWalk,
    fs: processFs(transport, init, call, id.pid, rootWalk, threads?.ids, stats),
    ...descriptors(init, fork, threads),
    ...heldOf(init, call),
    ...(threads ? { credGen: threads.ids } : {}),
  }).attach();
  settlePwd(host, module, fork, threads);
  wireSpawnSetup(host, transport, init);
  if (given.futexes) host.futexes = given.futexes;
  host.sigmask = sigmaskOf(module, init.sab, gate, threads, undefined, published);
  if (threads) {
    threads.beforeSpawn = () => {
      if (!host.fds.isShared) host.fds.share(threads.ids, false);
    };
  }
  host.settle = settlingOf(module, port);
  const program = await programImports(init.program, host, transport, MAIN_TID, given.imports);
  const linked = await instantiate(host, module, memory, threads, {
    forked: fork,
    stats,
    signals,
    foreign: init.program.foreign,
    path: init.program.path,
    ...(program ? { program } : {}),
  }).catch((error: unknown) => startupFailure(error, say));
  if (!linked) return 127;
  const { instance, driver, linkedStack } = linked;
  restoreExportedMemory(instance, memory, init);
  main.memory = memoryOf(instance, memory);
  publishMemory(init.sab, sizeOf(main)());
  port.postMessage({ type: WASM_PROCESS_READY });
  signals.bind(instance.exports);
  if (importsSigactionHook(module)) signals.useHook();
  restoreSignals(signals, fork?.signals);
  host.signals = signals;
  wireSignals(host, gate);
  host.onRaise = (sig) => signals.raised(sig);
  host.muted = (fd, data) => signals.muted(fd, data);
  const exports = instance.exports as { _start: () => void };
  driver.bind(instance.exports);
  const entry = fork?.entry;
  if (entry) {
    ownStack(driver, instance, linkedStack, entry.low);
    host.threadEntry = entry;
  }
  const run = entry
    ? () => threadStart(instance)(entry.tid, entry.arg)
    : () => reentered(exports._start)();
  try {
    gate.release();
    if (fork) driver.startChild(fork);

    untilDone(run, driver);
    return 0;
  } catch (e) {
    if (e instanceof WasiExit) return e.code;
    if (!(e instanceof WebAssembly.RuntimeError)) throw e;
    try {
      say(trapReport(e, init, host, ''));
    } catch {
      throw new Error(`${init.argv0}: wasm trap: ${e.message}`);
    }
    return TRAPPED;
  } finally {
    gate.finish();
    host.flushAll();
    if (stats) report(stats, sys);
  }
}

const BACKTRACE_FRAMES = 40;

export function trapMessage(
  e: WebAssembly.RuntimeError,
  env: Readonly<Record<string, string>>,
  where = '',
  name?: (index: number) => string | undefined
): string {
  const head = `wasm trap${where}: ${e.message}`;
  if (env.SLICC_WASM_BACKTRACE !== '1') return head;
  const lines = (rawStack(e) ?? '').split('\n');

  const main = name && mainModule(lines);

  const frames: string[] = [];
  const shown = lines
    .filter((line) => /^\s+at .*wasm:\/\/wasm\//.test(line))
    .slice(0, BACKTRACE_FRAMES);
  for (const line of shown) frames.push(name && main ? nameFrame(line, main, name) : line);
  return frames.length ? `${head}\n${frames.join('\n')}` : head;
}

function trapReport(
  e: WebAssembly.RuntimeError,
  init: { env: Readonly<Record<string, string>>; program: WasmProgram; argv0: string },
  host: WasiHost,
  where: string
): string {
  const warned: string[] = [];
  const message = trapMessage(e, init.env, where, programNames(host, init.program, warned));
  return [...warned, message].join(`\n${init.argv0}: `);
}

function programNames(
  host: WasiHost,
  program: WasmProgram,
  warned: string[]
): ((index: number) => string | undefined) | undefined {
  const path = program.names;
  if (path === undefined) return undefined;
  const read = (p: string) => host.o.fs.readFile(p);
  const listed = WebAssembly.Module.imports(program.module).filter((i) => i.kind === 'function');
  const check = listed.findIndex((i) => i.module === SLICC && i.name === LOOP_CHECK);
  const imported = listed.filter((_, i) => i !== check);
  const names = sidecarNames(read, path, {
    functions: () => imported.length + definedFunctions(read(program.path as string)),
    warn: (line) => warned.push(line),
  });
  if (check < 0) return names;
  return (index) => (index === check ? LOOP_CHECK : names(index > check ? index - 1 : index));
}

async function programImports(
  program: WasmProgram,
  host: WasiHost,
  transport: { call(req: WasmSyscall, timeoutMs: number, label: string): SyncFsResult },
  tid: number,
  given?: CreateImports
): Promise<ProgramOption | undefined> {
  if (program.imports === undefined) return undefined;
  const create = given ?? (await loadImports(program.imports));
  const raw: Raw = (req) => transport.call(req as WasmSyscall, Number.POSITIVE_INFINITY, req.op);
  return (memory, instance) => create(importsContext({ host, raw, tid, memory, instance }));
}

export function captureBacktraces(env: Readonly<Record<string, string>>): void {
  if (env.SLICC_WASM_BACKTRACE !== '1') return;

  const v8 = Error as ErrorConstructor & { stackTraceLimit?: number };
  v8.stackTraceLimit = Math.max(v8.stackTraceLimit ?? 0, BACKTRACE_FRAMES + 20);
}

export async function runWasiThread(
  init: WasmThreadInitMsg,
  port: SabPostLike,
  given: WasiProcessHost = {}
): Promise<void> {
  captureBacktraces(init.env);
  const { thread } = init;
  const kernelFor = (hooks: SignalHooks) => kernelOf(init, port, hooks, undefined, given.transport);
  const { transport, sys, call, say, gate, published, rootWalk } = kernelFor({
    masks: () => signals.hookedMasks(),
    raise: (sig) => signals.raise(sig),
  });
  const signals = new WasiSignals(takeThreadDefault(call, init.pid));
  const cap = given.threadCap ?? threadCap(init.env);
  const threads = new WasiThreads(port, thread.memory, cap, thread.tid, thread.ids);
  signals.share(threads.ids);
  threads.received = thread.modules;
  const id = identify(transport, init);
  const host = new WasiHost({
    args: [init.argv0, ...init.args],
    env: init.env,
    cwd: init.cwd,
    checkedLibraries: init.program.checkedLibraries,
    pid: id.pid,
    ppid: id.ppid,
    parent: () => identify(transport, init).ppid,
    kernel: { sys, call },
    rootWalk,
    fs: processFs(transport, init, call, id.pid, rootWalk, threads.ids),
    shared: threads.ids,
    ...heldOf(init, call),
  }).attach();
  wireSpawnSetup(host, transport, init);
  host.tid = thread.tid;
  host.pwd = threads.pwd = thread.pwd;
  if (given.futexes) host.futexes = given.futexes;
  host.sigmask = sigmaskOf(init.program.module, init.sab, gate, threads, init.signals, published);

  const program = await programImports(init.program, host, transport, thread.tid, given.imports);
  const { module } = init.program;
  host.settle = settlingOf(module, port);
  const { memory } = thread;
  const { instance, driver, linkedStack } = await instantiate(host, module, memory, threads, {
    thread: true,
    signals,
    foreign: init.program.foreign,
    path: init.program.path,
    ...(program ? { program } : {}),
  });
  signals.bind(instance.exports);
  signals.register(SIGNAL_CALLBACK);
  if (importsSigactionHook(module)) signals.useHook();
  host.signals = signals;
  wireSignals(host, gate);
  host.onRaise = (sig) => signals.raised(sig);
  const low = isWasix(module) ? threadStackLow(host.mem, thread.arg) : undefined;
  if (low !== undefined && ownStack(driver, instance, linkedStack, low)) {
    driver.bind(instance.exports);
    host.threadEntry = { tid: thread.tid, arg: thread.arg, low };
  }
  const start = threadStart(instance);
  gate.release();
  try {
    untilDone(() => start(thread.tid, thread.arg), driver);
    threads.exited();
  } catch (e) {
    if (e instanceof ThreadExit) {
      threads.exited();
      return;
    }
    if (e instanceof WasiExit) {
      port.postMessage({ type: WASM_PROCESS_EXIT, code: e.code });
      return;
    }
    if (e instanceof WebAssembly.RuntimeError) {
      try {
        say(trapReport(e, init, host, ` in thread ${thread.tid}`));
      } catch {}
      port.postMessage({ type: WASM_PROCESS_EXIT, code: TRAPPED });
      return;
    }
    throw e;
  }
}
