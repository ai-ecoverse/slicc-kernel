import { CHUNK, MAX_IO, written } from './js-io.ts';
import { callError, JsCallError, type JsKernel } from './js-kernel.ts';

export async function receiveSome(
  kernel: JsKernel,
  fd: number,
  max: number,
  signal: AbortSignal,
  guard: { socketId?: number } = {}
): Promise<Uint8Array> {
  for (;;) {
    signal.throwIfAborted();
    const r = await kernel.raw({ op: 'fd-read', fd, max, nonblock: true, ...guard });
    if (r.ok) return r.kind === 'bytes' ? r.bytes : new Uint8Array(0);
    if (r.errno !== 'EAGAIN') throw callError(r, 'fd-read');
    await kernel.blocking({ op: 'fd-select', read: [fd], write: [], timeoutMs: -1 }, signal);
  }
}

export async function sendSome(
  kernel: JsKernel,
  fd: number,
  body: Uint8Array,
  signal: AbortSignal,
  guard: { socketId?: number } = {}
): Promise<number> {
  for (;;) {
    signal.throwIfAborted();
    const r = await kernel.raw({ op: 'fd-write', fd, body, nonblock: true, ...guard });
    if (r.ok) return written(r, body.length);
    if (r.errno !== 'EAGAIN') throw callError(r, 'fd-write');
    await kernel.blocking({ op: 'fd-select', read: [], write: [fd], timeoutMs: -1 }, signal);
  }
}

export class SocketReference {
  private readonly kernel: JsKernel;
  readonly fd: number;
  readonly socketId: number;
  constructor(kernel: JsKernel, fd: number, socketId: number) {
    this.kernel = kernel;
    this.fd = fd;
    this.socketId = socketId;
  }
  private get guard() {
    return { socketId: this.socketId };
  }
  live(): Promise<boolean> {
    return this.kernel.json({ op: 'sock-handle', fd: this.fd, id: this.socketId }).then(Boolean);
  }
  async close(): Promise<void> {
    await this.kernel.call({ op: 'sock-handle', fd: this.fd, id: this.socketId, close: true });
  }
  read(signal: AbortSignal): Promise<Uint8Array> {
    return receiveSome(this.kernel, this.fd, CHUNK, signal, this.guard);
  }
  async send(data: Uint8Array, signal: AbortSignal): Promise<void> {
    for (let at = 0; at < data.length; ) {
      const n = await sendSome(
        this.kernel,
        this.fd,
        data.subarray(at, at + MAX_IO),
        signal,
        this.guard
      );
      if (!n) throw new JsCallError('EPIPE', 'write');
      at += n;
    }
  }
}
