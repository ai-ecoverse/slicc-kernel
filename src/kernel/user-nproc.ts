import type { NprocCeiling, NprocStore, NprocUsage } from '../fs/nproc.ts';
import { LocalLocks } from '../fs/quota.ts';
import { fsError } from '../fs/types.ts';
import { isAccountUid } from '../users.ts';
import { aliveLock } from './lock-service.ts';
import type { SharedUsers } from './user-programs.ts';

export const NPROC_WAIT_MS = 5000;
const LOOK_MS = 20;

export interface CountedProgram {
  uid: number | undefined;
  images: number[];
  replacing: boolean;
  ended: boolean;
  late: number | undefined;
  readonly places: Map<number, () => void>;
}

interface NprocLocks {
  request(name: string, options: object, run: () => Promise<void>): Promise<unknown>;
  query(): Promise<{ held?: Array<{ name?: string }> }>;
}

interface Seen {
  used: number;
  behind: boolean;
  older: boolean;
}

const escaped = (root: string) => root.replaceAll('%', '%25').replaceAll(':', '%3A');

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class UserNproc {
  private readonly store: NprocStore | undefined;
  private readonly shared: SharedUsers | undefined;
  private readonly locks: NprocLocks;
  private readonly kernel: string;
  private readonly channel: BroadcastChannel | undefined;
  private readonly running = new Map<number, Set<CountedProgram>>();
  private readonly images = new Map<number, CountedProgram>();
  private readonly releasing = new Set<Promise<unknown>>();
  private limited: ReadonlySet<number> = new Set();
  private marked: { gen: number; release: () => void } | undefined;
  private adopting: Promise<void> = Promise.resolve();
  private joining: Promise<void> | undefined;
  private started = false;
  private closed = false;

  constructor(store: NprocStore | undefined, shared: SharedUsers | undefined) {
    this.store = store;
    this.shared = shared;
    this.locks = shared?.locks ?? new LocalLocks();
    this.kernel = shared?.kernel ?? crypto.randomUUID();
    if (!store) {
      this.started = true;
      this.joining = Promise.resolve();
      return;
    }
    if (shared) {
      this.channel = new BroadcastChannel(`slicc-nproc:v1:${shared.root}`);
      (this.channel as BroadcastChannel & { unref?: () => void }).unref?.();
      this.channel.onmessage = ({ data }) => {
        if ((data as { gen?: unknown })?.gen !== this.marked?.gen)
          void this.adopt().catch(() => undefined);
      };
    }
    void this.joined().catch(() => undefined);
  }

  get supported(): boolean {
    return this.store !== undefined;
  }

  close(): void {
    this.closed = true;
    for (const program of new Set(this.images.values())) this.over(program);
    this.marked?.release();
    this.marked = undefined;
    this.channel?.close();
  }

  program(replaced: number | undefined): CountedProgram {
    const known = replaced === undefined ? undefined : this.images.get(replaced);
    if (known && !known.replacing && known.images.at(-1) === replaced) {
      known.replacing = true;
      return known;
    }
    return {
      uid: undefined,
      images: [],
      replacing: false,
      ended: false,
      late: undefined,
      places: new Map(),
    };
  }

  enter(program: CountedProgram, uid: number): Promise<void> | undefined {
    if (program.uid === uid && program.late !== uid) return undefined;
    return this.needs(program, uid, false);
  }

  switching(program: CountedProgram, uid: number): Promise<void> | undefined {
    if (program.uid === uid) return undefined;
    return this.needs(program, uid, true);
  }

  entered(program: CountedProgram, uid: number): void {
    if (program.ended) return;
    if (program.uid !== uid) this.moved(program, uid);
    for (const place of [...program.places.keys()]) if (place !== uid) this.drop(program, place);
    if (program.late !== uid) program.late = undefined;
  }

  began(program: CountedProgram, pid: number, uid: number): void {
    program.replacing = false;
    program.images.push(pid);
    this.images.set(pid, program);
    if (this.closed) this.over(program);
    else this.entered(program, uid);
  }

  failed(program: CountedProgram): void {
    program.replacing = false;
    if (program.images.length === 0) this.over(program);
    else if (program.uid !== undefined) this.entered(program, program.uid);
  }

  ended(program: CountedProgram, pid: number): void {
    this.images.delete(pid);
    program.images = program.images.filter((image) => image !== pid);
    if (program.images.length === 0 && !program.replacing) this.over(program);
  }

  async set(uid: number, limit: number | undefined): Promise<void> {
    await this.joined();
    if (limit !== undefined) await this.everyTab(0);
    if (this.closed) return;
    let before: NprocCeiling | undefined;
    let since = 0;
    await this.change(uid, (now, gen) => {
      before = now;
      since = now?.since ?? gen;
      return limit === undefined ? undefined : { limit, since };
    });
    await this.told();
    if (limit === undefined) return;
    try {
      await this.everyTab(since);
    } catch (err) {
      await this.change(uid, () => before);
      await this.told();
      throw err;
    }
  }

  async usage(uid: number): Promise<NprocUsage | undefined> {
    await this.joined();
    return this.counted(uid);
  }

  private needs(
    program: CountedProgram,
    uid: number,
    switching: boolean
  ): Promise<void> | undefined {
    if (this.closed || program.ended || !isAccountUid(uid)) return undefined;
    if (!this.started) return this.joined();
    if (!this.limited.has(uid)) return undefined;
    if (program.places.has(uid) && (switching || program.late !== uid)) return undefined;
    return this.take(program, uid, switching);
  }

  private async take(program: CountedProgram, uid: number, switching: boolean): Promise<void> {
    await this.alone(uid, async () => {
      const count = await this.counted(uid);
      if (!count) return this.adopt();
      const mine = program.places.has(uid);
      const full = count.used - Number(mine) >= count.limit;
      if (full && !switching)
        throw fsError('EAGAIN', `user id ${uid} may run ${count.limit} programs at a time`);
      const release = mine ? undefined : await this.hold(this.placeOf(uid));
      program.late = full ? uid : undefined;
      if (!release) return;
      if (program.ended || this.closed || program.places.has(uid)) release();
      else program.places.set(uid, release);
    });
  }

  private async counted(uid: number): Promise<NprocUsage | undefined> {
    const until = performance.now() + NPROC_WAIT_MS;
    for (;;) {
      await Promise.allSettled([...this.releasing]);
      if (this.closed) return undefined;
      const ceiling = (await this.stored()).users[uid];
      if (!ceiling) return undefined;
      const { limit, since } = ceiling;
      const { used, behind } = await this.look(since, uid);
      if (!behind && used >= limit && this.releasing.size > 0) continue;
      if (!behind) return { limit, used };
      if (performance.now() > until)
        throw fsError('EAGAIN', `a tab on this root does not count the programs of ${uid}`);
      await this.told();
      await delay(LOOK_MS);
    }
  }

  private async everyTab(since: number): Promise<void> {
    const until = performance.now() + NPROC_WAIT_MS;
    while (!this.closed) {
      const { behind, older } = await this.look(since);
      if (!behind && !older) return;
      if (performance.now() > until)
        throw fsError(
          'EBUSY',
          older
            ? 'a tab on this root runs a kernel that does not count programs'
            : 'a tab on this root did not count its programs'
        );
      if (behind) await this.told();
      await delay(LOOK_MS);
    }
  }

  private async look(since: number, uid?: number): Promise<Seen> {
    const tabs = this.lock('tab');
    const places = this.lock(`place:${uid}`);
    const alive = this.shared && aliveLock(this.shared.root, '');
    const marks = new Map<string, number>();
    const kernels: string[] = [];
    let used = 0;
    for (const { name = '' } of (await this.locks.query()).held ?? []) {
      if (name.startsWith(places)) used++;
      else if (name.startsWith(tabs)) {
        const [kernel = '', gen] = name.slice(tabs.length).split(':');
        marks.set(kernel, Math.max(marks.get(kernel) ?? 0, Number(gen)));
      } else if (alive && name.startsWith(alive)) kernels.push(name.slice(alive.length));
    }
    return {
      used,
      behind: [...marks.values()].some((gen) => gen < since),
      older: kernels.some((kernel) => !kernel.includes(':') && !marks.has(kernel)),
    };
  }

  private lock(kind: string): string {
    return `slicc-nproc-v1:${escaped(this.shared?.root ?? '')}:${kind}:`;
  }

  private placeOf(uid: number): string {
    return this.lock(`place:${uid}`) + crypto.randomUUID();
  }

  private async alone(uid: number, run: () => Promise<void>): Promise<void> {
    await this.locks.request(this.lock(`admit:${uid}`), {}, run);
  }

  private hold(name: string): Promise<() => void> {
    const until = Promise.withResolvers<void>();
    return new Promise((granted, failed) => {
      const done: Promise<unknown> = this.locks
        .request(name, {}, () => {
          granted(() => {
            this.releasing.add(done);
            until.resolve();
          });
          return until.promise;
        })
        .catch(failed)
        .finally(() => this.releasing.delete(done));
    });
  }

  private stored() {
    if (!this.store) throw fsError('ENOTSUP', 'this kernel does not count programs');
    return this.store.read();
  }

  private change(
    uid: number,
    next: (now: NprocCeiling | undefined, gen: number) => NprocCeiling | undefined
  ): Promise<void> {
    return this.alone(uid, async () => {
      await this.store?.change((record) => {
        const { [uid]: now, ...others } = record.users;
        const gen = record.gen + 1;
        const ceiling = next(now, gen);
        if (!ceiling && !now) return record;
        return { gen, users: ceiling ? { ...others, [uid]: ceiling } : others };
      });
    });
  }

  private joined(): Promise<void> {
    this.joining ??= this.adopt().then(
      () => {
        this.started = true;
      },
      (err: unknown) => {
        this.joining = undefined;
        throw err;
      }
    );
    return this.joining;
  }

  private async told(): Promise<void> {
    await this.adopt();
    if (!this.closed) this.channel?.postMessage({ gen: this.marked?.gen });
  }

  private adopt(): Promise<void> {
    const adopted = this.adopting.then(async () => {
      while (!this.closed) {
        const { gen, users } = await this.stored();
        if (this.marked?.gen === gen) return;
        this.limited = new Set(Object.keys(users).map(Number));
        const programs = [...this.running].flatMap(([uid, all]) =>
          [...all].map((program) => this.recount(program, uid))
        );
        await Promise.all(programs);
        await this.mark(gen);
      }
    });
    this.adopting = adopted.catch(() => undefined);
    return adopted;
  }

  private async recount(program: CountedProgram, uid: number): Promise<void> {
    if (!this.limited.has(uid)) return this.drop(program, uid);
    if (program.places.has(uid)) return;
    const release = await this.hold(this.placeOf(uid));
    if (program.uid === uid && !program.places.has(uid)) program.places.set(uid, release);
    else release();
  }

  private async mark(gen: number): Promise<void> {
    const release = await this.hold(`${this.lock('tab')}${this.kernel}:${gen}`);
    if (this.closed) return release();
    this.marked?.release();
    this.marked = { gen, release };
  }

  private moved(program: CountedProgram, uid: number | undefined): void {
    if (program.uid !== undefined) {
      const all = this.running.get(program.uid);
      all?.delete(program);
      if (all?.size === 0) this.running.delete(program.uid);
    }
    program.uid = uid;
    if (uid === undefined || !this.store || !isAccountUid(uid)) return;
    const all = this.running.get(uid) ?? new Set();
    this.running.set(uid, all.add(program));
  }

  private drop(program: CountedProgram, uid: number): void {
    program.places.get(uid)?.();
    program.places.delete(uid);
  }

  private over(program: CountedProgram): void {
    program.ended = true;
    this.moved(program, undefined);
    for (const uid of [...program.places.keys()]) this.drop(program, uid);
  }
}
