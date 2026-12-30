import type { Claims } from '../fs/acting.ts';
import { copyByBytes } from '../fs/copy.ts';
import {
  type DetachedInode,
  type DetachedShown,
  detachedInode,
  reopenError,
} from '../fs/detached-inode.ts';
import { DetachedWrites } from '../fs/detached-writes.ts';
import { AsyncRangedFile, type AsyncRangedIo } from '../fs/ranged.ts';
import {
  certain,
  isStale,
  isUnsure,
  nextStamp,
  ReadRun,
  replacedSince,
  sameContent,
} from '../fs/replaced.ts';
import { Slack } from '../fs/room.ts';
import {
  askRoom,
  type BoundOptions,
  type CheckedParent,
  type FsStat,
  fileRef,
  fsError,
  type KernelFs,
  mayLink,
  type NewOwner,
  type OwnerChange,
  type PwriteOptions,
  type Reach,
  type Reaching,
  type RenameCheck,
  rangedOps,
  reach,
} from '../fs/types.ts';
import type { KeptFile, UnlinkHolder } from '../fs/unlinked.ts';
import { view } from '../fs/view.ts';
import { joinName, parentOf, realDir, realTarget } from '../fs/walk.ts';
import { KernelError, OpenFile, PATH_ONLY, STATUS_FLAGS } from './fd-table.ts';
import { InodeTimes } from './inode-times.ts';

export interface VfsFileFs extends Partial<Pick<KernelFs, 'pread' | 'pwrite' | 'truncate'>> {
  readFileBuffer(path: string, options?: BoundOptions): Promise<Uint8Array>;
  writeFile(
    path: string,
    content: Uint8Array,
    owner?: NewOwner,
    options?: BoundOptions
  ): Promise<void>;
  mayChange?(path: string, follow: boolean, whole?: boolean): Promise<void>;
  mayWrite?(path: string): Promise<void>;
  bindsFiles?: true;
  stat?(
    path: string,
    options?: BoundOptions
  ): Promise<{
    [fileRef]?: object;
    readonly?: boolean;
    isDirectory?: boolean;
    maxFile?: number;
    metered?: true;
    [askRoom]?: () => Promise<number>;
    size?: number;
    ranged?: boolean;
    version?: string;
    ino?: number;
    dev?: number;
    pathIno?: true;
    nlink?: number;
    uid?: number;
    gid?: number;
    mode?: number;
    atime?: Date;
    mtime?: Date;
    ctime?: Date;
  }>;
  readlink?(path: string): Promise<string>;
  append?(path: string, bytes: Uint8Array, options?: PwriteOptions): Promise<number>;
  lstat?(path: string): Promise<unknown>;
  realpath?(path: string, follow: boolean): Promise<string>;
  chown?(path: string, change: OwnerChange): Promise<void>;
  chmod?(path: string, mode: number, exact?: boolean): Promise<void>;
  links?(path: string): boolean;
  exclusive?<T>(path: string, run: () => Promise<T>): Promise<T>;
}

const O_ACCMODE = 0o3;
const O_WRONLY = 0o1;
const O_RDWR = 0o2;
const O_TRUNC = 0o1000;
const O_APPEND = 0o2000;
const POSITIONAL_MS = 100;

const SEEK_SET = 0;
const SEEK_CUR = 1;
const SEEK_END = 2;

export interface VfsFileOptions {
  path: string;

  flags: number;

  position: number;

  contents?: Uint8Array;

  orphan?: boolean | DetachedInode;

  dirty?: boolean;

  pin?: VersionPin;

  truncate?: boolean;

  created?: boolean;

  id?: string;

  ino?: number;
  dev?: number;
  heldSize?: number;
  bound?: object;
  may?: Reach | undefined;
  nofollow?: true;
  stale?: true;
  begun?: string;
}

export interface VersionPin {
  version: string;
  size: number;
}

export const WRITEBACK_MS = 250;
const LOOKS = 4;

const UNREACHABLE: ReadonlySet<string> = new Set(['ENOMEDIUM', 'ENOTCONN', 'ENODEV', 'EIO']);

const WRITEBACK_COST_FACTOR = 10;

function isMissing(err: unknown): boolean {
  if ((err as { code?: unknown } | null)?.code === 'ENOENT') return true;
  return err instanceof Error && err.message.startsWith('ENOENT');
}

function within(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith('/') ? root : `${root}/`);
}

export class VfsNode {
  fid: string | undefined;
  private data: Uint8Array | undefined;
  private ranged: AsyncRangedFile | undefined;
  private detached: DetachedWrites | undefined;
  private pin: VersionPin | undefined;
  private length = 0;
  private dirty = false;
  private queue: Promise<unknown> = Promise.resolve();

  private writeBack: ReturnType<typeof setTimeout> | undefined;

  private writeBackCost = 0;

  private failed = false;

  private doubt = false;

  opens = 0;

  writers = 0;

  made = false;

  private revoked: 'EIO' | 'ESTALE' | false = false;

  gated: ((path: string) => Promise<void> | undefined) | undefined;

  claims: Pick<Claims, 'claimed'> | undefined;

  private readonly fs: VfsFileFs;

  path: string;

  orphaned: boolean;
  shown: DetachedShown | undefined;
  readonly clock = new InodeTimes();
  readonly owner = detachedInode();

  id: string | undefined;

  ino: number | undefined;
  dev: number | undefined;
  bound: object | undefined;
  private heldSize: number | undefined;

  may: Reach | undefined;
  nofollow = false;

  private get via(): BoundOptions | undefined {
    if (this.bound === undefined && this.may === undefined && !this.nofollow) return undefined;
    return {
      ...(this.bound && { bound: this.bound }),
      ...(this.may && { [reach]: this.may }),
      ...(this.nofollow && { nofollow: true as const }),
    };
  }

  private io(): AsyncRangedIo | undefined {
    const io = rangedOps(this.fs);
    const via = this.via;
    if (!io || !via) return io;
    return {
      pread: (path, offset, length, version) => io.pread(path, offset, length, version, via),
      pwrite: (path, offset, bytes, transfer) =>
        io.pwrite(path, offset, bytes, transfer, { create: false, ...via }),
      truncate: (path, size, options) => io.truncate(path, size, { ...options, ...via }),
    };
  }

  rememberSize(size: number | undefined): void {
    if (size !== undefined) this.heldSize = size;
  }

  onDirty: (() => void) | undefined;

  onDirtyState: ((on: boolean) => void) | undefined;

  crowded: ((path: string) => boolean) | undefined;

  private counted = false;
  onDetach: (() => void) | undefined;

  recount(): void {
    if (!this.onDirtyState) return;
    const on = this.dirty && !this.orphaned;
    if (on === this.counted) return;
    this.counted = on;
    this.onDirtyState?.(on);
  }

  constructor(
    fs: VfsFileFs,

    path: string,

    contents?: Uint8Array,

    orphaned: boolean = false,

    dirty = false,

    pin?: VersionPin
  ) {
    this.fs = fs;
    this.pin = pin;

    this.path = path;

    this.orphaned = orphaned;
    if (contents !== undefined) this.data = new Uint8Array(contents);
    else if (orphaned) this.data = new Uint8Array(0);
    this.length = this.data?.length ?? 0;
    if (dirty && contents !== undefined) this.markDirty();
  }

  async claimed<T>(op: () => Promise<T>): Promise<T> {
    for (;;) {
      if (!this.claims || this.orphaned || this.bound !== undefined) return op();
      const at = this.path;
      const done = await this.claims.claimed([], [at], async () =>
        this.path === at ? { value: await op() } : undefined
      );
      if (done) return done.value;
    }
  }

  serial<T>(op: () => Promise<T>): Promise<T> {
    const next = this.queue.then(() => this.step(op));
    this.queue = next.catch(() => undefined);
    return next;
  }

  private stepping = false;

  private outdated = false;

  private async step<T>(op: () => Promise<T>): Promise<T> {
    this.stepping = true;
    try {
      return await op();
    } finally {
      this.stepping = false;
      if (this.outdated) this.reread();
    }
  }

  private named = 0;

  byName<T>(op: () => Promise<T>): Promise<T> {
    return this.serial(async () => {
      this.named++;
      try {
        return await op();
      } finally {
        this.named--;
      }
    });
  }

  detach(): void {
    this.orphaned = true;
    this.ranged?.detach();
    if (!this.ranged && !this.data)
      this.detached ??= new DetachedWrites(
        this.path,
        this.pin?.size ?? this.seen?.size ?? this.heldSize
      );
    this.doubt = false;
    clearTimeout(this.writeBack);
    this.writeBack = undefined;
    this.recount();
    this.onDetach?.();
  }

  revoke(code: 'EIO' | 'ESTALE' = 'EIO'): void {
    this.revoked = code;
    clearTimeout(this.writeBack);
    this.writeBack = undefined;
    this.data = undefined;
    this.ranged = undefined;
  }

  private async prepare(onFd = this.named === 0): Promise<AsyncRangedFile | undefined> {
    if (this.revoked) throw new KernelError(this.revoked);
    if (this.ranged || this.data || this.detached) return this.ranged;
    const io = this.io();
    if (io && this.pin && !this.orphaned) {
      this.ranged = new AsyncRangedFile(io, this.path, this.pin.size, this.pin.version);
      return this.ranged;
    }
    const at = this.path;
    const st =
      io && !this.orphaned ? await this.fs.stat?.(at, this.via).catch(() => undefined) : undefined;
    this.note(at, st);
    if (this.orphaned) return this.ranged;
    if (io && st?.ranged) {
      this.ranged = this.fileOf(io, st);
      return this.ranged;
    }
    await this.load(onFd);
    return undefined;
  }

  replaced = 0;
  private opened: string | undefined;
  private begun = false;

  private fileOf(
    io: AsyncRangedIo,
    st: { size?: number; version?: string; stamp?: string }
  ): AsyncRangedFile {
    this.sees(st.stamp);
    return new AsyncRangedFile(io, this.path, st.size ?? 0, st.version, st.stamp && this.opened);
  }

  private sees(stamp: string | undefined): void {
    if (replacedSince(this.opened, stamp)) this.replaced++;
    this.opened = nextStamp(this.opened, stamp ?? this.opened, this.begun);
  }

  joined(begun: string | undefined): ReadRun {
    if (begun === undefined) return new ReadRun();
    this.begun = true;
    if (this.opened === undefined || replacedSince(this.opened, begun)) this.sees(begun);
    return new ReadRun(this.replaced - (replacedSince(begun, this.opened) ? 1 : 0));
  }

  async retainMetadata(): Promise<void> {
    const st = await this.fs.stat?.(this.path, this.via).catch(() => undefined);
    if (!st) return;
    Object.assign(this.owner, detachedInode(st));
    if (st.atime) this.clock.atimeMs = st.atime.getTime();
    if (st.mtime) this.clock.mtimeMs = st.mtime.getTime();
    if (st.ctime) this.clock.ctimeMs = st.ctime.getTime();
  }

  async keep(): Promise<void> {
    await this.onRanged((ranged) => this.followed(() => ranged.pin(), false), false);
  }

  private async onRanged(
    op: (ranged: AsyncRangedFile) => Promise<void>,
    onFd?: boolean
  ): Promise<boolean> {
    for (let looks = 1; ; looks++) {
      const ranged = await this.prepare(onFd);
      if (!ranged) return false;
      if (looks > LOOKS) ranged.stamp = undefined;
      try {
        await op(ranged);
        return true;
      } catch (err) {
        if (!isStale(err) || ranged.stamp === undefined || this.revoked) throw err;
        this.lookAgain(ranged);
      }
    }
  }

  private lookAgain(ranged: AsyncRangedFile): void {
    if (this.dirty || this.orphaned) ranged.stamp = undefined;
    else if (this.ranged === ranged) this.ranged = undefined;
  }

  readonly moving = new Set<Promise<void>>();

  private async followed<T>(op: () => Promise<T>, onFd = this.named === 0): Promise<T> {
    for (;;) {
      const at = this.path;
      try {
        return await op();
      } catch (err) {
        if (!isMissing(err)) throw err;
        while (this.moving.size > 0) await Promise.all(this.moving);
        if (this.path === at) throw onFd && !this.made ? new KernelError('EIO') : err;
      }
    }
  }

  async load(onFd = this.named === 0): Promise<Uint8Array> {
    if (this.revoked) throw new KernelError(this.revoked);
    while (!this.data) {
      if (this.orphaned) throw new KernelError('ESTALE');
      const at = this.path;
      try {
        this.data = await this.fs.readFileBuffer(at, this.via);
        this.detached?.supply(this.data);
      } catch (err) {
        if (!isMissing(err)) throw err;
        while (this.moving.size > 0) await Promise.all(this.moving);
        if (this.path !== at) continue;
        if (!this.made) throw new KernelError(onFd ? 'EIO' : 'ENOENT');
        this.data = new Uint8Array(0);
      }
      this.length = this.data.length;
    }
    return this.data;
  }

  holds(): boolean {
    return this.dirty;
  }

  reopened(): void {
    this.pin = undefined;
    this.reread();
  }

  reread(): void {
    this.outdated = this.stepping || this.dirty;
    if (this.outdated || this.orphaned || this.pin || this.revoked) return;
    this.data = undefined;
    this.ranged = undefined;
  }

  replace(contents: Uint8Array): void {
    this.ranged = undefined;
    this.data = new Uint8Array(contents);
    this.length = this.data.length;
    this.markDirty();
  }

  async size(): Promise<number> {
    if (this.peerHeld()) {
      const known = await this.exact();
      if (known !== undefined) return known;
    }
    const ranged = await this.prepare();
    return ranged?.size() ?? this.detached?.size() ?? this.length;
  }

  async statSize(): Promise<number> {
    try {
      return await this.size();
    } catch (err) {
      if (errCode(err) !== 'EISDIR' || this.orphaned) throw err;
      const st = await this.fs.stat?.(this.path, this.via);
      if (!st?.isDirectory) throw err;
      return st.size ?? 0;
    }
  }

  private peered = false;

  private peerHeld(): boolean {
    if (this.orphaned || this.revoked || this.pin) return false;
    if (this.crowded?.(this.path) === true) this.peered = true;
    return this.peered;
  }

  private async exact(): Promise<number | undefined> {
    await this.flush();
    const { stat } = this.fs;
    const io = this.io();
    if (!stat || !io) return undefined;
    const st = await this.followed(() => stat.call(this.fs, this.path, this.via));
    this.peered = this.crowded?.(this.path) === true;
    const size = st.size ?? 0;
    if (this.orphaned) return undefined;
    if (this.ranged) {
      if (size !== this.ranged.size()) {
        this.ranged = this.fileOf(io, st);
      }
      return undefined;
    }
    if (this.data && size !== this.length) this.data = undefined;
    return this.data ? undefined : size;
  }

  private landed(at: number, bytes: Uint8Array): void {
    if (this.ranged) {
      this.ranged.wrote(at, bytes.length);
      return;
    }
    if (!this.data) return;
    const end = at + bytes.length;
    const buf = this.ensure(end);
    if (at > this.length) buf.fill(0, this.length, at);
    buf.set(bytes, at);
    this.length = Math.max(this.length, end);
  }

  private async readRanged(
    ranged: AsyncRangedFile,
    max: number,
    at: number,
    expected: string | undefined
  ): Promise<Uint8Array | undefined> {
    const { stamp } = ranged;
    const other = expected !== undefined && stamp !== undefined && !sameContent(expected, stamp);
    if (other && !this.dirty) return undefined;
    try {
      if (isUnsure(expected)) await this.io()?.pread(this.path, 0, 0, expected);
      const bytes = await this.followed(() => ranged.read(at, max));
      if (this.opened !== undefined && ranged.stamp !== undefined)
        this.opened = certain(this.opened);
      this.begun = true;
      return bytes;
    } catch (err) {
      if (!isStale(err) || stamp === undefined || this.revoked) throw err;
      if (this.dirty || this.orphaned) ranged.stamp = undefined;
      return undefined;
    }
  }

  async pread(max: number, at: number, expected?: string): Promise<Uint8Array> {
    for (let looks = 1; ; looks++) {
      const ranged = await this.prepare();
      if (!ranged) break;
      if (looks > LOOKS && expected === undefined) ranged.stamp = undefined;
      const bytes = await this.readRanged(ranged, max, at, expected);
      if (bytes) return bytes;
      if (looks > (expected === undefined ? LOOKS : 1)) throw new KernelError('ESTALE');
      if (ranged.stamp !== undefined && this.ranged === ranged) this.ranged = undefined;
    }
    if (this.detached) return this.detached.read(at, max, this.data);
    const bytes = await this.load();
    const n = Math.max(0, Math.min(max, this.length - at));
    return bytes.slice(at, at + n);
  }

  private cap: Promise<number | undefined> | undefined;

  limit(): Promise<number | undefined> {
    if (this.cap !== undefined) return this.cap;
    const stat = this.fs.stat?.bind(this.fs);
    if (!stat || this.orphaned) return Promise.resolve(undefined);
    const parent = this.path.slice(0, this.path.lastIndexOf('/')) || '/';
    const at = this.path;
    this.cap ??= stat(at)
      .then((st) => {
        this.note(at, st);
        return st;
      })
      .catch(() => stat(parent))
      .then(
        (st) => st.maxFile,
        () => undefined
      );
    return this.cap;
  }

  private seen: { path: string; ino: number; size: number | undefined } | undefined;

  private readonly slack = new Slack();

  private note(
    path: string,
    st: Awaited<ReturnType<NonNullable<VfsFileFs['stat']>>> | undefined
  ): void {
    if (this.orphaned || st?.ino === undefined || this.path !== path) return;
    this.slack.seen(st.metered, st[askRoom] !== undefined);
    if (
      !st.pathIno &&
      st.dev !== undefined &&
      this.dev !== undefined &&
      this.ino !== undefined &&
      (this.dev !== st.dev || this.ino !== st.ino)
    )
      this.detach();
    else this.seen = { path, ino: st.ino, size: st.size };
  }

  known(): number | undefined {
    return this.seen?.path === this.path && !this.orphaned ? this.seen.ino : undefined;
  }

  private async fits(end: number): Promise<void> {
    const max = await this.limit();
    if (max !== undefined && end > max) throw new KernelError('EFBIG');
  }

  renamedTo(path: string): void {
    this.path = path;
    if (this.ranged) this.ranged.path = path;
    this.cap = undefined;
  }

  async append(bytes: Uint8Array): Promise<number> {
    const { append } = this.fs;
    const recently = performance.now() - this.positionalAt < POSITIONAL_MS;
    if (!append || this.orphaned || this.revoked || bytes.length === 0 || recently) {
      const at = await this.size();
      return at + (await this.pwrite(bytes, at));
    }
    await this.settled();
    await this.fits((await this.size()) + bytes.length);
    await this.flush();
    if (this.orphaned) return this.append(bytes);
    const end = await this.followed(() => append.call(this.fs, this.path, bytes, this.via)).catch(
      (err: unknown) => {
        if (!positional(err)) throw err;
        return undefined;
      }
    );
    if (end === undefined) {
      this.positionalAt = performance.now();
      const at = await this.size();
      return at + (await this.pwrite(bytes, at));
    }
    this.reread();
    return end;
  }

  private positionalAt = Number.NEGATIVE_INFINITY;

  shared(): void {
    this.positionalAt = Number.NEGATIVE_INFINITY;
  }

  async pwrite(bytes: Uint8Array, at: number): Promise<number> {
    if (bytes.length === 0) return 0;
    await this.settled();
    await this.fits(at + bytes.length);
    const peered = this.peerHeld();
    const io = peered || this.slack.limited ? this.io() : undefined;
    if (io && (await this.through(at + bytes.length, peered)) && !this.orphaned) {
      const copy = bytes.slice();
      if (this.slack.limited) await this.flush();
      await this.followed(() => io.pwrite(this.path, at, copy, true));
      this.landed(at, bytes);
      return bytes.length;
    }
    const put = await this.onRanged((ranged) => this.followed(() => ranged.write(at, bytes)));
    if (put || this.detached) {
      if (!put) this.detached!.write(at, bytes);
      this.markDirty();
      return bytes.length;
    }
    const buf = this.ensure(at + bytes.length);
    if (at > this.length) buf.fill(0, this.length, at);
    buf.set(bytes, at);
    this.length = Math.max(this.length, at + bytes.length);
    this.markDirty();
    return bytes.length;
  }

  private async room(): Promise<number> {
    const st = await this.fs.stat?.(this.path, this.via);
    return (await st?.[askRoom]?.()) ?? 0;
  }

  private async through(end: number, peered: boolean): Promise<boolean> {
    const growth = end - (await this.size());
    if (growth <= 0 || this.orphaned) return false;
    if (peered) return true;
    if (this.slack.due(growth)) {
      await this.flush();
      this.slack.renew(await this.room().catch(() => 0));
    }
    return !this.slack.holds(growth);
  }

  async truncate(size: number, created = false, grow = false): Promise<void> {
    await this.settled();
    await this.fits(size);
    const ranged = await this.prepare();
    if (ranged) {
      if (!created || ranged.size() !== size)
        await this.followed(() => ranged.truncate(size, grow));
      this.markDirty();
      return;
    }
    if (grow && size <= (this.detached?.size() ?? this.length)) return;
    if (this.detached) {
      this.detached.truncate(size);
      this.markDirty();
      return;
    }
    const io = this.slack.limited && !this.orphaned && size > this.length ? this.io() : undefined;
    if (io) {
      await this.flush();
      await this.followed(() => io.truncate(this.path, size));
    }
    const buf = this.ensure(size);
    if (size > this.length) buf.fill(0, this.length, size);
    this.length = size;
    this.markDirty();
  }

  doubted(): void {
    if (this.dirty) this.failed = true;
    else if (!this.orphaned) this.doubt = true;
  }

  private async settled(): Promise<void> {
    if (this.failed) return this.flush();
    if (!this.doubt) return;
    const err = await this.fs.stat?.(this.path, this.via).then(
      () => undefined,
      (e: unknown) => e
    );
    if (UNREACHABLE.has((err as { code?: string } | undefined)?.code ?? '')) throw err;
    this.doubt = false;
  }

  private markDirty(): void {
    if (this.orphaned) this.clock.mtimeMs = this.clock.ctimeMs = Date.now();
    this.dirty = true;
    this.recount();
    if (!this.orphaned) this.onDirty?.();
    if (this.writeBack !== undefined || this.orphaned) return;
    const delay = Math.max(WRITEBACK_MS, this.writeBackCost * WRITEBACK_COST_FACTOR);
    this.writeBack = setTimeout(() => {
      this.writeBack = undefined;
      this.claimed(() => this.serial(() => this.flush())).catch(() => {
        this.failed = true;
      });
    }, delay);
  }

  private ensure(need: number): Uint8Array {
    const cur = this.data ?? new Uint8Array(0);
    if (cur.length >= need) return cur;
    const grown = new Uint8Array(Math.max(need, cur.length * 2, 256));
    grown.set(cur.subarray(0, this.length));
    this.data = grown;
    return grown;
  }

  async flush(): Promise<void> {
    if (this.revoked && this.dirty) throw new KernelError(this.revoked);
    if (!this.dirty || this.orphaned || !(this.data || this.ranged)) {
      this.failed = false;
      return;
    }
    this.dirty = false;
    const started = performance.now();
    try {
      await this.followed(() =>
        this.ranged
          ? this.ranged.flush()
          : this.fs.writeFile(
              this.path,
              (this.data as Uint8Array).slice(0, this.length),
              undefined,
              this.via
            )
      );
    } catch (err) {
      this.dirty = true;
      throw err;
    } finally {
      this.recount();
    }
    this.failed = false;
    this.writeBackCost = performance.now() - started;
  }
}

function positional(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === 'ENOTSUP';
}

export class VfsNodes implements UnlinkHolder {
  private readonly byPath = new Map<string, VfsNode>();

  private readonly kept = new Map<VfsNode, KeptFile>();

  private readonly byId = new Map<string, VfsNode>();

  keepsOnDisk = false;

  changed: ((path: string) => void) | undefined;
  movedAway: ((from: string, to: string) => void) | undefined;
  opened: ((node: VfsNode) => void) | undefined;

  saving: ((path: string) => Promise<void> | undefined) | undefined;
  syncing: ((path: string) => Promise<void> | undefined) | undefined;
  refused: ((path: string) => void) | undefined;

  writing: ((node: VfsNode, on: boolean) => void) | undefined;

  dirtied: ((delta: number) => void) | undefined;

  crowded: ((path: string) => boolean) | undefined;

  retiring: ((path: string) => () => boolean) | undefined;

  gated: ((path: string) => Promise<void> | undefined) | undefined;

  claims: Pick<Claims, 'claimed'> | undefined;

  others: (() => Iterable<VfsNodes>) | undefined;

  private readonly fs: VfsFileFs;

  readonly entries: Map<string, Promise<unknown>>;

  private readonly onClosed: ((path: string) => void) | undefined;

  constructor(
    fs: VfsFileFs,
    onClosed?: (path: string) => void,
    entries = new Map<string, Promise<unknown>>()
  ) {
    this.fs = fs;
    this.onClosed = onClosed;
    this.entries = entries;
  }

  async onEntry<T>(path: string, op: () => Promise<T>): Promise<T> {
    const key = await this.entryKey(path);
    const run = (this.entries.get(key) ?? Promise.resolve()).then(op);
    const tail = run.catch(() => undefined);
    this.entries.set(key, tail);
    void tail.then(() => {
      if (this.entries.get(key) === tail) this.entries.delete(key);
    });
    return run;
  }

  async entryKey(path: string): Promise<string> {
    const parent = parentOf(path);
    const dir = await this.real(parent, true, () => realDir(this.fs, parent));
    return joinName(dir, path.slice(path.lastIndexOf('/') + 1));
  }

  targetKey(path: string): Promise<string> {
    return this.real(path, true, () => realTarget(this.fs, path));
  }

  private async real(path: string, follow: boolean, walk: () => Promise<string>): Promise<string> {
    if (this.fs.realpath) {
      try {
        return await this.fs.realpath(path, follow);
      } catch (err) {
        if (errCode(err) === 'ELOOP') throw err;
      }
    }
    return walk();
  }

  readonly nofollow: boolean = false;

  createExclusive(path: string, owner?: NewOwner, into?: CheckedParent): Promise<void> {
    return this.onEntry(path, () => this.claimed(path, () => this.claim(path, owner, into)));
  }

  private displaced(path: string, node: VfsNode): void {
    if (this.byPath.get(path) !== node) return;
    if (node.bound !== undefined) this.unname(path, node);
    else if (!this.dropName(path, node)) node.detach();
  }

  unname(path: string, node: VfsNode): void {
    if (this.byPath.get(path) !== node) return;
    this.reshaped();
    this.byPath.delete(path);
  }

  private heldAcross(path: string): Array<[VfsNodes, VfsNode]> {
    const found: Array<[VfsNodes, VfsNode]> = [];
    for (const nodes of this.others?.() ?? [this]) {
      const node = nodes.byPath.get(path);
      if (node) found.push([nodes, node]);
    }
    return found;
  }

  async claimed(path: string, op: () => Promise<void>, over = false): Promise<void> {
    const held = this.heldAcross(path);
    for (const [, node] of over ? [] : held)
      if (node.bound === undefined && (await node.serial(async () => node.holds())))
        throw fsError('EEXIST', path);
    const retire = this.retiring?.(path);
    await op();
    if (retire && !retire()) return;
    for (const [nodes, node] of held) await node.serial(async () => nodes.displaced(path, node));
  }

  async createNew(path: string, owner: NewOwner, into?: CheckedParent): Promise<boolean> {
    const { createExclusive } = this.fs as Partial<Pick<KernelFs, 'createExclusive'>>;
    if (!createExclusive) throw fsError('ENOTSUP', path);
    try {
      await this.claimed(path, () => createExclusive.call(this.fs, path, owner, into), true);
      return true;
    } catch (err) {
      if (errCode(err) !== 'EEXIST') throw err;
      return false;
    }
  }

  private async claim(path: string, owner?: NewOwner, into?: CheckedParent): Promise<void> {
    const exclusive = (this.fs as Partial<Pick<KernelFs, 'createExclusive'>>).createExclusive;
    if (exclusive) return exclusive.call(this.fs, path, owner, into);
    if (await present(this.fs, path)) throw fsError('EEXIST', path);
    if (into) throw fsError('ENOTSUP', path);
    await this.fs.writeFile(path, new Uint8Array(0), owner);
  }

  private async identity(path: string): Promise<string | undefined> {
    const st = await this.fs.stat?.(path).catch(() => undefined);
    if (!st || st.ino === undefined || (st.nlink ?? 1) < 2) return undefined;
    return `${st.dev ?? 0}:${st.ino}`;
  }

  async identify(path: string): Promise<string | undefined> {
    return this.byPath.has(path) || !mayLink(this.fs, path) ? undefined : this.identity(path);
  }

  async flushLinked(path: string): Promise<void> {
    if (this.byId.size === 0 || !mayLink(this.fs, path)) return;
    const id = await this.identity(path);
    const node = id === undefined ? undefined : this.byId.get(id);
    if (node) await node.serial(() => node.flush());
  }

  async linked(from: string, to: string): Promise<void> {
    const node = this.byPath.get(from);
    if (!node || node.orphaned) return;
    const id = node.id ?? (await this.identity(to));
    if (id === undefined || node.orphaned) return;
    this.know(node, id);
    if (!this.byPath.has(to)) this.byPath.set(to, node);
  }

  private know(node: VfsNode, id: string): void {
    this.reshaped();
    node.id = id;
    if (!this.byId.has(id)) this.byId.set(id, node);
  }

  private namesOf(node: VfsNode): string[] {
    const out: string[] = [];
    for (const [p, n] of this.byPath) if (n === node) out.push(p);
    return out;
  }

  private forget(node: VfsNode): void {
    this.reshaped();
    for (const p of this.namesOf(node)) this.byPath.delete(p);
    if (node.id !== undefined && this.byId.get(node.id) === node) this.byId.delete(node.id);
  }

  private dropName(path: string, node: VfsNode): boolean {
    const others = this.namesOf(node).filter((p) => p !== path);
    if (others.length === 0) return false;
    this.byPath.delete(path);
    if (node.path === path) node.renamedTo(others[0] as string);
    return true;
  }

  shared(): void {
    for (const node of new Set(this.byPath.values())) node.shared();
  }

  holdsAny(): boolean {
    return this.byPath.size > 0;
  }

  private epoch = 0;

  private readonly plain = new Map<string, number>();

  reshaped(): void {
    this.epoch++;
    this.plain.clear();
  }

  plainAt(path: string): boolean {
    return this.plain.get(path) === this.epoch;
  }

  get shape(): number {
    return this.epoch;
  }

  notePlain(path: string, shape: number): void {
    if (shape !== this.epoch) return;
    if (this.plain.size >= 4096) this.plain.clear();
    this.plain.set(path, shape);
  }

  holdsName(name: string): boolean {
    for (const path of this.byPath.keys())
      if (path.slice(path.lastIndexOf('/') + 1) === name) return true;
    return false;
  }

  holdsLinked(): boolean {
    return this.byId.size > 0;
  }

  holdingId(id: string): VfsNode | undefined {
    const node = this.byId.get(id);
    return node && !node.orphaned ? node : undefined;
  }

  holding(path: string): VfsNode | undefined {
    if (this.byPath.size === 0) return undefined;
    const node = this.byPath.get(path);
    return node && !node.orphaned ? node : undefined;
  }

  private named(path: string, id: string | undefined): VfsNode | undefined {
    const node = this.byPath.get(path) ?? (id === undefined ? undefined : this.byId.get(id));
    if (node && !this.byPath.has(path)) this.byPath.set(path, node);
    return node;
  }

  private create(path: string, id: string | undefined, node: VfsNode): VfsNode {
    this.reshaped();
    node.onDetach = () => this.forget(node);
    node.onDirty = () => this.changed?.(node.path);
    node.onDirtyState = (on) => this.dirtied?.(on ? 1 : -1);
    node.crowded = (at) => this.crowded?.(at) === true;
    node.gated = (at) => this.gated?.(at);
    node.claims = this.claims;
    node.recount();
    this.byPath.set(path, node);
    if (id !== undefined) this.know(node, id);
    return node;
  }

  open(
    path: string,
    pin?: VersionPin,
    writable = false,
    id?: string,
    ino?: number,
    dev?: number,
    heldSize?: number,
    bound?: object,
    may?: Reach
  ): VfsNode {
    const named = this.named(path, id);
    const other = named?.bound !== undefined && bound !== undefined && named.bound !== bound;
    if (named && other) this.unname(path, named);
    const found = other ? undefined : named;
    const same =
      !found ||
      dev === undefined ||
      found.dev === undefined ||
      ino === undefined ||
      found.ino === undefined ||
      (found.dev === dev && found.ino === ino);
    if (found && !same) found.detach();
    const node =
      (same ? found : undefined) ??
      this.create(path, id, new VfsNode(this.fs, path, undefined, false, false, pin));
    if (bound !== undefined) node.bound ??= bound;
    if (may) node.may = may;
    if (same && found && !pin) node.reopened();
    if ((!found || !same) && dev !== undefined) {
      node.ino = ino;
      node.dev = dev;
    }
    if (dev !== undefined && node.dev === dev && node.ino === ino) node.rememberSize(heldSize);
    node.opens++;
    if (writable && ++node.writers === 1) this.writing?.(node, true);
    if (node.opens === 1) this.opened?.(node);
    return node;
  }

  adopt(
    path: string,
    contents: Uint8Array,
    dirty: boolean,
    writable = false,
    id?: string,
    bound?: object
  ): VfsNode {
    let node = this.named(path, id);
    if (node?.bound !== undefined && bound !== undefined && node.bound !== bound) {
      this.unname(path, node);
      node = undefined;
    }
    if (!node) {
      node = this.create(path, id, new VfsNode(this.fs, path, contents, false, dirty));
    } else if (dirty) {
      node.replace(contents);
    }
    if (bound !== undefined) node.bound ??= bound;
    node.opens++;
    if (writable && ++node.writers === 1) this.writing?.(node, true);
    if (node.opens === 1) this.opened?.(node);
    return node;
  }

  holds(prefix: string): boolean {
    for (const path of this.byPath.keys()) if (within(path, prefix)) return true;
    return false;
  }

  writes(prefix: string): boolean {
    for (const [path, node] of this.byPath)
      if (node.writers > 0 && within(path, prefix)) return true;
    return false;
  }

  reopened(node: VfsNode, writable: boolean): void {
    node.reopened();
    node.opens++;
    if (writable && ++node.writers === 1) this.writing?.(node, true);
  }

  closed(node: VfsNode, writable = false): Promise<void> | undefined {
    node.opens--;
    const last = writable && --node.writers === 0;
    const saves = last && !this.kept.has(node) && !node.orphaned;
    if (last) this.writing?.(node, false);
    if (node.opens > 0) {
      if (last) this.onClosed?.(node.path);
      return saves ? this.saving?.(node.path) : undefined;
    }
    this.forget(node);
    this.kept.get(node)?.release();
    this.kept.delete(node);
    this.onClosed?.(node.path);
    return saves ? this.saving?.(node.path) : undefined;
  }

  held(): Iterable<string> {
    return this.byPath.keys();
  }

  heldIds(): Array<[string, string | undefined]> {
    const out: Array<[string, string | undefined]> = [];
    for (const [path, node] of this.byPath) if (!this.kept.has(node)) out.push([path, node.fid]);
    return out;
  }

  holdsAt(path: string): boolean {
    return this.byPath.has(path);
  }

  async bindIds(id: (path: string) => Promise<string | undefined> | undefined): Promise<void> {
    for (const [path, node] of [...this.byPath]) {
      if (node.fid !== undefined || this.kept.has(node)) continue;
      node.fid = await id(path)?.catch(() => undefined);
    }
  }

  keepBound(paths: readonly string[], fid: string | undefined, file: KeptFile): boolean {
    for (const at of paths) {
      const node = this.byPath.get(at);
      if (!node || this.kept.has(node) || node.fid !== fid) continue;
      this.byPath.delete(at);
      node.renamedTo(file.hidden);
      this.byPath.set(file.hidden, node);
      this.kept.set(node, file);
      return true;
    }
    return false;
  }

  keptNode(node: VfsNode): boolean {
    return this.kept.has(node);
  }

  async keptInode(node: VfsNode): Promise<DetachedInode> {
    const st = await this.fs.stat?.(
      node.path,
      node.bound === undefined ? undefined : { bound: node.bound }
    );
    if (!st) throw new KernelError('ESTALE');
    return detachedInode(st);
  }

  owns(): boolean {
    return false;
  }

  isKept(): boolean {
    return false;
  }

  keep(path: string, file: KeptFile): void {
    const node = this.byPath.get(path);
    if (!node || this.dropName(path, node)) {
      file.release();
      return;
    }
    this.byPath.delete(path);
    node.renamedTo(file.hidden);
    this.byPath.set(file.hidden, node);
    this.kept.set(node, file);
  }

  moving(path: string): () => void {
    const node = this.byPath.get(path);
    if (!node) return () => undefined;
    const { promise, resolve } = Promise.withResolvers<void>();
    node.moving.add(promise);
    return () => {
      node.moving.delete(promise);
      resolve();
    };
  }

  unkeep(path: string, file: KeptFile): void {
    const node = this.byPath.get(file.hidden);
    if (!node) return;
    this.byPath.delete(file.hidden);
    node.renamedTo(path);
    this.byPath.set(path, node);
    this.kept.delete(node);
  }

  rewritten(path: string): void {
    this.byPath.get(path)?.reread();
  }

  rewrittenUnder(tree: string): void {
    for (const [p, node] of this.byPath) if (within(p, tree)) node.reread();
  }

  doubted(path: string): void {
    for (const [p, node] of this.byPath) if (within(p, path)) node.doubted();
  }

  async flush(path: string): Promise<void> {
    for (const [p, node] of this.byPath) if (within(p, path)) await node.serial(() => node.flush());
  }

  async unlinking(path: string, removingBacking = false): Promise<void> {
    const keep = removingBacking || !this.keepsOnDisk;
    for (const [held, node] of [...this.byPath]) {
      if (!within(held, path)) continue;
      await node.serial(async () => {
        await Promise.all([keep && node.keep(), node.limit(), node.retainMetadata()]);
      });
    }
  }

  revoke(prefix: string, code: 'EIO' | 'ESTALE' = 'EIO'): void {
    for (const [path, node] of [...this.byPath]) {
      if (!within(path, prefix)) continue;
      node.revoke(code);
      this.forget(node);
    }
  }

  unlinked(path: string): void {
    for (const [held, node] of [...this.byPath]) {
      if (!within(held, path) || this.byPath.get(held) !== node) continue;
      if (!this.dropName(held, node)) node.detach();
    }
  }

  renamed(from: string, to: string): void {
    if (from === to) return;
    const moved: Array<[string, VfsNode]> = [];
    for (const [p, node] of [...this.byPath]) {
      if (within(p, from)) moved.push([p, node]);
      else if (within(p, to) && this.byPath.get(p) === node && !this.dropName(p, node)) {
        node.detach();
      }
    }
    for (const [p] of moved) this.byPath.delete(p);
    for (const [p, node] of moved) {
      const next = to + p.slice(from.length);
      if (node.path === p) node.renamedTo(next);
      this.byPath.set(next, node);
    }
  }
}

export async function present(fs: VfsFileFs, path: string, follow = false): Promise<boolean> {
  const look = (follow ? undefined : fs.lstat) ?? fs.stat;
  try {
    await (look ? look.call(fs, path) : fs.readFileBuffer(path));
    return true;
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === 'ENOENT') return false;
    throw err;
  }
}

function errCode(err: unknown): unknown {
  return (err as { code?: unknown } | null)?.code;
}

async function targetDir(fs: VfsFileFs, path: string): Promise<string> {
  return parentOf(await realTarget(fs, path).catch(() => path));
}

export async function refuseReadonly(
  fs: VfsFileFs,
  path: string,
  flags: number,
  opts: { create?: boolean; truncate?: boolean } = {}
): Promise<boolean | undefined> {
  const writes = (flags & O_ACCMODE) !== 0 || opts.truncate === true;
  if ((!writes && !opts.create) || !fs.stat) return undefined;
  const stat = (p: string) =>
    fs.stat?.(p).catch((err: unknown) => {
      const code = (err as { code?: unknown } | null)?.code;
      if (isMissing(err) || typeof code !== 'string') return undefined;
      throw err;
    });
  const own = await stat(path);
  if (own && !writes) return true;
  const st = own ?? (await stat(await targetDir(fs, path)));
  if (st?.readonly) throw new KernelError('EROFS');
  return own !== undefined;
}

const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1);

async function byRealPath(fs: KernelFs, nodes: VfsNodes, at: string) {
  const real = await fs.realpath?.(at, true).catch(() => undefined);
  return real === undefined || real === at ? undefined : nodes.holding(real);
}

async function aliasOf(fs: KernelFs, nodes: VfsNodes, at: string): Promise<VfsNode | undefined> {
  if (nodes.holdsName(baseName(at))) {
    const named = await byRealPath(fs, nodes, at);
    if (named) return named;
  }
  const st = await fs.lstat(at).catch(() => undefined);
  if (!st) return undefined;
  if (st.isSymbolicLink) return byRealPath(fs, nodes, at);
  if (st.ino === undefined || (st.nlink ?? 1) < 2 || !nodes.holdsLinked()) return undefined;
  return nodes.holdingId(`${st.dev ?? 0}:${st.ino}`);
}

async function heldAt(fs: KernelFs, nodes: VfsNodes, at: string): Promise<VfsNode | undefined> {
  const held = nodes.holding(at);
  if (held || !nodes.holdsAny() || nodes.plainAt(at)) return held;
  const shape = nodes.shape;
  const found = await aliasOf(fs, nodes, at);
  if (!found) nodes.notePlain(at, shape);
  return found;
}

async function holdingObject(
  fs: KernelFs,
  nodes: VfsNodes,
  path: string,
  options?: BoundOptions,
  st?: FsStat
): Promise<VfsNode | undefined> {
  const at = fs.resolvePath('/', path);
  const held = await heldAt(fs, nodes, at);
  if (!held) return undefined;
  const wanted = options?.bound ?? held.bound;
  if (wanted === undefined || !fs.bindsFiles) return held;
  if (options?.bound !== undefined && held.bound !== undefined)
    return held.bound === options.bound ? held : undefined;
  const now = options?.bound === undefined && st ? st : await fs.stat(path).catch(() => undefined);
  if (now?.[fileRef] === wanted) {
    held.bound ??= wanted;
    return held;
  }
  if (held.bound !== undefined) nodes.unname(at, held);
  return undefined;
}

function heldIo(fs: KernelFs, nodes: VfsNodes, changed: (path: string) => void): Partial<KernelFs> {
  const ranged = rangedOps(fs);
  const node = (path: string, options?: BoundOptions, st?: FsStat) =>
    holdingObject(fs, nodes, path, options, st);
  const write = async <T>(
    path: string,
    options: BoundOptions | undefined,
    op: (held: VfsNode) => Promise<T>,
    fallback: () => Promise<T>
  ) => {
    const held = await node(path, options);
    if (!held) return fallback();
    if (nodes.nofollow) held.nofollow = true;
    const out = await held.byName(async () => {
      const done = await op(held);
      await held.flush();
      return done;
    });
    changed(fs.resolvePath('/', path));
    if (held.path !== fs.resolvePath('/', path)) changed(held.path);
    return out;
  };
  const sized = async (path: string, st: FsStat, options?: BoundOptions) => {
    const held = st.isFile && !st.isSymbolicLink ? await node(path, options, st) : undefined;
    return held ? { ...st, size: await held.byName(() => held.size()) } : st;
  };
  return {
    append: (path: string, bytes: Uint8Array, options?: PwriteOptions) =>
      write(
        path,
        options,
        (held) => held.append(bytes),
        async () => {
          const end = await fs
            .append?.(path, bytes, { ...options, alone: true })
            .catch((err: unknown) => {
              if (!positional(err)) throw err;
              return undefined;
            });
          if (end !== undefined) return end;
          const via = options && {
            bound: options.bound,
            [reach]: options[reach],
            ...(options.nofollow && { nofollow: true as const }),
          };
          const at = (await fs.stat(path, via)).size;
          if (ranged) await ranged.pwrite(path, at, bytes, true, via);
          else {
            const whole = new Uint8Array(at + bytes.length);
            whole.set(await fs.readFileBuffer(path, via));
            whole.set(bytes, at);
            await fs.writeFile(path, whole, undefined, via);
          }
          return at + bytes.length;
        }
      ),
    stat: async (path, options) => sized(path, await fs.stat(path, options), options),
    lstat: async (path, options) => sized(path, await fs.lstat(path, options)),
    async readFileBuffer(path, options) {
      const held = await node(path, options);
      if (!held) return fs.readFileBuffer(path, options);
      return held.byName(async () => held.pread(await held.size(), 0));
    },
    ...(ranged
      ? {
          pread: async (
            path: string,
            at: number,
            n: number,
            version?: string,
            options?: BoundOptions
          ) => {
            const held = await node(path, options);
            return held
              ? held.byName(() => held.pread(n, at, version))
              : ranged.pread(path, at, n, version, options);
          },
          pwrite: (
            path: string,
            at: number,
            bytes: Uint8Array,
            transfer?: boolean,
            options?: PwriteOptions
          ) =>
            write(
              path,
              options,
              async (held) => void (await held.pwrite(bytes, at)),
              () => ranged.pwrite(path, at, bytes, transfer, options)
            ),
          truncate: (path: string, size: number, options?: BoundOptions) =>
            write(
              path,
              options,
              (held) => held.truncate(size),
              () => ranged.truncate(path, size, options)
            ),
        }
      : {}),
  };
}

export function straightKeys(nodes: VfsNodes): VfsNodes {
  const straight = (key: (path: string) => Promise<string>) => async (path: string) => {
    if ((await key.call(nodes, path)) !== path) throw fsError('ELOOP', path);
    return path;
  };
  return view(nodes, {
    entryKey: straight(nodes.entryKey),
    targetKey: straight(nodes.targetKey),
    nofollow: true,
    createExclusive: (path: string, owner?: NewOwner, into?: CheckedParent) =>
      nodes.createExclusive(path, { uid: 0, gid: 0, ...owner, nofollow: true }, into),
  });
}

export function keepingOpen(
  fs: KernelFs,
  nodes: VfsNodes,
  changed: (path: string) => void = () => {}
): KernelFs {
  const move = async (from: string, to: string, options?: Reaching, check?: RenameCheck) => {
    const a = await nodes.entryKey(fs.resolvePath('/', from));
    const b = await nodes.entryKey(fs.resolvePath('/', to));
    return nodes.onEntry(b, async () => {
      await nodes.unlinking(b, true);
      if (check) await check(fs);
      await fs.rename(from, to, options);
      nodes.renamed(a, b);
      nodes.movedAway?.(a, b);
    });
  };
  return {
    ...fs,
    ...heldIo(fs, nodes, changed),
    async exclusive(path, run, follow = true) {
      const at = fs.resolvePath('/', path);
      const key = follow ? nodes.targetKey(at) : nodes.entryKey(at);
      const locked = await key.catch(() => at);
      return nodes.onEntry(locked, () =>
        run({
          writeFile: (...args) => fs.writeFile(...args),
          direct: locked === at,
        })
      );
    },
    async rm(path, options) {
      const at = await nodes.entryKey(fs.resolvePath('/', path));
      await nodes.unlinking(at, true);
      await fs.rm(path, options);
      nodes.unlinked(at);
    },
    rename: move,
    checkedRename: (from, to, check, options) => move(from, to, options, check),
    writeFile: async (path, content, owner, options) => {
      const at = fs.resolvePath('/', path);
      const held = await holdingObject(fs, nodes, at, options);
      if (!held) return nodes.onEntry(at, () => fs.writeFile(path, content, owner, options));
      const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
      return held.byName(async () => {
        await held.truncate(0);
        await held.pwrite(bytes, 0);
        await held.flush();
        changed(at);
        if (held.path !== at) changed(held.path);
      });
    },
    createExclusive: async (path, owner, into) => {
      const at = fs.resolvePath('/', path);
      return nodes.createExclusive(into ? at : await nodes.entryKey(at), owner, into);
    },
    symlink: (target, path, owner) =>
      nodes.onEntry(fs.resolvePath('/', path), () => fs.symlink(target, path, owner)),
    links: (path) => mayLink(fs, path),
    link: async (from, to, follow, expected) => {
      const source = fs.resolvePath('/', from);
      const at = await (follow ? nodes.targetKey(source) : nodes.entryKey(source));
      await nodes.flush(at);
      await nodes.flushLinked(at);
      const key = await nodes.entryKey(fs.resolvePath('/', to));
      await nodes.onEntry(key, () => fs.link(from, to, follow, expected));
      await nodes.linked(at, key);
    },
    mkdir: (path, options) =>
      nodes.onEntry(fs.resolvePath('/', path), () => fs.mkdir(path, options)),
    ...(fs.copyFile
      ? {
          async copyFile(from, to, options) {
            const source = await nodes.targetKey(fs.resolvePath('/', from));
            await nodes.flush(source);
            await nodes.flushLinked(source);
            const at = fs.resolvePath('/', to);
            const key = await nodes.entryKey(at);
            const looked = !options.exclusive || nodes.holdsName(baseName(at));
            const keyed = options.exclusive && nodes.holding(key) !== undefined;
            if (keyed || (looked && (await heldAt(fs, nodes, at))))
              return copyByBytes(this, from, to, options);
            const copy = () => fs.copyFile?.(from, to, options) as Promise<void>;
            try {
              await nodes.onEntry(key, async () => {
                if (options.exclusive) await nodes.claimed(key, copy);
                else await copy();
              });
            } catch (err) {
              if (looked || !(await heldAt(fs, nodes, at))) throw err;
              await copyByBytes(this, from, to, options);
            }
          },
        }
      : {}),
  };
}

export function detachedDescriptions(
  fs: VfsFileFs,
  path: string,
  inode: DetachedInode,
  contents: Uint8Array,
  shown?: DetachedShown
) {
  const node = new VfsNode(fs, path, contents, true);
  Object.assign(node.owner, detachedInode(inode));
  node.shown = shown;
  return (flags: number, position: number) => {
    const access = flags & O_ACCMODE;
    const data = !(flags & PATH_ONLY);
    return description(
      node,
      undefined,
      { path, flags, position },
      data && access !== O_WRONLY,
      data && access !== 0
    );
  };
}

export function vfsFile(fs: VfsFileFs, opts: VfsFileOptions, nodes?: VfsNodes): OpenFile {
  const access = opts.flags & O_ACCMODE;
  const named = (opts.flags & PATH_ONLY) !== 0;
  const readable = !named && access !== O_WRONLY;
  const writable = !named && (access === O_WRONLY || access === O_RDWR);
  if (!opts.orphan && !writable && (opts.dirty || opts.contents !== undefined))
    throw new KernelError('EBADF');

  if (opts.stale) {
    const node = new VfsNode(fs, opts.path);
    node.revoke('ESTALE');
    return description(node, undefined, opts, readable, writable);
  }
  const node =
    !nodes || opts.orphan
      ? new VfsNode(fs, opts.path, opts.contents, !!opts.orphan, opts.dirty === true)
      : opts.contents !== undefined
        ? nodes.adopt(opts.path, opts.contents, opts.dirty === true, writable, opts.id, opts.bound)
        : nodes.open(
            opts.path,
            opts.pin,
            writable,
            opts.id,
            opts.ino,
            opts.dev,
            opts.heldSize,
            opts.bound,
            opts.may
          );

  if (opts.nofollow) node.nofollow = true;
  if (!nodes && !opts.orphan && opts.bound !== undefined) node.bound = opts.bound;
  if (typeof opts.orphan === 'object') Object.assign(node.owner, detachedInode(opts.orphan));
  return description(node, opts.orphan ? undefined : nodes, opts, readable, writable);
}

async function inodeOf(
  node: VfsNode,
  nodes: VfsNodes | undefined,
  named = false
): Promise<DetachedInode | undefined> {
  for (;;) {
    if (node.orphaned) return node.owner;
    if (!nodes || !(named || nodes.keptNode(node))) return undefined;
    const { path } = node;
    const moved = () => node.orphaned || node.path !== path;
    try {
      const inode = await nodes.keptInode(node);
      if (!moved()) return inode;
    } catch (err) {
      if (!moved()) throw err;
    }
  }
}

function description(
  node: VfsNode,
  nodes: VfsNodes | undefined,
  opts: VfsFileOptions,
  readable: boolean,
  writable: boolean
): OpenFile {
  let openError: { err: unknown } | undefined;
  const atOpen = (op: () => Promise<void>): void => {
    void node.serial(op).catch((err: unknown) => {
      openError ??= { err };
    });
  };
  if (opts.truncate) node.made = true;
  if (opts.truncate) atOpen(() => node.truncate(0, opts.created));
  const takeOpenError = (): void => {
    if (!openError) return;
    const { err } = openError;
    openError = undefined;
    throw err;
  };
  let offset = opts.position;
  const run = node.joined(opts.begun);
  const read = async (max: number, at: number) => {
    const out = await node.pread(max, at);
    if (max > 0) run.read(at, node.replaced, node.path);
    return out;
  };
  const bare = <T>(op: () => Promise<T>) =>
    node.serial(() => {
      takeOpenError();
      return op();
    });
  const held = <T>(op: () => Promise<T>) => {
    const run = () => node.claimed(op);
    const gate = node.gated?.(node.path);
    return gate === undefined ? run() : gate.then(run);
  };
  const serial = <T>(op: () => Promise<T>) => held(() => bare(op));
  const changing = <T>(op: () => Promise<T>) =>
    serial(op).catch((err: unknown) => {
      nodes?.refused?.(node.path);
      throw err;
    });

  const appends = () => writable && ((open.statusFlags ?? 0) & O_APPEND) !== 0;
  const open: OpenFile = new OpenFile({
    ...(opts.flags & PATH_ONLY ? { pathOnly: true } : {}),
    metadataRef() {
      if (nodes) node.opens++;
      return description(
        node,
        nodes,
        { path: node.path, flags: PATH_ONLY, position: 0 },
        false,
        false
      );
    },
    async reopen(flags, _, authorize, named) {
      const permitted = await held(async () => {
        const owner = await inodeOf(node, nodes, named);
        if (!owner) return false;
        const error = reopenError(owner, flags);
        if (error) throw new KernelError(error);
        authorize(owner, node.path);
        if (flags & O_TRUNC) await bare(() => node.truncate(0));
        return true;
      });
      if (!permitted) return undefined;
      const access = flags & O_ACCMODE;
      if (nodes && named) nodes.reopened(node, access !== 0);
      else if (nodes) {
        node.opens++;
        if (access !== 0) node.writers++;
      }
      return description(
        node,
        nodes,
        { path: node.path, flags: flags & (O_ACCMODE | STATUS_FLAGS), position: 0 },
        access !== O_WRONLY,
        access !== 0
      );
    },
    read: readable
      ? (max) =>
          serial(async () => {
            const out = await read(max, offset);
            offset += out.length;
            return out;
          })
      : undefined,
    write: writable
      ? (bytes) =>
          changing(async () => {
            if (appends()) offset = await node.append(bytes);
            else offset += await node.pwrite(bytes, offset);
            return bytes.length;
          })
      : undefined,
    seek: (to, whence) =>
      (whence === SEEK_END && appends() ? changing : serial)(async () => {
        let base = 0;
        if (whence === SEEK_CUR) base = offset;
        else if (whence === SEEK_END) base = await node.size();
        else if (whence !== SEEK_SET) throw new KernelError('EINVAL');
        if (base + to < 0) throw new KernelError('EINVAL');
        offset = base + to;
        return offset;
      }),
    pread: (max, at) =>
      serial(() => {
        if (!readable) throw new KernelError('EBADF');
        return read(max, at);
      }),
    pwrite: (bytes, at) =>
      changing(() => {
        if (!writable) throw new KernelError('EBADF');
        return node.pwrite(bytes, at);
      }),
    resize: (size, grow) =>
      changing(() => {
        if (!writable) throw new KernelError('EBADF');
        return node.truncate(size, false, grow);
      }),
    stat: (claimed) =>
      (claimed ? bare : serial)(async () => ({
        path: node.path,
        size: await node.statSize(),
        ...(node.orphaned
          ? { orphan: true as const, times: node.clock, ...(node.shown && { shown: node.shown }) }
          : {}),
        ...(nodes?.keptNode(node) && { kept: true as const }),
      })),
    clock: node.clock,
    clockOwner: node.owner,
    known: () => node.known(),
    flush: () => serial(() => node.flush()),
    sync: async () => {
      await serial(() => node.flush());
      if (!node.orphaned) await nodes?.syncing?.(node.path);
    },
    reread: () => serial(async () => node.reread()),

    close: async () => {
      let saving: Promise<void> | undefined;
      const flushed = node.claimed(() =>
        node.serial(async () => {
          try {
            takeOpenError();
            await node.flush();
          } finally {
            saving = nodes?.closed(node, writable);
          }
        })
      );
      await flushed.catch(async (err: unknown) => {
        await saving?.catch(() => undefined);
        throw err;
      });
      await saving;
    },
  });
  open.statusFlags = opts.flags;
  return open;
}
