import { defaultAction, SIG, sigbit } from '../../kernel/signals.ts';
import type { SignalHooks, SignalMasks } from '../process-signals.ts';
import { E } from './wasi-abi.ts';
import { DISPOSITION_WORDS, DISPOSITIONS } from './wasi-files.ts';
import { WasiExit } from './wasi-host.ts';
import { reentered } from './wasm-reentry.ts';

const DELIVERED_MASK = Object.values(SIG)
  .filter((sig) => sig !== SIG.KILL && sig !== SIG.STOP)
  .reduce((m, sig) => m | sigbit(sig), 0);

const KERNEL_DEFAULTS = [SIG.TSTP, SIG.TTIN, SIG.TTOU, SIG.CHLD, SIG.CONT, SIG.URG, SIG.WINCH]
  .map(sigbit)
  .reduce((m, bit) => m | bit, 0);

const LIBC_DEFAULT_EXIT = 127;

const SA_RESTART = 0x10000000;
const SA_NODEFER = 0x40000000;
const SA_NOCLDWAIT = 2;
const DISPOSITION_IGNORE = 1;
const DISPOSITION_HANDLER = 2;

const LOCK = 0;
const VERSION = 1;
const HANDLERS = 2;
const IGNORING = 3;
const RESTARTING = 4;
const NODEFER = 5;
const DEFAULTS = 6;
const NOCLDWAIT = 7;

export interface WasiSignalState {
  callback?: string;
  hooked?: true;
  handlers: number;
  ignoring: number;
  restarting: number;
  uncaught: number;
  startedIgnoring?: number;
  nocldwait?: true;
}

const withBit = (mask: number, bit: number, on: boolean): number => (on ? mask | bit : mask & ~bit);

const put = (words: Int32Array, at: number, bit: number, on: boolean): void => {
  Atomics.store(words, at, withBit(Atomics.load(words, at), bit, on));
};

const WASIX_LIBC_DEFAULT_LINE = /^Program recieved (?:stop|termination|fatal) signal: [^\n]+\n$/;

export class WasiSignals implements SignalHooks {
  private exports: WebAssembly.Exports | undefined;
  private callback: string | undefined;

  private uncaught = 0;

  startedIgnoring = 0;

  private delivering: number | undefined;

  private defaulted = false;

  private libcDefault = false;

  private hooked = false;

  private words: Int32Array = new Int32Array(DISPOSITION_WORDS);

  private seen = 0;

  private running = 0;

  private deferred = 0;

  private lifted = 0;

  unblocking(bits: number): void {
    this.lifted |= bits & this.running;
  }

  private readonly fallBack: (sig: number) => void;
  private readonly onKilled: ((code: number) => void) | undefined;
  constructor(fallBack: (sig: number) => void, onKilled?: (code: number) => void) {
    this.fallBack = fallBack;
    this.onKilled = onKilled;
  }

  killed(code: number): void {
    this.onKilled?.(code);
  }

  bind(exports: WebAssembly.Exports): void {
    this.exports = exports;
  }

  share(ids: Int32Array): void {
    this.words = ids.subarray(DISPOSITIONS, DISPOSITIONS + DISPOSITION_WORDS);
  }

  register(name: string): void {
    if (this.callback === name || typeof this.exports?.[name] !== 'function') return;
    this.callback = name;
    this.locked((words) => Atomics.add(words, VERSION, 1));
  }

  useHook(): void {
    this.hooked = true;
  }

  disposition(sig: number, disposition: number, flags: number): number {
    if (sig < 1 || sig > 31 || (DELIVERED_MASK & sigbit(sig)) === 0) return E.INVAL;
    const bit = sigbit(sig);
    this.locked((words) => {
      put(words, HANDLERS, bit, disposition === DISPOSITION_HANDLER);
      put(words, IGNORING, bit, disposition === DISPOSITION_IGNORE);
      put(words, RESTARTING, bit, (flags & SA_RESTART) !== 0);
      put(words, NODEFER, bit, (flags & SA_NODEFER) !== 0);
      put(words, DEFAULTS, bit, disposition === 0);
      if (sig === SIG.CHLD) Atomics.store(words, NOCLDWAIT, (flags & SA_NOCLDWAIT) !== 0 ? 1 : 0);
      Atomics.add(words, VERSION, 1);
    });
    return E.SUCCESS;
  }

  snapshot(): WasiSignalState {
    return this.locked((words) => ({
      ...(this.callback ? { callback: this.callback } : {}),
      ...(this.hooked ? { hooked: true as const } : {}),
      handlers: Atomics.load(words, HANDLERS),
      ignoring: Atomics.load(words, IGNORING),
      restarting: Atomics.load(words, RESTARTING),
      uncaught: this.uncaught,
      startedIgnoring: this.startedIgnoring,
      ...(Atomics.load(words, NOCLDWAIT) ? { nocldwait: true as const } : {}),
    }));
  }

  restore(state: WasiSignalState): void {
    if (state.callback) this.register(state.callback);
    if (state.hooked) this.hooked = true;
    this.uncaught = state.uncaught;
    this.locked((words) => {
      Atomics.store(words, HANDLERS, state.handlers);
      Atomics.store(words, IGNORING, state.ignoring);
      Atomics.store(words, RESTARTING, state.restarting);
      Atomics.store(words, NOCLDWAIT, state.nocldwait ? 1 : 0);
      Atomics.add(words, VERSION, 1);
    });
  }

  hookedMasks(): SignalMasks | null {
    if (!this.hooked || Atomics.load(this.words, VERSION) === this.seen) return null;
    return this.locked((words) => {
      this.seen = Atomics.load(words, VERSION);
      const nocldwait = Atomics.load(words, NOCLDWAIT) ? { nocldwait: true } : {};
      return {
        caught: this.handler() ? Atomics.load(words, HANDLERS) : 0,
        ignored: Atomics.load(words, IGNORING),
        restart: Atomics.load(words, RESTARTING),
        defaults: Atomics.exchange(words, DEFAULTS, 0),
        ...nocldwait,
        seq: this.seen,
      };
    });
  }

  masks(): SignalMasks | null {
    if (this.hooked) return this.hookedMasks();
    if (!this.handler()) return null;
    return {
      caught: DELIVERED_MASK & ~this.uncaught & ~KERNEL_DEFAULTS,
      ignored: 0,
      restart: this.startedIgnoring,
      assumed: true,
    };
  }

  raise(sig: number): void {
    const handler = this.handler();
    if (!handler && !this.hooked) return;
    if (!handler || (this.hooked && (Atomics.load(this.words, HANDLERS) & sigbit(sig)) === 0)) {
      if ((Atomics.load(this.words, IGNORING) & sigbit(sig)) === 0) this.defaultAction(sig);
      return;
    }
    const bit = sigbit(sig);
    const nodefer = Atomics.load(this.words, NODEFER);
    if ((this.running & bit) !== 0 && ((nodefer | this.lifted) & bit) === 0) {
      this.deferred |= bit;
      return;
    }
    const outer = { running: this.running & bit, lifted: this.lifted & bit };
    this.running |= bit;
    this.lifted &= ~bit;
    try {
      this.run(handler, sig);
    } finally {
      this.running = (this.running & ~bit) | outer.running;
      this.lifted = (this.lifted & ~bit) | outer.lifted;
    }
    if ((this.deferred & bit) === 0) return;
    this.deferred &= ~bit;
    this.raise(sig);
  }

  ran = 0;

  private run(handler: (sig: number) => void, sig: number): void {
    this.ran++;
    const outer = { sig: this.delivering, defaulted: this.defaulted, libc: this.libcDefault };
    this.delivering = sig;
    this.defaulted = false;
    this.libcDefault = false;
    try {
      handler(sig);
    } catch (e) {
      const libcExit = e instanceof WasiExit && e.code === LIBC_DEFAULT_EXIT && this.libcDefault;
      if (!(libcExit && !this.defaulted) && !(e instanceof WebAssembly.RuntimeError)) throw e;
      if (!this.defaulted) this.defaultAction(sig);
    } finally {
      this.delivering = outer.sig;
      this.defaulted = outer.defaulted;
      this.libcDefault = outer.libc;
    }
  }

  muted(fd: number, data: Uint8Array): boolean {
    if (fd !== 2 || this.delivering === undefined) return false;
    if (!WASIX_LIBC_DEFAULT_LINE.test(new TextDecoder().decode(data))) return false;
    this.libcDefault = true;
    return true;
  }

  raised(sig: number): boolean {
    if (sig !== SIG.ABRT || this.delivering === undefined) return false;
    if (!this.defaulted) this.defaultAction(this.delivering);
    return true;
  }

  private defaultAction(sig: number): void {
    this.defaulted = true;
    this.uncaught |= sigbit(sig);
    this.fallBack(sig);
    if (defaultAction(sig) !== 'terminate') this.uncaught &= ~sigbit(sig);
  }

  private locked<T>(fn: (words: Int32Array) => T): T {
    const words = this.words;
    for (;;) {
      if (Atomics.compareExchange(words, LOCK, 0, 1) === 0) break;
    }
    try {
      return fn(words);
    } finally {
      Atomics.store(words, LOCK, 0);
    }
  }

  private handler(): ((sig: number) => void) | undefined {
    const fn = this.callback ? this.exports?.[this.callback] : undefined;
    return typeof fn === 'function' ? reentered(fn as (sig: number) => void) : undefined;
  }
}
