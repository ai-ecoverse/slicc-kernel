import { fsError } from '../fs/types.ts';
import { isAccountUid } from '../users.ts';
import { aliveLock, type KernelLocks, LockService } from './lock-service.ts';

export const STOP_WAIT_MS = 15_000;
export const OLDER_WAIT_MS = 2000;
const TELL_MS = 100;
const LOOK_MS = 50;

export interface UserProgram {
  readonly uids: Set<number>;
  end?: () => void;
}

interface Hold {
  programs: Set<UserProgram>;
  granted: boolean;
  ready: Promise<void>;
  empty: PromiseWithResolvers<void>;
}

interface UserLocks {
  request<T>(
    name: string,
    options: { mode?: 'shared' | 'exclusive'; signal?: AbortSignal },
    run: () => Promise<T>
  ): Promise<T>;
  query(): Promise<{ held?: Array<{ name?: string }> }>;
}

export interface SharedUsers {
  root: string;
  kernel: string;
  locks: UserLocks;
}

export function sharedUsers(
  root: string | undefined,
  kernelLocks: KernelLocks
): SharedUsers | undefined {
  const locks = (globalThis.navigator as unknown as { locks?: UserLocks } | undefined)?.locks;
  if (root === undefined || !locks || typeof BroadcastChannel !== 'function') return undefined;
  const kernel = kernelLocks instanceof LockService ? kernelLocks.kernel : crypto.randomUUID();
  return { root, kernel, locks };
}

const markerLock = (root: string, kernel: string) => `slicc-users-kernel:v1:${root}:${kernel}`;

export class UserPrograms {
  private readonly holds = new Map<number, Hold>();
  private readonly leaving = new Set<number>();
  private readonly closing = Promise.withResolvers<void>();
  private readonly shared: SharedUsers | undefined;
  private readonly channel: BroadcastChannel | undefined;
  private readonly gone: (uid: number) => Promise<boolean>;

  constructor(shared: SharedUsers | undefined, gone: (uid: number) => Promise<boolean>) {
    this.shared = shared;
    this.gone = gone;
    if (!shared) return;
    void shared.locks.request(
      markerLock(shared.root, shared.kernel),
      {},
      () => this.closing.promise
    );
    this.channel = new BroadcastChannel(`slicc-users:v1:${shared.root}`);
    (this.channel as BroadcastChannel & { unref?: () => void }).unref?.();
    this.channel.onmessage = ({ data }) => this.told((data as { leaving?: unknown })?.leaving);
  }

  close(): void {
    this.closing.resolve();
    this.channel?.close();
    for (const hold of this.holds.values()) hold.empty.resolve();
  }

  exclusive<T>(run: () => Promise<T>): Promise<T> {
    if (!this.shared) return run();
    return this.shared.locks.request(`slicc-users:v1:${this.shared.root}`, {}, run);
  }

  enter(program: UserProgram, uids: Iterable<number>): Promise<void> | undefined {
    const waits: Array<Promise<void>> = [];
    for (const uid of uids) {
      if (!isAccountUid(uid)) continue;
      this.refuseLeaving(uid);
      const hold = this.holds.get(uid) ?? this.take(uid);
      hold.programs.add(program);
      program.uids.add(uid);
      if (!hold.granted) waits.push(hold.ready);
    }
    return waits.length > 0 ? Promise.all(waits).then(() => undefined) : undefined;
  }

  check(program: UserProgram): void {
    for (const uid of program.uids) this.refuseLeaving(uid);
  }

  keep(program: UserProgram, uids: readonly number[] = []): void {
    for (const uid of [...program.uids]) {
      if (uids.includes(uid)) continue;
      program.uids.delete(uid);
      const hold = this.holds.get(uid);
      if (!hold?.programs.delete(program) || hold.programs.size > 0) continue;
      this.holds.delete(uid);
      hold.empty.resolve();
    }
  }

  async finish<T>(uid: number, name: string, work: () => Promise<T>): Promise<T> {
    await this.noOlderKernel(name);
    const late = new AbortController();
    const timer = setTimeout(
      () => late.abort(fsError('EBUSY', `the programs of ${name} did not stop`)),
      STOP_WAIT_MS
    );
    this.leaving.add(uid);
    try {
      await Promise.race([this.stop(uid), rejected(late.signal)]);
      return await this.alone(uid, late.signal, work);
    } finally {
      clearTimeout(timer);
      this.leaving.delete(uid);
    }
  }

  private async alone<T>(uid: number, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    if (!this.shared) return work();
    const tell = () => this.channel?.postMessage({ leaving: uid });
    const telling = setInterval(tell, TELL_MS);
    try {
      const done = this.shared.locks.request(
        this.lockOf(uid),
        { mode: 'exclusive', signal },
        () => {
          clearInterval(telling);
          return work();
        }
      );
      tell();
      return await done;
    } finally {
      clearInterval(telling);
    }
  }

  private told(uid: unknown): void {
    if (typeof uid !== 'number' || this.leaving.has(uid) || !this.holds.get(uid)?.granted) return;
    this.leaving.add(uid);
    void this.stop(uid).then(() => this.leaving.delete(uid));
  }

  private stop(uid: number): Promise<void> {
    const hold = this.holds.get(uid);
    if (!hold) return Promise.resolve();
    for (const program of [...hold.programs]) program.end?.();
    return hold.empty.promise;
  }

  private take(uid: number): Hold {
    const empty = Promise.withResolvers<void>();
    const hold: Hold = {
      programs: new Set(),
      granted: false,
      empty,
      ready: this.sharing(uid, empty.promise).then(async () => {
        if (await this.gone(uid)) throw fsError('EPERM', `user id ${uid} was removed`);
        hold.granted = true;
      }),
    };
    hold.ready.catch(() => undefined);
    this.holds.set(uid, hold);
    return hold;
  }

  private sharing(uid: number, until: Promise<void>): Promise<void> {
    const { shared } = this;
    if (!shared) return Promise.resolve();
    return new Promise((granted, failed) => {
      shared.locks
        .request(this.lockOf(uid), { mode: 'shared' }, () => {
          granted();
          return until;
        })
        .catch(failed);
    });
  }

  private lockOf(uid: number): string {
    return `slicc-user:v1:${this.shared?.root}:${uid}`;
  }

  private refuseLeaving(uid: number): void {
    if (this.leaving.has(uid)) throw fsError('EPERM', `user id ${uid} is being removed`);
  }

  private async noOlderKernel(name: string): Promise<void> {
    if (!this.shared) return;
    const { root, locks } = this.shared;
    const alive = aliveLock(root, '');
    const until = Date.now() + OLDER_WAIT_MS;
    for (;;) {
      const held = new Set(((await locks.query()).held ?? []).map((lock) => lock.name ?? ''));
      const older = [...held].some((lock) => {
        const kernel = lock.startsWith(alive) ? lock.slice(alive.length) : ':';
        return !kernel.includes(':') && !held.has(markerLock(root, kernel));
      });
      if (!older) return;
      if (Date.now() >= until)
        throw fsError('EBUSY', `an older kernel on this root can't stop the programs of ${name}`);
      await new Promise((resolve) => setTimeout(resolve, LOOK_MS));
    }
  }
}

function rejected(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}
