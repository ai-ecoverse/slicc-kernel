import type { LinkNamespace } from './link-namespace.ts';
import type { LockManagerLike } from './remote.ts';
import { fsError } from './types.ts';
import { parentOf } from './walk.ts';

type Release = () => void;

export class LinkReservations {
  private readonly seen = new Map<string, Release>();
  private readonly prefix: string;
  private readonly local: LinkNamespace;
  private readonly locks: LockManagerLike;
  constructor(prefix: string, local: LinkNamespace, locks: LockManagerLike) {
    this.prefix = prefix;
    this.local = local;
    this.locks = locks;
  }

  receive(lock: string, id = lock): boolean {
    if (this.seen.has(id)) return true;
    if (!lock.startsWith(this.prefix + '/')) return false;
    const parent = parentOf(lock.slice(this.prefix.length));
    if (parent === '/') return true;
    const release = this.local.pin(parent);
    if (!release) return false;
    this.seen.set(id, release);
    if (id === lock) {
      const drop = () => this.release(id);
      void this.locks.request(lock, async () => {}).then(drop, drop);
    }
    return true;
  }
  release(id: string) {
    this.seen.get(id)?.();
    this.seen.delete(id);
  }
  left(tab: string) {
    for (const id of this.seen.keys()) if (id.startsWith(tab + ':')) this.release(id);
  }

  async publish<T>(
    path: string,
    checked: boolean,
    ready: (lock: string, held: readonly { name?: string }[]) => Promise<Release | undefined>,
    run: () => Promise<T>
  ): Promise<T> {
    const { held } = await this.locks.query();
    if (!held) throw fsError('EBUSY', path);
    const release = await ready(this.prefix + path, held);
    if (!release) throw fsError(checked ? 'ESTALE' : 'ENOENT', path);
    try {
      return await run();
    } finally {
      release();
    }
  }
}
