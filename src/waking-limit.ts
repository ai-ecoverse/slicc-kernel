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

export const later = (ms: number) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    (timer as { unref?: () => void }).unref?.();
  });

let holds = 0;

export function holdLimits(): () => void {
  holds++;
  return () => {
    holds--;
  };
}

export interface WakingOptions {
  tidy?: boolean;
  locks?: LockManagerLike | undefined;
  shown?: (() => boolean | undefined) | undefined;
  unheld?: boolean;
}

export class WakingLimits {
  private readonly waiting = new Set<Waiting>();
  private readonly tidy: boolean;
  private readonly locks: LockManagerLike | undefined;
  private readonly shown: WakingOptions['shown'];
  private readonly unheld: boolean;
  private ticking = false;
  private ticked = 0;
  private endTick: (() => void) | undefined;

  constructor(options: WakingOptions = {}) {
    this.tidy = options.tidy === true;
    this.locks = options.locks;
    this.shown = options.shown;
    this.unheld = options.unheld === true;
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
      if (oldest && oldest.since < this.ticked && this.shown?.() !== true) {
        const query = (this.locks ?? lockManager())?.query();
        await Promise.race([Promise.allSettled([query]), later(ASLEEP_MS)]);
      }
      const now = performance.now();
      const asleep = now - this.ticked > ASLEEP_MS;
      for (const each of this.waiting) {
        if (asleep || (holds > 0 && !this.unheld)) each.since = each.heard = now;
        if (now - each.heard < each.ms) continue;
        this.waiting.delete(each);
        each.expired();
      }
    }
    this.ticking = false;
  }
}
