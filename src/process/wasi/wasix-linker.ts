import { longParent, PATH_MAX, storedSize } from '../../fs/limits.ts';
import { type DylinkInfo, dylinkInfo } from './dylink.ts';
import { E, wasiErrnoOf } from './wasi-abi.ts';
import { reseatTls } from './wasix-fork.ts';
import { type Scalar, Trampolines } from './wasix-trampoline.ts';
import { FuncTypes } from './wasm-functypes.ts';

export const TABLE_BASE = 1;
const PAGE = 65536;

export const STACK_SIZE = 8 * 1024 * 1024;

const LIBRARY_DIRS = ['/lib', '/usr/lib', '/usr/local/lib'];

function expandOrigin(entry: string, dir: string): string {
  return entry.replace(/\$(?:ORIGIN\b|\{ORIGIN\})/g, () => dir);
}

export type LinkRecord =
  | {
      kind: 'load';
      handle: number;
      path: string;
      memoryBase: number;
      tableBase: number;
      needed?: number[];
    }
  | { kind: 'slot'; index: number; handle: number; name: string }
  | { kind: 'closure'; index: number }
  | { kind: 'closure-free'; index: number }
  | {
      kind: 'closure-prepare';
      index: number;
      backing: number;
      userData: number;
      params: Scalar[];
      results: Scalar[];
    };

export interface LinkerHost {
  read(path: string): Uint8Array<ArrayBuffer> | undefined;

  open(path: string): Uint8Array<ArrayBuffer>;

  hostImports(module: WebAssembly.Module): WebAssembly.Imports;

  real?(path: string): string;

  resolve(path: string): string;

  isDirectory(path: string): boolean;

  allowed(asked: string, real: string): boolean;
}

interface Linked {
  handle: number;
  path: string;
  module: WebAssembly.Module;
  info: DylinkInfo;
  instance: WebAssembly.Instance;
  memoryBase: number;
  tableBase: number;

  needed: number[];
}

export class DlError extends Error {
  readonly errno: number;

  constructor(message: string, errno: number = E.NOEXEC) {
    super(message);
    this.errno = errno;
  }
}

function codeOf(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code !== 'string') throw e;
  return code;
}

const OPEN_ERRORS: Readonly<Record<string, string>> = {
  EACCES: 'Permission denied',
  ENOENT: 'No such file or directory',
  ENOTDIR: 'Not a directory',
  ELOOP: 'Too many levels of symbolic links',
  ENAMETOOLONG: 'File name too long',
  EISDIR: 'Is a directory',
  EIO: 'Input/output error',
};

function openError(name: string, code: string): DlError {
  if (code === 'EISDIR')
    return new DlError(`${name}: cannot read file data: Is a directory`, E.ISDIR);
  return new DlError(
    `${name}: cannot open shared object file: ${OPEN_ERRORS[code] ?? code}`,
    wasiErrnoOf(code)
  );
}

const PASSED: ReadonlySet<string> = new Set(['ENOENT', 'EACCES', 'ENOTDIR']);

interface Found {
  asked: string;
  real: string;
}

type Candidate = Found | { code: string; ends: boolean };

export class WasixLinker {
  readonly table: WebAssembly.Table;
  readonly stackPointer: WebAssembly.Global;
  readonly memoryBase: number;
  readonly stackLow: number;
  readonly stackHigh: number;
  private readonly cLongjmp: WebAssembly.Tag;
  private readonly cppException: WebAssembly.Tag;
  private main: WebAssembly.Instance | undefined;
  private readonly modules = new Map<number, Linked>();

  forkedTls: Map<number, number> | undefined;
  private readonly byPath = new Map<string, Linked>();

  private mainGot: Array<() => void> = [];
  private readonly slots = new Map<unknown, number>();
  private nextHandle = 1;

  publisher: ((record: LinkRecord) => void) | undefined;

  indices:
    | {
        reserve(floor: number, size: number): number;
        load(floor: number, size: number): { base: number; handle: number };
        lock(): void;
        unlock(): void;
        allocate(floor: number): number;
        free(index: number): void;
      }
    | undefined;

  types = new FuncTypes();

  readonly trampolines = new Trampolines();

  private readonly memory: WebAssembly.Memory;
  private readonly host: LinkerHost;
  constructor(
    memory: WebAssembly.Memory,
    mainInfo: DylinkInfo,
    host: LinkerHost,

    thread = false
  ) {
    this.memory = memory;
    this.host = host;
    this.memoryBase = Math.max(1, 2 ** mainInfo.memoryAlign);
    this.stackLow = align(this.memoryBase + mainInfo.memorySize, 1024);
    this.stackHigh = this.stackLow + STACK_SIZE;
    if (!thread) growTo(memory, this.stackHigh);
    this.table = new WebAssembly.Table({
      element: 'anyfunc',
      initial: TABLE_BASE + mainInfo.tableSize,
    });
    this.stackPointer = new WebAssembly.Global(
      { value: 'i32', mutable: true },
      thread ? 0 : this.stackHigh
    );
    const tag = () =>
      new (
        WebAssembly as unknown as { Tag: new (t: { parameters: string[] }) => WebAssembly.Tag }
      ).Tag({
        parameters: ['i32'],
      });
    this.cLongjmp = tag();
    this.cppException = tag();
  }

  mainImports(module: WebAssembly.Module): Record<string, Record<string, WebAssembly.ImportValue>> {
    const i32 = (v: number) => new WebAssembly.Global({ value: 'i32', mutable: false }, v);
    const got = (v: number) => new WebAssembly.Global({ value: 'i32', mutable: true }, v);
    const env: Record<string, WebAssembly.ImportValue> = {
      memory: this.memory,
      __indirect_function_table: this.table,
      __stack_pointer: this.stackPointer,
      __memory_base: i32(this.memoryBase),
      __table_base: i32(TABLE_BASE),
      __c_longjmp: this.cLongjmp as unknown as WebAssembly.ImportValue,
      __cpp_exception: this.cppException as unknown as WebAssembly.ImportValue,
    };
    const gotMem: Record<string, WebAssembly.Global> = {
      __stack_high: got(this.stackHigh),
      __stack_low: got(this.stackLow),
      __heap_base: got(this.stackHigh),
    };
    const gotFunc: Record<string, WebAssembly.Global> = {};
    this.mainGot = [];

    for (const imp of WebAssembly.Module.imports(module)) {
      if (imp.module === 'env' && imp.kind === 'function' && !(imp.name in env)) {
        env[imp.name] = this.functionImport(imp.name);
      } else if (imp.module === 'GOT.func' || (imp.module === 'GOT.mem' && !(imp.name in gotMem))) {
        const g = got(0);
        (imp.module === 'GOT.func' ? gotFunc : gotMem)[imp.name] = g;
        const kind = imp.module;
        this.mainGot.push(() => {
          g.value = kind === 'GOT.func' ? this.slotOrNull(imp.name) : this.addressOrNull(imp.name);
        });
      }
    }
    return { env, 'GOT.mem': gotMem, 'GOT.func': gotFunc };
  }

  bindMainGot(): void {
    for (const resolve of this.mainGot) resolve();
  }

  bindMain(instance: WebAssembly.Instance, relocate: boolean): void {
    this.main = instance;

    if (relocate) call(instance, '__wasm_apply_data_relocs');
  }

  mainPath: string | undefined;

  private isMain(path: string): boolean {
    if (this.mainPath === undefined) return false;
    if (path === this.mainPath) return true;
    const real = this.host.real;
    if (real === undefined) return false;
    try {
      return real(path) === real(this.mainPath);
    } catch {
      return false;
    }
  }

  open(name: string, cwd: string, ldPath: readonly string[]): number {
    const found = this.locate(name, cwd, [ldPath]);
    if (this.isMain(found.real)) return 0;
    this.indices?.lock();
    try {
      return this.load(name, found, cwd, ldPath).handle;
    } finally {
      this.indices?.unlock();
    }
  }

  symbol(handle: number, name: string): number {
    const found =
      handle === 0 ? this.find(name) : this.findIn(this.module(handle), name, new Set());
    if (!found) throw new DlError(`undefined symbol: ${name}`);
    const [owner, value] = found;
    if (typeof value === 'function') return this.slot(value, owner, name);
    if (value instanceof WebAssembly.Global) return this.baseOf(owner) + (value.value as number);
    throw new DlError(`${name} is neither a function nor data`);
  }

  invalid(handle: number): boolean {
    return !this.modules.has(handle);
  }

  cache: Readonly<Record<string, WebAssembly.Module>> | undefined;

  compiled(): Record<string, WebAssembly.Module> {
    const out: Record<string, WebAssembly.Module> = {};
    for (const [path, linked] of this.byPath) out[path] = linked.module;
    return out;
  }

  allocateClosure(): number {
    const index = (this.indices as NonNullable<WasixLinker['indices']>).allocate(this.table.length);
    growTable(this.table, index + 1);
    this.live.add(index);
    return index;
  }

  freeClosure(index: number): void {
    this.indices?.free(index);
    this.live.delete(index);
    this.table.set(index, null);
  }

  private readonly live = new Set<number>();

  prepareClosure(record: Omit<Extract<LinkRecord, { kind: 'closure-prepare' }>, 'kind'>): void {
    if (!this.live.has(record.index)) throw new DlError(`closure ${record.index}: not allocated`);
    const full: LinkRecord = { kind: 'closure-prepare', ...record };
    this.install(full);
    this.publisher?.(full);
  }

  private install(record: Extract<LinkRecord, { kind: 'closure-prepare' }>): void {
    growTable(this.table, record.index + 1);
    const { fn, sig } = this.trampolines.make(record.params, record.results, {
      memory: this.memory,
      table: this.table,
      stackPointer: this.stackPointer,
      backing: record.backing,
      userData: record.userData,
    });
    this.table.set(record.index, fn as never);
    this.types.set(fn, sig);
  }

  private reserveLoad(size: number): { base: number; handle: number } {
    return (
      this.indices?.load(this.table.length, size) ?? {
        base: this.table.length,
        handle: this.nextHandle++,
      }
    );
  }

  private reserve(size: number): number {
    return this.indices?.reserve(this.table.length, size) ?? this.table.length;
  }

  tlsBases(): Array<[number, number]> {
    const bases: Array<[number, number]> = [];
    for (const [handle, linked] of this.modules) {
      const base = linked.instance.exports.__tls_base;
      if (base instanceof WebAssembly.Global) bases.push([handle, base.value as number]);
    }
    return bases;
  }

  private carryTls(linked: Linked): boolean {
    const base = this.forkedTls?.get(linked.handle);
    const global = linked.instance.exports.__tls_base;
    if (base === undefined || !(global instanceof WebAssembly.Global)) return false;
    global.value = base;
    reseatTls(
      linked.instance.exports,
      (at, length) => new Uint8Array(this.memory.buffer, at, length)
    );
    return true;
  }

  replay(record: LinkRecord): void {
    if (record.kind === 'closure') {
      growTable(this.table, record.index + 1);
      this.live.add(record.index);
      return;
    }
    if (record.kind === 'closure-free') {
      this.live.delete(record.index);
      if (record.index < this.table.length) this.table.set(record.index, null);
      return;
    }
    if (record.kind === 'closure-prepare') {
      this.install(record);
      return;
    }
    if (record.kind === 'load') {
      if (this.modules.has(record.handle)) return;
      const linked = this.instantiate(record.path, this.moduleAt(record.path), record, false);
      linked.needed.push(...(record.needed ?? []));
      this.nextHandle = Math.max(this.nextHandle, record.handle + 1);
      return;
    }
    const value =
      record.handle === 0
        ? this.main?.exports[record.name]
        : this.module(record.handle).instance.exports[record.name];
    if (typeof value !== 'function') throw new DlError(`${record.name}: not a function`);
    growTable(this.table, record.index + 1);
    this.table.set(record.index, value);
    this.slots.set(value, record.index);
  }

  private moduleAt(path: string): WebAssembly.Module {
    const cached = this.cache?.[path];
    if (cached) return cached;
    const bytes = this.host.read(this.checked(path, path));
    if (!bytes) throw new DlError(`${path}: gone`);
    return new WebAssembly.Module(bytes);
  }

  private module(handle: number): Linked {
    const m = this.modules.get(handle);
    if (!m) throw new DlError(`invalid handle ${handle}`);
    return m;
  }

  private resolved(path: string, asked: string): string {
    if (storedSize(path) < PATH_MAX) {
      const prefix = longParent(path);
      if (prefix === undefined) return this.host.resolve(asked);
      this.host.resolve(asked.slice(0, asked.length - path.length) + prefix + '.');
    }
    throw Object.assign(new Error('ENAMETOOLONG'), { code: 'ENAMETOOLONG' });
  }

  private locate(name: string, cwd: string, lists: readonly (readonly string[])[]): Found {
    if (name.includes('/')) {
      const asked = name.startsWith('/') ? name : `${cwd}/${name}`;
      let real: string;
      try {
        real = this.resolved(name, asked);
      } catch (e) {
        throw openError(name, codeOf(e));
      }
      return { asked, real: this.checked(asked, real, name) };
    }
    let last = 'ENOENT';
    for (const list of [...lists, LIBRARY_DIRS]) {
      for (const dir of list) {
        const found = this.candidate(dir, name, cwd);
        if ('real' in found) return found;
        last = found.code;
        if (found.ends) break;
      }
    }
    throw openError(name, last);
  }

  private candidate(dir: string, name: string, cwd: string): Candidate {
    const base = dir.replace(/\/+$/, '');
    const entry = dir === '' ? name : `${base}/${name}`;
    const asked = dir.startsWith('/') ? entry : `${cwd}/${entry}`;
    let path: string;
    try {
      path = this.resolved(entry, asked);
    } catch (e) {
      const code = codeOf(e);
      return { code, ends: !PASSED.has(code) && this.existing(base || '/', dir) };
    }
    if (!this.byPath.has(path)) {
      try {
        this.host.open(path);
      } catch (e) {
        const code = codeOf(e);
        if (PASSED.has(code)) return { code, ends: false };
        throw openError(code === 'EISDIR' ? entry : name, code);
      }
    }
    return { asked, real: this.checked(asked, path, name) };
  }

  private existing(base: string, dir: string): boolean {
    return (
      !dir.startsWith('/') ||
      (storedSize(base) < PATH_MAX && longParent(base) === undefined && this.host.isDirectory(base))
    );
  }

  private checked(asked: string, real: string, name = asked): string {
    if (!this.host.allowed(asked, real)) throw openError(name, 'EACCES');
    return real;
  }

  private load(name: string, found: Found, cwd: string, ldPath: readonly string[]): Linked {
    const path = found.real;
    const loaded = this.byPath.get(path);
    if (loaded) return loaded;
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      bytes = this.host.open(path);
    } catch (e) {
      throw openError(name, codeOf(e));
    }
    let module: WebAssembly.Module;
    try {
      module = new WebAssembly.Module(bytes);
    } catch (e) {
      throw new DlError(`${path}: not a wasm module (${(e as Error).message})`);
    }
    const info = dylinkInfo(module);
    if (!info) throw new DlError(`${path}: not a side module (no dylink.0)`);

    const dir = found.asked.slice(0, found.asked.lastIndexOf('/')) || '/';
    const search = [[dir], ldPath, info.runtimePath.map((p) => expandOrigin(p, dir))];
    const needed: number[] = [];
    for (const n of info.needed)
      needed.push(this.load(n, this.locate(n, cwd, search), cwd, ldPath).handle);
    const memoryBase = this.allocate(info.memorySize, 2 ** info.memoryAlign);
    const { base: tableBase, handle } = this.reserveLoad(info.tableSize);
    const record: LinkRecord = {
      kind: 'load',
      handle,
      path,
      memoryBase,
      tableBase,
      ...(needed.length > 0 ? { needed } : {}),
    };
    const linked = this.instantiate(path, module, record, true);
    linked.needed.push(...needed);
    this.publisher?.(record);
    return linked;
  }

  private instantiate(
    path: string,
    module: WebAssembly.Module,
    at: { handle: number; memoryBase: number; tableBase: number },
    init: boolean
  ): Linked {
    const info = dylinkInfo(module) as DylinkInfo;
    growTable(this.table, at.tableBase + info.tableSize);
    const pending: Array<() => void> = [];
    const env: Record<string, WebAssembly.ImportValue> = {
      memory: this.memory,
      __indirect_function_table: this.table,
      __stack_pointer: this.stackPointer,
      __memory_base: new WebAssembly.Global({ value: 'i32', mutable: false }, at.memoryBase),
      __table_base: new WebAssembly.Global({ value: 'i32', mutable: false }, at.tableBase),
      __c_longjmp: this.cLongjmp as unknown as WebAssembly.ImportValue,
      __cpp_exception: this.cppException as unknown as WebAssembly.ImportValue,
    };
    const gotMem: Record<string, WebAssembly.Global> = {};
    const gotFunc: Record<string, WebAssembly.Global> = {};
    const linked: Linked = {
      handle: at.handle,
      path,
      module,
      info,
      instance: undefined as never,
      memoryBase: at.memoryBase,
      tableBase: at.tableBase,
      needed: [],
    };
    for (const imp of WebAssembly.Module.imports(module)) {
      if (imp.module === 'env' && imp.kind === 'function' && !(imp.name in env)) {
        env[imp.name] = this.functionImport(imp.name);
      } else if (imp.module === 'GOT.mem') {
        const g = new WebAssembly.Global({ value: 'i32', mutable: true }, 0);
        gotMem[imp.name] = g;

        pending.push(() => {
          g.value = this.addressOrNull(imp.name);
        });
      } else if (imp.module === 'GOT.func') {
        const g = new WebAssembly.Global({ value: 'i32', mutable: true }, 0);
        gotFunc[imp.name] = g;
        pending.push(() => {
          g.value = this.slotOrNull(imp.name);
        });
      }
    }
    const imports: WebAssembly.Imports = {
      ...this.host.hostImports(module),
      env,
      'GOT.mem': gotMem,
      'GOT.func': gotFunc,
    };
    linked.instance = new WebAssembly.Instance(module, imports);
    this.types.register(() => this.host.read(path), linked.instance, this.table, at.tableBase);
    this.modules.set(at.handle, linked);
    const first = this.byPath.get(path);
    if (!first || at.handle < first.handle) this.byPath.set(path, linked);
    for (const resolve of pending) resolve();
    if (init) {
      call(linked.instance, '__wasm_apply_data_relocs');
      call(linked.instance, '__wasm_call_ctors');
    } else if (!this.carryTls(linked)) {
      call(linked.instance, '__wasix_init_tls');
    }
    return linked;
  }

  private functionImport(name: string): WebAssembly.ImportValue {
    const now = this.find(name);
    if (now && typeof now[1] === 'function') return now[1] as WebAssembly.ImportValue;
    let resolved: ((...args: unknown[]) => unknown) | undefined;
    return (...args: unknown[]) => {
      if (!resolved) {
        const later = this.find(name);

        if (!later || typeof later[1] !== 'function')
          throw new WebAssembly.RuntimeError(`unresolved symbol ${name}`);
        resolved = later[1] as (...args: unknown[]) => unknown;
      }
      return resolved(...args);
    };
  }

  private addressOrNull(name: string): number {
    const found = this.find(name);
    if (!found || !(found[1] instanceof WebAssembly.Global)) return 0;
    return this.baseOf(found[0]) + (found[1].value as number);
  }

  private slotOrNull(name: string): number {
    const found = this.find(name);
    if (!found || typeof found[1] !== 'function') return 0;
    return this.slot(found[1], found[0], name);
  }

  private find(name: string): [number, unknown] | undefined {
    const inMain = this.main?.exports[name];
    if (inMain !== undefined) return [0, inMain];
    for (const m of this.modules.values()) {
      const v = m.instance?.exports[name];
      if (v !== undefined) return [m.handle, v];
    }
    return undefined;
  }

  private findIn(m: Linked, name: string, seen: Set<number>): [number, unknown] | undefined {
    if (seen.has(m.handle)) return undefined;
    seen.add(m.handle);
    const v = m.instance.exports[name];
    if (v !== undefined) return [m.handle, v];
    for (const h of m.needed) {
      const found = this.findIn(this.module(h), name, seen);
      if (found) return found;
    }
    return undefined;
  }

  private baseOf(handle: number): number {
    return handle === 0 ? this.memoryBase : this.module(handle).memoryBase;
  }

  private indexed = 0;

  private indexTable(): void {
    for (let i = this.indexed; i < this.table.length; i++) {
      const fn = this.table.get(i);
      if (fn && !this.slots.has(fn)) this.slots.set(fn, i);
    }
    this.indexed = this.table.length;
  }

  private slot(fn: unknown, handle: number, name: string): number {
    this.indexTable();
    const known = this.slots.get(fn);
    if (known !== undefined) return known;
    const index = this.reserve(1);
    growTable(this.table, index + 1);
    this.table.set(index, fn as never);
    this.slots.set(fn, index);
    this.publisher?.({ kind: 'slot', index, handle, name });
    return index;
  }

  private heapAlloc(bytes: number): number | undefined {
    const exports = this.main?.exports;
    const calloc = exports?.calloc;
    if (typeof calloc !== 'function') return undefined;
    const state = exports?.asyncify_get_state;
    if (typeof state === 'function' && (state as () => number)() !== 0) return undefined;
    const at = (calloc as Calloc)(1, bytes) >>> 0;
    return at === 0 ? undefined : at;
  }

  private allocate(size: number, alignment: number): number {
    if (size === 0) return 0;
    const to = Math.max(alignment, 16);
    const heap = this.heapAlloc(size + to - 16);
    if (heap !== undefined) return align(heap, to);
    const pages = Math.ceil((size + (to > PAGE ? to : 0)) / PAGE);
    return align(this.memory.grow(pages) * PAGE, to);
  }
}

type Calloc = (count: number, size: number) => number;

function align(n: number, to: number): number {
  return Math.ceil(n / to) * to;
}

function growTo(memory: WebAssembly.Memory, bytes: number): void {
  const pages = Math.ceil(bytes / PAGE) - memory.buffer.byteLength / PAGE;
  if (pages > 0) memory.grow(pages);
}

function growTable(table: WebAssembly.Table, length: number): void {
  if (table.length < length) table.grow(length - table.length);
}

function call(instance: WebAssembly.Instance, name: string): void {
  const fn = instance.exports[name];
  if (typeof fn === 'function') (fn as () => void)();
}
