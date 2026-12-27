const MAIN_TID = 1;
const START_WAIT_MS = 10_000;

export class ThreadTable<T> extends Map<number, T> {
  private last = MAIN_TID;
  private readonly late = new Set<number>();
  private readonly waiting = new Map<number, Set<() => void>>();
  private starts: boolean;

  constructor(starts: boolean) {
    super();
    this.starts = starts;
  }

  override set(tid: number, thread: T): this {
    super.set(tid, thread);
    for (let skipped = this.last + 1; skipped < tid; skipped++) this.late.add(skipped);
    this.last = Math.max(this.last, tid);
    this.late.delete(tid);
    this.wake(tid);
    return this;
  }

  async alive(tid: number): Promise<boolean> {
    if (this.starts && (tid > this.last || this.late.has(tid))) await this.started(tid);
    return tid === MAIN_TID || this.has(tid);
  }

  close(): void {
    this.starts = false;
    for (const tid of [...this.waiting.keys()]) this.wake(tid);
  }

  private wake(tid: number): void {
    for (const wake of this.waiting.get(tid) ?? []) wake();
    this.waiting.delete(tid);
  }

  private async started(tid: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.waiting.set(tid, (this.waiting.get(tid) ?? new Set()).add(resolve));
    const timer = setTimeout(resolve, START_WAIT_MS);
    await promise;
    clearTimeout(timer);
  }
}
