import { RELEASE_LEASE_MS } from './remote.ts';
import { fsError } from './types.ts';

export class ReleaseGate {
  private readonly ending = Promise.withResolvers<void>();

  open = true;

  readonly path: string;

  private readonly leaseMs: number;

  constructor(path: string, leaseMs = RELEASE_LEASE_MS) {
    this.path = path;
    this.leaseMs = leaseMs;
  }

  get ended(): Promise<void> {
    return this.ending.promise;
  }

  end(): void {
    this.open = false;
    this.ending.resolve();
  }

  async pass(path: string): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), this.leaseMs);
    });
    const busy = await Promise.race([this.ending.promise.then(() => false), late]);
    clearTimeout(timer);
    if (busy) throw fsError('EBUSY', path);
  }
}

const parentOf = (path: string) => path.slice(0, path.lastIndexOf('/')) || '/';

export class ReleaseGates {
  private readonly gates = new Map<string, Set<ReleaseGate>>();

  private pending: Promise<void> | undefined;

  hold(path: string, gate: ReleaseGate): void {
    let held = this.gates.get(path);
    if (!held) this.gates.set(path, (held = new Set()));
    const mine = held;
    mine.add(gate);
    void gate.ended.then(() => {
      mine.delete(gate);
      if (mine.size === 0 && this.gates.get(path) === mine) this.gates.delete(path);
    });
  }

  awaiting(seen: Promise<void>): void {
    this.pending = seen;
    void seen.then(() => {
      if (this.pending === seen) this.pending = undefined;
    });
  }

  released(path: string): Promise<void> | undefined {
    if (this.pending !== undefined) return this.pending.then(() => this.released(path));
    if (this.gates.size === 0) return undefined;
    for (let p = path; ; p = parentOf(p)) {
      for (const gate of this.gates.get(p) ?? [])
        if (gate.open) return gate.pass(path).then(() => this.released(path));
      if (p === '/') return undefined;
    }
  }
}
