import type { JsConnection } from './js-net.ts';

export interface AcceptLane {
  take(signal: AbortSignal): Promise<JsConnection>;
  serve(conn: JsConnection, signal: AbortSignal): Promise<JsConnection>;
  fail(reason: unknown): void;
}

function discard(conn: JsConnection): void {
  void conn.close().catch(() => undefined);
}

export class ListenerAccepts {
  private readonly cap: number;
  private readonly stopping = new AbortController();
  private readonly lanes = new Map<AcceptLane, AbortController>();
  private readonly waiters = new Set<() => void>();
  private readonly ready: JsConnection[] = [];
  private readonly handshaking = new Set<JsConnection>();
  private delivering = 0;
  private draining = false;

  constructor(cap: number) {
    this.cap = cap;
  }

  attach(lane: AcceptLane): void {
    this.lanes.set(lane, new AbortController());
  }

  detach(lane: AcceptLane, reason: unknown): boolean {
    this.lanes.get(lane)?.abort(reason);
    this.lanes.delete(lane);
    if (!this.lanes.size) {
      this.stopping.abort(reason);
      for (const conn of this.handshaking) discard(conn);
      for (const conn of this.ready.splice(0)) discard(conn);
    }
    this.wake();
    return !this.lanes.size;
  }

  finish(conn: JsConnection, retry = false): void {
    this.delivering--;
    if (retry) {
      if (this.lanes.size) this.ready.unshift(conn);
      else discard(conn);
    }
    this.wake();
  }

  private wake(): void {
    for (const wake of this.waiters) wake();
  }

  private changed(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    return new Promise((resolve) => {
      const wake = () => {
        this.waiters.delete(wake);
        signal.removeEventListener('abort', wake);
        resolve();
      };
      this.waiters.add(wake);
      signal.addEventListener('abort', wake, { once: true });
    });
  }

  private handshake(lane: AcceptLane, conn: JsConnection): void {
    const signal = this.stopping.signal;
    this.handshaking.add(conn);
    lane
      .serve(conn, signal)
      .then(
        (secured) => {
          if (signal.aborted) discard(secured);
          else this.ready.push(secured);
        },
        () => discard(conn)
      )
      .finally(() => {
        this.handshaking.delete(conn);
        this.wake();
      });
  }

  private async pump(): Promise<void> {
    while (this.lanes.size) {
      if (this.handshaking.size + this.delivering + this.ready.length >= this.cap) {
        await this.changed(this.stopping.signal);
        continue;
      }
      const [lane, stop] = this.lanes.entries().next().value as [AcceptLane, AbortController];
      try {
        const conn = await lane.take(stop.signal);
        if (stop.signal.aborted) discard(conn);
        else this.handshake(lane, conn);
      } catch (err) {
        if (!stop.signal.aborted) lane.fail(err);
      }
    }
  }

  async next(signal: AbortSignal): Promise<JsConnection> {
    if (!this.draining) {
      this.draining = true;
      void this.pump();
    }
    for (;;) {
      signal.throwIfAborted();
      const next = this.ready.shift();
      if (next) {
        this.delivering++;
        return next;
      }
      await this.changed(signal);
    }
  }
}
