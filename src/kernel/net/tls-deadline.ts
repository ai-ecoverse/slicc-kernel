import { KernelError } from '../fd-table.ts';

export const timedOut = new KernelError(
  'EPROTO',
  'ERR_TLS_HANDSHAKE_TIMEOUT: TLS handshake timeout'
);

export class TlsDeadline {
  private readonly stop = new AbortController();
  readonly signal = this.stop.signal;
  readonly expiresAt: number;
  private readonly timer: ReturnType<typeof setTimeout>;

  constructor(ms: number, expire?: () => void) {
    this.expiresAt = performance.timeOrigin + performance.now() + ms;
    this.timer = setTimeout(() => {
      this.stop.abort(timedOut);
      expire?.();
    }, ms);
  }

  finish(): void {
    clearTimeout(this.timer);
  }

  close(): void {
    this.finish();
    this.stop.abort(new KernelError('ECONNRESET'));
  }
}
