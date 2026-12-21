import type { CpuTimes } from './cpu-clock.ts';
import { RLIMIT, type Rlimits } from './rlimits.ts';
import { SIG } from './signals.ts';

const SECOND = 1000;
const SOONEST = 10;

export interface CpuLimitDeps {
  times(): CpuTimes | undefined;
  running(): number;
  limits: Rlimits;
  signal(sig: number): void;
  spent?: number | undefined;
}

export class CpuLimit {
  private readonly deps: CpuLimitDeps;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private ended = false;
  private raising = false;
  private readonly unwatch: () => void;

  constructor(deps: CpuLimitDeps) {
    this.deps = deps;
    this.unwatch = deps.limits.onChange((resource) => {
      if (resource === RLIMIT.CPU && !this.raising) this.arm();
    });
    this.arm();
  }

  private arm(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.ended) this.check();
  }

  private readonly check = (): void => {
    this.timer = undefined;
    const { limits } = this.deps;
    const soft = limits.soft(RLIMIT.CPU) * SECOND;
    const hard = limits.hard(RLIMIT.CPU) * SECOND;
    if (soft === Infinity && hard === Infinity) return;
    const times = this.deps.times();
    if (!times) return;
    const used = (this.deps.spent ?? 0) + times.utime + times.stime;
    if (used >= hard) {
      this.stop();
      this.deps.signal(SIG.KILL);
      return;
    }
    if (used >= soft) {
      this.raising = true;
      try {
        limits.raiseSoft(RLIMIT.CPU, 1);
      } finally {
        this.raising = false;
      }
      this.deps.signal(SIG.XCPU);
      if (this.ended) return;
    }
    const due = Math.min(limits.soft(RLIMIT.CPU) * SECOND, hard) - used;
    const wait = Math.min(SECOND, due / Math.max(1, this.deps.running()));
    this.timer = setTimeout(this.check, Math.max(SOONEST, wait));
  };

  stop(): void {
    this.ended = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.unwatch();
  }
}
