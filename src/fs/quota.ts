import type { MetaChange, MetaEntry, MetaStore } from './meta.ts';
import { fsError } from './types.ts';

export const QUOTA_KEY = 'quota:';
export const COUNT_WAIT_MS = 15_000;
export const ADOPT_WAIT_MS = 5000;
const LOOK_MS = 20;
const HALF_MS = 50;
const RETRY_MS = 4;
const MEET_MS = 100;
const MET_MS = 1000;

export interface UserQuota {
  limit: number;
  used?: number;
  over: number;
  under: number;
  at?: [over: number, under: number];
}

export interface QuotaRecord {
  gen: number;
  seq: number;
  tabs: string[];
  users: Record<string, UserQuota>;
}

export interface QuotaUsage {
  limit: number;
  used: number;
}

export interface FileOwner {
  uid: number;
  key: number;
}

export interface Resize {
  size(): Promise<number>;
  want(before: number): number;
}

export interface QuotaLocks {
  request(
    name: string,
    options: { mode?: 'shared' | 'exclusive'; ifAvailable?: boolean },
    run: (lock: unknown) => Promise<void>
  ): Promise<unknown>;
  query(): Promise<{ held?: Array<{ name?: string }> }>;
}

export interface QuotaPeers {
  readonly tab: string;
  readonly name: string;
  locks: QuotaLocks | undefined;
  onPeer(listener: (peer: string) => void): void;
}

export interface QuotaHost {
  meta: MetaStore;
  root: string;
  peers: QuotaPeers | undefined;
  replayed: boolean;
  owner(path: string): Promise<FileOwner>;
  scan(uids: ReadonlySet<number>): Promise<Map<number, number>>;
  halfMoved(uids: ReadonlySet<number>): Promise<ReadonlySet<number>>;
  forget(): void;
}

interface Slot {
  shared: number;
  exclusive: boolean;
  queue: Array<() => void>;
}

export class LocalLocks implements QuotaLocks {
  private readonly slots = new Map<string, Slot>();

  async request(
    name: string,
    options: { mode?: 'shared' | 'exclusive'; ifAvailable?: boolean },
    run: (lock: unknown) => Promise<void>
  ): Promise<void> {
    const shared = options.mode === 'shared';
    const slot = this.slots.get(name) ?? { shared: 0, exclusive: false, queue: [] };
    this.slots.set(name, slot);
    const taken = () => slot.exclusive || (!shared && slot.shared > 0);
    if (taken() && options.ifAvailable) return run(null);
    while (taken()) await new Promise<void>((resolve) => slot.queue.push(resolve));
    if (shared) slot.shared++;
    else slot.exclusive = true;
    try {
      await run({ name });
    } finally {
      if (shared) slot.shared--;
      else slot.exclusive = false;
      const waiting = slot.queue.splice(0);
      if (waiting.length === 0 && slot.shared === 0) this.slots.delete(name);
      for (const wake of waiting) wake();
    }
  }

  async query(): Promise<{ held: Array<{ name: string }> }> {
    return { held: [...this.slots.keys()].map((name) => ({ name })) };
  }
}

type Verdict = 'ok' | 'free' | 'full' | 'unsure';

const AGAIN = Symbol('again');
const COUNT = Symbol('count');

const delay = (ms: number, background = false) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms) as { unref?: () => void };
    if (background) timer.unref?.();
  });

const sureOver = (user: UserQuota) => user.over === user.at?.[0];
const sureUnder = (user: UserQuota) => user.used !== undefined && user.under === user.at?.[1];

export function quotaLimit(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0)
    throw fsError('EINVAL', `not a number of bytes: ${String(value)}`);
  return value as number;
}

export class Quotas {
  private readonly host: QuotaHost;
  private readonly locks: QuotaLocks;
  private readonly channel: BroadcastChannel | undefined;
  private readonly tab: string;
  private readonly strangers = new Set<string>();
  private readonly ready: Promise<void>;
  private started = false;
  private limited: ReadonlySet<number> = new Set();
  private gen = 0;
  private marked: { gen: number; release: () => void } | undefined;
  private adoption: Promise<void> = Promise.resolve();
  private enlisted = false;
  private unsettled = false;
  private unmarked = 0;
  private remarked = 0;
  private loose = 0;
  private idle: Array<() => void> = [];
  private running: Promise<unknown> = Promise.resolve();
  private next: Promise<ReadonlySet<number>> | undefined;

  constructor(host: QuotaHost) {
    this.host = host;
    const peers = host.peers;
    this.tab = peers?.tab ?? crypto.randomUUID();
    this.locks = peers?.locks ?? new LocalLocks();
    if (peers) {
      this.channel = new BroadcastChannel(`${peers.name}:quota`);
      (this.channel as BroadcastChannel & { unref?: () => void }).unref?.();
      this.channel.onmessage = ({ data }) => {
        if ((data as { unmarked?: unknown })?.unmarked === true) this.unmarked++;
        else if ((data as { gen?: unknown })?.gen !== this.gen)
          void this.adopt().catch(() => undefined);
      };
      peers.onPeer((peer) => {
        this.strangers.add(peer);
        void this.meet(peer).catch(() => undefined);
      });
    }
    this.ready = this.join();
    this.ready.catch(() => undefined);
  }

  get supported(): boolean {
    return this.host.peers === undefined || this.host.peers.locks !== undefined;
  }

  limits(uid: number | undefined): boolean {
    return uid !== undefined && this.limited.has(uid);
  }

  get active(): boolean {
    return this.limited.size > 0;
  }

  async set(uid: number, limit: number | undefined): Promise<void> {
    if (!this.supported) throw fsError('ENOTSUP', 'a user ceiling needs Web Locks');
    await this.ready;
    let before: number | undefined;
    await this.tx((record) => {
      const { [uid]: old, ...others } = record.users;
      before = old?.limit;
      if (limit === undefined) {
        if (!old) return record;
        return { ...record, gen: record.gen + 1, users: others };
      }
      const seq = record.seq + 1;
      const user = old ? { ...old, limit } : { limit, over: 0, under: seq };
      return { ...record, seq, users: { ...others, [uid]: user } };
    });
    if (limit === undefined) return before === undefined ? undefined : this.told();
    try {
      await this.countFor(uid, true);
    } catch (err) {
      await this.tx((record) => {
        const { [uid]: user, ...users } = record.users;
        if (user && before !== undefined) users[uid] = { ...user, limit: before };
        return { ...record, gen: record.gen + 1, users };
      });
      await this.told();
      throw err;
    }
  }

  async usage(uid: number): Promise<QuotaUsage | undefined> {
    await this.ready;
    for (let counted = false; ; counted = true) {
      await this.remark();
      const user = (await this.read())?.users[uid];
      if (!user) return undefined;
      const sure = sureUnder(user) && !(await this.doubtful(user));
      if (sure && (counted || !(await this.older())))
        return { limit: user.limit, used: user.used as number };
      await this.countFor(uid);
    }
  }

  async resize<T>(path: string, file: Resize, op: () => Promise<T>): Promise<T> {
    if (!this.started) await this.ready;
    for (let counts = 0; ; ) {
      const gen = this.gen;
      const owner = this.active ? await this.host.owner(path) : undefined;
      if (gen !== this.gen) continue;
      if (!owner || !this.limited.has(owner.uid)) return this.loosely(op);
      const out = await this.alone(owner, async () => {
        if (!(await this.still(path, owner))) return AGAIN;
        return this.resized(path, owner.uid, file, op, counts > 0);
      });
      if (out === COUNT) {
        counts++;
        await this.countFor(owner.uid);
      } else if (out !== AGAIN) return out as T;
    }
  }

  async removing<T>(path: string, size: () => Promise<number>, op: () => Promise<T>): Promise<T> {
    if (!this.started) await this.ready;
    const owner = this.active ? await this.host.owner(path) : undefined;
    if (!owner || !this.limited.has(owner.uid)) return this.loosely(op);
    let out!: T;
    await this.steady(() =>
      this.locks.request(this.fileLock(owner), { ifAvailable: true }, async (lock) => {
        const known = lock !== null && (await this.still(path, owner));
        const before = known ? await size().catch(() => undefined) : undefined;
        await this.enlist().catch(() => this.missed());
        try {
          out = await op();
        } catch (err) {
          await this.doubt('over');
          throw err;
        }
        if (before === undefined) await this.doubt('over').catch(() => this.missed());
        else await this.settle(owner.uid, -before);
      })
    );
    return out;
  }

  async wiping<T>(op: () => Promise<T>): Promise<T> {
    if (!this.started) await this.ready;
    if (this.active) await this.enlist().catch(() => this.missed());
    try {
      return await op();
    } finally {
      await this.doubt('over').catch(() => this.missed());
    }
  }

  async give(
    path: string,
    to: number,
    size: () => Promise<number>,
    op: () => Promise<void>
  ): Promise<void> {
    if (!this.started) await this.ready;
    for (let counts = 0; ; ) {
      const owner = this.active ? await this.host.owner(path) : undefined;
      if (!owner || (!this.limited.has(owner.uid) && !this.limited.has(to)))
        return this.loosely(op);
      if (owner.uid === to) return op();
      const out = await this.alone(owner, async () => {
        if (!(await this.still(path, owner))) return AGAIN;
        const bytes = await size();
        const verdict = await this.reserve(to, bytes, counts > 0, true);
        if (verdict === 'unsure') return COUNT;
        if (verdict === 'full') throw fsError('EDQUOT', path);
        try {
          await op();
        } catch (err) {
          await this.doubt('over');
          throw err;
        }
        await this.settle(owner.uid, -bytes);
        return undefined;
      });
      if (out === undefined) return;
      if (out !== COUNT) continue;
      counts++;
      await this.countFor(to);
    }
  }

  async moving<T>(
    uids: readonly (number | undefined)[] | undefined,
    op: () => Promise<T>
  ): Promise<T> {
    if (!this.started) await this.ready;
    const steady = this.active && (!uids || uids.some((uid) => this.limits(uid)));
    return steady ? this.steady(op) : this.loosely(op);
  }

  async adopting(op: () => Promise<void>): Promise<void> {
    await this.moving(undefined, async () => {
      await this.doubt('under', true);
      await op();
    });
  }

  private async steady<T>(op: () => Promise<T>): Promise<T> {
    let out!: T;
    await this.locks.request(this.lock('steady'), { mode: 'shared' }, async () => {
      out = await op();
    });
    return out;
  }

  async doubt(kind: 'over' | 'under', unknown = false): Promise<void> {
    if (!this.started) await this.ready;
    if (!this.active) return;
    await this.tx((record) => {
      const seq = record.seq + 1;
      const users = Object.entries(record.users).map(([uid, user]) => {
        const { used, ...rest } = user;
        const kept = unknown || used === undefined ? rest : user;
        return [uid, { ...kept, [kind]: seq }] as const;
      });
      return { ...record, seq, users: Object.fromEntries(users) };
    });
  }

  async replayed(): Promise<void> {
    await this.doubt('under').catch(() => this.missed());
  }

  private missed(): void {
    this.unmarked++;
    this.channel?.postMessage({ unmarked: true });
  }

  private async remark(): Promise<void> {
    const { unmarked } = this;
    if (unmarked === this.remarked) return;
    await this.doubt('under');
    this.remarked = Math.max(this.remarked, unmarked);
  }

  private lock(name: string): string {
    return `slicc-quota-${name}:${this.host.root}`;
  }

  private fileLock({ key }: FileOwner): string {
    return this.lock(`file-${key}`);
  }

  private async still(path: string, owner: FileOwner): Promise<boolean> {
    const now = await this.host.owner(path);
    return now.uid === owner.uid && now.key === owner.key;
  }

  private alone<T>(owner: FileOwner, op: () => Promise<T>): Promise<T> {
    return this.steady(async () => {
      let out!: T;
      await this.locks.request(this.fileLock(owner), {}, async () => {
        out = await op();
      });
      return out;
    });
  }

  private async resized<T>(
    path: string,
    uid: number,
    file: Resize,
    op: () => Promise<T>,
    counted: boolean
  ): Promise<T | typeof COUNT> {
    const before = await file.size();
    const change = file.want(before) - before;
    const growth = Math.max(0, change);
    const verdict = await this.reserve(uid, growth, counted);
    if (verdict === 'unsure') return COUNT;
    if (verdict === 'full') throw fsError('EDQUOT', path);
    if (verdict === 'free') return op();
    let out: T;
    try {
      out = await op();
    } catch (err) {
      const after = await file.size().catch(() => undefined);
      if (after === undefined) await this.doubt('over');
      else await this.settle(uid, after - before - growth);
      throw err;
    }
    await this.settle(uid, change - growth);
    return out;
  }

  private async loosely<T>(op: () => Promise<T>): Promise<T> {
    this.loose++;
    try {
      return await op();
    } finally {
      this.loose--;
      if (this.loose === 0) for (const done of this.idle.splice(0)) done();
    }
  }

  private async drained(): Promise<void> {
    if (this.loose > 0) await new Promise<void>((resolve) => this.idle.push(resolve));
  }

  private async read(): Promise<QuotaRecord | undefined> {
    const { meta } = this.host;
    const [entry] = await (meta.fresh ?? meta.get).call(meta, [QUOTA_KEY]);
    return entry?.quota;
  }

  private async tx(change: (record: QuotaRecord) => QuotaRecord): Promise<void> {
    const { meta } = this.host;
    const update: MetaChange = (entry: MetaEntry | undefined) => {
      const record = entry?.quota ?? { gen: 0, seq: 0, tabs: [], users: {} };
      const quota = change(record);
      if (quota === record) return entry;
      return { path: QUOTA_KEY, copyStamp: { kind: 'file' }, quota };
    };
    await (meta.quietly ?? meta.update).call(meta, QUOTA_KEY, update);
  }

  private enlistedIn(record: QuotaRecord): QuotaRecord {
    return record.tabs.includes(this.tab)
      ? record
      : { ...record, tabs: [...record.tabs, this.tab] };
  }

  private async enlist(): Promise<void> {
    if (this.enlisted) return;
    await this.tx((record) => this.enlistedIn(record));
    this.enlisted = true;
  }

  private async reserve(
    uid: number,
    growth: number,
    counted: boolean,
    giving = false
  ): Promise<Verdict> {
    if (growth === 0 && !giving) {
      await this.enlist();
      return 'ok';
    }
    await this.remark();
    if (!counted && (await this.older())) return 'unsure';
    let verdict: Verdict = 'free';
    let seen: UserQuota | undefined;
    await this.tx((record) => {
      const user = record.users[uid];
      seen = user;
      verdict = 'free';
      if (!user) return this.enlistedIn(record);
      if (giving ? user.used === undefined : !sureUnder(user)) verdict = 'unsure';
      else verdict = (user.used as number) + growth > user.limit ? 'full' : 'ok';
      if (verdict !== 'ok') return record;
      const seq = record.seq + 1;
      const kept = {
        ...user,
        used: (user.used as number) + growth,
        ...(giving && { under: seq }),
      };
      return { ...this.enlistedIn(record), seq, users: { ...record.users, [uid]: kept } };
    });
    if (verdict === ('ok' as Verdict)) this.enlisted = true;
    if (verdict === ('full' as Verdict) && (await this.doubtful(seen as UserQuota)))
      return 'unsure';
    return verdict;
  }

  private async settle(uid: number, delta: number): Promise<void> {
    if (delta === 0) return;
    await this.tx((record) => {
      const user = record.users[uid];
      if (user?.used === undefined) return record;
      const used = Math.max(0, user.used + delta);
      return { ...record, users: { ...record.users, [uid]: { ...user, used } } };
    }).catch(() => {
      this.unsettled = true;
    });
  }

  private async doubtful(user: UserQuota): Promise<boolean> {
    if (this.unsettled || !sureOver(user)) return true;
    const { tabs = [] } = (await this.read()) ?? {};
    const { marks } = await this.look();
    return tabs.some((tab) => tab !== this.tab && !marks.has(tab));
  }

  private mark(tab: string, gen: number | string): string {
    return `${this.host.peers?.name}#quota:${tab}:${gen}`;
  }

  private async look(): Promise<{ marks: Map<string, number>; watching: string[] }> {
    const marks = new Map<string, number>();
    const watching: string[] = [];
    const { peers } = this.host;
    if (!peers) return { marks, watching };
    const prefix = `${peers.name}#quota:`;
    for (const { name = '' } of (await this.locks.query()).held ?? []) {
      if (name.startsWith(`${peers.name}:`)) watching.push(name.slice(peers.name.length + 1));
      if (!name.startsWith(prefix)) continue;
      const [tab = '', gen] = name.slice(prefix.length).split(':');
      marks.set(tab, Math.max(marks.get(tab) ?? 0, Number(gen)));
    }
    return { marks, watching };
  }

  private async older(): Promise<boolean> {
    if (this.strangers.size === 0) return false;
    const { marks, watching } = await this.look();
    let found = false;
    for (const tab of this.strangers) {
      const known = marks.has(tab);
      if (!known) found = true;
      if (known || !watching.includes(tab)) this.strangers.delete(tab);
    }
    return found;
  }

  private async meet(peer: string): Promise<void> {
    await this.ready;
    const began = performance.now();
    for (let told = false; ; ) {
      await delay(told ? MET_MS : MEET_MS, true);
      const { marks, watching } = await this.look();
      if (marks.has(peer)) {
        this.strangers.delete(peer);
        return;
      }
      const left = !watching.includes(peer);
      if (left || (!told && performance.now() - began > ADOPT_WAIT_MS)) {
        told = true;
        await this.doubt('under');
        if (left || !this.active) return;
      }
    }
  }

  private hold(gen: number): Promise<void> {
    if (this.marked?.gen === gen || !this.host.peers) return Promise.resolve();
    const { promise, resolve: release } = Promise.withResolvers<void>();
    return new Promise<void>((held, failed) => {
      this.locks
        .request(this.mark(this.tab, gen), {}, () => {
          this.marked?.release();
          this.marked = { gen, release };
          held();
          return promise;
        })
        .catch(failed);
    });
  }

  private async join(): Promise<void> {
    if (!this.supported) return;
    await this.locks.request(this.lock('join'), {}, async () => {
      const first = (await this.look()).marks.size === 0;
      const record = await this.read();
      const counted = Object.values(record?.users ?? {}).some((user) => user.used !== undefined);
      if (counted && (first || this.host.replayed))
        await this.tx((now) => {
          const seq = now.seq + 1;
          const users = Object.entries(now.users).map(
            ([uid, { limit }]) => [uid, { limit, over: 0, under: seq }] as const
          );
          return { ...now, seq, users: Object.fromEntries(users) };
        }).catch(() => this.missed());
      await this.adopt();
    });
    this.started = true;
  }

  private adopt(): Promise<void> {
    const adopted = this.adoption.then(async () => {
      for (;;) {
        const record = await this.read();
        const gen = record?.gen ?? 0;
        if (gen === this.gen && (this.marked?.gen === gen || !this.host.peers)) {
          this.limited = new Set(Object.keys(record?.users ?? {}).map(Number));
          return;
        }
        this.gen = gen;
        this.limited = new Set(Object.keys(record?.users ?? {}).map(Number));
        this.host.forget();
        await this.drained();
        await this.hold(gen);
      }
    });
    this.adoption = adopted.catch(() => undefined);
    return adopted;
  }

  private async told(): Promise<void> {
    await this.adopt();
    this.channel?.postMessage({ gen: this.gen });
  }

  private async countFor(uid: number, strict = false): Promise<void> {
    const until = performance.now() + COUNT_WAIT_MS;
    const only = new Set([uid]);
    while ((await this.host.halfMoved(only)).size > 0 || (await this.count(strict)).has(uid)) {
      if (performance.now() > until)
        throw fsError('EBUSY', 'a move of files of a user with a ceiling was not finished in time');
      await delay(HALF_MS);
    }
  }

  private count(strict = false): Promise<ReadonlySet<number>> {
    if (strict) {
      const mine = this.running.catch(() => undefined).then(() => this.counted(true));
      this.running = mine;
      return mine;
    }
    this.next ??= this.running
      .catch(() => undefined)
      .then(() => {
        this.next = undefined;
        const mine = this.counted(false);
        this.running = mine;
        return mine;
      });
    return this.next;
  }

  private async counted(strict: boolean): Promise<ReadonlySet<number>> {
    const began = performance.now();
    await this.tx((record) =>
      strict || Object.values(record.users).some((user) => !sureUnder(user))
        ? { ...record, gen: record.gen + 1 }
        : record
    );
    await this.told();
    await this.adoptedBy(this.gen, began + ADOPT_WAIT_MS, strict);
    for (;;) {
      const skipped = await this.countedAlone();
      if (skipped) return skipped;
      if (performance.now() - began > COUNT_WAIT_MS)
        throw fsError('EBUSY', 'the files of the users with a ceiling were not counted in time');
      await delay(RETRY_MS + Math.random() * RETRY_MS);
    }
  }

  private async adoptedBy(gen: number, until: number, strict: boolean): Promise<void> {
    if (!this.host.peers) return;
    for (;;) {
      const { marks, watching } = await this.look();
      const late = [...marks.values()].some((at) => at < gen);
      const older = strict && watching.some((tab) => !marks.has(tab));
      if (!late && !older) return;
      if (performance.now() > until)
        throw fsError(
          'EBUSY',
          older
            ? 'a tab on this root runs a kernel that enforces no user ceiling'
            : 'a tab on this root did not take up the user ceilings'
        );
      this.channel?.postMessage({ gen });
      await delay(LOOK_MS);
    }
  }

  private async countedAlone(): Promise<ReadonlySet<number> | undefined> {
    let skipped: ReadonlySet<number> | undefined;
    await this.locks.request(
      this.lock('steady'),
      { mode: 'exclusive', ifAvailable: true },
      async (lock) => {
        if (lock === null) return;
        const record = await this.read();
        const uids = Object.keys(record?.users ?? {}).map(Number);
        const half = await this.host.halfMoved(new Set(uids));
        skipped = half;
        if (!record) return;
        const { marks } = await this.look();
        this.unsettled = false;
        const sums = await this.host.scan(new Set(uids.filter((uid) => !half.has(uid))));
        await this.tx((now) => {
          const seq = now.seq + 1;
          const users = { ...now.users };
          for (const [uid, { over, under }] of Object.entries(record.users)) {
            const user = users[uid];
            if (!user) continue;
            users[uid] = half.has(Number(uid))
              ? { ...user, over: seq }
              : { ...user, used: sums.get(Number(uid)) ?? 0, at: [over, under] };
          }
          const tabs = now.tabs.filter((tab) => tab === this.tab || marks.has(tab));
          return { ...now, seq, tabs, users };
        });
      }
    );
    return skipped;
  }
}
