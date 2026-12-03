import type { LinkNamespace } from './link-namespace.ts';
import { LinkReservations } from './link-reservations.ts';
import type { HeardChange } from './types.ts';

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
  renames?: true;
  keeps?: true;
  linkPins?: true;
  under?: string;
  heldDirs?: string[];
  reserveLink?: { lock: string; id: string };
  releaseLink?: string;
  refused?: true;
  renaming?: PeerRename;
  renamed?: string;
  flushing?: string;
  holds?: { add: Array<[string, string | undefined]>; drop: string[]; instance?: string };
  keeping?: { paths: string[] };
  kept?: { items: PeerKept[]; paths?: string[] };
  instance?: string;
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
    options: { signal: AbortSignal },
    callback: () => Promise<void>
  ): Promise<unknown>;
  query(): Promise<{ held?: Array<{ name?: string }>; pending?: Array<{ name?: string }> }>;
}

export function lockManager(): LockManagerLike | undefined {
  return (globalThis.navigator as { locks?: LockManagerLike } | undefined)?.locks;
}

export class RemoteWatch {
  private readonly channel: BroadcastChannel;
  private readonly name: string;
  private readonly tab = crypto.randomUUID();
  private readonly peers = new Set<string>();
  private readonly mourned = new Set<string>();
  private readonly others = new Map<string, readonly string[]>();
  private readonly union = new Set<string>();
  private readonly myHolds = new Map<string, string | undefined>();
  private readonly peerHolds = new Map<string, Map<string, string | undefined>>();
  private holdsSent = 0;
  private readonly silent = new Set<string>();
  private readonly holders = new Set<string>();
  private readonly linkPeers = new Set<string>();
  private readonly queries = new Map<number, Set<string>>();
  directoriesUnder: ((path: string) => string[]) | undefined;
  private readonly instances = new Map<string, string>();
  instance: string | undefined;
  keeps: KeepHandlers | undefined;
  private readonly listeners = new Set<RemoteListener>();
  private readonly waiting = new Map<
    number,
    { left: Set<string>; done: () => void; refused?: () => void }
  >();
  readonly reservations: LinkReservations | undefined;
  private readonly startLinks = Promise.withResolvers<void>();
  linkStart: Promise<void> | undefined;
  private readonly locks: LockManagerLike | undefined;
  private mine: readonly string[] = [];
  private seq = 0;
  private pruned = 0;
  private readonly joined: Promise<void>;
  private met: (() => void) | undefined;
  private readonly flushes = new Map<string, PromiseWithResolvers<void>>();
  private settled = false;
  quiet: (() => Promise<void>) | undefined;
  crowd: ((crowded: boolean) => void) | undefined;
  gone: (() => void) | undefined;
  holdsChanged: (() => void) | undefined;
  renaming: ((rename: PeerRename) => Promise<void>) | undefined;
  renamed: ((lock: string) => void) | undefined;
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

  constructor(
    name: string,
    options: {
      locks?: LockManagerLike | null;
      links?: { namespace: LinkNamespace; prefix: string };
    } = {}
  ) {
    this.name = name;
    this.locks = options.locks === undefined ? lockManager() : (options.locks ?? undefined);
    this.reservations =
      this.locks && options.links
        ? new LinkReservations(options.links.prefix, options.links.namespace, this.locks)
        : undefined;
    if (this.reservations) this.linkStart = this.startLinks.promise;
    this.channel = new BroadcastChannel(name);
    this.channel.onmessage = ({ data }) => this.receive(data as WatchMessage);
    (this.channel as BroadcastChannel & { unref?: () => void }).unref?.();
    const granted = new Promise<void>((resolve) => {
      void this.locks?.request(this.lockOf(this.tab), () => {
        resolve();
        return new Promise<void>(() => {});
      });
      if (!this.locks) resolve();
    });
    this.joined = granted
      .then(() => this.join())
      .then(() => {
        this.settled = true;
        this.recount();
      });
    this.channel.postMessage({
      hello: this.tab,
      renames: true,
      keeps: true,
      ...this.linkCapability(),
    });
  }

  private async join(): Promise<void> {
    if (!this.locks) return;
    const prefix = `${this.name}:`;
    const mine = this.lockOf(this.tab);
    const held = ((await this.locks.query()).held ?? []).map((lock) => lock.name ?? '');
    if (this.reservations) {
      for (const name of held) this.reservations.receive(name);
      this.startLinks.resolve();
      this.linkStart = undefined;
    }
    if (!held.some((name) => name.startsWith(prefix) && name !== mine) || this.peers.size > 0)
      return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ANNOUNCE_WAIT_MS);
      this.met = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    await Promise.all([...this.flushes.values()].map((flush) => flush.promise));
  }

  private flushingAt(peer: string): void {
    if (this.locks && !this.flushes.has(peer)) {
      this.flushes.set(peer, Promise.withResolvers<void>());
      void this.mourn(peer);
    }
    this.met?.();
  }

  private flushedAt(peer: string): void {
    this.flushes.get(peer)?.resolve();
    this.flushes.delete(peer);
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

  private linkCapability() {
    return this.reservations ? { linkPins: true as const } : {};
  }

  private capabilities(data: WatchMessage): void {
    const spoke = data.hello ?? data.here ?? data.tab ?? data.from;
    if (spoke !== undefined) this.silent.delete(spoke);
    const sender = data.hello ?? data.here ?? (data.paths !== undefined ? data.tab : undefined);
    if (sender !== undefined && data.renames) this.ackers.add(sender);
    const keeper = data.hello ?? data.here;
    if (keeper !== undefined && data.keeps) this.holders.add(keeper);
    if (keeper !== undefined && data.linkPins) this.linkPeers.add(keeper);
  }

  private receive(data: WatchMessage): void {
    this.capabilities(data);
    if (this.linkMessage(data)) return;
    if (data.hello !== undefined) this.greeted(data.hello);
    if (data.renaming !== undefined && data.tab !== undefined) this.heard(data);
    if (data.renamed !== undefined) this.renamed?.(data.renamed);
    if (data.flushing !== undefined && data.to === this.tab) this.flushingAt(data.flushing);
    if (data.here !== undefined && data.to === this.tab) {
      this.flushedAt(data.here);
      this.arrived(data.here);
      this.met?.();
    }
    if (data.tab !== undefined && data.paths !== undefined) this.announced(data);
    this.holdsHeard(data);
    this.answer(data);
    if (data.changed !== undefined) this.emit({ paths: data.changed, trees: [], content: true });
  }

  private answer(data: WatchMessage): void {
    if (data.ack === undefined || data.to !== this.tab || data.from === undefined) return;
    if (data.instance !== undefined) this.instances.set(data.from, data.instance);
    this.heardDirectories(data.ack, data.heldDirs);
    if (data.refused) this.waiting.get(data.ack)?.refused?.();
    else this.acked(data.ack, data.from);
  }

  private linkMessage(data: WatchMessage): boolean {
    const from = data.tab;
    if (!from) return false;
    if (typeof data.releaseLink === 'string') {
      this.reservations?.release(from + ':' + data.releaseLink);
      return true;
    }
    if (data.to !== this.tab || !data.reserveLink) return false;
    if (!this.peers.has(from)) this.arrived(from);
    const { lock, id } = data.reserveLink;
    const ok =
      typeof lock === 'string' &&
      typeof id === 'string' &&
      this.reservations?.receive(lock, from + ':' + id);
    this.channel.postMessage({
      ack: data.seq,
      to: from,
      from: this.tab,
      ...(!ok && { refused: true }),
    });
    return true;
  }

  private arrived(peer: string): void {
    this.peers.add(peer);
    this.recount();
    void this.mourn(peer);
  }

  private async mourn(peer: string, tries = MOURN_TRIES): Promise<void> {
    if (!this.locks || this.mourned.has(peer)) return;
    this.mourned.add(peer);
    const name = this.lockOf(peer);
    const { held = [], pending = [] } = await this.locks.query();
    if (![...held, ...pending].some((lock) => lock.name === name)) {
      this.mourned.delete(peer);
      const live = this.peers.has(peer) || this.flushes.has(peer);
      if (tries > 1 && live) {
        setTimeout(() => void this.mourn(peer, tries - 1), MOURN_RETRY_MS);
      } else this.flushedAt(peer);
      return;
    }
    void this.locks.request(name, async () => {
      this.mourned.delete(peer);
      this.others.delete(peer);
      if (this.peerHolds.delete(peer)) this.holdsChanged?.();
      this.keeps?.left(peer);
      this.reservations?.left(peer);
      this.peers.delete(peer);
      this.ackers.delete(peer);
      this.holders.delete(peer);
      this.linkPeers.delete(peer);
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
      this.channel.postMessage({
        here: this.tab,
        to: peer,
        renames: true,
        keeps: true,
        ...this.linkCapability(),
      });
      if (this.mine.length > 0) void this.announce(this.mine);
      if (this.myHolds.size > 0) this.sendHolds([...this.myHolds], []);
    };
    if (!this.quiet) {
      answer();
      return;
    }
    this.channel.postMessage({ flushing: this.tab, to: peer });
    void this.quiet().then(answer, answer);
  }

  private heard({ tab, renaming, seq }: WatchMessage): void {
    const ack = () => this.channel.postMessage({ ack: seq, from: this.tab, to: tab });
    const heard = this.renaming?.(renaming as PeerRename);
    if (heard !== undefined) void heard.then(ack, ack);
    else ack();
  }

  private announced({ tab, paths, seq, under }: WatchMessage): void {
    const from = tab as string;
    if (typeof under === 'string') {
      this.channel.postMessage({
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
    this.channel.postMessage({ ack: seq, from: this.tab, to: from });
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
      this.channel.postMessage({
        ack: seq,
        from: this.tab,
        to: from,
        ...(this.instance === undefined ? {} : { instance: this.instance }),
      });
    }
  }

  private heldBy({ tab, holds, seq }: WatchMessage): void {
    const from = tab as string;
    const { add, drop } = holds as NonNullable<WatchMessage['holds']>;
    if (holds?.instance !== undefined) this.instances.set(from, holds.instance);
    const held = this.peerHolds.get(from) ?? new Map<string, string | undefined>();
    for (const path of drop) held.delete(path);
    for (const [path, fid] of add) held.set(path, fid);
    if (held.size > 0) this.peerHolds.set(from, held);
    else this.peerHolds.delete(from);
    this.holdsChanged?.();
    this.channel.postMessage({ ack: seq, from: this.tab, to: from });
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
    this.channel.postMessage({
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
      this.channel.postMessage({ tab: this.tab, seq, under: path, paths: this.mine });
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

  async reserveLink(
    lock: string,
    held: readonly { name?: string }[],
    legacy: () => Promise<void>
  ): Promise<(() => void) | undefined> {
    const prefix = this.lockOf('');
    const peers = held.flatMap(({ name }) => {
      if (!name?.startsWith(prefix)) return [];
      const tab = name.slice(prefix.length);
      return tab !== this.tab && /^[a-f0-9-]{36}$/i.test(tab) ? [tab] : [];
    });
    const capable = peers.filter((tab) => this.linkPeers.has(tab));
    if (capable.length !== peers.length) await legacy();
    if (!capable.length) return () => {};
    const id = crypto.randomUUID();
    const release = () => this.channel.postMessage({ tab: this.tab, releaseLink: id });
    let reserved = false;
    try {
      reserved = (
        await Promise.all(
          capable.map((p) => this.ask(p, { reserveLink: { lock, id } }, RENAME_ACK_MAX_MS))
        )
      ).every((ok) => ok);
      return reserved ? release : undefined;
    } finally {
      if (!reserved) release();
    }
  }

  ask(
    to: string,
    body: Pick<WatchMessage, 'keeping' | 'kept' | 'reserveLink'>,
    cap: number
  ): Promise<boolean> {
    const seq = ++this.seq;
    this.channel.postMessage({ tab: this.tab, to, seq, ...body });
    return new Promise<boolean>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiting.delete(seq);
        resolve(left.size === 0);
      };
      const left = new Set([to]);
      const timer = setTimeout(done, cap);
      (timer as { unref?: () => void }).unref?.();
      this.waiting.set(seq, { left, done, refused: done });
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
    const held = new Set(((await this.locks.query()).held ?? []).map((lock) => lock.name));
    let left = false;
    for (const tab of new Set([...this.others.keys(), ...this.peers, ...this.peerHolds.keys()])) {
      if (!held.has(this.lockOf(tab))) {
        if (this.peers.delete(tab)) left = true;
        this.others.delete(tab);
        if (this.peerHolds.delete(tab)) this.holdsChanged?.();
        this.keeps?.left(tab);
        this.reservations?.left(tab);
        this.ackers.delete(tab);
        this.holders.delete(tab);
        this.linkPeers.delete(tab);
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

  wrote(path: string): void {
    if (!this.union.has(path) && !this.crowded()) return;
    this.channel.postMessage({ changed: [path] });
    const now = Date.now();
    if (now - this.pruned < PRUNE_EVERY_MS) return;
    this.pruned = now;
    void this.prune();
  }

  announce(paths: readonly string[]): Promise<void> {
    this.mine = [...paths];
    const seq = ++this.seq;
    this.channel.postMessage({ tab: this.tab, paths: this.mine, seq, renames: true });
    return this.acks(seq, this.peers);
  }

  renamingTree(rename: PeerRename, cap = RENAME_ACK_MAX_MS): Promise<string[]> {
    const seq = ++this.seq;
    this.channel.postMessage({ tab: this.tab, renaming: rename, seq });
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
    this.channel.postMessage({ renamed: lock });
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
