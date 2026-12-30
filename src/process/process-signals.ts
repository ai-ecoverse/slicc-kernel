import { SIG, sigbit, signalsIn } from '../kernel/signals.ts';
import { DEPARTED_PARENT, type SyncFsResult } from '../realm/sync-fs-wire.ts';
import type { SyncSabTransport } from '../realm/sync-sab-bridge.ts';
import {
  PENDING_WORDS,
  SAB_I_BLOCKED,
  SAB_I_FIRST,
  SAB_I_KILLED,
  SAB_I_SIGNALS,
  SAB_I_TAKES,
  SAB_I_TIMERS,
  type SyncSabRequestBody,
  takeShared,
  threadPending,
} from '../realm/sync-sab-wire.ts';

export interface SignalMasks {
  caught: number;
  ignored: number;
  restart: number;
  defaults?: number;
  nocldwait?: boolean;
  assumed?: boolean;
  seq?: number;
}

export interface SignalHooks {
  masks(): SignalMasks | null;

  raise(sig: number): void;

  timer?(which: number): void;

  killed?(code: number): void;
}

export class SignalGate {
  private reported: { caught: number; ignored: number; nocldwait: boolean } | undefined = {
    caught: 0,
    ignored: 0,
    nocldwait: false,
  };
  private held: boolean;
  private passing = 0;
  private restart = 0;

  private lastDelivered = 0;

  private depth = 0;

  private reporting = false;

  private unwinding = false;

  private over = false;

  private quieted = 0;

  private delivered = 0;

  private raised = 0;

  private entering = 0;

  private readonly raw: SyncSabTransport;

  private readonly header: Int32Array;

  private readonly hooks: SignalHooks;

  private readonly process: Int32Array | undefined;

  constructor(
    raw: SyncSabTransport,

    header: Int32Array,

    hooks: SignalHooks,

    held = false,

    process?: Int32Array
  ) {
    this.raw = raw;

    this.header = header;

    this.hooks = hooks;

    this.process = process;

    this.held = held;
    if (held) this.reported = undefined;
    if (process) raw.wakeOn?.(() => this.share());
  }

  private share(): boolean {
    if (!this.process || this.quieted > 0 || this.held) return false;
    return takeShared(this.process, this.header);
  }

  transport(): SyncSabTransport {
    return {
      call: (req, timeoutMs, label): SyncFsResult => {
        this.report();
        this.depth++;
        try {
          for (;;) {
            const result = this.raw.call(this.handing(req), timeoutMs, label);
            if (result.ok && req.op === 'proc-spawn' && req.exec) this.replaced();
            else this.deliver(false, true);
            if (
              result.ok ||
              result.errno !== 'EINTR' ||
              this.depth !== 1 ||
              this.quieted ||
              !(
                req.op === 'cwd-parent' ||
                (req.op === 'cwd-chdir' && req.fd === DEPARTED_PARENT)
              ) ||
              !this.restartable()
            )
              return result;
            this.report();
          }
        } finally {
          this.depth--;
        }
      },
    };
  }

  private replaced(): void {
    const take = (header: Int32Array, word: number) => Atomics.exchange(header, word, 0);
    for (const word of PENDING_WORDS) this.passing |= take(this.header, word);
    if (!this.process) return;
    this.passing |= take(this.process, SAB_I_SIGNALS);
    take(this.process, SAB_I_FIRST);
  }

  private handing(req: SyncSabRequestBody): SyncSabRequestBody {
    if (req.op !== 'proc-exec' || this.passing === 0) return req;
    const pending = this.passing;
    this.passing = 0;
    return { ...req, pending };
  }

  release(): void {
    this.held = false;
    this.opens();
  }

  private opens(): void {
    const open = !this.held && this.quieted === 0;
    if (this.process) Atomics.store(this.header, SAB_I_TAKES, open ? 1 : 0);
  }

  finish(): void {
    this.over = true;
  }

  deliveries(): number {
    return this.delivered;
  }

  restartable(): boolean {
    return this.lastDelivered !== 0 && (this.lastDelivered & ~this.restart) === 0;
  }

  private report(): void {
    if (this.reporting || this.held) return;
    this.reporting = true;
    let masks: ReturnType<SignalHooks['masks']>;
    try {
      masks = this.hooks.masks();
    } catch {
      masks = null;
    } finally {
      this.reporting = false;
    }
    if (!masks) return;
    this.restart = masks.restart;
    const { caught, ignored, defaults = 0, seq } = masks;
    const nocldwait = masks.nocldwait === true;
    const was = this.reported;
    const same = caught === was?.caught && ignored === was.ignored && nocldwait === was.nocldwait;
    if (same && defaults === 0 && seq === undefined) return;
    this.reported = { caught, ignored, nocldwait };
    const req = {
      op: 'sig-mask' as const,
      caught,
      ignored,
      ...(defaults ? { defaults } : {}),
      ...(nocldwait ? { nocldwait } : {}),
      ...(masks.assumed ? { assumed: true } : {}),
      ...(seq !== undefined ? { seq } : {}),
    };
    this.raw.call(req, Number.POSITIVE_INFINITY, 'sig-mask');
  }

  reportDispositions(): void {
    this.report();
  }

  quiet<T>(fn: () => T): T {
    this.quieted++;
    this.opens();
    try {
      return fn();
    } finally {
      this.quieted--;
      this.opens();
    }
  }

  interrupt(own = false): boolean {
    this.report();
    if (!own) this.share();
    const header = this.header;
    const pending =
      (threadPending(header) & ~Atomics.load(header, SAB_I_BLOCKED)) |
      Atomics.load(header, SAB_I_TIMERS) |
      Atomics.load(header, SAB_I_KILLED);
    if (pending === 0) return false;
    if (this.entering === 0) this.raised = this.quieted > 0 ? -1 : 0;
    this.entering++;
    try {
      this.deliver(true);
    } finally {
      this.entering--;
    }
    return true;
  }

  raisedOnEntry(): number {
    return this.raised;
  }

  deliver(own = false, called = false): void {
    if (this.quieted > 0 || this.held) return;
    if (!own) this.share();
    const killed = Atomics.load(this.header, SAB_I_KILLED);
    if (killed !== 0 && !this.over && (called || !this.unwinding)) {
      this.unwinding = true;
      this.hooks.killed?.(killed);
    }
    const timers = Atomics.exchange(this.header, SAB_I_TIMERS, 0);
    const blocked = Atomics.load(this.header, SAB_I_BLOCKED);
    const taken = PENDING_WORDS.map((word) =>
      blocked === 0
        ? Atomics.exchange(this.header, word, 0)
        : Atomics.and(this.header, word, blocked) & ~blocked
    );
    const pending = taken.reduce((all, bits) => all | bits, 0);

    if (this.depth <= 1) this.lastDelivered = pending | (timers & 1 ? sigbit(SIG.ALRM) : 0);
    if (pending !== 0 || timers !== 0) this.delivered++;
    this.raised |= pending | (timers & 1 ? sigbit(SIG.ALRM) : 0) | (timers & ~1 ? -1 : 0);
    for (let which = 0; which < 3; which++) {
      if (timers & (1 << which)) this.hooks.timer?.(which);
    }
    for (const bits of taken) for (const sig of signalsIn(bits)) this.hooks.raise(sig);
  }
}
