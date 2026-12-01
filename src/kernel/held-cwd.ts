import { type FsStat, fsError } from '../fs/types.ts';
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
  gen: number;
  alive: boolean;
  slot?: number;
  path?: string;
}

interface Held {
  path: string;
  ino: string | number | undefined;
  refs: number;
  dead: boolean;
  verified: number;
  stat?: FsStat;
}

export type InodeOf = (path: string) => Promise<string | number | undefined>;

const under = (path: string, changed: string): boolean =>
  changed === '/' || path === changed || path.startsWith(`${changed}/`);

export interface HeldDirectory {
  meta: DirectoryLocation;
  id: string;
  current(): Promise<string>;
  readonly snapshot?: FsStat | undefined;
}

export type ChangeDirectory = (path: string, directory?: HeldDirectory) => Promise<HeldCwdReply>;

export type TrackDirectory = (
  meta: DirectoryLocation,
  remember?: (st: FsStat) => void
) => () => void;

function relocated(path: string, from: string, to: string): string {
  return under(path, from) ? to + path.slice(from.length) : path;
}

export class CwdTable {
  readonly sab = new SharedArrayBuffer(CWD_SLOTS * 4);
  private readonly view = new Int32Array(this.sab);
  private readonly held = new Map<number, Held>();
  private readonly free: number[] = [];
  private readonly directories = new Map<DirectoryLocation, ((st: FsStat) => void) | undefined>();
  private next = 0;
  checks = 0;
  private readonly inodeOf: InodeOf;

  constructor(inodeOf: InodeOf) {
    this.inodeOf = inodeOf;
  }

  async hold(path: string): Promise<number> {
    const ino = await this.inodeOf(path).catch(() => undefined);
    return this.holdKnown(path, ino);
  }

  holdKnown(path: string, ino: Held['ino'], dead = false, stat?: FsStat): number {
    const slot = this.free.pop() ?? (this.next < UNTRACKED ? this.next++ : UNTRACKED);
    if (slot === UNTRACKED) return slot;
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

  share(slot: number | undefined): number {
    const held = slot === undefined ? undefined : this.held.get(slot);
    if (!held) return UNTRACKED;
    held.refs++;
    return slot as number;
  }

  release(slot: number | undefined): void {
    const held = slot === undefined ? undefined : this.held.get(slot);
    if (!held || --held.refs > 0) return;
    this.held.delete(slot as number);
    Atomics.add(this.view, slot as number, 1);
    this.free.push(slot as number);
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
    if (this.held.size === 0) return;
    for (const [slot, held] of this.held) {
      if (held.dead) continue;
      if (paths.some((p) => under(held.path, p)) || trees.some((t) => under(held.path, t))) {
        Atomics.add(this.view, slot, 1);
      }
    }
  }

  directoryPaths(): string[] {
    return [...this.directories.keys()].filter((meta) => !meta.detached).map((meta) => meta.dir);
  }

  trackDirectory(meta: DirectoryLocation, remember?: (st: FsStat) => void): () => void {
    this.directories.set(meta, remember);
    return () => void this.directories.delete(meta);
  }

  renamed(from: string, to: string): void {
    for (const meta of this.directories.keys())
      if (!meta.detached) meta.dir = relocated(meta.dir, from, to);
    for (const [slot, held] of this.held) {
      const moved = relocated(held.path, from, to);
      if (held.dead || moved === held.path) continue;
      held.path = moved;
      Atomics.add(this.view, slot, 1);
    }
  }

  async retiring(path: string, stat: (p: string) => Promise<FsStat>, replacing = false) {
    const dirs = [...this.directories].filter(([m]) => !m.detached && under(m.dir, path));
    const cwds = [...this.held].filter(([, h]) => !h.dead && under(h.path, path));
    if (!dirs.length && !cwds.length) return undefined;
    const before = replacing && (await stat(path).catch(() => undefined));
    const snapshots = new Map<string, FsStat>();
    const paths = new Set([...dirs.map(([m]) => m.dir), ...cwds.map(([, h]) => h.path)]);
    await Promise.all(
      [...paths].map(async (p) => {
        const st = await stat(p).catch(() => undefined);
        if (st) snapshots.set(p, { ...st });
      })
    );
    return async () => {
      if (before && before.ino !== undefined) {
        const after = await stat(path).catch(() => undefined);
        if (after && before.ino === after.ino && before.dev === after.dev) return;
      }
      for (const [m, remember] of dirs) {
        if (!under(m.dir, path)) continue;
        const st = snapshots.get(m.dir);
        if (st) remember?.(st);
        m.detached = true;
      }
      for (const [slot, h] of cwds) {
        if (this.held.get(slot) !== h || !under(h.path, path)) continue;
        const st = snapshots.get(h.path);
        if (st) h.stat = st;
        h.dead = true;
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
      const ino = await this.inodeOf(held.path).catch(() => null);
      if (this.held.get(slot) !== held) throw fsError('EAGAIN', 'working directory changed');
      if (gen !== Atomics.load(this.view, slot)) continue;
      held.dead = ino === null || (held.ino !== undefined && ino !== held.ino);
      held.verified = gen;
      return held.dead ? { gen, alive: false } : { gen, alive: true, path: held.path };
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

export interface HeldOptions {
  trackDirectory?: TrackDirectory;
  cwds?: SharedArrayBuffer;
  cwdSlot?: number;
  cwdState?: { seen: number; dead: boolean };
  cwdCheck?: () => Promise<CwdAnswer>;
  cwdChdir?: ChangeDirectory;
}

export function heldInit(o: HeldOptions): { held?: HeldCwdInit } {
  if (!o.cwds || o.cwdSlot === undefined) return {};
  const state = o.cwdState ?? { seen: 0, dead: false };
  return { held: { sab: o.cwds, slot: o.cwdSlot, ...state } };
}

export function heldHooks(
  o: HeldOptions
): Pick<HeldOptions, 'cwdCheck' | 'cwdChdir' | 'trackDirectory'> {
  if (!o.cwdCheck || !o.cwdChdir) return {};
  return {
    cwdCheck: o.cwdCheck,
    cwdChdir: o.cwdChdir,
    ...(o.trackDirectory && { trackDirectory: o.trackDirectory }),
  };
}

export function inheritedCwd(chdir: boolean | undefined, parent: number | undefined) {
  return chdir ? undefined : parent;
}
