import type { BlockedMask } from '../../realm/sync-sab-wire.ts';
import { E } from './wasi-abi.ts';
import type { WasiForkFd } from './wasi-fds.ts';
import type { WasiMemory } from './wasi-memory.ts';
import type { WasiSignalState } from './wasi-signals.ts';

export interface WasiForkState {
  asyncifyData: number;

  globals: Array<[string, number]>;
  fds: WasiForkFd[];
  cloexec: number[];
  cwd: string;

  pwd?: string;

  shared?: true;

  setjmps?: WasiSetjmps;

  signals?: WasiSignalState;

  blocked?: BlockedMask;

  tls?: Array<[number, number]>;

  modules?: Record<string, WebAssembly.Module>;

  entry?: ThreadEntry;
}

export interface ThreadEntry {
  tid: number;
  arg: number;
  low: number;
}

export interface WasiSetjmps {
  next: number;
  snapshots: Array<[number, Snapshot]>;
}

interface Snapshot {
  frames: Uint8Array;
  globals: Array<[string, number]>;
}

interface AsyncifyExports {
  asyncify_start_unwind?: (data: number) => void;
  asyncify_stop_unwind?: () => void;
  asyncify_start_rewind?: (data: number) => void;
  asyncify_stop_rewind?: () => void;
  asyncify_get_state?: () => number;
}

const STACK_POINTER = '__stack_pointer';

const UNWINDING = 1;
const REWINDING = 2;

function mutableGlobals(exports: WebAssembly.Exports): Array<[string, number]> {
  const out: Array<[string, number]> = [];
  for (const [name, value] of Object.entries(exports)) {
    if (!(value instanceof WebAssembly.Global) || typeof value.value !== 'number') continue;
    try {
      const v = value.value as number;
      value.value = v;
      out.push([name, v]);
    } catch {}
  }
  return out;
}

export function reseatTls(
  exports: WebAssembly.Exports,
  bytes: (at: number, length: number) => Uint8Array
): void {
  const init = exports.__wasm_init_tls;
  const base = exports.__tls_base;
  const size = exports.__tls_size;
  if (
    typeof init !== 'function' ||
    !(base instanceof WebAssembly.Global) ||
    !(size instanceof WebAssembly.Global)
  ) {
    return;
  }
  const at = base.value as number;
  const block = bytes(at, size.value as number).slice();
  init(at);
  bytes(at, block.length).set(block);
}

export class AsyncifyDriver {
  private exports: WebAssembly.Exports & AsyncifyExports = {};

  private stackUpper = 0;

  private linked: { pointer: WebAssembly.Global; low: number } | undefined;

  private pending: (() => number) | undefined;

  private answer = 0;
  private refused: { err: unknown } | undefined;
  private readonly snapshots = new Map<number, Snapshot>();
  private nextSnapshot = 1;

  private readonly mem: WasiMemory;
  constructor(mem: WasiMemory) {
    this.mem = mem;
  }

  useStack(pointer: WebAssembly.Global, low: number): void {
    this.linked = { pointer, low };
  }

  private threadStack = false;

  useThreadStack(pointer: WebAssembly.Global, low: number): void {
    this.useStack(pointer, low);
    this.threadStack = true;
  }

  bind(exports: WebAssembly.Exports): void {
    this.exports = exports as WebAssembly.Exports & AsyncifyExports;
    this.stackUpper = this.stackPointer();
  }

  get supported(): boolean {
    return typeof this.exports.asyncify_start_unwind === 'function';
  }

  get idle(): boolean {
    const state = this.exports.asyncify_get_state;
    return !this.supported || typeof state !== 'function' || state() === 0;
  }

  resume(): boolean {
    if (this.exports.asyncify_get_state?.() !== UNWINDING) return false;
    this.exports.asyncify_stop_unwind?.();
    const op = this.pending;
    this.pending = undefined;
    if (!op) throw new Error('WASIX: unwound with nothing to do');
    this.exports.asyncify_start_rewind?.(op());
    return true;
  }

  setjmps(): WasiSetjmps {
    return { next: this.nextSnapshot, snapshots: [...this.snapshots] };
  }

  startChild(state: WasiForkState): void {
    for (const [id, snap] of state.setjmps?.snapshots ?? []) this.snapshots.set(id, snap);
    this.nextSnapshot = Math.max(this.nextSnapshot, state.setjmps?.next ?? 1);
    this.restoreGlobals(state.globals);
    reseatTls(this.exports, (at, length) => this.mem.bytes(at, length));
    this.answer = 0;
    this.exports.asyncify_start_rewind?.(state.asyncifyData);
  }

  rewound(): number | undefined {
    if (this.exports.asyncify_get_state?.() !== REWINDING) return undefined;
    this.exports.asyncify_stop_rewind?.();
    const { refused } = this;
    this.refused = undefined;
    if (refused) throw refused.err;
    return this.answer;
  }

  fork(
    fork: (asyncifyData: number, globals: Array<[string, number]>, sp: number) => number
  ): number {
    const sp = this.stackPointer();
    const globals = this.globals();
    return this.unwind((data) => {
      try {
        this.answer = fork(data, globals, sp);
      } catch (err) {
        if (typeof (err as { code?: unknown } | null)?.code !== 'string') throw err;
        this.refused = { err };
      }
    });
  }

  checkpoint(snapPtr: number, retPtr: number): number {
    const id = this.nextSnapshot++;
    const v = this.mem.view();
    v.setBigUint64(snapPtr, BigInt(retPtr), true);
    v.setBigUint64(snapPtr + 8, BigInt(id), true);
    v.setBigUint64(snapPtr + 16, 0x51cc5117n, true);
    const globals = this.globals();
    return this.unwind((data) => {
      const end = this.mem.view().getUint32(data, true);
      this.snapshots.set(id, { frames: this.mem.bytes(data + 8, end - data - 8).slice(), globals });
      this.answer = 0;
    });
  }

  restore(snapPtr: number, val: bigint): number {
    const id = Number(this.mem.view().getBigUint64(snapPtr + 8, true));
    const snap = this.snapshots.get(id);
    if (!snap) throw new Error(`WASIX: longjmp to an unknown setjmp (${id})`);
    return this.unwind((data) => {
      this.mem.bytes(data + 8, snap.frames.length).set(snap.frames);
      this.mem.view().setUint32(data, data + 8 + snap.frames.length, true);
      this.restoreGlobals(snap.globals);
      this.answer = Number(val) || 1;
    });
  }

  private stackGlobal(): WebAssembly.Global | undefined {
    const g = this.exports[STACK_POINTER];
    return g instanceof WebAssembly.Global ? g : this.linked?.pointer;
  }

  private stackPointer(): number {
    return (this.stackGlobal()?.value as number | undefined) ?? 0;
  }

  private globals(): Array<[string, number]> {
    const out = mutableGlobals(this.exports);
    if (this.linked && !out.some(([name]) => name === STACK_POINTER)) {
      out.push([STACK_POINTER, this.linked.pointer.value as number]);
    }
    return out;
  }

  private dataPointer(): number {
    const own = this.exports[STACK_POINTER] instanceof WebAssembly.Global;
    if (this.linked && (this.threadStack || !own)) return (this.linked.low + 15) & ~15;
    const g = this.exports.__data_end;
    const dataEnd = g instanceof WebAssembly.Global ? (g.value as number) : 0;
    return dataEnd < this.stackUpper ? (dataEnd + 15) & ~15 : 16;
  }

  private unwind(then: (data: number) => void): number {
    if (!this.supported) return E.NOSYS;
    const data = this.dataPointer();
    const v = this.mem.view();
    v.setUint32(data, data + 8, true);
    v.setUint32(data + 4, this.stackPointer() - 16, true);
    this.pending = () => {
      then(data);
      return data;
    };
    this.exports.asyncify_start_unwind?.(data);
    return E.SUCCESS;
  }

  private restoreGlobals(globals: Array<[string, number]>): void {
    for (const [name, value] of globals) {
      const g = name === STACK_POINTER ? this.stackGlobal() : this.exports[name];
      if (g instanceof WebAssembly.Global) g.value = value;
    }
  }
}
