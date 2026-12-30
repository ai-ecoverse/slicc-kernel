import { type ReleaseGate, ReleaseGates } from './release-gate.ts';
import {
  type CheckedParent,
  type FsStat,
  fsError,
  type KernelFs,
  mayLink,
  type NewOwner,
  type PeerKeeps,
  wrapRename,
} from './types.ts';

export const UNLINKED_DIR = '.slicc-unlinked';
export const DIRECTORY_NAMESPACE = Symbol('directory namespace');
type Mark = string | typeof DIRECTORY_NAMESPACE;

export interface Replacements {
  settled(path: string): Promise<void>;
  missed(path: string): boolean;
  generation(): number;
  changedSince(path: string, gen: number): boolean;
  inFlight?(path: string): boolean;
  landed?(path: string): Promise<void>;
  released?(path: string): Promise<void> | undefined;
  metadata?<T>(path: string, op: () => Promise<T>): Promise<T>;
}

interface Held {
  readonly at: Mark;
  readonly top: string;
}

interface Claim {
  readonly names: readonly Held[];
  readonly files: readonly Held[];
  older?: readonly Claim[];
  ended?: PromiseWithResolvers<void>;
}

const STUCK_CHECK_MS = 250;

function covers(name: Held, held: Held): boolean {
  if (held.at === DIRECTORY_NAMESPACE) return true;
  return name.top === held.top && within(held.at as string, name.at as string);
}

function clash(a: Claim, b: Claim, turns: boolean): boolean {
  const over = (names: readonly Held[], held: readonly Held[]) =>
    names.some((name) => held.some((one) => covers(name, one)));
  if (over(a.names, b.files) || over(b.names, a.files)) return true;
  return turns && (over(a.names, b.names) || over(b.names, a.names));
}

export class PathMarks {
  private gen = 0;
  private floor = 0;
  private readonly touched = new Map<string, number>();
  private readonly arrived = new Map<string, number>();
  private readonly flying = new Map<string, number>();
  private readonly arriving = new Map<string, number>();
  private readonly waiting = new Set<() => void>();
  private readonly claims = new Set<Claim>();
  private readonly topOf: (path: string) => string;
  private readonly stuck: (top: string) => boolean;
  private readonly turns: () => boolean;
  readonly shared: (path?: string) => boolean;

  constructor(
    topOf: (path: string) => string = () => '/',
    stuck: (top: string) => boolean = () => false,
    turns: () => boolean = () => true,
    shared: (path?: string) => boolean = () => false
  ) {
    this.shared = shared;
    this.topOf = topOf;
    this.stuck = stuck;
    this.turns = turns;
  }

  generation(): number {
    return this.gen;
  }

  touch(target: string, left = false): void {
    this.gen += 1;
    for (const last of left ? [this.touched] : [this.touched, this.arrived]) {
      last.delete(target);
      last.set(target, this.gen);
      if (last.size <= TOUCHED_MAX) continue;
      const [oldest, at] = last.entries().next().value as [string, number];
      last.delete(oldest);
      this.floor = Math.max(this.floor, at);
    }
  }

  changedSince(path: string, gen: number, last = this.touched): boolean {
    if (gen < this.floor) return true;
    for (let p = path; last.size > 0; p = parentOf(p)) {
      if ((last.get(p) ?? 0) > gen) return true;
      if (p === '/') return false;
    }
    return false;
  }

  version(path: string): number {
    let last = 0;
    for (let p = path; this.touched.size > 0; p = parentOf(p)) {
      last = Math.max(last, this.touched.get(p) ?? 0);
      if (p === '/') break;
    }
    return last;
  }

  moved(path: string, gen: number): boolean {
    return this.changedSince(path, gen) || this.inFlight(path);
  }

  replaced(path: string, gen: number): boolean {
    return this.changedSince(path, gen, this.arrived) || this.inFlight(path, this.arriving);
  }

  async around<T>(paths: readonly string[], op: () => Promise<T>, left = false): Promise<T> {
    const flights = left ? [this.flying] : [this.flying, this.arriving];
    for (const p of paths) {
      for (const flight of flights) flight.set(p, (flight.get(p) ?? 0) + 1);
      this.touch(p, left);
    }
    try {
      return await op();
    } finally {
      for (const p of paths) {
        for (const flight of flights) {
          const n = (flight.get(p) ?? 1) - 1;
          if (n > 0) flight.set(p, n);
          else flight.delete(p);
        }
        for (const wake of [...this.waiting]) wake();
        this.touch(p, left);
      }
    }
  }

  async claimed<T>(
    names: readonly string[],
    files: readonly Mark[],
    op: () => Promise<T>
  ): Promise<T> {
    const held = (at: Mark): Held => ({ at, top: typeof at === 'string' ? this.topOf(at) : '/' });
    const claim: Claim = { names: names.map(held), files: files.map(held) };
    const older = [...this.claims].filter((other) => clash(claim, other, this.turns()));
    if (older.length > 0) claim.older = older;
    this.claims.add(claim);
    try {
      if (older.length > 0) await this.after(older, names[0] ?? String(files[0]));
      return await op();
    } finally {
      this.claims.delete(claim);
      claim.ended?.resolve();
    }
  }

  private async after(older: readonly Claim[], path: string): Promise<void> {
    const ended = older.map((claim) => {
      claim.ended ??= Promise.withResolvers<void>();
      return claim.ended.promise;
    });
    const chain = new Set(older);
    for (const claim of chain) for (const before of claim.older ?? []) chain.add(before);
    const held = [...chain].flatMap(({ names, files }) => [...names, ...files]);
    const tops = new Set(held.map(({ top }) => top).filter((top) => top !== '/'));
    if (tops.size === 0) return void (await Promise.all(ended));
    const stuck = Promise.withResolvers<never>();
    const timer = setInterval(() => {
      if ([...tops].some(this.stuck)) stuck.reject(fsError('EBUSY', path));
    }, STUCK_CHECK_MS);
    try {
      await Promise.race([Promise.all(ended), stuck.promise]);
    } finally {
      clearInterval(timer);
    }
  }

  namingOperation<T>(paths: readonly string[], op: () => Promise<T>): Promise<T> {
    return this.claimed(paths, [], op);
  }

  metadata<T>(path: Mark, op: () => Promise<T>): Promise<T> {
    return this.claimed([], [path], op);
  }

  async free(names: readonly string[]): Promise<void> {
    const asked = names.map((at) => ({ at, top: this.topOf(at) }));
    const claim = { names: asked, files: [] };
    const older = [...this.claims].filter((other) => clash(claim, other, this.turns()));
    if (older.length > 0) await this.after(older, names[0] as string);
  }

  async landed(path: string): Promise<void> {
    if (!this.inFlight(path)) return;
    await new Promise<void>((resolve) => {
      const wake = () => {
        if (this.inFlight(path)) return;
        this.waiting.delete(wake);
        resolve();
      };
      this.waiting.add(wake);
    });
  }

  inFlight(path: string, flights = this.flying): boolean {
    for (let p = path; flights.size > 0; p = parentOf(p)) {
      if (flights.has(p)) return true;
      if (p === '/') return false;
    }
    return false;
  }
}

interface Replacing {
  done: Promise<void>;
  sealed: boolean;
}

export interface KeptFile {
  readonly hidden: string;
  release(): void;
}

export interface UnlinkHolder {
  held(): Iterable<string>;
  owns(path: string): boolean;
  isKept(path: string): boolean;
  keep(path: string, file: KeptFile): void;
  unkeep(path: string, file: KeptFile): void;
  moving?(path: string): () => void;
}

export interface UnlinkOwner {
  readonly id: string;
  alive(id: string): boolean;
}

export interface UnlinkLocks {
  request(name: string, callback: () => Promise<unknown>): Promise<unknown>;
  query?(): Promise<{ held?: Array<{ name?: string }> }>;
}

export function pidOwner(proc: {
  pid: number;
  kill(pid: number, signal: number): unknown;
}): UnlinkOwner {
  return {
    id: `p${proc.pid}`,
    alive(id) {
      try {
        proc.kill(Number(id.slice(1)), 0);
        return true;
      } catch (err) {
        return (err as { code?: string }).code !== 'ESRCH';
      }
    },
  };
}

export function webLocks(): UnlinkLocks | undefined {
  return (globalThis as { navigator?: { locks?: UnlinkLocks } }).navigator?.locks;
}

type CreateExclusive = NonNullable<KernelFs['createExclusive']>;

const LOOKUP_OPS = [
  'exists',
  'readFile',
  'readFileBuffer',
  'readVersioned',
  'version',
  'pread',
  'readlink',
  'realpath',
] as const;

type LookupOp = (typeof LOOKUP_OPS)[number];

const within = (path: string, target: string) =>
  path === target || target === '/' || path.startsWith(`${target}/`);

const TOUCHED_MAX = 4096;
const parentOf = (path: string) => path.slice(0, path.lastIndexOf('/')) || '/';

interface Shared {
  path: string;
  hidden: string;
  release: () => Promise<void>;
  local: UnlinkHolder[];
  file: KeptFile | undefined;
}

interface Send {
  tab: string;
  items: Array<{ path: string; hidden: string | undefined; fid: string | undefined }>;
  paths: string[];
}

export interface PeerKept {
  whole: boolean;
  undoing<T>(op: () => Promise<T>): Promise<T>;
}

interface Heard {
  readonly at: number;
  readonly asked: ReadonlyArray<{ tab: string; paths: string[] }>;
  readonly answers: readonly boolean[];
}

const ASKS = 8;

function unheard(path: string): Error {
  return Object.assign(fsError('EBUSY', `${path}: open in another tab`), { outdated: true });
}

export const PEER_RM_MS = 1000;
export const SHARED_ACK_MS = 24 * 60 * 60 * 1000;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
export const PEER_RENAME_MS = 10_000;
export const PEER_GATE_MS = PEER_RENAME_MS + 5000;

export const SHARED_PREFIX = 'shared.';
export const keptLock = (hidden: string) => `slicc-kept:${hidden}`;

export function sharedKept(hidden: string): boolean {
  const at = `/${UNLINKED_DIR}/${SHARED_PREFIX}`;
  return hidden.startsWith(at) && /^[0-9a-f]+$/.test(hidden.slice(at.length));
}

export interface SharedLocks {
  request(
    name: string,
    options: { mode?: 'shared' | 'exclusive'; ifAvailable?: boolean },
    callback: (lock: unknown) => Promise<unknown>
  ): Promise<unknown>;
}

export function holdShared(
  locks: SharedLocks | undefined,
  name: string
): Promise<() => Promise<void>> {
  if (!locks) return Promise.resolve(async () => undefined);
  return new Promise((resolve) => {
    const settled = locks.request(name, { mode: 'shared' }, () => {
      const { promise, resolve: done } = Promise.withResolvers<void>();
      resolve(async () => {
        done();
        await settled.catch(() => undefined);
      });
      return promise;
    });
  });
}

export async function whenLast(
  locks: SharedLocks | undefined,
  name: string,
  op: () => Promise<unknown>
): Promise<boolean> {
  if (!locks) {
    await op();
    return true;
  }
  let free = false;
  await locks.request(name, { mode: 'exclusive', ifAvailable: true }, async (lock) => {
    free = lock !== null;
    if (free) await op();
  });
  return free;
}

const lockName = (instance: string) => `slicc-unlinked:${instance}`;

const dirOf = (root: string) => (root === '/' ? `/${UNLINKED_DIR}` : `${root}/${UNLINKED_DIR}`);

export class PathGate {
  private readonly tails = new Map<string, Promise<void>>();

  async acquire(path: string): Promise<() => void> {
    const prev = this.tails.get(path) ?? Promise.resolve();
    const { promise, resolve } = Promise.withResolvers<void>();
    const tail = prev.then(() => promise);
    this.tails.set(path, tail);
    await prev;
    return () => {
      resolve();
      if (this.tails.get(path) === tail) this.tails.delete(path);
    };
  }

  async run<T>(path: string, op: () => Promise<T>): Promise<T> {
    const release = await this.acquire(path);
    try {
      return await op();
    } finally {
      release();
    }
  }
}

interface Pinned {
  moved: Set<string>;
  commit(): void;
  rollback(): Promise<void>;
}

export class UnlinkedKeeper {
  private readonly fs: KernelFs;
  private readonly holders: Iterable<UnlinkHolder>;
  private readonly rootOf: (path: string) => string;
  private readonly locks: UnlinkLocks | undefined;
  private readonly busy: (path: string) => boolean;
  private readonly waiting = new Set<string>();
  private readonly owner: UnlinkOwner | undefined;
  private readonly instance: string;
  readonly gate = new PathGate();
  private queue: Promise<unknown> = Promise.resolve();
  private count = 0;
  private readonly replacing = new Map<string, Replacing>();
  private readonly marks: PathMarks;
  private replaced = 0;

  private readonly links = new Map<string, number>();

  private readonly linked = new Map<string, string>();

  private readonly dirOwner: NewOwner | undefined;
  private readonly peers: PeerKeeps | undefined;

  constructor(
    fs: KernelFs,
    holders: Iterable<UnlinkHolder>,
    rootOf: (path: string) => string,
    options: {
      locks?: UnlinkLocks | undefined;
      busy?: (path: string) => boolean;
      owner?: UnlinkOwner | undefined;
      dirOwner?: NewOwner;
      marks?: PathMarks;
      peers?: PeerKeeps | undefined;
      releases?: ReleaseGates;
    } = {}
  ) {
    this.peers = options.peers;
    this.releases = options.releases ?? new ReleaseGates();
    this.marks = options.marks ?? new PathMarks();
    const { locks, owner } = options;
    this.dirOwner = options.dirOwner;
    this.fs = fs;
    this.holders = holders;
    this.rootOf = rootOf;
    this.locks = locks;
    this.busy = options.busy ?? (() => false);
    this.owner = owner;
    this.instance = owner ? `${owner.id}~${crypto.randomUUID()}` : crypto.randomUUID();
    void locks?.request(lockName(this.instance), () => new Promise(() => undefined));
  }

  private serial<T>(op: () => Promise<T>): Promise<T> {
    const next = this.queue.then(op);
    this.queue = next.catch(() => undefined);
    return next;
  }

  wrap(
    fs: KernelFs = this.fs,
    entryKey: (p: string) => Promise<string> = async (p) => p,
    claimed = false
  ): KernelFs {
    const keeper = this;
    const naming = async (
      [target, from]: readonly [string, string?],
      valid: () => Promise<boolean>,
      op: () => Promise<void>
    ): Promise<void> => {
      if (claimed) return op();
      const names = from === undefined ? [target] : [from, target];
      for (let tries = 1; ; tries++) {
        const release = await keeper.askPeers(target, from, valid);
        try {
          return await keeper.marks.namingOperation(names, op);
        } catch (err) {
          if (tries >= ASKS || !(err as { outdated?: unknown } | null)?.outdated) throw err;
        } finally {
          release();
        }
      }
    };
    const made = async <T>(path: string, op: () => Promise<T>): Promise<T> => {
      try {
        return await op();
      } finally {
        keeper.marks.touch(fs.resolvePath('/', path));
      }
    };
    const { replacing } = this;
    const replace = async (
      target: string,
      op: (gated: () => void, sealed: () => void) => Promise<void>,
      left = false
    ) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      let mine: Replacing | undefined;
      const gated = () => {
        const before = replacing.get(target);
        mine = { done: Promise.all([before?.done, promise]).then(() => undefined), sealed: false };
        replacing.set(target, mine);
      };
      const sealed = () => {
        if (mine) mine.sealed = true;
      };
      try {
        await keeper.marks.around([target], () => op(gated, sealed), left);
      } finally {
        keeper.replaced += 1;
        resolve();
        if (mine && replacing.get(target) === mine) replacing.delete(target);
      }
    };
    const unreplaced = async <T>(path: string, op: () => Promise<T>): Promise<T> => {
      const at = fs.resolvePath('/', path);
      const pending = () => keeper.settled(at);
      for (let attempt = 1; ; attempt++) {
        await pending();
        const seen = keeper.replaced;
        try {
          return await op();
        } catch (err) {
          const code = (err as { code?: unknown })?.code;
          if (attempt >= 3 || code !== 'ENOENT') throw err;
          await pending();
          if (keeper.replaced === seen) throw err;
        }
      }
    };
    const looking = <K extends LookupOp>(name: K): Partial<KernelFs> => {
      const call = fs[name] as ((path: string, ...rest: unknown[]) => Promise<unknown>) | undefined;
      if (!call) return {};
      return {
        [name]: (path: string, ...rest: unknown[]) =>
          unreplaced(path, () => call.call(fs, path, ...rest)),
      } as Partial<KernelFs>;
    };
    const visible = (names: string[]) => names.filter((name) => name !== UNLINKED_DIR);
    const counted = (st: FsStat): FsStat => {
      const hidden = keeper.links.get(`${st.dev ?? 0}:${st.ino}`) ?? 0;
      return hidden === 0 || st.nlink === undefined
        ? st
        : { ...st, nlink: Math.max(0, st.nlink - hidden) };
    };
    return {
      ...fs,
      ...LOOKUP_OPS.reduce<Partial<KernelFs>>((all, name) => Object.assign(all, looking(name)), {}),
      links: (path) => mayLink(fs, path),
      stat: (path, options) => unreplaced(path, async () => counted(await fs.stat(path, options))),
      lstat: (path, options) =>
        unreplaced(path, async () => counted(await fs.lstat(path, options))),
      async rm(path, options) {
        const target = await entryKey(fs.resolvePath('/', path));
        const valid = () => keeper.removable(target, options);
        await naming([target], valid, async () => {
          const kept = await keeper.peerKeep(target, valid);
          if (kept.whole) return kept.undoing(async () => undefined);
          await kept.undoing(() =>
            replace(
              target,
              async (gated, sealed) => {
                const pinned = await keeper.pin(target, gated, sealed);
                if (pinned.moved.has(target)) pinned.commit();
                else await keeper.settle(pinned, () => fs.rm(path, options));
              },
              true
            )
          );
        });
      },
      ...wrapRename(fs, async (from, to, move, check) => {
        const [source, target] = await Promise.all(
          [from, to].map((p) => entryKey(fs.resolvePath('/', p)))
        );
        const beforeKeep = check && (() => check(fs));
        if (target === source)
          return claimed ? move() : keeper.marks.namingOperation([source, target], move);
        const valid = async () => {
          if (beforeKeep) await beforeKeep();
          return keeper.renamable(source, target);
        };
        await naming([target, source], valid, async () => {
          const kept = await keeper.peerKeep(target, valid);
          await kept.undoing(() =>
            keeper.marks.around(
              [source],
              () =>
                replace(target, async (gated, sealed) => {
                  const pinned = await keeper.pin(target, gated, sealed, beforeKeep);
                  await keeper.settle(pinned, move);
                }),
              true
            )
          );
        });
      }),
      askPeers: async (to, { from, recursive = false }) => {
        const target = await entryKey(fs.resolvePath('/', to));
        const source = from && (await entryKey(fs.resolvePath('/', from)));
        if (source === target) return () => undefined;
        const valid = () =>
          source ? keeper.renamable(source, target) : keeper.removable(target, { recursive });
        return keeper.askPeers(target, source, valid);
      },
      mkdir: (path, options) => made(path, () => fs.mkdir(path, options)),
      link: (from, to, ...rest) => made(to, () => fs.link(from, to, ...rest)),
      ...(fs.createExclusive && {
        createExclusive: (path: string, ...rest: [NewOwner?, CheckedParent?]) =>
          made(path, () => (fs.createExclusive as CreateExclusive)(path, ...rest)),
      }),
      symlink: (target, path, owner) =>
        keeper.marks.around([fs.resolvePath('/', path)], () => fs.symlink(target, path, owner)),
      readdir: async (path, options) => visible(await fs.readdir(path, options)),
      readdirStat: async (path, options) =>
        (await fs.readdirStat(path, options))
          .filter(([name]) => name !== UNLINKED_DIR)
          .map(([name, st]) => [name, st && counted(st)]),
    };
  }

  private readonly releases: ReleaseGates;

  hold(path: string, gate: ReleaseGate): void {
    this.releases.hold(path, gate);
  }

  released(path: string): Promise<void> | undefined {
    return this.releases.released(path);
  }

  async settled(path: string): Promise<void> {
    await this.released(path);
    for (let p = path; this.replacing.size > 0; p = parentOf(p)) {
      await this.replacing.get(p)?.done;
      if (p === '/') return;
    }
  }

  generation(): number {
    return this.marks.generation();
  }

  changedSince(path: string, gen: number): boolean {
    return this.marks.changedSince(path, gen);
  }

  metadata<T>(path: string, op: () => Promise<T>): Promise<T> {
    return this.marks.metadata(path, op);
  }

  landed(path: string): Promise<void> {
    return this.marks.landed(path);
  }

  inFlight(path: string): boolean {
    return this.marks.inFlight(path);
  }

  missed(path: string): boolean {
    for (let p = path; this.replacing.size > 0; p = parentOf(p)) {
      if (this.replacing.get(p)?.sealed) return true;
      if (p === '/') return false;
    }
    return false;
  }

  async settle(pinned: Pinned, op: () => Promise<void>): Promise<void> {
    try {
      await op();
    } catch (err) {
      await pinned.rollback();
      throw err;
    }
    pinned.commit();
  }

  private heldWithin(target: string): Map<string, UnlinkHolder[]> {
    const held = new Map<string, UnlinkHolder[]>();
    for (const holder of this.holders) {
      if (holder.owns(target)) continue;
      for (const path of holder.held()) {
        if (!within(path, target) || holder.isKept(path)) continue;
        held.set(path, [...(held.get(path) ?? []), holder]);
      }
    }
    return held;
  }

  async pin(
    target: string,
    gated: () => void = () => undefined,
    sealed: () => void = () => undefined,
    beforeKeep?: () => Promise<void>
  ): Promise<Pinned> {
    const paths: string[] = [];
    const releases: Array<() => void> = [];
    const take = async () => {
      for (;;) {
        const fresh = [...this.heldWithin(target).keys()].filter((path) => !paths.includes(path));
        if (fresh.length === 0) return;
        fresh.sort();
        if (paths.some((path) => path > (fresh[0] as string))) {
          for (const release of releases.splice(0)) release();
          fresh.push(...paths.splice(0));
          fresh.sort();
        }
        for (const path of fresh) {
          paths.push(path);
          releases.push(await this.gate.acquire(path));
        }
      }
    };
    await take();
    gated();
    const held = new Map<string, UnlinkHolder[]>();
    const hidden = new Map<string, string>();
    const moved: Array<() => void> = [];
    try {
      for (;;) {
        await take();
        const now = this.heldWithin(target);
        const next = paths.filter((path) => now.has(path) && !held.has(path));
        if (next.length === 0) break;
        if (beforeKeep) await beforeKeep();
        for (const path of next) {
          const holders = now.get(path) as UnlinkHolder[];
          held.set(path, holders);
          for (const holder of holders) moved.push(holder.moving?.(path) ?? (() => undefined));
          const at = await this.keepAside(path);
          if (at === undefined) continue;
          hidden.set(path, at);
        }
      }
    } catch (err) {
      for (const [path, at] of hidden) {
        await this.serial(async () => {
          await Promise.allSettled([this.fs.rename(at, path)]);
          this.unlinkedName(at);
        });
      }
      for (const settle of moved) settle();
      for (const release of releases) release();
      throw err;
    }
    sealed();
    const done = () => {
      for (const release of releases) release();
    };
    const files = new Map<string, KeptFile>();
    for (const [path, at] of hidden) {
      const holders = held.get(path) as UnlinkHolder[];
      const file = this.keptFile(at, { refs: holders.length + 1 });
      files.set(path, file);
      for (const holder of holders) holder.keep(path, file);
    }
    for (const settle of moved) settle();
    return {
      moved: new Set(hidden.keys()),
      commit: () => {
        for (const file of files.values()) file.release();
        done();
      },
      rollback: async () => {
        for (const [path, file] of files) {
          for (const holder of held.get(path) as UnlinkHolder[]) holder.unkeep(path, file);
          await this.serial(async () => {
            await Promise.allSettled([this.fs.rename(file.hidden, path)]);
            this.unlinkedName(file.hidden);
            await this.tidy(parentOf(file.hidden));
          });
        }
        done();
      },
    };
  }

  private async keepAside(path: string): Promise<string | undefined> {
    const at = (await this.hide(path)) ?? (await this.hide(path));
    if (at !== undefined || !(await this.present(path))) return at;
    throw fsError('EBUSY', `${path}: open, and it could not be kept aside`);
  }

  private async present(path: string): Promise<boolean> {
    if (await this.fs.commandTarget?.(path)) return false;
    return this.fs.lstat(path).then(
      () => true,
      (err: { code?: string }) => err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR'
    );
  }

  get id(): string {
    return this.instance;
  }

  adopt(hidden: string, refs: number): KeptFile {
    return this.keptFile(hidden, { refs });
  }

  private readonly heard = new Map<string, Heard[]>();

  private peerHolders(target: string) {
    const { peers } = this;
    if (!peers?.shared() || this.rootOf(target) !== '/') return [];
    return peers.heldWithin(target).filter((holder) => holder.instance !== undefined);
  }

  private letGo({ asked }: Pick<Heard, 'asked'>): void {
    for (const { tab, paths } of asked)
      void this.peers?.ask(tab, { kept: { items: [], paths } }, PEER_RM_MS);
  }

  async askPeers(target: string, from: string | undefined, valid: () => Promise<boolean>) {
    const none = () => undefined;
    if (this.peerHolders(target).length === 0) return none;
    await this.marks.free(from === undefined ? [target] : [from, target]);
    if (!(await valid().catch(() => false))) return none;
    const tabs = Map.groupBy(this.peerHolders(target), ({ tab }) => tab);
    if (tabs.size === 0) return none;
    const asked = [...tabs].map(([tab, holders]) => ({ tab, paths: holders.map((h) => h.path) }));
    const at = performance.now();
    const cap = from === undefined ? PEER_RM_MS : PEER_RENAME_MS;
    const peers = this.peers as PeerKeeps;
    const answers = await Promise.all(
      asked.map(({ tab, paths }) => peers.ask(tab, { keeping: { paths } }, cap))
    );
    const mine = { at, asked, answers };
    if (from !== undefined && answers.includes(false)) {
      this.letGo(mine);
      throw fsError('EBUSY', `${target}: open in another tab that did not answer`);
    }
    this.heard.set(target, [...(this.heard.get(target) ?? []), mine]);
    return () => {
      if (this.taken(target, mine)) this.letGo(mine);
    };
  }

  private taken(target: string, one: Heard): boolean {
    const all = this.heard.get(target) ?? [];
    const left = all.filter((other) => other !== one);
    if (left.length > 0) this.heard.set(target, left);
    else this.heard.delete(target);
    return left.length < all.length;
  }

  async peerKeep(
    target: string,
    valid: () => Promise<boolean> = async () => true
  ): Promise<PeerKept> {
    const none: PeerKept = { whole: false, undoing: (op) => op() };
    if (this.peerHolders(target).length === 0 || !(await valid())) return none;
    const held = this.peerHolders(target);
    const known = ({ asked, at }: Heard) =>
      performance.now() - at <= PEER_RENAME_MS &&
      held.every((h) => asked.some(({ tab, paths }) => tab === h.tab && paths.includes(h.path)));
    const heard = this.heard.get(target)?.find(known);
    if (held.length > 0 && !heard) throw unheard(target);
    if (!heard) return none;
    this.taken(target, heard);
    const asked = heard.asked.map(({ tab, paths }) => ({
      tab,
      paths,
      holders: held.filter((holder) => holder.tab === tab),
    }));
    const { whole, sends, shared } = await this.setAside(target, asked);
    const peers = this.peers as PeerKeeps;
    return { whole, undoing: (op) => this.undoing(op, peers, sends, heard.answers, shared) };
  }

  private async setAside(
    target: string,
    asked: ReadonlyArray<{
      tab: string;
      holders: ReadonlyArray<{
        path: string;
        fid: string | undefined;
        instance: string | undefined;
      }>;
      paths: string[];
    }>
  ): Promise<{ whole: boolean; sends: Send[]; shared: Shared[] }> {
    const mine = this.heldWithin(target);
    const tabsOf = new Map<string, number>();
    for (const { holders } of asked)
      for (const { path } of holders) tabsOf.set(path, (tabsOf.get(path) ?? 0) + 1);
    const done = new Map<string, string | undefined>();
    const shared: Shared[] = [];
    const sends: Send[] = [];
    for (const { tab, holders, paths } of asked) {
      const items: Send['items'] = [];
      for (const holder of holders) {
        if (!done.has(holder.path)) {
          const many = mine.has(holder.path) || (tabsOf.get(holder.path) ?? 0) > 1;
          done.set(holder.path, await this.asideOne(holder, many, mine, shared));
        }
        items.push({ path: holder.path, hidden: done.get(holder.path), fid: holder.fid });
      }
      sends.push({ tab, items, paths });
    }
    return { whole: done.get(target) !== undefined, sends, shared };
  }

  private async asideOne(
    holder: { path: string; instance: string | undefined },
    many: boolean,
    mine: Map<string, UnlinkHolder[]>,
    shared: Shared[]
  ): Promise<string | undefined> {
    if (!many) return this.asideFor(holder.path, holder.instance as string);
    const one = await this.sharedAside(holder.path, mine);
    if (one) shared.push(one);
    return one?.hidden;
  }

  private async sharedAside(
    path: string,
    mine: Map<string, UnlinkHolder[]>
  ): Promise<Shared | undefined> {
    const hidden = `${dirOf('/')}/${SHARED_PREFIX}${crypto.randomUUID().replaceAll('-', '')}`;
    const release = await holdShared(this.sharedLocks(), keptLock(hidden));
    const moved = await this.serial(async () => {
      try {
        const owner = this.dirOwner;
        await this.fs.mkdir(dirOf('/'), { recursive: true, ...(owner ? { owner } : {}) });
        await this.fs.rename(path, hidden);
        return true;
      } catch {
        return false;
      }
    });
    if (!moved) {
      await release();
      return undefined;
    }
    const local = mine.get(path) ?? [];
    const file = local.length > 0 ? await this.sharedFile(hidden, local.length) : undefined;
    if (file) for (const holder of local) holder.keep(path, file);
    return { path, hidden, release, local, file };
  }

  async sharedFile(hidden: string, refs: number): Promise<KeptFile> {
    const locks = this.sharedLocks();
    const mine = await holdShared(locks, keptLock(hidden));
    let left = refs;
    return {
      hidden,
      release: () => {
        if (--left > 0) return;
        void mine().then(() => this.dropIfLast(hidden));
      },
    };
  }

  private dropIfLast(hidden: string): Promise<boolean> {
    return this.serial(() =>
      whenLast(this.sharedLocks(), keptLock(hidden), () => this.drop(hidden))
    );
  }

  private sharedLocks(): SharedLocks | undefined {
    return this.locks as unknown as SharedLocks | undefined;
  }

  private async undoing<T>(
    op: () => Promise<T>,
    peers: PeerKeeps,
    sends: readonly Send[],
    heard: readonly boolean[],
    shared: readonly Shared[] = []
  ): Promise<T> {
    let failed: unknown;
    let out: T | undefined;
    try {
      out = await op();
    } catch (err) {
      failed = err ?? new Error('failed');
      await this.rollBackAsides(sends, shared);
    }
    const hiddenShared = new Set(shared.map((one) => one.hidden));
    const answers = sends.map(({ tab, items, paths }) => {
      const keeps = items.some((item) => item.hidden && hiddenShared.has(item.hidden));
      return {
        keeps,
        told: peers.ask(tab, { kept: { items, paths } }, keeps ? SHARED_ACK_MS : PEER_RM_MS),
      };
    });
    await Promise.all(
      answers.map(({ told }, i) => (heard[i] ? Promise.race([told, delay(PEER_RM_MS)]) : undefined))
    );
    for (const one of shared) {
      const waits = answers.filter(
        ({ keeps }, i) => keeps && sends[i]?.items.some((item) => item.hidden === one.hidden)
      );
      const done = () => one.release().then(() => this.dropIfLast(one.hidden));
      void Promise.all(waits.map(({ told }) => told)).then(done, done);
    }
    if (failed !== undefined) throw failed;
    return out as T;
  }

  private async rollBackAsides(sends: readonly Send[], shared: readonly Shared[]): Promise<void> {
    const back = new Map<string, boolean>();
    for (const item of sends.flatMap((send) => send.items)) {
      const { hidden, path } = item;
      if (hidden === undefined) continue;
      if (!back.has(hidden)) back.set(hidden, await this.moveBack(hidden, path));
      if (back.get(hidden)) item.hidden = undefined;
    }
    for (const { hidden, path, local, file } of shared) {
      if (!back.get(hidden) || !file) continue;
      for (const holder of local) {
        holder.unkeep(path, file);
        file.release();
      }
    }
  }

  private moveBack(hidden: string, path: string): Promise<boolean> {
    return this.serial(async () => {
      if (await this.present(path)) return false;
      return this.fs.rename(hidden, path).then(
        () => true,
        () => false
      );
    });
  }

  async removable(target: string, options?: { recursive?: boolean }): Promise<boolean> {
    const st = await this.fs.lstat(target).catch(() => undefined);
    return st !== undefined && (!st.isDirectory || options?.recursive === true);
  }

  async renamable(source: string, target: string): Promise<boolean> {
    const from = await this.fs.lstat(source);
    const to = await this.fs.lstat(target).catch(() => undefined);
    if (!to) return true;
    if (to.isDirectory && !from.isDirectory) throw fsError('EISDIR', target);
    if (!to.isDirectory && from.isDirectory) throw fsError('ENOTDIR', target);
    if (to.isDirectory && (await this.fs.readdir(target)).length > 0)
      throw fsError('ENOTEMPTY', target);
    return true;
  }

  private async asideFor(path: string, instance: string): Promise<string | undefined> {
    return (await this.hideFor(path, instance)) ?? this.hideFor(path, instance);
  }

  private hideFor(path: string, instance: string): Promise<string | undefined> {
    return this.serial(async () => {
      const dir = dirOf('/');
      const hidden = `${dir}/${instance}.p${crypto.randomUUID().replaceAll('-', '')}`;
      try {
        const owner = this.dirOwner;
        await this.fs.mkdir(dir, { recursive: true, ...(owner ? { owner } : {}) });
        await this.fs.rename(path, hidden);
        return hidden;
      } catch {
        return undefined;
      }
    });
  }

  private keptFile(hidden: string, entry: { refs: number }): KeptFile {
    return {
      hidden,
      release: () => {
        if (--entry.refs === 0) void this.serial(() => this.drop(hidden));
      },
    };
  }

  private hide(path: string): Promise<string | undefined> {
    return this.serial(async () => {
      const dir = dirOf(this.rootOf(path));
      const hidden = `${dir}/${this.instance}.${++this.count}`;
      try {
        const owner = this.dirOwner;
        await this.fs.mkdir(dir, { recursive: true, ...(owner ? { owner } : {}) });
        await this.fs.rename(path, hidden);
        await this.linkedName(hidden);
        return hidden;
      } catch {
        await this.tidy(dir);
        return undefined;
      }
    });
  }

  closed(path: string): void {
    if (this.waiting.delete(path)) void this.serial(() => this.drop(path));
  }

  private async drop(hidden: string): Promise<void> {
    if (this.busy(hidden)) {
      this.waiting.add(hidden);
      return;
    }
    await this.fs.rm(hidden).catch(() => undefined);
    this.unlinkedName(hidden);
    await this.tidy(parentOf(hidden));
  }

  private async linkedName(hidden: string): Promise<void> {
    if (!mayLink(this.fs, hidden)) return;
    const st = await this.fs.lstat(hidden).catch(() => undefined);
    if (st?.nlink === undefined) return;
    const id = `${st.dev ?? 0}:${st.ino}`;
    this.linked.set(hidden, id);
    this.links.set(id, (this.links.get(id) ?? 0) + 1);
  }

  private unlinkedName(hidden: string): void {
    const id = this.linked.get(hidden);
    if (id === undefined) return;
    this.linked.delete(hidden);
    const left = (this.links.get(id) ?? 1) - 1;
    if (left > 0) this.links.set(id, left);
    else this.links.delete(id);
  }

  private async tidy(dir: string): Promise<void> {
    const left = await this.fs.readdir(dir).catch(() => [UNLINKED_DIR]);
    if (left.length === 0) await this.fs.rm(dir).catch(() => undefined);
  }

  sweep(root: string): Promise<void> {
    const query = this.locks?.query?.bind(this.locks);
    const owner = this.owner;
    if (!query && !owner) return Promise.resolve();
    return this.serial(async () => {
      const dir = dirOf(root);
      const names = await this.fs.readdir(dir).catch(() => undefined);
      if (!names) return;
      const held = query && new Set(((await query()).held ?? []).map((lock) => lock.name));
      for (const name of names) {
        const id = name.slice(0, name.lastIndexOf('.'));
        const at = id.indexOf('~');
        if (name.startsWith(SHARED_PREFIX)) {
          const at = `${dir}/${name}`;
          await whenLast(this.sharedLocks(), keptLock(at), () =>
            this.fs.rm(at, { recursive: true }).catch(() => undefined)
          );
          continue;
        }
        const dead =
          id !== this.instance &&
          (at < 0
            ? held !== undefined && !held.has(lockName(id))
            : owner?.alive(id.slice(0, at)) === false);
        if (dead) await this.fs.rm(`${dir}/${name}`, { recursive: true }).catch(() => undefined);
      }
      await this.tidy(dir);
    });
  }
}
