type WaitResult = 'ok' | 'not-equal' | 'timed-out';

export type AsyncWaiter = (
  typed: Int32Array,
  index: number,
  value: number,
  timeout?: number
) => Promise<WaitResult>;

interface Jspi {
  Suspending: new (fn: (...args: never[]) => unknown) => object;
  promising<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => Promise<R>;
}

const jspi = WebAssembly as unknown as Partial<Jspi>;

export function jspiAvailable(): boolean {
  return typeof jspi.Suspending === 'function' && typeof jspi.promising === 'function';
}

const AsyncFunction = (async () => {}).constructor;

export function maySuspend(value: unknown): boolean {
  return value instanceof AsyncFunction;
}

const waiters = new WeakMap<ArrayBufferLike, AsyncWaiter>();

interface Sleeper {
  index: number;
  wake: () => void;
}

const sleepers = new WeakMap<ArrayBufferLike, Set<Sleeper>>();

export const localWaiter: AsyncWaiter = (typed, index, value, timeout) => {
  if (Atomics.load(typed, index) !== value) return Promise.resolve('not-equal');
  if (timeout !== undefined && Number.isFinite(timeout)) return Promise.resolve('timed-out');
  let set = sleepers.get(typed.buffer);
  if (!set) {
    set = new Set();
    sleepers.set(typed.buffer, set);
  }
  const own = set;
  return new Promise((resolve) => {
    const sleeper: Sleeper = {
      index,
      wake: () => {
        own.delete(sleeper);
        resolve('ok');
      },
    };
    own.add(sleeper);
  });
};

export function atomicsNotify(typed: Int32Array, index: number, count?: number): number {
  let woken = 0;
  for (const sleeper of [...(sleepers.get(typed.buffer) ?? [])]) {
    if (count !== undefined && woken >= count) break;
    if (sleeper.index !== index) continue;
    sleeper.wake();
    woken++;
  }
  return woken + Atomics.notify(typed, index, count);
}

export function registerWaiter(buffer: ArrayBufferLike, waiter: AsyncWaiter): void {
  waiters.set(buffer, waiter);
}

export async function atomicsWait(
  typed: Int32Array,
  index: number,
  value: number,
  timeout?: number
): Promise<WaitResult> {
  const waiter = waiters.get(typed.buffer);
  if (waiter) return waiter(typed, index, value, timeout);
  if (Atomics.load(typed, index) !== value) return 'not-equal';
  if (timeout !== undefined && timeout <= 0) return 'timed-out';
  throw new Error(
    'async process: a wait on memory no process owns: nothing can wake it, and no wait runs on a local timer'
  );
}

function checked(
  name: string,
  fn: (...args: unknown[]) => unknown
): (...args: unknown[]) => unknown {
  return (...args) => {
    const result = fn(...args);
    if (result instanceof Promise) {
      throw new Error(
        `async process: the import ${name} returned a promise to wasm without suspending`
      );
    }
    return result;
  };
}

export function suspendingImports(imports: WebAssembly.Imports): WebAssembly.Imports {
  const Suspending = jspi.Suspending;
  if (!Suspending) throw new Error('async process: this engine has no WebAssembly.Suspending');
  const out: WebAssembly.Imports = {};
  for (const [ns, table] of Object.entries(imports)) {
    const wrapped: WebAssembly.ModuleImports = {};
    for (const [name, value] of Object.entries(table)) {
      wrapped[name] = maySuspend(value)
        ? (new Suspending(value as (...args: never[]) => unknown) as WebAssembly.ImportValue)
        : typeof value === 'function'
          ? (checked(`${ns}.${name}`, value as (...args: unknown[]) => unknown) as Function)
          : value;
    }
    out[ns] = wrapped;
  }
  return out;
}

const entries = new WeakMap<object, unknown>();

export function reentered<A extends unknown[], R>(
  fn: (...args: A) => R
): (...args: A) => Promise<R> {
  const known = entries.get(fn) as ((...args: A) => Promise<R>) | undefined;
  if (known) return known;
  const promising = jspi.promising;
  if (!promising) throw new Error('async process: this engine has no WebAssembly.promising');
  let entry: (...args: A) => Promise<R>;
  try {
    entry = promising(fn);
  } catch {
    entry = async (...args: A) => fn(...args);
  }
  entries.set(fn, entry);
  return entry;
}

const BREATHE_POLLS = 64;
const BREATHE_MS = 10;
const breathing = { polls: 0, at: 0 };

function later(fn: () => void): void {
  const immediate = (globalThis as { setImmediate?: (fn: () => void) => void }).setImmediate;
  if (immediate) immediate(fn);
  else setTimeout(fn, 0);
}

export async function breathe(): Promise<void> {
  const now = performance.now();
  if (++breathing.polls < BREATHE_POLLS && now - breathing.at < BREATHE_MS) return;
  breathing.polls = 0;
  breathing.at = now;
  await new Promise<void>((resolve) => later(resolve));
}

export function refusedModule(_bytes?: unknown): WebAssembly.Module {
  throw new Error('compiling wasm at run time is not supported by the async process host');
}

export function refusedImport(_specifier?: unknown): Promise<never> {
  return Promise.reject(
    new Error('loading JavaScript at run time is not supported by the async process host')
  );
}
