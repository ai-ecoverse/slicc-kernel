import type { WasmSyscall } from '../../kernel/process.ts';
import { type PrlimitRequest, RLIM_INFINITY, RLIMIT, type Rlimit } from '../../kernel/rlimits.ts';
import { type DefaultAction, defaultAction, SIG, sigbit, signalsIn } from '../../kernel/signals.ts';
import type { SyncFsResult } from '../../realm/sync-fs-wire.ts';
import {
  SAB_HEADER_I32,
  SAB_I_ASYNC,
  SAB_I_SIGNALS,
  SAB_I_STOP,
  type SyncSabRequestBody,
} from '../../realm/sync-sab-wire.ts';
import { type AsyncSabTransport, changed, type WaitAsyncLike } from './async-sab.ts';

const MAX_ID = 0xffffffff;
const MAX_DATE_MS = 8.64e15;

export class JsCallError extends Error {
  readonly code: string;

  readonly detail: string | undefined;

  dev: string | undefined;

  tree: true | undefined;

  constructor(code: string, what: string, detail?: string) {
    super(`${what}: ${code}`);
    this.name = 'JsCallError';
    this.code = code;
    this.detail = detail;
  }
}

export function devOf(found: unknown): string | undefined {
  const dev = (found as { dev?: unknown } | null)?.dev;
  return typeof dev === 'string' ? dev : undefined;
}

const DETAILED: ReadonlySet<string> = new Set([
  'fd-read',
  'fd-write',
  'fd-close',
  'fd-open-clipboard',
  'fd-open-embedder',
  'fd-open-dev',
  'fd-dev-ioctl',
  'net-ws-ready',
  'sock-tls',
  'sock-tls-upgrade',
  'sock-tls-serve',
  'sock-tls-listen',
  'sock-tls-context',
  'sock-tls-select',
]);

export function prctlRequest(
  option: number,
  arg?: number
): Extract<WasmSyscall, { op: 'proc-prctl' }> {
  if (!Number.isInteger(option) || (arg !== undefined && !Number.isInteger(arg)))
    throw new JsCallError('EINVAL', 'prctl');
  return { op: 'proc-prctl', option, ...(arg !== undefined && { arg }) };
}

export interface JsRlimit {
  soft: number;
  hard: number;
}

export type JsResource = number | `RLIMIT_${string}`;

function rlimitOf(value: unknown): number {
  if (value === Infinity) return RLIM_INFINITY;
  if (!Number.isSafeInteger(value) || (value as number) < 0)
    throw new JsCallError('EINVAL', 'prlimit');
  return value as number;
}

export function prlimitRequest(pid: unknown, resource: unknown, limits?: unknown): PrlimitRequest {
  if (!Number.isInteger(pid)) throw new JsCallError('EINVAL', 'prlimit');
  if ((pid as number) < 0) throw new JsCallError('ESRCH', 'prlimit');
  const named =
    typeof resource === 'string' && resource.startsWith('RLIMIT_')
      ? RLIMIT[resource.slice(7) as keyof typeof RLIMIT]
      : resource;
  if (!Number.isInteger(named)) throw new JsCallError('EINVAL', 'prlimit');
  const req: PrlimitRequest = { op: 'proc-prlimit', pid: pid as number, resource: named as number };
  if (limits === undefined) return req;
  if (typeof limits !== 'object' || limits === null) throw new JsCallError('EINVAL', 'prlimit');
  const { soft, hard } = limits as Partial<JsRlimit>;
  return { ...req, limit: { cur: rlimitOf(soft), max: rlimitOf(hard) } };
}

export function jsRlimit(limit: unknown): JsRlimit {
  const { cur, max } = limit as Rlimit;
  return { soft: cur < 0 ? Infinity : cur, hard: max < 0 ? Infinity : max };
}

export function umaskRequest(mask: unknown): { op: 'proc-umask'; mask?: number } {
  if (mask === undefined) return { op: 'proc-umask' };
  if (!Number.isInteger(mask) || (mask as number) < 0 || (mask as number) > 0o777) {
    throw new JsCallError('EINVAL', 'umask');
  }
  return { op: 'proc-umask', mask: mask as number };
}

export function modeOf(mode: unknown): number {
  if (!Number.isInteger(mode) || (mode as number) < 0 || (mode as number) > 0o7777) {
    throw new JsCallError('EINVAL', 'chmod');
  }
  return mode as number;
}

export function idsOf(uid: unknown, gid: unknown): { uid?: number; gid?: number } {
  const ok = (id: unknown) =>
    Number.isInteger(id) && (id as number) >= -1 && (id as number) < MAX_ID;
  if (!ok(uid) || !ok(gid)) throw new JsCallError('EINVAL', 'chown');
  return {
    ...(uid !== -1 ? { uid: uid as number } : {}),
    ...(gid !== -1 ? { gid: gid as number } : {}),
  };
}

export function timesOf(atimeMs: unknown, mtimeMs: unknown): { atimeMs: number; mtimeMs: number } {
  const ok = (v: unknown) => Number.isFinite(v) && Math.abs(v as number) <= MAX_DATE_MS;
  if (!ok(atimeMs) || !ok(mtimeMs)) {
    throw new JsCallError('EINVAL', 'utimes');
  }
  return { atimeMs: atimeMs as number, mtimeMs: mtimeMs as number };
}

export function callError(
  result: { errno: string; message: string; dev?: string; tree?: true; detail?: string },
  op: string
): JsCallError {
  const { errno, message } = result;
  const named = result.detail === 'forbidden-header';
  const detailed =
    typeof message === 'string' &&
    message !== errno &&
    (DETAILED.has(op) || result.detail === 'placeholder' || named);
  const err = new JsCallError(
    errno,
    detailed ? `${op}: ${message}` : op,
    named
      ? result.detail
      : detailed
        ? message
        : result.detail === 'transport'
          ? 'transport'
          : undefined
  );
  err.dev = result.dev;
  if (result.tree) err.tree = true;
  return err;
}

function untilAborted(work: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (!signal) return work;
  return new Promise<void>((resolve) => {
    const done = () => {
      signal.removeEventListener('abort', done);
      resolve();
    };
    signal.addEventListener('abort', done, { once: true });
    work.then(done, done);
  });
}

export type SignalHandler = (signal: number) => unknown;

export interface JsKernelOptions {
  sab: SharedArrayBuffer;
  transport: AsyncSabTransport;
  waitAsync: WaitAsyncLike | undefined;
  onError: (err: unknown) => void;
}

function caughtOf(handlers: Map<number, SignalHandler>): number {
  let caught = 0;
  for (const sig of handlers.keys()) caught |= sigbit(sig);
  return caught;
}

export class JsKernel {
  private readonly header: Int32Array;
  private readonly transport: AsyncSabTransport;
  private readonly waitAsync: WaitAsyncLike | undefined;
  private readonly onError: (err: unknown) => void;
  private handlers = new Map<number, SignalHandler>();
  private ignored = 0;
  private changing: Promise<unknown> = Promise.resolve();
  pid = 0;
  private reported = { caught: 0, ignored: 0 };
  private watching = false;
  faulted = false;
  syncLane: ((req: SyncSabRequestBody) => SyncFsResult) | undefined;

  constructor(o: JsKernelOptions) {
    this.header = new Int32Array(o.sab, 0, SAB_HEADER_I32);
    this.transport = o.transport;
    this.waitAsync = o.waitAsync;
    this.onError = o.onError;
  }

  async raw(req: SyncSabRequestBody): Promise<SyncFsResult> {
    const result = await this.transport.call(req);
    this.deliver();
    return result;
  }

  async call(req: SyncSabRequestBody): Promise<SyncFsResult> {
    const result = await this.raw(req);
    if (!result.ok) throw callError(result, req.op);
    return result;
  }

  async json(req: SyncSabRequestBody): Promise<unknown> {
    const result = await this.call(req);
    return result.ok && result.kind === 'json' ? result.json : undefined;
  }

  async bytes(req: SyncSabRequestBody): Promise<Uint8Array> {
    const result = await this.call(req);
    return result.ok && result.kind === 'bytes' ? result.bytes : new Uint8Array(0);
  }

  async blocking(
    req: WasmSyscall,
    signal?: AbortSignal,
    track?: (id: number) => void
  ): Promise<SyncFsResult> {
    for (;;) {
      const id = await this.submit(req, track);
      const result = await this.settled(id, signal);
      if (result.ok) return result;
      if (result.errno !== 'EINTR') throw callError(result, req.op);
    }
  }

  private acks: number[] = [];

  ack(id: number): void {
    this.acks.push(id);
  }

  private async submit(req: WasmSyscall, track?: (id: number) => void): Promise<number> {
    const ack = this.acks;
    this.acks = [];
    const r = await this.transport.call({
      op: 'async-submit',
      req,
      ...(ack.length > 0 ? { ack } : {}),
    });
    const id = r.ok && r.kind === 'json' ? (r.json as number) : undefined;
    if (id !== undefined) track?.(id);
    this.deliver();
    if (id === undefined) throw new JsCallError(r.ok ? 'EIO' : r.errno, 'async-submit');
    return id;
  }

  private async settled(id: number, signal?: AbortSignal): Promise<SyncFsResult> {
    for (;;) {
      const seen = Atomics.load(this.header, SAB_I_ASYNC);
      const taken = await this.raw({ op: 'async-take', id });
      if (taken.ok || taken.errno !== 'EAGAIN') return taken;
      if (signal?.aborted) {
        await this.raw({ op: 'async-cancel', id });
        throw signal.reason;
      }
      await untilAborted(changed(this.header, SAB_I_ASYNC, seen, this.waitAsync), signal);
    }
  }

  deliver(): void {
    const pending = Atomics.exchange(this.header, SAB_I_SIGNALS, 0);
    for (const sig of signalsIn(pending)) {
      const handler = this.handlers.get(sig);
      if (!handler) {
        if (!(this.ignored & sigbit(sig))) this.raise(sig);
        continue;
      }
      try {
        Promise.resolve(handler(sig)).catch((err) => this.fault(err));
      } catch (err) {
        this.fault(err);
      }
    }
  }

  private fault(err: unknown): void {
    this.faulted = true;
    this.onError(err);
  }

  async watch(): Promise<void> {
    if (this.watching) return;
    this.watching = true;
    for (;;) {
      await changed(this.header, SAB_I_SIGNALS, 0, this.waitAsync);
      this.deliver();
    }
  }

  async watchStops(): Promise<void> {
    for (;;) {
      await changed(this.header, SAB_I_STOP, 0, this.waitAsync);
      this.freeze();
    }
  }

  freeze(): void {
    while (Atomics.load(this.header, SAB_I_STOP) === 1) Atomics.wait(this.header, SAB_I_STOP, 1);
  }

  disposition(sig: number): 'caught' | 'ignored' | DefaultAction {
    if (this.handlers.has(sig)) return 'caught';
    if (this.ignored & sigbit(sig)) return 'ignored';
    return defaultAction(sig);
  }

  setHandler(sig: number, handler: SignalHandler | 'ignore' | 'default'): Promise<void> {
    if (sig === SIG.KILL || sig === SIG.STOP) {
      return Promise.reject(new JsCallError('EINVAL', 'signal'));
    }
    if (this.syncLane) {
      try {
        this.changeNow(this.syncLane, sig, handler);
        return Promise.resolve();
      } catch (err) {
        return Promise.reject(err);
      }
    }
    const run = this.changing.then(() => this.change(sig, handler));
    this.changing = run.catch(() => undefined);
    return run;
  }

  private changeNow(
    lane: (req: SyncSabRequestBody) => SyncFsResult,
    sig: number,
    handler: SignalHandler | 'ignore' | 'default'
  ): void {
    const { handlers, ignored } = this.disposed(sig, handler);
    const defaults = handler === 'default' ? sigbit(sig) : 0;
    const caught = caughtOf(handlers);
    if (caught !== this.reported.caught || ignored !== this.reported.ignored || defaults !== 0) {
      const r = lane({ op: 'sig-mask', caught, ignored, ...(defaults ? { defaults } : {}) });
      if (!r.ok) throw new JsCallError(r.errno, 'sig-mask');
      this.reported = { caught, ignored };
    }
    this.handlers = handlers;
    this.ignored = ignored;
    if (handlers.size > 0) void this.watch();
  }

  private disposed(
    sig: number,
    handler: SignalHandler | 'ignore' | 'default'
  ): { handlers: Map<number, SignalHandler>; ignored: number } {
    const handlers = new Map(this.handlers);
    handlers.delete(sig);
    let ignored = this.ignored & ~sigbit(sig);
    if (handler === 'ignore') ignored |= sigbit(sig);
    else if (handler !== 'default') handlers.set(sig, handler);
    return { handlers, ignored };
  }

  private async change(sig: number, handler: SignalHandler | 'ignore' | 'default'): Promise<void> {
    const { handlers, ignored } = this.disposed(sig, handler);
    await this.report(handlers, ignored, handler === 'default' ? sigbit(sig) : 0);
    this.handlers = handlers;
    this.ignored = ignored;
    if (handlers.size > 0) void this.watch();
  }

  private raise(sig: number): void {
    this.call({ op: 'proc-kill', pid: this.pid, sig }).catch(this.onError);
  }

  private async report(
    handlers: Map<number, SignalHandler>,
    ignored: number,
    defaults: number
  ): Promise<void> {
    const caught = caughtOf(handlers);
    const same = caught === this.reported.caught && ignored === this.reported.ignored;
    if (same && defaults === 0) return;
    this.reported = { caught, ignored };
    await this.call({ op: 'sig-mask', caught, ignored, ...(defaults ? { defaults } : {}) });
  }
}
