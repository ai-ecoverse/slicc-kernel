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
}

export class CpuLimit {
  private readonly deps: CpuLimitDeps;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private next = Infinity;
  private ended = false;
  private readonly unwatch: () => void;

  constructor(deps: CpuLimitDeps) {
    this.deps = deps;
    this.unwatch = deps.limits.onChange((resource) => {
      if (resource === RLIMIT.CPU) this.arm();
    });
    this.arm();
  }

  private arm(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.ended) return;
    this.next = this.deps.limits.soft(RLIMIT.CPU) * SECOND;
    this.check();
  }

  private readonly check = (): void => {
    this.timer = undefined;
    const hard = this.deps.limits.hard(RLIMIT.CPU) * SECOND;
    if (this.next === Infinity && hard === Infinity) return;
    const times = this.deps.times();
    if (!times) return;
    const used = times.utime + times.stime;
    if (used >= hard) {
      this.stop();
      this.deps.signal(SIG.KILL);
      return;
    }
    if (used >= this.next) {
      this.next += SECOND;
      if (this.next <= used) this.next = used + SECOND;
      this.deps.signal(SIG.XCPU);
      if (this.ended) return;
    }
    const due = Math.min(this.next, hard) - used;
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
