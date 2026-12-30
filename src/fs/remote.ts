import type { QuotaLocks } from './quota.ts';
import { Replacements } from './replaced.ts';
import { fsError, type HeardChange } from './types.ts';

export interface RemoteChange extends HeardChange {
  trees: readonly string[];
}

export interface PeerRename {
  from: string;
  to: string;
  lock: string;
}

export type RemoteListener = (change: RemoteChange) => void;

export const ANNOUNCE_WAIT_MS = 500;
export const PRUNE_EVERY_MS = 30_000;
export const MOURN_TRIES = 5;
export const MOURN_RETRY_MS = 100;
export const RENAME_ACK_MAX_MS = 10_000;
export const ANNOUNCE_POLL_MS = 20;
export const JOIN_WAIT_MS = 10_000;
export const RELEASE_VERSION = 1;

export interface ReleaseAsk {
  id: string;
  path: string;
  reason: 'replace' | 'remove';
  asker: string;
  v: number;
}

export type Releasing = (
  path: string,
  reason: ReleaseAsk['reason']
) => Promise<(replaced: boolean) => void>;

export const RELEASE_LEASE_MS = 2000;
export const RELEASE_SETTLE_MS = 50;

interface Release {
  state: 'blocking' | 'acked' | 'committed' | 'expired' | 'ended';
  end?: (replaced: boolean) => void;
  timer?: ReturnType<typeof setTimeout>;
}

export function releaseMarker(name: string, tab: string): string {
  return `${name}#release:${tab}`;
}

export function askerLock(name: string, id: string, path: string): string {
  return `${name}#asker:${id}:${encodeURIComponent(path)}`;
}

export function askerOf(name: string, lock: string): { id: string; path: string } | undefined {
  const prefix = `${name}#asker:`;
  if (!lock.startsWith(prefix)) return undefined;
  const rest = lock.slice(prefix.length);
  const cut = rest.indexOf(':');
  if (cut <= 0) return undefined;
  try {
    const path = decodeURIComponent(rest.slice(cut + 1));
    return path.startsWith('/') ? { id: rest.slice(0, cut), path } : undefined;
  } catch {
    return undefined;
  }
}

export type Joining = (path: string, ended: Promise<void>) => void;

export const HOLD_RELEASE_MS = 2000;
export const HOLD_PAUSE_MAX_MS = 10_000;
export const HOLDS_RECHECK_MS = 1000;

export function holdsMarker(name: string, tab: string): string {
  return `${name}#holds:${tab}`;
}

export interface HoldAsk {
  id: string;
  rank?: string;
  tree: string;
  to?: string | null;
  tab: string;
  v: number;
}

export interface HoldOutcome {
  at?: string | null;
  unknown?: true;
}

export type HoldPausing = (ask: HoldAsk) => Promise<(outcome: HoldOutcome) => void>;

export class HoldYield extends Error {
  readonly after: Promise<void>;

  readonly rank: string;

  constructor(after: Promise<void>, rank: string) {
    super('another tab goes first');
    this.after = after;
    this.rank = rank;
  }
}

const overlaps = (a: string, b: string) =>
  a === b || a === '/' || b === '/' || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

const before = (
  a: { rank?: string; id: string; tab: string },
  b: { rank: string; tab: string }
) => {
  const rank = a.rank ?? a.id;
  return rank < b.rank || (rank === b.rank && a.tab < b.tab);
};

interface WatchMessage {
  hello?: string;
  here?: string;
  to?: string;
  tab?: string;
  seq?: number;
  paths?: string[];
  ack?: number;
  from?: string;
  changed?: string[];
  replacing?: string;
  replaced?: boolean;
  unreplaced?: string;
  renames?: true;
  keeps?: true;
  under?: string;
  heldDirs?: string[];
  renaming?: PeerRename;
  renamed?: string;
  flushing?: string;
  holds?: { add: Array<[string, string | undefined]>; drop: string[]; instance?: string };
  keeping?: { paths: string[] };
  kept?: { items: PeerKept[]; paths?: string[] };
  instance?: string;
  releaseAsk?: ReleaseAsk;
  releaseCommit?: string;
  releaseAbort?: string;
  releaseDone?: string;
  holdAsk?: HoldAsk;
  holdAnswer?: string;
  holdDone?: string;
  at?: string | null;
}

export interface PeerKept {
  path: string;
  hidden: string | undefined;
  fid: string | undefined;
}

export interface PeerHolder {
  tab: string;
  path: string;
  fid: string | undefined;
  instance: string | undefined;
}

export interface KeepHandlers {
  keeping(tab: string, paths: readonly string[]): Promise<void>;
  kept(tab: string, items: readonly PeerKept[], paths: readonly string[]): Promise<void>;
  left(tab: string): void;
}

export interface LockManagerLike {
  request(name: string, callback: () => Promise<void>): Promise<unknown>;
  request(
    name: string,
    options: { signal?: AbortSignal; mode?: 'shared' | 'exclusive' },
    callback: () => Promise<void>
  ): Promise<unknown>;
  query(): Promise<{ held?: Array<{ name?: string }>; pending?: Array<{ name?: string }> }>;
}

export function lockManager(): LockManagerLike | undefined {
  return (globalThis.navigator as { locks?: LockManagerLike } | undefined)?.locks;
}

export class RemoteWatch {
  private readonly channel: BroadcastChannel;
  readonly name: string;
  readonly tab = crypto.randomUUID();
  private readonly peers = new Set<string>();
  private readonly mourned = new Set<string>();
  private readonly departed = new Set<string>();
  private readonly others = new Map<string, readonly string[]>();
  private readonly union = new Set<string>();
  private readonly myHolds = new Map<string, string | undefined>();
  private readonly peerHolds = new Map<string, Map<string, string | undefined>>();
  private holdsSent = 0;
  private readonly silent = new Set<string>();
  private readonly holders = new Set<string>();
  private readonly queries = new Map<number, Set<string>>();
  directoriesUnder: ((path: string) => string[]) | undefined;
  private readonly instances = new Map<string, string>();
  instance: string | undefined;
  keeps: KeepHandlers | undefined;
  private readonly listeners = new Set<RemoteListener>();
  private readonly waiting = new Map<number, { left: Set<string>; done: () => void }>();
  private readonly locks: LockManagerLike | undefined;
  private mine: readonly string[] = [];
  private seq = 0;
  private pruned = 0;
  private readonly joined: Promise<void>;
  private met: (() => void) | undefined;
  private readonly flushes = new Map<string, PromiseWithResolvers<void>>();
  private readonly unheard = new Set<string>();
  private settled = false;
  locked = false;
  private unsent: object[] | undefined = [];
  quiet: (() => Promise<void>) | undefined;
  crowd: ((crowded: boolean) => void) | undefined;
  gone: (() => void) | undefined;
  newPeer: ((peer: string) => void) | undefined;
  holdsChanged: (() => void) | undefined;
  renaming: ((rename: PeerRename) => Promise<void>) | undefined;
  renamed: ((lock: string) => void) | undefined;
  releasing: Releasing | undefined;
  holdPausing: HoldPausing | undefined;
  unheld: (() => void) | undefined;
  readonly holds: boolean;
  private holdsSeen = Number.NEGATIVE_INFINITY;
  private readonly paused = new Map<string, (outcome: HoldOutcome) => void>();
  private readonly doneEarly = new Map<string, HoldOutcome>();
  private readonly asking = new Map<
    string,
    { tree: string; rank: string; yieldTo: (ask: HoldAsk) => void }
  >();
  private readonly pending = new Map<string, HoldAsk>();
  private readonly ended = new Map<string, PromiseWithResolvers<void>>();
  private readonly holdAnswers = new Map<string, (tab: string) => void>();
  private readonly releases = new Map<string, Release>();
  private readonly joinedAsks = new Map<string, { path: string; ended: Promise<void> }>();
  private joining: Joining | undefined;
  private readonly askersSeen = Promise.withResolvers<void>();
  private readonly ackers = new Set<string>();
  private told: boolean | undefined;
  private counted = 0;

  private recount(): void {
    const now = this.crowded();
    if (now === this.told && this.peers.size === this.counted) return;
    this.told = now;
    this.counted = this.peers.size;
    this.crowd?.(now);
  }

  constructor(name: string, options: { locks?: LockManagerLike | null; holds?: boolean } = {}) {
    this.name = name;
    this.locks = options.locks === undefined ? lockManager() : (options.locks ?? undefined);
    this.holds = options.holds === true && this.locks !== undefined;
    this.channel = new BroadcastChannel(name);
    this.channel.onmessage = ({ data }) => this.receive(data as WatchMessage);
    (this.channel as BroadcastChannel & { unref?: () => void }).unref?.();
    void this.locks?.request(releaseMarker(name, this.tab), () => new Promise<void>(() => {}));
    const tabLock = () =>
      new Promise<void>((resolve) => {
        void this.locks?.request(this.lockOf(this.tab), () => {
          this.locked = true;
          this.send();
          resolve();
          return new Promise<void>(() => {});
        });
        if (!this.locks) {
          this.unsent = undefined;
          resolve();
        }
      });
    const granted = this.holds ? this.marked().then(tabLock) : tabLock();
    if (!this.locks) this.askersSeen.resolve();
    this.joined = granted
      .then(() => this.join())
      .finally(() => this.askersSeen.resolve())
      .then(() => {
        this.settled = true;
        this.recount();
      });
    this.post({ hello: this.tab, renames: true, keeps: true });
  }

  greetAgain(): void {
    this.post({ hello: this.tab, renames: true, keeps: true });
    this.emit({ paths: [], trees: ['/'], content: true });
  }

  private marked(): Promise<void> {
    return new Promise<void>((resolve) => {
      void this.locks?.request(holdsMarker(this.name, this.tab), () => {
        resolve();
        return new Promise<void>(() => {});
      });
    });
  }

  private async nonHolders(): Promise<{ holders: string[]; others: string[] }> {
    const held = ((await this.locks?.query())?.held ?? []).map((lock) => lock.name ?? '');
    const prefix = `${this.name}:`;
    const mine = this.lockOf(this.tab);
    const tabs = held
      .filter((lock) => lock.startsWith(prefix) && lock !== mine)
      .map((lock) => lock.slice(prefix.length));
    const marked = new Set(held);
    const holds = (tab: string) => marked.has(holdsMarker(this.name, tab));
    return { holders: tabs.filter(holds), others: tabs.filter((tab) => !holds(tab)) };
  }

  async holdsAllowed(): Promise<boolean> {
    if (!this.holds) return false;
    if (performance.now() - this.holdsSeen < HOLDS_RECHECK_MS) return true;
    const { others } = await this.nonHolders();
    if (others.length > 0) {
      this.holdsSeen = Number.NEGATIVE_INFINITY;
      this.unheld?.();
      return false;
    }
    this.holdsSeen = performance.now();
    return true;
  }

  private async greetedHolds(tab: string): Promise<void> {
    if (!this.holds || tab === this.tab) return;
    const { others } = await this.nonHolders();
    if (!others.includes(tab)) return;
    this.holdsSeen = Number.NEGATIVE_INFINITY;
    this.unheld?.();
  }

  async holdRelease(
    tree: string,
    to: string | null | undefined,
    ranked?: string
  ): Promise<(at?: string | null) => void> {
    const { holders } = this.holds ? await this.nonHolders() : { holders: [] };
    if (holders.length === 0) return () => undefined;
    const id = crypto.randomUUID();
    const rank = ranked ?? id;
    const mine = { rank, tab: this.tab };
    const left = new Set(holders);
    const done = (at?: string | null) =>
      this.channel.postMessage({ holdDone: id, ...(at !== undefined ? { at } : {}) });
    const first = [...this.pending.values()].find(
      (ask) => overlaps(ask.tree, tree) && before(ask, mine)
    );
    if (first) throw new HoldYield(this.endOf(first), rank);
    let winner: HoldAsk | undefined;
    const answered = await new Promise<boolean>((resolve) => {
      const settle = () => {
        if (left.size > 0) return;
        finish(true);
      };
      const finish = (ok: boolean) => {
        clearTimeout(timer);
        clearInterval(pruning);
        this.holdAnswers.delete(id);
        this.asking.delete(id);
        resolve(ok);
      };
      this.asking.set(id, {
        tree,
        rank,
        yieldTo: (ask) => {
          winner = ask;
          finish(false);
        },
      });
      this.holdAnswers.set(id, (tab) => {
        left.delete(tab);
        settle();
      });
      const timer = setTimeout(() => finish(false), HOLD_RELEASE_MS);
      const pruning = setInterval(() => {
        void this.nonHolders().then(({ holders: live }) => {
          for (const tab of [...left]) if (!live.includes(tab)) left.delete(tab);
          settle();
        });
      }, ANNOUNCE_POLL_MS * 5);
      const ask: HoldAsk = {
        id,
        rank,
        tree,
        tab: this.tab,
        v: 1,
        ...(to !== undefined ? { to } : {}),
      };
      this.channel.postMessage({ holdAsk: ask });
    });
    if (!answered) {
      done();
      if (winner) throw new HoldYield(this.endOf(winner), rank);
      throw fsError('EBUSY', tree);
    }
    return done;
  }

  private endOf(ask: HoldAsk): Promise<void> {
    let end = this.ended.get(ask.id);
    if (!end) {
      const made = Promise.withResolvers<void>();
      this.ended.set(ask.id, made);
      const watching = new AbortController();
      const timer = setTimeout(made.resolve, HOLD_PAUSE_MAX_MS);
      this.locks
        ?.request(this.lockOf(ask.tab), { signal: watching.signal }, async () => made.resolve())
        .catch(() => undefined);
      void made.promise.then(() => {
        clearTimeout(timer);
        watching.abort();
        this.ended.delete(ask.id);
      });
      end = made;
    }
    return end.promise;
  }

  private async holdAsked(ask: HoldAsk): Promise<void> {
    if (ask.tab === this.tab || ask.v !== 1 || typeof ask.tree !== 'string') return;
    const pausing = this.holds ? this.holdPausing : undefined;
    this.pending.set(ask.id, ask);
    for (const mine of [...this.asking.values()])
      if (overlaps(mine.tree, ask.tree) && before(ask, { rank: mine.rank, tab: this.tab }))
        mine.yieldTo(ask);
    const finish = pausing ? await pausing(ask).catch(() => undefined) : undefined;
    this.pending.delete(ask.id);
    this.channel.postMessage({ holdAnswer: ask.id, tab: this.tab });
    if (!finish) return;
    let ended = false;
    const watching = new AbortController();
    const end = (outcome: HoldOutcome) => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      watching.abort();
      this.paused.delete(ask.id);
      finish(outcome);
    };
    this.paused.set(ask.id, end);
    const early = this.doneEarly.get(ask.id);
    this.doneEarly.delete(ask.id);
    const timer = setTimeout(() => end({ unknown: true }), HOLD_PAUSE_MAX_MS);
    this.locks
      ?.request(this.lockOf(ask.tab), { signal: watching.signal }, async () =>
        end({ unknown: true })
      )
      .catch(() => undefined);
    if (early) end(early);
  }

  private holdHeard(data: WatchMessage): void {
    const greeter = data.hello ?? data.here;
    if (greeter !== undefined && this.holds) void this.greetedHolds(greeter);
    if (data.holdAsk !== undefined) void this.holdAsked(data.holdAsk);
    if (data.holdAnswer !== undefined && data.tab !== undefined)
      this.holdAnswers.get(data.holdAnswer)?.(data.tab);
    if (data.holdDone === undefined) return;
    this.ended.get(data.holdDone)?.resolve();
    this.pending.delete(data.holdDone);
    const outcome = data.at === undefined ? {} : { at: data.at };
    const end = this.paused.get(data.holdDone);
    if (end) {
      end(outcome);
      return;
    }
    if (this.doneEarly.size >= 64) this.doneEarly.clear();
    this.doneEarly.set(data.holdDone, outcome);
  }

  private post(data: object): void {
    if (this.unsent) this.unsent.push(data);
    else this.channel.postMessage(data);
  }

  private send(): void {
    const unsent = this.unsent ?? [];
    this.unsent = undefined;
    for (const data of unsent) this.channel.postMessage(data);
  }

  private async join(): Promise<void> {
    if (!this.locks) return;
    const prefix = `${this.name}:`;
    const mine = this.lockOf(this.tab);
    const held = ((await this.locks.query()).held ?? []).map((lock) => lock.name ?? '');
    this.joinAskers(held);
    const others = held
      .filter((name) => name.startsWith(prefix) && name !== mine)
      .map((name) => name.slice(prefix.length));
    if (others.length === 0) return;
    for (const tab of others)
      if (!this.peers.has(tab) && !this.flushes.has(tab)) this.unheard.add(tab);
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, JOIN_WAIT_MS);
      this.met = () => {
        if (this.unheard.size > 0) return;
        clearTimeout(timer);
        resolve();
      };
      for (const tab of others) void this.mourn(tab);
      this.met();
    });
    this.unheard.clear();
    await Promise.all([...this.flushes.values()].map((flush) => flush.promise));
  }

  private joinAskers(held: readonly string[]): void {
    for (const lock of held) {
      const ask = askerOf(this.name, lock);
      if (!ask || this.joinedAsks.has(ask.id) || this.releases.has(ask.id)) continue;
      const quiet = () => undefined;
      const ended = Promise.resolve(this.locks?.request(lock, async () => {})).then(quiet, quiet);
      this.joinedAsks.set(ask.id, { path: ask.path, ended });
      void ended.then(() => this.joinedAsks.delete(ask.id));
      this.joining?.(ask.path, ended);
    }
    this.askersSeen.resolve();
  }

  joinReleases(joining: Joining): Promise<void> {
    this.joining = joining;
    for (const { path, ended } of this.joinedAsks.values()) joining(path, ended);
    return this.askersSeen.promise;
  }

  private answered(peer: string): void {
    this.unheard.delete(peer);
    this.met?.();
  }

  private flushingAt(peer: string): void {
    if (this.locks && !this.flushes.has(peer)) {
      this.flushes.set(peer, Promise.withResolvers<void>());
      void this.mourn(peer);
    }
    this.answered(peer);
  }

  private flushedAt(peer: string): void {
    this.flushes.get(peer)?.resolve();
    this.flushes.delete(peer);
    this.answered(peer);
  }

  async peered(): Promise<boolean> {
    await this.joined;
    while (this.flushes.size > 0) {
      await Promise.all([...this.flushes.values()].map((flush) => flush.promise));
    }
    return this.peers.size > 0;
  }

  async joinedAll(cap: number): Promise<boolean> {
    if (!this.locks) return true;
    const prefix = `${this.name}:`;
    const began = performance.now();
    for (;;) {
      const held = ((await this.locks.query()).held ?? []).map((lock) => lock.name ?? '');
      const silent = held.some(
        (name) =>
          name.startsWith(prefix) &&
          name !== this.lockOf(this.tab) &&
          !this.peers.has(name.slice(prefix.length))
      );
      if (!silent) return true;
      if (performance.now() - began >= cap) return false;
      await new Promise((resolve) => setTimeout(resolve, ANNOUNCE_POLL_MS));
    }
  }

  legacy(): string[] {
    return [...this.peers].filter((peer) => !this.ackers.has(peer));
  }

  crowded(): boolean {
    return !this.settled || this.peers.size > 0;
  }

  private lockOf(tab: string): string {
    return `${this.name}:${tab}`;
  }

  private receive(data: WatchMessage): void {
    const spoke = data.hello ?? data.here ?? data.tab ?? data.from;
    if (spoke !== undefined) this.silent.delete(spoke);
    const sender = data.hello ?? data.here ?? (data.paths !== undefined ? data.tab : undefined);
    if (sender !== undefined && data.renames) this.ackers.add(sender);
    const keeper = data.hello ?? data.here;
    if (keeper !== undefined && data.keeps) this.holders.add(keeper);
    if (data.hello !== undefined) this.greeted(data.hello);
    if (data.renaming !== undefined && data.tab !== undefined) this.heard(data);
    if (data.renamed !== undefined) this.renamed?.(data.renamed);
    if (data.flushing !== undefined && data.to === this.tab) this.flushingAt(data.flushing);
    if (data.here !== undefined && data.to === this.tab) {
      this.flushedAt(data.here);
      this.arrived(data.here);
    }
    if (data.tab !== undefined && data.paths !== undefined) this.announced(data);
    this.holdsHeard(data);
    if (data.ack !== undefined && data.to === this.tab && data.from !== undefined) {
      if (data.instance !== undefined) this.instances.set(data.from, data.instance);
      this.heardDirectories(data.ack, data.heldDirs);
      this.acked(data.ack, data.from);
    }
    this.replacedHeard(data);
    if (data.changed !== undefined) this.emit({ paths: data.changed, trees: [], content: true });
    this.releaseHeard(data);
    this.holdHeard(data);
  }

  readonly replacements = new Replacements();

  private replacedHeard({ replacing, changed, replaced, unreplaced }: WatchMessage): void {
    if (replacing !== undefined) this.replacements.begins(replacing);
    if (unreplaced !== undefined) this.replacements.ends(unreplaced, false);
    if (replaced) for (const path of changed ?? []) this.replacements.ends(path, true);
  }

  replacing(path: string): void {
    if (this.crowded()) this.post({ tab: this.tab, replacing: path });
  }

  unreplaced(path: string): void {
    if (this.crowded()) this.post({ unreplaced: path });
  }

  async replacementOf(path: string): Promise<void> {
    const peers = new Set([...this.peers].filter((peer) => !this.silent.has(peer)));
    if (peers.size === 0) return;
    const seq = ++this.seq;
    this.post({ tab: this.tab, paths: this.mine, seq, renames: true });
    await this.acks(seq, peers, (left) => {
      for (const peer of left) this.silent.add(peer);
    });
    await this.replacements.outcome(path);
  }

  private async releaseAsked(ask: ReleaseAsk): Promise<void> {
    const answer = (verdict: { ok: true } | { refused: string }) =>
      this.channel.postMessage({ releaseAnswer: ask.id, tab: this.tab, ...verdict });
    if (ask.v !== RELEASE_VERSION || typeof ask.path !== 'string' || !this.releasing) {
      answer({ refused: ask.v === RELEASE_VERSION ? 'busy' : 'version' });
      return;
    }
    const release: Release = { state: 'blocking' };
    this.releases.set(ask.id, release);
    const joined = this.joinedAsks.has(ask.id);
    if (!joined)
      release.timer = setTimeout(() => this.releaseEnded(ask.id, 'expired'), RELEASE_LEASE_MS);
    try {
      release.end = joined ? () => {} : await this.releasing(ask.path, ask.reason);
    } catch {
      this.releaseEnded(ask.id, 'ended');
      answer({ refused: 'busy' });
      return;
    }
    if (release.state !== 'blocking') {
      const expired = release.state === 'expired';
      this.releases.delete(ask.id);
      release.state = 'ended';
      release.end(false);
      if (expired) answer({ refused: 'expired' });
      return;
    }
    release.state = 'acked';
    answer({ ok: true });
    void this.locks?.request(ask.asker, async () => {
      if (!this.releases.has(ask.id)) return;
      await new Promise((resolve) => setTimeout(resolve, RELEASE_SETTLE_MS));
      const left = this.releases.get(ask.id);
      if (left) this.releaseEnded(ask.id, left.state === 'committed' ? 'replaced' : 'ended');
    });
  }

  private releaseHeard(data: WatchMessage): void {
    if (data.releaseAsk !== undefined) void this.releaseAsked(data.releaseAsk);
    const id = data.releaseCommit ?? data.releaseAbort ?? data.releaseDone;
    const release = id === undefined ? undefined : this.releases.get(id);
    if (id === undefined || !release) return;
    if (data.releaseDone !== undefined) {
      if (release.state === 'committed') this.releaseEnded(id, 'replaced');
      return;
    }
    if (data.releaseAbort !== undefined) {
      this.releaseEnded(id, 'ended');
      return;
    }
    const ok = release.state === 'acked';
    if (ok) {
      clearTimeout(release.timer);
      release.state = 'committed';
    }
    this.channel.postMessage({
      releaseCommitted: id,
      tab: this.tab,
      ...(ok ? { ok: true } : { refused: 'expired' }),
    });
  }

  private releaseEnded(id: string, how: 'expired' | 'ended' | 'replaced'): void {
    const release = this.releases.get(id);
    if (!release) return;
    clearTimeout(release.timer);
    const expired = how === 'expired';
    release.state = expired ? 'expired' : 'ended';
    if (!expired) this.releases.delete(id);
    const end = release.end;
    release.end = undefined;
    end?.(how === 'replaced');
  }

  peerTabs(): string[] {
    return [...this.peers];
  }

  private arrived(peer: string): void {
    const known = this.peers.has(peer);
    this.peers.add(peer);
    if (!known) this.newPeer?.(peer);
    this.recount();
    void this.mourn(peer);
    this.answered(peer);
  }

  async ifGone(tab: string, run: () => Promise<void>): Promise<boolean> {
    let gone = false;
    const free = { ifAvailable: true } as const;
    await (this.locks as QuotaLocks | undefined)?.request(this.lockOf(tab), free, async (lock) => {
      if (!lock) return;
      gone = true;
      await run();
    });
    return gone;
  }

  private async mourn(peer: string, tries = MOURN_TRIES): Promise<void> {
    if (!this.locks || this.mourned.has(peer)) return;
    this.mourned.add(peer);
    const name = this.lockOf(peer);
    const { held = [] } = await this.locks.query();
    if (!held.some((lock) => lock.name === name)) {
      this.mourned.delete(peer);
      const live = this.peers.has(peer) || this.flushes.has(peer);
      if (tries > 1 && live) {
        setTimeout(() => void this.mourn(peer, tries - 1), MOURN_RETRY_MS);
      } else this.flushedAt(peer);
      return;
    }
    void this.locks.request(name, async () => {
      this.mourned.delete(peer);
      this.departed.add(peer);
      this.others.delete(peer);
      if (this.peerHolds.delete(peer)) this.holdsChanged?.();
      this.keeps?.left(peer);
      this.peers.delete(peer);
      this.ackers.delete(peer);
      this.holders.delete(peer);
      this.flushedAt(peer);
      this.rebuild();
      this.recount();
      this.gone?.();
      for (const wait of this.waiting.values()) {
        if (wait.left.delete(peer) && wait.left.size === 0) wait.done();
      }
    });
  }

  private greeted(peer: string): void {
    this.arrived(peer);
    const answer = () => {
      this.post({
        here: this.tab,
        to: peer,
        renames: true,
        keeps: true,
      });
      if (this.mine.length > 0) void this.announce(this.mine);
      if (this.myHolds.size > 0) this.sendHolds([...this.myHolds], []);
    };
    if (!this.quiet) {
      answer();
      return;
    }
    this.post({ flushing: this.tab, to: peer });
    void this.quiet().then(answer, answer);
  }

  private heard({ tab, renaming, seq }: WatchMessage): void {
    const ack = () => this.post({ ack: seq, from: this.tab, to: tab });
    const heard = this.renaming?.(renaming as PeerRename);
    if (heard !== undefined) void heard.then(ack, ack);
    else ack();
  }

  private announced({ tab, paths, seq, under }: WatchMessage): void {
    const from = tab as string;
    if (typeof under === 'string') {
      this.post({
        ack: seq,
        from: this.tab,
        to: from,
        heldDirs: this.directoriesUnder?.(under) ?? [],
      });
      return;
    }
    this.arrived(from);
    if ((paths as string[]).length > 0) this.others.set(from, paths as string[]);
    else this.others.delete(from);
    this.rebuild();
    this.post({ ack: seq, from: this.tab, to: from });
  }

  private holdsHeard(data: WatchMessage): void {
    if (data.tab === undefined) return;
    if (data.holds !== undefined) this.heldBy(data);
    if (data.to === this.tab && (data.keeping || data.kept)) void this.keepAsked(data);
  }

  private keepAsked(data: WatchMessage): Promise<void> {
    return this.keepOne(data);
  }

  private async keepOne({ tab, seq, keeping, kept }: WatchMessage): Promise<void> {
    const from = tab as string;
    const keeps = this.keeps;
    try {
      if (keeping) await keeps?.keeping(from, keeping.paths);
      if (kept)
        await keeps?.kept(from, kept.items, kept.paths ?? kept.items.map((item) => item.path));
    } finally {
      this.post({
        ack: seq,
        from: this.tab,
        to: from,
        ...(this.instance === undefined ? {} : { instance: this.instance }),
      });
    }
  }

  private heldBy({ tab, holds, seq }: WatchMessage): void {
    const from = tab as string;
    if (this.departed.has(from)) return;
    const { add, drop } = holds as NonNullable<WatchMessage['holds']>;
    if (holds?.instance !== undefined) this.instances.set(from, holds.instance);
    const held = this.peerHolds.get(from) ?? new Map<string, string | undefined>();
    for (const path of drop) held.delete(path);
    for (const [path, fid] of add) held.set(path, fid);
    if (held.size > 0) this.peerHolds.set(from, held);
    else this.peerHolds.delete(from);
    this.holdsChanged?.();
    this.post({ ack: seq, from: this.tab, to: from });
  }

  hold(
    add: ReadonlyArray<[string, string | undefined]>,
    drop: readonly string[],
    wait: boolean
  ): Promise<void> {
    const fresh = add.filter(
      ([path, fid]) => !this.myHolds.has(path) || this.myHolds.get(path) !== fid
    );
    const gone = drop.filter((path) => this.myHolds.has(path));
    for (const path of gone) this.myHolds.delete(path);
    for (const [path, fid] of fresh) this.myHolds.set(path, fid);
    if ((fresh.length === 0 && gone.length === 0) || this.peers.size === 0)
      return Promise.resolve();
    const seq = this.sendHolds(fresh, gone);
    if (!wait) return Promise.resolve();
    const heard = new Set(
      [...this.peers].filter((peer) => this.holders.has(peer) && !this.silent.has(peer))
    );
    return this.acks(seq, heard, (left) => {
      for (const peer of left) this.silent.add(peer);
    });
  }

  rehold(from: string, to: string): void {
    const add: Array<[string, string | undefined]> = [];
    const drop: string[] = [];
    for (const [path, fid] of [...this.myHolds]) {
      if (path !== from && !path.startsWith(`${from}/`)) continue;
      const moved = to + path.slice(from.length);
      this.myHolds.delete(path);
      this.myHolds.set(moved, fid);
      drop.push(path);
      add.push([moved, fid]);
    }
    if (drop.length > 0 && this.peers.size > 0) this.sendHolds(add, drop);
  }

  private sendHolds(
    add: ReadonlyArray<[string, string | undefined]>,
    drop: readonly string[]
  ): number {
    const seq = ++this.seq;
    this.holdsSent++;
    const instance = this.instance === undefined ? {} : { instance: this.instance };
    this.post({
      tab: this.tab,
      holds: { add: [...add], drop: [...drop], ...instance },
      seq,
    });
    return seq;
  }

  private heardDirectories(seq: number, paths: unknown): void {
    const query = this.queries.get(seq);
    if (query && Array.isArray(paths))
      for (const p of paths) if (typeof p === 'string') query.add(p);
  }

  async heldDirectories(path: string): Promise<string[]> {
    if (!this.peers.size) return [];
    const seq = ++this.seq;
    const paths = new Set<string>();
    this.queries.set(seq, paths);
    try {
      this.post({ tab: this.tab, seq, under: path, paths: this.mine });
      await this.acks(seq, this.peers);
      return [...paths];
    } finally {
      this.queries.delete(seq);
    }
  }

  heldWithin(target: string): PeerHolder[] {
    const out: PeerHolder[] = [];
    for (const [tab, held] of this.peerHolds) {
      for (const [path, fid] of held) {
        if (path !== target && !path.startsWith(`${target}/`)) continue;
        out.push({ tab, path, fid, instance: this.instances.get(tab) });
      }
    }
    return out;
  }

  ask(to: string, body: Pick<WatchMessage, 'keeping' | 'kept'>, cap: number): Promise<boolean> {
    if (this.departed.has(to)) return Promise.resolve(false);
    const seq = ++this.seq;
    this.post({ tab: this.tab, to, seq, ...body });
    return new Promise<boolean>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiting.delete(seq);
        resolve(left.size === 0);
      };
      const left = new Set([to]);
      const timer = setTimeout(done, cap);
      (timer as { unref?: () => void }).unref?.();
      this.waiting.set(seq, { left, done });
    });
  }

  peerHeld(path: string): Array<{ tab: string; fid: string | undefined }> {
    const out: Array<{ tab: string; fid: string | undefined }> = [];
    for (const [tab, held] of this.peerHolds)
      if (held.has(path)) out.push({ tab, fid: held.get(path) });
    return out;
  }

  peerHeldPaths(): string[] {
    const out = new Set<string>();
    for (const held of this.peerHolds.values()) for (const path of held.keys()) out.add(path);
    return [...out].sort();
  }

  holdCounts(): { mine: number; peers: number; sent: number } {
    let peers = 0;
    for (const held of this.peerHolds.values()) peers += held.size;
    return { mine: this.myHolds.size, peers, sent: this.holdsSent };
  }

  private acked(seq: number, from: string): void {
    const wait = this.waiting.get(seq);
    if (!wait) return;
    wait.left.delete(from);
    if (wait.left.size === 0) wait.done();
  }

  private rebuild(): void {
    this.union.clear();
    for (const paths of this.others.values()) for (const path of paths) this.union.add(path);
  }

  async prune(): Promise<void> {
    if (!this.locks) return;
    const known = new Set([...this.others.keys(), ...this.peers, ...this.peerHolds.keys()]);
    const held = new Set(((await this.locks.query()).held ?? []).map((lock) => lock.name));
    let left = false;
    for (const tab of known) {
      if (!held.has(this.lockOf(tab))) {
        if (this.peers.delete(tab)) left = true;
        this.others.delete(tab);
        if (this.peerHolds.delete(tab)) this.holdsChanged?.();
        this.keeps?.left(tab);
        this.ackers.delete(tab);
        this.holders.delete(tab);
        for (const wait of [...this.waiting.values()]) {
          if (wait.left.delete(tab) && wait.left.size === 0) wait.done();
        }
      }
    }
    this.rebuild();
    this.recount();
    if (left) this.gone?.();
  }

  watched(): boolean {
    return this.union.size > 0;
  }

  wrote(path: string, replaced = false): void {
    if (!this.union.has(path) && !this.crowded()) return;
    this.post({ changed: [path], ...(replaced && { replaced }) });
    const now = Date.now();
    if (now - this.pruned < PRUNE_EVERY_MS) return;
    this.pruned = now;
    void this.prune();
  }

  announce(paths: readonly string[]): Promise<void> {
    this.mine = [...paths];
    const seq = ++this.seq;
    this.post({ tab: this.tab, paths: this.mine, seq, renames: true });
    return this.acks(seq, this.peers);
  }

  renamingTree(rename: PeerRename, cap = RENAME_ACK_MAX_MS): Promise<string[]> {
    const seq = ++this.seq;
    this.post({ tab: this.tab, renaming: rename, seq });
    const left = new Set(this.ackers);
    if (left.size === 0) return Promise.resolve([]);
    const began = performance.now();
    return new Promise<string[]>((resolve) => {
      const done = () => {
        clearInterval(timer);
        this.waiting.delete(seq);
        resolve([...left]);
      };
      const timer = setInterval(() => {
        void this.prune().then(() => {
          for (const peer of left) if (!this.ackers.has(peer)) left.delete(peer);
          if (left.size === 0 || performance.now() - began >= cap) done();
        });
      }, ANNOUNCE_WAIT_MS);
      this.waiting.set(seq, { left, done });
    });
  }

  renamedTree(lock: string): void {
    this.post({ renamed: lock });
  }

  private acks(
    seq: number,
    from: ReadonlySet<string>,
    missed?: (left: ReadonlySet<string>) => void
  ): Promise<void> {
    if (from.size === 0) return Promise.resolve();
    const left = new Set(from);
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiting.delete(seq);
        resolve();
      };
      const timer = setTimeout(() => {
        missed?.(left);
        done();
        void this.prune();
      }, ANNOUNCE_WAIT_MS);
      this.waiting.set(seq, { left, done });
    });
  }

  emit(change: RemoteChange): void {
    for (const listener of this.listeners) listener(change);
  }

  listen(listener: RemoteListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}
