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
