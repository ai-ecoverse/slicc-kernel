import { leavesCopies } from '../fs/leaves-copies.ts';

export const NAPS = 40;
export const NAP_MS = 2;
export const SLICE_MS = 100;
const AGAIN_MS = 5;
const POLL_BYTES = 8000;

export type Wait = (
  typed: Int32Array,
  index: number,
  value: number,
  timeout?: number
) => 'ok' | 'not-equal' | 'timed-out';

interface Slice {
  buffer: ArrayBufferLike;
  at: number;
  value: number;
  naps: number;
  ended: number;
}

type Returned = ArrayBuffer & { transfer?(size: number): ArrayBuffer };

function allocate(): void {
  (new ArrayBuffer(POLL_BYTES) as Returned).transfer?.(0);
}

const clock = performance.now.bind(performance);

export function napping(wait: Wait, collect = allocate, now = clock): Wait {
  let last: Slice | undefined;
  const napsFor = (typed: Int32Array, index: number, value: number, ms: number): number => {
    const { buffer } = typed;
    const at = typed.byteOffset + index * typed.BYTES_PER_ELEMENT;
    const again =
      last?.buffer === buffer &&
      last.at === at &&
      last.value === value &&
      now() - last.ended < AGAIN_MS;
    const naps = again ? (last as Slice).naps : NAPS;
    last = ms <= SLICE_MS ? { buffer, at, value, naps, ended: 0 } : undefined;
    return last ? naps : NAPS;
  };
  return (typed, index, value, timeout) => {
    const ms = timeout === undefined || Number.isNaN(timeout) ? Number.POSITIVE_INFINITY : timeout;
    if (ms <= NAP_MS) return wait(typed, index, value, timeout);
    const end = now() + ms;
    let naps = napsFor(typed, index, value, ms);
    for (let left = ms, slept = false; ; slept = true) {
      const nap = naps > 0 && left > NAP_MS;
      const woken = wait(typed, index, value, nap ? NAP_MS : Math.max(0, left));
      if (woken !== 'timed-out') {
        last = undefined;
        return slept ? 'ok' : woken;
      }
      collect();
      if (!nap) {
        if (last) last = { ...last, naps, ended: now() };
        return woken;
      }
      naps--;
      left = end - now();
    }
  };
}

export const rested = (wait: Wait): Wait => (leavesCopies() ? napping(wait) : wait);
