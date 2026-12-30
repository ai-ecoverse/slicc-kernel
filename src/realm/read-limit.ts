import { lockManager } from '../fs/remote.ts';

const TICK_MS = 1000;
const ASLEEP_MS = 3000;

interface Waiting {
  since: number;
  readonly ms: number;
  readonly expired: () => void;
}

const waiting = new Set<Waiting>();
let ticking = false;

function tick([oldest]: Iterable<Waiting>): Promise<void> {
  const left = oldest ? oldest.since + oldest.ms - performance.now() : TICK_MS;
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, Math.min(TICK_MS, Math.max(1, left)));
    (timer as { unref?: () => void }).unref?.();
  });
}

async function watch(): Promise<void> {
  ticking = true;
  while (waiting.size > 0) {
    const began = performance.now();
    await tick(waiting);
    const [oldest] = waiting;
    if (oldest && oldest.since < began) await Promise.allSettled([lockManager()?.query()]);
    const now = performance.now();
    const asleep = now - began > ASLEEP_MS;
    for (const each of waiting) {
      if (asleep) each.since = now;
      if (now - each.since < each.ms) continue;
      waiting.delete(each);
      each.expired();
    }
  }
  ticking = false;
}

export function limited(ms: number, expired: () => void): () => void {
  const mine = { since: performance.now(), ms, expired };
  waiting.add(mine);
  if (!ticking) void watch();
  return () => void waiting.delete(mine);
}
