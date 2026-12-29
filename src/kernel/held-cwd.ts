import { RENAME_WAIT_SHARED_MS } from '../fs/changes.ts';
import { directoryRef, type FsStat, fsError } from '../fs/types.ts';
import { parentOf } from '../fs/walk.ts';
import { boundKeyOf, type SyncFsBridgeStat } from '../realm/sync-fs-wire.ts';
import { HeldIndex } from './held-index.ts';
import type { DirectoryLocation } from './open-directory.ts';
import type { HeldCwdInit } from './protocol.ts';

export const CWD_SLOTS = 1024;
export const DIRECTORY_RETRIES = 40;

export const UNTRACKED = CWD_SLOTS - 1;

export interface HeldCwdReply {
  path?: string;
  slot?: number;
  seen?: number;
  dead?: boolean;
}

export interface CwdAnswer {
  stat?: SyncFsBridgeStat;
  gen: number;
  alive: boolean;
  slot?: number;
  path?: string;
}

export interface CwdRoute {
  root: string;
  id: string;
  key?: string;
}

interface Found {
  id: string;
  key: string | undefined;
  generated: boolean;
}

interface TrackedDirectory {
  meta: DirectoryLocation;
  id: string;
  refs: number;
  waiters?: Set<() => void>;
  stat?: FsStat;
  parent?: TrackedDirectory;
}

interface Held {
  path: string;
  ino: string | number | undefined;
  key?: string | undefined;
  refs: number;
  dead: boolean;
  verified: number;
  generated?: boolean;
  virtual?: boolean;
  stat?: FsStat;
  parent?: TrackedDirectory;
}

type StatOf = (path: string) => Promise<FsStat>;

export interface VirtualDirectories {
  has(path: string): boolean;
  stands(path: string): Promise<boolean>;
}

const NO_VIRTUAL: VirtualDirectories = { has: () => false, stands: async () => false };

type Enclosing = (at: string) => TrackedDirectory | undefined;

const under = (path: string, changed: string): boolean =>
  changed === '/' || path === changed || path.startsWith(`${changed}/`);

export interface HeldDirectory {
  meta: DirectoryLocation;
  id: string;
  readonly key?: string | undefined;
  stat(): Promise<FsStat>;
  readonly snapshot?: FsStat | undefined;
}

export type ChangeDirectory = (path: string, directory?: HeldDirectory) => Promise<HeldCwdReply>;

export type TrackDirectory = (
  meta: DirectoryLocation,
  remember?: (st: FsStat) => void,
  id?: string,
  from?: DirectoryLocation
) => () => void;

function relocated(path: string, from: string, to: string): string {
  return under(path, from) ? to + path.slice(from.length) : path;
}

async function unchanged(before: FsStat, stat: (p: string) => Promise<FsStat>, path: string) {
  const after = await stat(path).catch(() => undefined);
  return after && before.ino === after.ino && before.dev === after.dev;
}

export class CwdTable {
  readonly sab = new SharedArrayBuffer(CWD_SLOTS * 4);
  private readonly view = new Int32Array(this.sab);
  private readonly held = new Map<number, Held>();
  private readonly free: number[] = [];
  private readonly directories = new HeldIndex<DirectoryLocation>();
  private readonly slots = new HeldIndex<number>();
  private readonly tracked = new WeakMap<DirectoryLocation, TrackedDirectory>();
  private readonly snapshots = new WeakMap<DirectoryLocation, (st: FsStat) => void>();
  private readonly changed: (path: string) => void;
  private next = 0;
  checks = 0;
  private readonly statOf: StatOf;
  private readonly crowded: () => boolean;
  private readonly virtual: VirtualDirectories;

  constructor(
    statOf: StatOf,
    changed: (path: string) => void = () => {},
    crowded = () => false,
    virtual = NO_VIRTUAL
  ) {
    this.virtual = virtual;
    this.statOf = statOf;
    this.changed = changed;
    this.crowded = crowded;
  }

  async hold(path: string): Promise<number> {
    const found = await this.identify(path).catch(() => undefined);
    const slot = this.holdKnown(path, found?.id);
    const held = this.location(slot);
    this.rekey(slot, found?.key);
    if (held && found?.generated) held.generated = true;
    if (held && !found && this.virtual.has(path)) held.virtual = true;
    return slot;
  }

  private async identify(path: string): Promise<Found> {
    const st = await this.statOf(path);
    if (!st.isDirectory) throw fsError('ENOTDIR', path);
    const generated = st[directoryRef] === null;
    return { id: `${st.dev ?? 0}:${st.ino}`, key: boundKeyOf(st), generated };
  }

  private foundAt(path: string): Promise<Found | undefined> {
    return this.identify(path).catch(() => undefined);
  }

  async noticeGenerated(slot: number | undefined): Promise<void> {
    const held = this.location(slot);
    if (!held || held.dead) return;
    const found = await this.identify(held.path).catch(() => undefined);
    if (found?.generated && found.id === held.ino) held.generated = true;
  }

  private isStill(held: Held, { id, key }: Found): boolean {
    if (held.generated) Object.assign(held, { ino: id, key });
    return held.ino === id;
  }

  holdKnown(path: string, ino: Held['ino'], dead = false, stat?: FsStat): number {
    const slot = this.free.pop() ?? (this.next < UNTRACKED ? this.next++ : UNTRACKED);
    if (slot === UNTRACKED) return slot;
    if (!dead) this.slots.add(path, slot);
    this.held.set(slot, {
      path,
      ino,
      refs: 1,
      dead,
      verified: Atomics.load(this.view, slot),
      ...(stat && { stat }),
    });
    return slot;
  }

  private rekey(slot: number, key: string | undefined): void {
    const held = this.held.get(slot);
    if (held && key !== undefined) held.key = key;
  }

  holdDirectory(dir: HeldDirectory): number {
    const dead = dir.meta.detached === true;
    const slot = this.holdKnown(dir.meta.dir, dir.id, dead, dir.snapshot);
    this.rekey(slot, dir.key);
    if (dead) {
      const tracked = this.tracked.get(dir.meta);
      this.inheritParent(slot, tracked?.id === dir.id ? tracked.parent : undefined);
    }
    return slot;
  }

  private inheritParent(slot: number, parent?: TrackedDirectory): void {
    if (slot === UNTRACKED) throw fsError('EAGAIN', '..');
    if (parent) {
      parent.refs++;
      this.held.get(slot)!.parent = parent;
    }
  }

  share(slot: number | undefined): number {
    const held = slot === undefined ? undefined : this.held.get(slot);
    if (!held) return UNTRACKED;
    held.refs++;
    return slot as number;
  }

  release(slot: number | undefined): void {
    const held = slot === undefined ? undefined : this.held.get(slot);
    if (!held || --held.refs > 0) return;
    this.releaseDirectory(held.parent);
    this.held.delete(slot as number);
    this.slots.delete(held.path, slot as number);
    Atomics.add(this.view, slot as number, 1);
    this.free.push(slot as number);
  }

  bindingFor(slot: number | undefined, stands?: VirtualDirectories['stands']) {
    return slot === undefined ? undefined : this.binding(slot, stands);
  }

  binding(slot: number, stands: VirtualDirectories['stands'] = this.virtual.stands) {
    const held = this.location(slot);
    const path = held?.path;
    const generation = Atomics.load(this.view, slot);
    const check = () => {
      if (
        held === undefined ||
        (held.ino === undefined && !held.virtual) ||
        held.dead ||
        held !== this.location(slot) ||
        Atomics.load(this.view, slot) !== generation
      )
        throw fsError('ENOENT', 'working directory changed');
      return held;
    };
    return {
      path,
      check,
      verify: async () => {
        const current = check();
        const { path } = current;
        if (current.virtual) {
          if (!(await stands(path))) throw fsError('ENOENT', path);
          return;
        }
        const found = await this.identify(path);
        if (check().path !== path || !this.isStill(current, found)) throw fsError('ENOENT', path);
      },
    };
  }

  pathOf(slot: number | undefined): string | undefined {
    const held = slot === undefined ? undefined : this.held.get(slot);
    return held && !held.dead ? held.path : undefined;
  }

  location(slot: number | undefined) {
    return slot === undefined ? undefined : this.held.get(slot);
  }

  stateOf(slot: number): { seen: number; dead: boolean } {
    const held = this.held.get(slot);
    return { seen: held?.verified ?? Atomics.load(this.view, slot), dead: held?.dead === true };
  }

  touched(paths: readonly string[], trees: readonly string[] = []): void {
    const slots = new Set([...paths, ...trees].flatMap((p) => this.slots.under(p)));
    for (const slot of slots) {
      Atomics.add(this.view, slot, 1);
      if (this.held.get(slot)?.generated) void this.adopt(slot);
    }
  }

  remounted(target: string): void {
    for (const slot of this.slots.under(target))
      if (this.held.get(slot)?.generated) void this.adopt(slot);
  }

  private async adopt(slot: number): Promise<void> {
    const held = this.location(slot);
    const generation = Atomics.load(this.view, slot);
    if (!held) return;
    const found = await this.identify(held.path).catch(() => undefined);
    if (!found || held.dead || held !== this.location(slot)) return;
    if (generation === Atomics.load(this.view, slot)) this.isStill(held, found);
  }

  heldPaths(root: string): string[] {
    return [...new Set([...this.directories.paths(root), ...this.slots.paths(root)])];
  }

  trackDirectory(
    meta: DirectoryLocation,
    remember?: (st: FsStat) => void,
    id?: string,
    from?: DirectoryLocation
  ): () => void {
    if (remember) this.snapshots.set(meta, remember);
    if (id !== undefined) {
      const hold = this.track(meta, id);
      if (from) this.retain(hold, from);
      return () => this.releaseDirectory(hold);
    }
    this.directories.add(meta.dir, meta);
    return () => this.directories.delete(meta.dir, meta);
  }

  renamed(from: string, to: string): void {
    if (from === to) return;
    for (const meta of this.directories.under(from)) {
      this.directories.delete(meta.dir, meta);
      meta.dir = relocated(meta.dir, from, to);
      this.directories.add(meta.dir, meta);
      this.wake(this.tracked.get(meta));
    }
    for (const slot of this.slots.under(from)) {
      const held = this.held.get(slot)!;
      this.slots.delete(held.path, slot);
      held.path = relocated(held.path, from, to);
      this.slots.add(held.path, slot);
      Atomics.add(this.view, slot, 1);
    }
  }

  private track(meta: DirectoryLocation, id: string): TrackedDirectory {
    const hold = { meta, id, refs: 1 };
    this.directories.add(meta.dir, meta);
    this.tracked.set(meta, hold);
    return hold;
  }

  private retain(hold: TrackedDirectory, from: DirectoryLocation): void {
    if (hold.meta.detached) this.directories.delete(hold.meta.dir, hold.meta);
    const source = this.tracked.get(from);
    if (source?.id !== hold.id) return;
    if (source.stat) hold.stat = source.stat;
    if (source.parent) {
      source.parent.refs++;
      hold.parent = source.parent;
    }
  }

  private releaseDirectory(hold: TrackedDirectory | undefined): void {
    for (let p = hold; p && --p.refs === 0; p = p.parent) {
      this.tracked.delete(p.meta);
      this.directories.delete(p.meta.dir, p.meta);
      this.wake(p);
    }
  }

  private wake(hold: TrackedDirectory | undefined): void {
    if (hold?.waiters) for (const wake of hold.waiters) wake();
  }

  private waitForNotice(
    hold: TrackedDirectory,
    deadline: number,
    blocking?: () => AbortSignal
  ): Promise<boolean> | false {
    const left = deadline - performance.now();
    if (!this.crowded() || left <= 0) return false;
    const signal = blocking?.();
    if (signal?.aborted) throw fsError('EINTR', '..');
    return new Promise((resolve, reject) => {
      const waiters = (hold.waiters ??= new Set());
      const clean = () => {
        clearTimeout(timer);
        waiters.delete(wake);
        signal?.removeEventListener('abort', abort);
      };
      const finish = (notified: boolean) => {
        clean();
        resolve(notified);
      };
      const abort = () => {
        clean();
        reject(fsError('EINTR', '..'));
      };
      const wake = () => finish(true);
      const timer = setTimeout(() => finish(false), left);
      waiters.add(wake);
      signal?.addEventListener('abort', abort);
    });
  }

  private detachDirectory(meta: DirectoryLocation, st?: FsStat, enclosing?: Enclosing): void {
    if (meta.detached) return;
    if (st) this.snapshots.get(meta)?.(st);
    this.directories.delete(meta.dir, meta);
    meta.detached = true;
    const p = this.tracked.get(meta);
    this.wake(p);
    if (p && st?.isDirectory && st.ino !== undefined && p.id === `${st.dev ?? 0}:${st.ino}`) {
      p.stat = st;
      const above = enclosing?.(meta.dir);
      if (above) p.parent = above;
    }
  }

  private detach(h: Held, stat?: FsStat, enclosing?: Enclosing): void {
    if (h.dead) return;
    h.dead = true;
    if (stat) h.stat = stat;
    if (!stat?.isDirectory || stat.ino === undefined || h.ino !== `${stat.dev ?? 0}:${stat.ino}`)
      return;
    const above = enclosing?.(h.path);
    if (above) h.parent = above;
  }

  private enclosingOf(
    path: string,
    parentId: string | undefined,
    snapshots: ReadonlyMap<string, FsStat> = new Map()
  ): Enclosing {
    const made = new Map<string, TrackedDirectory>();
    const up = (at: string): TrackedDirectory | undefined => {
      if (at === path) return parentId ? this.track({ dir: parentOf(path) }, parentId) : undefined;
      const dir = parentOf(at);
      const known = made.get(dir);
      if (known) {
        known.refs++;
        return known;
      }
      const st = snapshots.get(dir);
      if (!st?.isDirectory || st.ino === undefined) return undefined;
      const hold: TrackedDirectory = {
        meta: { dir, detached: true },
        id: `${st.dev ?? 0}:${st.ino}`,
        refs: 1,
        stat: st,
        parent: up(dir),
      };
      made.set(dir, hold);
      return hold;
    };
    return up;
  }

  private searchedParent(h: Held | undefined, search: (stat: FsStat) => void): TrackedDirectory {
    if (!h?.dead || !h.stat) throw fsError('ENOENT', '..');
    search(h.stat);
    if (!h.parent) throw fsError('ENOENT', '..');
    return h.parent;
  }

  private async verifiedParent<T>(
    current: () => Held | undefined,
    stat: (path: string) => Promise<FsStat>,
    search: (st: FsStat) => void,
    enter: (p: TrackedDirectory, st: FsStat) => T,
    blocking?: () => AbortSignal
  ): Promise<T> {
    const h = current();
    const p = this.searchedParent(h, search);
    const deadline = performance.now() + RENAME_WAIT_SHARED_MS;
    for (let i = 0; i < DIRECTORY_RETRIES; i++) {
      if (current() !== h) throw fsError('ENOENT', '..');
      const path = p.meta.dir;
      const dead = p.meta.detached === true;
      const st = dead ? p.stat : await stat(path).catch(() => undefined);
      if (current() !== h) throw fsError('ENOENT', '..');
      if (p.meta.dir !== path || dead !== (p.meta.detached === true)) continue;
      if (!st?.isDirectory || st.ino === undefined || p.id !== `${st.dev ?? 0}:${st.ino}`) {
        if (!dead && (await this.waitForNotice(p, deadline, blocking))) continue;
        throw fsError('ENOENT', '..');
      }
      this.searchedParent(h, search);
      search(st);
      return enter(p, st);
    }
    throw fsError('EAGAIN', '..');
  }

  enterParent(
    current: () => number | undefined,
    stat: (path: string) => Promise<FsStat>,
    search: (st: FsStat) => void,
    enter: (slot: number, path: string) => HeldCwdReply,
    blocking?: () => AbortSignal
  ) {
    return this.verifiedParent(
      () => this.location(current()),
      stat,
      search,
      (p, st) => {
        const { dir, detached } = p.meta;
        const slot = this.holdKnown(dir, p.id, detached, detached ? st : undefined);
        this.rekey(slot, boundKeyOf(st));
        this.inheritParent(slot, p.parent);
        return enter(slot, dir);
      },
      blocking
    );
  }

  async directoryParent(
    dir: HeldDirectory,
    stat: (path: string) => Promise<FsStat>,
    search: (st: FsStat) => void,
    blocking?: () => AbortSignal
  ) {
    const slot = this.holdDirectory(dir);
    try {
      return await this.verifiedParent(
        () => this.location(slot),
        stat,
        search,
        (p, st) => {
          const meta = { ...p.meta };
          const handle = this.track(meta, p.id);
          handle.stat = st;
          if (p.parent) {
            p.parent.refs++;
            handle.parent = p.parent;
          }
          if (meta.detached) this.directories.delete(meta.dir, meta);
          return {
            meta,
            stat: st,
            bind: (fn: (st: FsStat) => void) => {
              this.snapshots.set(meta, fn);
              if (handle.stat) fn(handle.stat);
            },
            release: () => this.releaseDirectory(handle),
          };
        },
        blocking
      );
    } finally {
      this.release(slot);
    }
  }

  async departedParent(
    slot: number | undefined,
    search: (stat: FsStat) => void,
    blocking?: () => AbortSignal
  ) {
    const h = this.location(slot);
    const parent = this.searchedParent(h, search);
    const deadline = performance.now() + RENAME_WAIT_SHARED_MS;
    for (let i = 0; i < DIRECTORY_RETRIES; i++) {
      const path = parent.meta.dir;
      if (parent.meta.detached || this.location(slot) !== h) throw fsError('ENOENT', '..');
      const id = (await this.foundAt(path))?.id;
      if (path !== parent.meta.dir) continue;
      if (parent.meta.detached || this.location(slot) !== h) throw fsError('ENOENT', '..');
      if (id !== parent.id) {
        if (await this.waitForNotice(parent, deadline, blocking)) continue;
        throw fsError('ENOENT', '..');
      }
      this.searchedParent(h, search);
      return { root: path, id: parent.id };
    }
    throw fsError('EAGAIN', '..');
  }

  removed(path: string, st: FsStat, parentId?: string): void {
    const id = `${st.dev ?? 0}:${st.ino}`;
    const saved = { ...st, nlink: 0 };
    const enclosing = this.enclosingOf(path, parentId);
    for (const m of this.directories.at(path)) {
      if (this.tracked.get(m)?.id !== id) continue;
      this.detachDirectory(m, saved, enclosing);
    }
    for (const slot of this.slots.at(path)) {
      const h = this.held.get(slot)!;
      if (h.ino !== id) continue;
      this.detach(h, saved, enclosing);
      this.slots.delete(path, slot);
      Atomics.add(this.view, slot, 1);
    }
    this.changed(path);
  }

  async retiring(path: string, stat: (p: string) => Promise<FsStat>, replacing = false) {
    const dirs = this.directories.under(path);
    const cwds = this.slots.under(path).map((slot) => [slot, this.held.get(slot)!] as const);
    if (!dirs.length && !cwds.length) return undefined;
    const before = replacing ? await stat(path).catch(() => undefined) : undefined;
    const snapshots = new Map<string, FsStat>();
    const within = (p: string): string[] => (p === path ? [p] : [p, ...within(parentOf(p))]);
    const paths = new Set(
      [...dirs.map((m) => m.dir), ...cwds.map(([, h]) => h.path)].flatMap(within)
    );
    await Promise.all(
      [...paths].map(async (p) => {
        const st = await stat(p).catch(() => undefined);
        if (st) snapshots.set(p, { ...st });
      })
    );
    const needsParent = cwds.length > 0 || dirs.some((m) => this.tracked.has(m));
    const parent = needsParent ? await stat(parentOf(path)).catch(() => undefined) : undefined;
    const parentId =
      parent?.isDirectory && parent.ino !== undefined
        ? `${parent.dev ?? 0}:${parent.ino}`
        : undefined;
    return async () => {
      if (before?.ino !== undefined && (await unchanged(before, stat, path))) return;
      const enclosing = this.enclosingOf(path, parentId, snapshots);
      for (const m of dirs) {
        if (!under(m.dir, path)) continue;
        this.detachDirectory(m, snapshots.get(m.dir), enclosing);
      }
      if (dirs.length) this.changed(path);
      for (const [slot, h] of cwds) {
        if (this.held.get(slot) !== h || !under(h.path, path)) continue;
        if (h.generated && !snapshots.has(h.path)) continue;
        this.detach(h, snapshots.get(h.path), enclosing);
        this.slots.delete(h.path, slot);
        Atomics.add(this.view, slot, 1);
      }
    };
  }

  async check(slot: number): Promise<CwdAnswer> {
    this.checks++;
    const held = this.held.get(slot);
    for (let attempt = 0; attempt < DIRECTORY_RETRIES; attempt++) {
      const gen = Atomics.load(this.view, slot);
      if (!held) return { gen, alive: slot === UNTRACKED };
      if (held.dead) return { gen, alive: false };
      const found = held.virtual ? undefined : await this.foundAt(held.path);
      const stands = held.virtual ? await this.virtual.stands(held.path) : found !== undefined;
      if (this.held.get(slot) !== held) throw fsError('EAGAIN', 'working directory changed');
      if (gen !== Atomics.load(this.view, slot)) continue;
      if (!stands || (found && held.ino !== undefined && !this.isStill(held, found)))
        throw fsError('ENOENT', held.path);
      held.verified = gen;
      return { gen, alive: true, path: held.path };
    }
    throw fsError('EAGAIN', 'working directory changed');
  }
}

export class HeldCwd {
  private readonly view: Int32Array;
  private seen: number;
  private dead = false;
  private slot: number;
  private at: string | undefined;
  private readonly ask: () => CwdAnswer;

  constructor(
    sab: SharedArrayBuffer,
    slot: number,
    ask: () => CwdAnswer,
    state: { seen: number; dead: boolean; path?: string }
  ) {
    this.view = new Int32Array(sab);
    this.slot = slot;
    this.ask = ask;
    this.seen = state.seen;
    this.dead = state.dead;
    this.at = state.path;
  }

  moved(reply: HeldCwdReply, path?: string): boolean {
    if (reply.slot === undefined) return false;
    this.slot = reply.slot;
    this.seen = reply.seen ?? Atomics.load(this.view, reply.slot);
    this.dead = reply.dead === true;
    this.at = path;
    return true;
  }

  private follow(): boolean {
    const answer = this.ask();
    if (answer.slot !== undefined) this.slot = answer.slot;
    if (answer.path !== undefined) this.at = answer.path;
    this.seen = answer.gen;
    this.dead = !answer.alive;
    return answer.alive;
  }

  get path(): string | undefined {
    return this.at;
  }

  alive(path?: string): boolean {
    if (path !== undefined && this.at !== undefined && path !== this.at) {
      this.at = path;
      return this.follow();
    }
    if (this.dead) return false;
    if (Atomics.load(this.view, this.slot) === this.seen) return true;
    return this.follow();
  }

  get current(): number {
    return this.slot;
  }
}

const CWD_FOLLOWS = 8;

export type Cwd = () => string | undefined;

function placed(cwd: Cwd): string | undefined {
  try {
    return cwd();
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code !== 'ENOENT') throw err;
    return undefined;
  }
}

export function cwdMoves(cwd: Cwd): () => boolean {
  let from = placed(cwd);
  let left = CWD_FOLLOWS;
  return () => {
    if (left-- === 0) return false;
    const at = placed(cwd);
    const moved = at !== undefined && at !== from;
    from = at;
    return moved;
  };
}

export function followingCwd(cwd: Cwd, missing: number, call: () => number): number {
  const moved = cwdMoves(cwd);
  let result = call();
  while (result === missing && moved()) result = call();
  return result;
}

export interface HeldOptions {
  atDirectory?<T>(root: string, path: string, op: () => Promise<T>): Promise<T>;
  trackDirectory?: TrackDirectory;
  cwds?: SharedArrayBuffer;
  cwdSlot?: number;
  cwdState?: { seen: number; dead: boolean };
  cwdCheck?: () => Promise<CwdAnswer>;
  cwdRoute?: () => CwdRoute | null;
  directoryParent?: (
    dir: HeldDirectory,
    search: (st: FsStat) => void,
    blocking?: () => AbortSignal
  ) => Promise<{
    meta: DirectoryLocation;
    stat: FsStat;
    bind: (fn: (st: FsStat) => void) => void;
    release: () => void;
  }>;
  cwdParent?: (
    search: (stat: FsStat) => void,
    blocking?: () => AbortSignal
  ) => Promise<{ root: string; id: string }>;
  cwdUp?: (search: (stat: FsStat) => void, blocking?: () => AbortSignal) => Promise<HeldCwdReply>;
  cwdChdir?: ChangeDirectory;
}

export function heldInit(o: HeldOptions): { held?: HeldCwdInit } {
  if (!o.cwds || o.cwdSlot === undefined) return {};
  const state = o.cwdState ?? { seen: 0, dead: false };
  return { held: { sab: o.cwds, slot: o.cwdSlot, ...state } };
}

export function heldHooks(
  o: HeldOptions
): Pick<
  HeldOptions,
  | 'cwdCheck'
  | 'cwdChdir'
  | 'trackDirectory'
  | 'cwdRoute'
  | 'cwdParent'
  | 'cwdUp'
  | 'directoryParent'
  | 'atDirectory'
> {
  if (!o.cwdCheck || !o.cwdChdir) return {};
  return {
    cwdCheck: o.cwdCheck,
    cwdChdir: o.cwdChdir,
    ...(o.atDirectory && { atDirectory: o.atDirectory }),
    ...(o.cwdRoute && { cwdRoute: o.cwdRoute }),
    ...(o.cwdParent && { cwdParent: o.cwdParent }),
    ...(o.cwdUp && { cwdUp: o.cwdUp }),
    ...(o.directoryParent && { directoryParent: o.directoryParent }),
    ...(o.trackDirectory && { trackDirectory: o.trackDirectory }),
  };
}

export function inheritedCwd(chdir: boolean | undefined, parent: number | undefined) {
  return chdir ? undefined : parent;
}
