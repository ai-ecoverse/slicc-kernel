import type { ChangeView } from './changes.ts';
import { DetachedWrites } from './detached-writes.ts';
import { Pages, RUN, WRITEBACK } from './pages.ts';
import { certain, isStale, isUnsure, nextStamp, replacedSince } from './replaced.ts';

const LOOKS = 4;

type WatchStat = {
  size: number;
  version?: string | undefined;
  stamp?: string | undefined;
  ino?: number | undefined;
  mtimeMs?: number | undefined;
  nlink?: number | undefined;
};

export interface RangedWatch {
  view: ChangeView;
  ino?: number | undefined;
  seen?: number | undefined;
  stat(path: string): WatchStat;
  real?: () => string | undefined;
  linked?: boolean;
  resolved?: string | null;
  sig?: string;
}

export const signatureOf = (st: WatchStat): string =>
  `${st.version ?? ''}:${st.size}:${st.mtimeMs ?? ''}`;

export function linkedWatch<T extends RangedWatch>(watch: T, st: WatchStat): T {
  if ((st.nlink ?? 1) < 2) return watch;
  watch.linked = true;
  watch.sig = signatureOf(st);
  return watch;
}

function viaAlias(watch: RangedWatch, seen: number, path: string): boolean {
  if (watch.resolved === undefined) {
    let real: string | undefined;
    try {
      real = watch.real?.();
    } catch {}
    watch.resolved = real && real !== path ? real : null;
  }
  return watch.resolved !== null && watch.view.changedSince(seen, watch.resolved).changed;
}

function viaLink(watch: RangedWatch, path: string): boolean {
  if (!watch.linked) return false;
  let sig: string;
  try {
    sig = signatureOf(watch.stat(path));
  } catch {
    return false;
  }
  if (sig === watch.sig) return false;
  watch.sig = sig;
  return true;
}

export function watchedChange(
  watch: RangedWatch,
  seen: number,
  path: string
): { now: number; changed: boolean } {
  const said = watch.view.changedSince(seen, path);
  if (said.changed || said.now === seen) return said;
  return { now: said.now, changed: viaAlias(watch, seen, path) || viaLink(watch, path) };
}

export interface RangedIo {
  pread(path: string, offset: number, length: number, version?: string): Uint8Array;
  pwrite(path: string, offset: number, bytes: Uint8Array, transfer?: boolean): void;
  truncate(path: string, size: number, grow?: boolean): void;
}

export interface AsyncRangedIo {
  pread(path: string, offset: number, length: number, version?: string): Promise<Uint8Array>;
  pwrite(path: string, offset: number, bytes: Uint8Array, transfer?: boolean): Promise<void>;
  truncate(path: string, size: number, options?: { grow?: true }): Promise<void>;
}

export class RangedFile {
  private readonly pages: Pages;
  private readonly io: RangedIo;
  private pinned = false;
  private pending: { at: number; bytes: Uint8Array; length: number } | undefined;
  private version: string | undefined;
  private readonly watch: RangedWatch | undefined;
  private seen = 0;
  private stamp: string | undefined;
  private base: string | undefined;
  private begun = false;
  replaced = 0;
  path: string;

  constructor(
    io: RangedIo,
    path: string,
    size: number,
    version?: string,
    watch?: RangedWatch,
    stamp?: string
  ) {
    this.io = io;
    this.path = path;
    this.version = version;
    this.pages = new Pages(size);
    this.watch = watch;
    if (watch) this.seen = watch.seen ?? watch.view.now();
    this.base = stamp;
    if (watch) this.stamp = stamp;
  }

  follows(before: RangedFile): this {
    const now = this.base;
    this.base = before.base;
    this.begun = before.begun;
    this.replaced = before.replaced;
    this.sees(now);
    return this;
  }

  get opened(): string | undefined {
    return this.base;
  }

  private sees(stamp: string | undefined): void {
    if (replacedSince(this.base, stamp)) this.replaced++;
    this.base = nextStamp(this.base, stamp, this.begun);
    this.stamp = this.base;
  }

  private mine(): void {
    this.version = undefined;
    this.stamp = undefined;
  }

  private fresh(): void {
    const watch = this.watch;
    if (!watch || this.pinned) return;
    const { now, changed } = watchedChange(watch, this.seen, this.path);
    this.seen = now;
    if (changed) this.reread();
  }

  reread(): boolean {
    const watch = this.watch;
    if (!watch || this.pinned || this.changed) return true;
    let st: ReturnType<RangedWatch['stat']>;
    try {
      st = watch.stat(this.path);
    } catch {
      return true;
    }
    if (watch.ino !== undefined && st.ino !== watch.ino) return false;
    this.version = st.version;
    this.sees(st.stamp);
    this.pages.refresh(st.size);
    return true;
  }

  get changed(): boolean {
    return !!this.pending || this.pages.changed;
  }

  wrote(at: number, length: number): void {
    this.pages.landed(at, length);
    this.mine();
    this.fresh();
  }

  get pinnedVersion(): string | undefined {
    return this.version;
  }

  forget(): void {
    this.pages.reset(this.pages.length);
  }

  size(): number {
    this.fresh();
    const p = this.pending;
    return p ? Math.max(this.pages.length, p.at + p.length) : this.pages.length;
  }

  private fetch(missing: () => Array<[number, number]>): void {
    for (let looks = 1; ; looks++) {
      const { stamp } = this;
      try {
        const runs = missing();
        this.fetchRuns(runs);
        if (stamp !== undefined && isUnsure(stamp)) this.confirm(stamp, runs.length > 0);
        return;
      } catch (err) {
        if (!isStale(err) || stamp === undefined) throw err;
        if (looks >= LOOKS || this.pinned || this.changed) this.stamp = undefined;
        else if (!this.reread()) throw err;
      }
    }
  }

  private confirm(stamp: string, asked: boolean): void {
    if (!asked) this.io.pread(this.path, 0, 0, stamp);
    this.stamp = certain(stamp);
    this.base = this.stamp;
  }

  private fetchRuns(runs: Array<[number, number]>): void {
    for (const [start, n] of runs) {
      const bytes = this.io.pread(this.path, start, n, this.version ?? this.stamp);
      this.pages.fill(start, bytes);
      if (bytes.length < n) {
        this.pages.ended(start + bytes.length);
        return;
      }
    }
  }

  read(at: number, length: number): Uint8Array {
    this.flushPending();
    this.fresh();
    this.fetch(() => this.pages.missing(at, length));
    this.begun = true;
    return this.pages.read(at, length);
  }

  readInto(at: number, out: Uint8Array): number {
    this.flushPending();
    this.fresh();
    this.fetch(() => this.pages.missing(at, out.length));
    this.begun = true;
    return this.pages.readInto(at, out);
  }

  write(at: number, bytes: Uint8Array, readable = true): void {
    const p = this.pending;
    if (!readable && p && at === p.at + p.length && p.length + bytes.length <= RUN) {
      if (p.length + bytes.length > p.bytes.length) {
        const grown = new Uint8Array(
          Math.min(RUN, Math.max(p.bytes.length * 2, p.length + bytes.length))
        );
        grown.set(p.bytes);
        p.bytes = grown;
      }
      p.bytes.set(bytes, p.length);
      p.length += bytes.length;
      return;
    }
    this.flushPending();
    this.fresh();
    const partial = this.pages.partial(at, bytes.length);
    if (!readable && partial.length > 0) {
      this.flush();
      this.pending = { at, bytes: bytes.slice(), length: bytes.length };
      return;
    }
    this.fetch(() => this.pages.partial(at, bytes.length));
    this.pages.write(at, bytes);
    if (!this.pinned && this.pages.dirtyBytes >= WRITEBACK) this.flush();
  }

  private flushPending(): void {
    const p = this.pending;
    if (!p) return;
    this.io.pwrite(this.path, p.at, p.bytes.subarray(0, p.length), false);
    this.pages.landed(p.at, p.length);
    this.mine();
    this.pending = undefined;
  }

  truncate(size: number, grow = false): void {
    this.flushPending();
    if (!this.pinned) {
      this.io.truncate(this.path, size, grow);
      this.mine();
    }
    if (!grow || size > this.pages.length) this.pages.truncate(size, !this.pinned);
  }

  flush(): void {
    this.flushPending();
    if (this.pinned || !this.pages.changed) return;
    const plan = this.pages.plan();
    let done = 0;
    try {
      for (const run of plan.runs) {
        const end = run.offset + run.bytes.length;
        this.io.pwrite(this.path, run.offset, run.bytes, true);
        done = end;
      }
      done = Number.POSITIVE_INFINITY;
    } finally {
      this.pages.restore(plan, done);
    }
    this.mine();
    this.pages.flushed();
  }

  pin(): void {
    this.flushPending();
    this.pinned = true;
    this.pages.pin();
    this.prefetch();
  }

  prefetch(): void {
    this.fresh();
    this.fetch(() => this.pages.missing(0, this.pages.length));
  }

  reset(size: number): void {
    this.pages.reset(size);
  }
}

export class AsyncRangedFile {
  private readonly pages: Pages;
  private io: AsyncRangedIo | undefined;
  private detached: DetachedWrites | undefined;
  private pinned = false;
  private version: string | undefined;
  private writing: Promise<void> = Promise.resolve();
  path: string;

  stamp: string | undefined;

  constructor(io: AsyncRangedIo, path: string, size: number, version?: string, stamp?: string) {
    this.stamp = stamp;
    this.io = io;
    this.path = path;
    this.version = version;
    this.pages = new Pages(size);
  }

  size(): number {
    return this.detached?.size() ?? this.pages.length;
  }

  private mine(): void {
    this.version = undefined;
    this.stamp = undefined;
  }

  detach(): void {
    this.detached ??= new DetachedWrites(this.path, this.pages.length);
    this.io = undefined;
    this.pinned = true;
    this.pages.pin();
  }

  private async fetch(runs: Array<[number, number]>): Promise<void> {
    for (const [start, n] of runs) {
      if (!this.io) break;
      const bytes = await this.io.pread(this.path, start, n, this.version ?? this.stamp);
      this.pages.fill(start, bytes);
      if (bytes.length < n) {
        this.pages.ended(start + bytes.length);
        break;
      }
    }
    if (this.stamp === undefined || !isUnsure(this.stamp)) return;
    if (runs.length === 0) await this.io?.pread(this.path, 0, 0, this.stamp);
    this.stamp = certain(this.stamp);
  }

  async read(at: number, length: number): Promise<Uint8Array> {
    if (!this.detached) await this.fetch(this.pages.missing(at, length));
    return this.detached ? this.detached.read(at, length, this.pages) : this.pages.read(at, length);
  }

  async write(at: number, bytes: Uint8Array): Promise<void> {
    if (!this.detached) await this.fetch(this.pages.partial(at, bytes.length));
    if (this.detached) return this.detached.write(at, bytes);
    this.pages.write(at, bytes);
    if (!this.pinned && this.pages.dirtyBytes >= WRITEBACK) await this.flush();
  }

  async truncate(size: number, grow = false): Promise<void> {
    await this.writing;
    const applied = !this.pinned;
    if (applied) {
      await this.io?.truncate(this.path, size, grow ? { grow } : undefined);
      this.mine();
    }
    if (grow && size <= this.size()) return;
    if (this.detached) this.detached.truncate(size);
    else this.pages.truncate(size, applied);
  }

  wrote(at: number, length: number): void {
    this.pages.landed(at, length);
    this.mine();
  }

  flush(): Promise<void> {
    const done = this.writeBack();
    const settled = done.catch(() => undefined);
    this.writing = this.writing.then(() => settled);
    return done;
  }

  private async writeBack(): Promise<void> {
    if (this.pinned || !this.pages.changed) return;
    const plan = this.pages.plan();
    let done = 0;
    try {
      for (const run of plan.runs) {
        if (!this.io) return;
        const end = run.offset + run.bytes.length;
        await this.io.pwrite(this.path, run.offset, run.bytes, true);
        done = end;
      }
      done = Number.POSITIVE_INFINITY;
    } finally {
      this.pages.restore(plan, done);
    }
    this.mine();
    this.pages.flushed();
  }

  async pin(): Promise<void> {
    this.pinned = true;
    this.pages.pin();
    await this.fetch(this.pages.missing(0, this.pages.length));
  }
}
