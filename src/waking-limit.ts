import { type LockManagerLike, lockManager } from './fs/remote.ts';

const TICK_MS = 1000;
const ASLEEP_MS = 3000;

export interface WakingLimit {
  renew(): void;
  waited(): number;
  stop(): void;
}

interface Waiting {
  since: number;
  heard: number;
  readonly ms: number;
  readonly expired: () => void;
}

export class WakingLimits {
  private readonly waiting = new Set<Waiting>();
  private readonly tidy: boolean;
  private readonly locks: LockManagerLike | undefined;
  private ticking = false;
  private ticked = 0;
  private endTick: (() => void) | undefined;

  constructor(options: { tidy?: boolean; locks?: LockManagerLike | undefined } = {}) {
    this.tidy = options.tidy === true;
    this.locks = options.locks;
  }

  limited(ms: number, expired: () => void): WakingLimit {
    const now = performance.now();
    const mine = { since: now, heard: now, ms, expired };
    this.waiting.add(mine);
    if (!this.ticking) void this.watch();
    return {
      renew: () => {
        mine.heard = performance.now();
      },
      waited: () => {
        const at = performance.now();
        return at - this.ticked > ASLEEP_MS ? 0 : at - mine.since;
      },
      stop: () => {
        this.waiting.delete(mine);
        if (this.tidy && this.waiting.size === 0) this.endTick?.();
      },
    };
  }

  private tick(): Promise<void> {
    this.ticked = performance.now();
    let left = TICK_MS;
    for (const { heard, ms } of this.waiting) left = Math.min(left, heard + ms - this.ticked);
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, Math.max(1, left));
      (timer as { unref?: () => void }).unref?.();
      this.endTick = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  private async watch(): Promise<void> {
    this.ticking = true;
    while (this.waiting.size > 0) {
      await this.tick();
      const [oldest] = this.waiting;
      if (oldest && oldest.since < this.ticked)
        await Promise.allSettled([(this.locks ?? lockManager())?.query()]);
      const now = performance.now();
      const asleep = now - this.ticked > ASLEEP_MS;
      for (const each of this.waiting) {
        if (asleep) each.since = each.heard = now;
        if (now - each.heard < each.ms) continue;
        this.waiting.delete(each);
        each.expired();
      }
    }
    this.ticking = false;
  }
}
