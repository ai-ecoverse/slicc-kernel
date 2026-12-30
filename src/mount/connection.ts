import { fromOutsideName, outsideName } from '../fs/name-bytes.ts';
import { type WakingLimit, WakingLimits } from '../waking-limit.ts';
import {
  DRIVER_PROTOCOL,
  type DriverCall,
  type DriverCapabilities,
  type DriverEntry,
  type DriverHello,
  type DriverReply,
  driverVersionError,
  type MountRequestInfo,
  type PathKeys,
} from './protocol.ts';

export interface DriverPortLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: 'message', handler: (event: MessageEvent) => void): void;
  start?(): void;
  close?(): void;
  ref?(): void;
  unref?(): void;
}

export interface ConnectionOptions {
  timeoutMs?: number;
  idle?: boolean;
  onInvalidate?: (paths: string[] | true) => void;
  onFail?: (error: Error) => void;
}

interface Waiting {
  resolve(value: unknown): void;
  reject(error: Error): void;
  limit: WakingLimit;
}

export const DRIVER_TIMEOUT_MS = 30_000;

export function errnoError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

const NAMES = ['path', 'from', 'to', 'target'] as const;

function namesTo(call: DriverCall): DriverCall {
  const named: Partial<Record<(typeof NAMES)[number], string>> = {};
  for (const key of NAMES) {
    const name = (call as typeof named)[key];
    if (name === undefined) continue;
    const outside = outsideName(name);
    if (outside !== name) named[key] = outside;
  }
  return Object.keys(named).length > 0 ? { ...call, ...named } : call;
}

function namesFrom(op: DriverCall['op'], result: unknown): unknown {
  if (op === 'readlink') return fromOutsideName(result as string);
  return (result as DriverEntry[]).map((entry) => {
    const name = fromOutsideName(entry.name);
    return name === entry.name ? entry : { ...entry, name };
  });
}

export class DriverConnection {
  readonly capabilities: DriverCapabilities;
  failure: Error | undefined;
  private readonly port: DriverPortLike;
  private readonly waiting: Map<number, Waiting>;
  private readonly timeoutMs: number;
  private readonly limits: WakingLimits;
  private nextId = 0;
  private readonly onFail: ((error: Error) => void) | undefined;
  private readonly idle: boolean;

  private constructor(
    port: DriverPortLike,
    capabilities: DriverCapabilities,
    waiting: Map<number, Waiting>,
    timeoutMs: number,
    limits: WakingLimits,
    options: ConnectionOptions
  ) {
    this.port = port;
    this.capabilities = capabilities;
    this.waiting = waiting;
    this.timeoutMs = timeoutMs;
    this.limits = limits;
    this.onFail = options.onFail;
    this.idle = options.idle === true;
    if (this.idle) port.unref?.();
  }

  private settled(): void {
    if (this.idle && this.waiting.size === 0) this.port.unref?.();
  }

  static async open(
    port: DriverPortLike,
    mount: MountRequestInfo,
    options: ConnectionOptions = {}
  ): Promise<DriverConnection> {
    const timeoutMs = options.timeoutMs ?? DRIVER_TIMEOUT_MS;
    const waiting = new Map<number, Waiting>();
    const greeted = Promise.withResolvers<DriverHello>();
    port.addEventListener('message', (event) => {
      const data = event.data as {
        hello?: DriverHello;
        invalidate?: string[] | true;
        alive?: true;
      } & DriverReply;
      if (data.hello) return greeted.resolve(data.hello);
      if (data.alive) {
        for (const { limit } of waiting.values()) limit.renew();
        return;
      }
      if (data.invalidate !== undefined)
        return options.onInvalidate?.(
          data.invalidate === true ? true : data.invalidate.map(fromOutsideName)
        );
      const call = waiting.get(data.id);
      if (!call) return;
      waiting.delete(data.id);
      call.limit.stop();
      if (data.errno) call.reject(errnoError(data.errno, data.message ?? data.errno));
      else call.resolve(data.result);
      if (options.idle && waiting.size === 0) port.unref?.();
    });
    port.start?.();
    port.postMessage({ hello: { protocol: DRIVER_PROTOCOL, mount } });
    const limits = new WakingLimits({ tidy: true });
    const limit = limits.limited(timeoutMs, () =>
      greeted.reject(errnoError('EIO', `the driver did not answer within ${timeoutMs} ms`))
    );
    let hello: DriverHello;
    try {
      hello = await greeted.promise;
    } finally {
      limit.stop();
    }
    const refused = driverVersionError(hello.protocol);
    if (refused) throw errnoError('EPROTO', refused);
    if (hello.error) throw errnoError(hello.errno ?? 'EIO', hello.error);
    return new DriverConnection(
      port,
      hello.capabilities ?? {},
      waiting,
      timeoutMs,
      limits,
      options
    );
  }

  straight(call: DriverCall, transfer: Transferable[] = [], keys?: PathKeys): Promise<unknown> {
    return this.call({ ...call, nofollow: true, ...(keys && { keys }) }, transfer);
  }

  call(
    call: DriverCall & { nofollow?: true; keys?: PathKeys },
    transfer: Transferable[] = []
  ): Promise<unknown> {
    if (this.capabilities.anyName || 'fh' in call) return this.send(call, transfer);
    let named: DriverCall;
    try {
      named = namesTo(call);
    } catch (err) {
      return Promise.reject(err);
    }
    const answered = this.send(named, transfer);
    return call.op === 'readdir' || call.op === 'readlink'
      ? answered.then((result) => namesFrom(call.op, result))
      : answered;
  }

  private send(call: DriverCall, transfer: Transferable[]): Promise<unknown> {
    if (this.failure) return Promise.reject(this.failure);
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const late = () => {
        this.waiting.delete(id);
        this.settled();
        const error = errnoError(
          'EIO',
          `the driver did not answer ${call.op} within ${this.timeoutMs} ms`
        );
        reject(error);
        this.fail(error);
        this.onFail?.(error);
      };
      const limit = this.limits.limited(this.timeoutMs, late);
      if (this.idle && this.waiting.size === 0) this.port.ref?.();
      this.waiting.set(id, { resolve, reject, limit });
      this.port.postMessage({ ...call, id }, transfer);
    });
  }

  stuck(): boolean {
    const [oldest] = this.waiting.values();
    return oldest !== undefined && oldest.limit.waited() > this.timeoutMs / 2;
  }

  fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    for (const call of this.waiting.values()) {
      call.limit.stop();
      call.reject(error);
    }
    this.waiting.clear();
    this.settled();
  }

  close(): void {
    this.fail(errnoError('EIO', 'the file system is unmounted'));
    this.port.close?.();
  }
}
