import { type ChangeView, SHARED_TTL_MS } from '../../fs/changes.ts';
import { overName } from '../../fs/limits.ts';

export { SHARED_TTL_MS };

import { RangedFile, type RangedWatch, watchedChange } from '../../fs/ranged.ts';
import { Slack } from '../../fs/room.ts';
import type { DeviceAccess, KernelFdKind } from '../../kernel/fd-table.ts';
import { WASM_MAX_THREADS } from '../../kernel/protocol.ts';
import {
  type ChownArgs,
  type SyncFsBridgeStat,
  type SyncFsCreated,
  type SyncFsFileIo,
  type SyncFsPosixBridge,
  syncError,
} from '../../realm/sync-fs-wire.ts';

const FOLLOW_MS = 2000;

export class WasiError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

export class FileBuffer {
  private data: Uint8Array | undefined;
  private length = 0;
  private dirty = false;

  private whole = false;
  private from = Infinity;
  private to = 0;

  private orphaned = false;

  opens = 0;

  private readonly fs: SyncFsFileIo;
  private where: string;
  private readonly ranged: RangedFile | undefined;
  private readonly watch: RangedWatch | undefined;
  private seen = 0;

  maxFile: number | undefined;
  readonly slack = new Slack();
  room: () => number = () => 0;
  handle: number | undefined;
  moved: ((missing: boolean) => boolean) | undefined;
  bound: SyncFsBridgeStat | undefined;
  real: string | undefined;

  constructor(
    fs: SyncFsFileIo,
    path: string,

    empty: boolean,
    maxFile?: number,
    size?: number,
    version?: string,
    watch?: RangedWatch
  ) {
    this.fs = fs;
    this.where = path;
    this.maxFile = maxFile;
    const { pread, pwrite, truncate } = fs;
    this.watch = watch;
    this.seen = watch?.seen ?? watch?.view.now() ?? 0;
    if (size !== undefined && pread && pwrite && truncate) {
      const io = {
        pread: (_: string, ...rest: [number, number, string?]) =>
          this.retried(() => pread.call(fs, this.where, ...rest)),
        pwrite: (_: string, ...rest: [number, Uint8Array, boolean?]) =>
          this.retried(() => pwrite.call(fs, this.where, ...rest)),
        truncate: (_: string, size: number, grow?: boolean) =>
          this.retried(() => truncate.call(fs, this.where, size, grow)),
      };
      this.ranged = new RangedFile(io, path, size, version, watch);
    } else if (empty) {
      this.data = new Uint8Array(0);
      this.dirty = true;
      this.whole = true;
    }
  }

  get path(): string {
    return this.where;
  }

  emptied(truncate: boolean, created: boolean): this {
    if (truncate && this.ranged && (!created || this.ranged.size() > 0)) this.truncate(0);
    return this;
  }

  private retried<T>(op: () => T): T {
    const end = performance.now() + FOLLOW_MS;
    for (;;) {
      try {
        return op();
      } catch (err) {
        const code = (err as { code?: unknown }).code;
        const followable = code === 'ENOENT' || code === 'EIO';
        if (!followable || performance.now() > end || !this.moved?.(true)) throw err;
      }
    }
  }

  set path(path: string) {
    this.where = path;
    if (this.ranged) this.ranged.path = path;
  }

  get isRanged(): boolean {
    return this.ranged !== undefined;
  }

  get pin(): string | undefined {
    return this.ranged?.pinnedVersion;
  }

  keep(): void {
    if (this.ranged) this.ranged.pin();
    else this.load();
  }

  prefetch(): void {
    if (this.ranged) this.ranged.prefetch();
    else this.load();
  }

  load(): Uint8Array {
    const view = this.watch?.view;
    if (!this.orphaned && this.data && view && this.watch && !this.dirty) {
      const { now, changed } = watchedChange(this.watch, this.seen, this.path);
      this.seen = now;
      if (changed) this.data = undefined;
    }
    if (!this.data) {
      this.seen = view?.now() ?? 0;
      this.data = this.retried(() => this.fs.readFile(this.path));
      this.length = this.data.length;
    }
    return this.data;
  }

  private spoiled = false;

  spoil(): void {
    this.spoiled = true;
    this.dirty = false;
  }

  private live(): void {
    if (this.spoiled) throw new WasiError('ESTALE');
  }

  private peered = false;

  private held(): boolean {
    const view = this.watch?.view;
    if (!view) return false;
    return view.peerHeld(this.where) || (this.real !== undefined && view.peerHeld(this.real));
  }

  private crowded(): boolean {
    if (this.orphaned) return false;
    if (this.held()) this.peered = true;
    return this.peered;
  }

  private exact(): number | undefined {
    this.flush();
    const watch = this.watch as RangedWatch;
    const size = this.retried(() => watch.stat(this.where)).size;
    this.peered = this.held();
    if (this.ranged) {
      if (size !== this.ranged.size()) this.ranged.reread();
      return undefined;
    }
    if (this.data && size !== this.length) this.data = undefined;
    return this.data ? undefined : size;
  }

  private wrote(at: number, bytes: Uint8Array): void {
    if (this.ranged) {
      this.ranged.wrote(at, bytes.length);
      return;
    }
    if (this.watch) {
      const { now, changed } = this.watch.view.changedSince(this.seen, this.where);
      this.seen = now;
      if (changed) this.data = undefined;
    }
    if (!this.data) return;
    const end = at + bytes.length;
    this.ensure(end);
    const buf = this.data as Uint8Array;
    if (at > this.length) buf.fill(0, this.length, at);
    buf.set(bytes, at);
    this.length = Math.max(this.length, end);
  }

  size(): number {
    this.live();
    if (this.crowded()) {
      const known = this.exact();
      if (known !== undefined) return known;
    }
    if (this.ranged) return this.ranged.size();
    this.load();
    return this.length;
  }

  pread(max: number, at: number): Uint8Array {
    this.live();
    if (this.ranged) return this.ranged.read(at, max);
    const bytes = this.load();
    const n = Math.max(0, Math.min(max, this.length - at));
    return bytes.subarray(at, at + n);
  }

  fits(end: number): void {
    if (this.maxFile !== undefined && end > this.maxFile) throw new WasiError('EFBIG');
  }

  pwrite(bytes: Uint8Array, at: number, readable = true): number {
    this.live();
    if (bytes.length === 0) return 0;
    const end = at + bytes.length;
    this.fits(end);
    const { pwrite } = this.fs;
    if (pwrite && this.through(end)) {
      if (this.dirty) this.flush();
      const copy = bytes.slice();
      this.retried(() => pwrite.call(this.fs, this.where, at, copy, true));
      this.wrote(at, bytes);
      return bytes.length;
    }
    this.dirty = true;
    if (this.ranged) {
      this.ranged.write(at, bytes, this.orphaned || readable);
      return bytes.length;
    }
    this.load();
    this.ensure(end);
    const buf = this.data as Uint8Array;
    this.from = Math.min(this.from, at, this.length);
    this.to = Math.max(this.to, end);
    if (at > this.length) buf.fill(0, this.length, at);
    buf.set(bytes, at);
    this.length = Math.max(this.length, end);
    return bytes.length;
  }

  private through(end: number): boolean {
    const crowded = this.crowded();
    if (!crowded && (this.orphaned || !this.slack.limited)) return false;
    const growth = end - this.size();
    if (growth <= 0 || crowded) return growth > 0;
    if (this.slack.due(growth)) {
      this.flush();
      this.slack.renew(this.room());
    }
    return !this.slack.holds(growth);
  }

  append(bytes: Uint8Array): number | undefined {
    this.live();
    const { append } = this.fs;
    if (!append || this.orphaned) return undefined;
    this.moved?.(false);
    this.flush();
    const end = this.retried(() => append.call(this.fs, this.path, bytes));
    if (!this.ranged) {
      this.data = undefined;
      this.length = 0;
    }
    return end;
  }

  truncate(size: number, grow = false): void {
    this.live();
    this.fits(size);
    if (this.ranged) {
      this.dirty = true;
      this.ranged.truncate(size, grow);
      return;
    }
    this.load();
    if (grow && size <= this.length) return;
    const { truncate } = this.fs;
    if (this.slack.limited && !this.orphaned && truncate && size > this.length) {
      this.flush();
      this.retried(() => truncate.call(this.fs, this.where, size));
    }
    this.dirty = true;
    this.ensure(size);
    this.whole = true;
    if (size > this.length) (this.data as Uint8Array).fill(0, this.length, size);
    this.length = size;
  }

  private ensure(need: number): void {
    const cur = this.data as Uint8Array;
    if (cur.length >= need) return;
    const grown = new Uint8Array(Math.max(need, cur.length * 2, 4096));
    grown.set(cur.subarray(0, this.length));
    this.data = grown;
  }

  orphan(): void {
    this.orphaned = true;
    this.ranged?.pin();
  }

  reread(): void {
    if (this.dirty || this.orphaned) return;
    if (this.ranged) this.ranged.reread();
    else this.data = undefined;
  }

  isOrphan(): boolean {
    return this.orphaned;
  }

  contents(): Uint8Array {
    this.live();
    if (this.ranged) return this.ranged.read(0, this.ranged.size());
    return this.load().slice(0, this.length);
  }

  flush(): void {
    if (this.orphaned || !this.dirty) return;
    this.moved?.(false);
    if (this.ranged) this.ranged.flush();
    else if (!this.data) return;
    else if (this.whole || !this.fs.pwrite) {
      const whole = this.data.slice(0, this.length);
      this.retried(() => this.fs.writeFile(this.path, whole, true));
    } else {
      const { pwrite } = this.fs;
      const run = this.data.slice(this.from, this.to);
      this.retried(() => pwrite.call(this.fs, this.path, this.from, run, true));
    }
    this.dirty = false;
    this.whole = false;
    this.from = Infinity;
    this.to = 0;
  }
}

export class LocalFile {
  readHold?: number;
  nonblock = false;
  offset = 0;
  refs = 1;
  ino: number | undefined;

  readonly buffer: FileBuffer;
  readonly readable: boolean;
  readonly writable: boolean;
  append: boolean;
  constructor(buffer: FileBuffer, readable: boolean, writable: boolean, append: boolean) {
    this.buffer = buffer;
    this.readable = readable;
    this.writable = writable;
    this.append = append;
  }

  get path(): string {
    return this.buffer.path;
  }

  size(): number {
    return this.buffer.size();
  }

  pread(max: number, at: number): Uint8Array {
    return this.buffer.pread(max, at);
  }

  read(max: number): Uint8Array {
    const out = this.buffer.pread(max, this.offset);
    this.offset += out.length;
    return out;
  }

  pwrite(bytes: Uint8Array, at: number): number {
    return this.buffer.pwrite(bytes, at, this.readable);
  }

  write(bytes: Uint8Array): number {
    if (this.append && bytes.length > 0) {
      this.buffer.fits(this.buffer.size() + bytes.length);
      const end = this.buffer.append(bytes);
      if (end !== undefined) {
        this.offset = end;
        return bytes.length;
      }
    }
    if (this.append) this.offset = this.buffer.size();
    const n = this.buffer.pwrite(bytes, this.offset, this.readable);
    this.offset += n;
    return n;
  }

  truncate(size: number, grow = false): void {
    this.buffer.truncate(size, grow);
  }

  flush(): void {
    this.buffer.flush();
  }
}

export interface DirListing {
  names: string[];
  stats: Map<string, SyncFsBridgeStat | null>;
}

export type WasiEntry =
  | {
      type: 'kernel';

      kind?: KernelFdKind;
      dgram?: boolean;
      nonblock: boolean;
      append: boolean;
      path?: string;
      ino?: number;
      pathOnly?: true;
    }
  | { type: 'file'; file: LocalFile }
  | {
      type: 'dir';
      path: string;
      held?: true;
      heldId?: string;
      heldKey?: string | undefined;
      detached?: SyncFsBridgeStat;
      pathOnly?: true;

      preopen?: string;
      rootId?: string;
      rootKey?: string;
      twin?: number;
      listing?: DirListing;
    }
  | {
      type: 'device';
      device: 'null' | 'zero' | 'full' | 'random' | 'urandom';

      access?: DeviceAccess;
    };

export function normalize(path: string): string {
  const out: string[] = [];
  for (const seg of path.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return `/${out.join('/')}`;
}

export function slashed(path: string): boolean {
  return /\/\.?$/.test(path);
}

export function finalOf(raw: string): string {
  return (
    raw
      .split('/')
      .filter((part) => part !== '')
      .at(-1) ?? ''
  );
}

export function dotted(raw: string): boolean {
  const last = finalOf(raw);
  return last === '.' || last === '..';
}

export function dirOf(raw: string): string {
  const parts = raw.split('/');
  while (parts.length > 1 && parts.at(-1) === '') parts.pop();
  const last = parts.at(-1);
  const dir = (last === '.' || last === '..' ? parts : parts.slice(0, -1)).join('/');
  return `${dir || (raw.startsWith('/') ? '' : '.')}/`;
}

export type SearchKind = 'access' | 'eaccess';

const MAX_LINKS = 40;
export const X_OK = 1;

function magicTail(
  done: string[],
  todo: string[],
  magic?: (remaining: string) => boolean
): string | undefined {
  if (!magic || todo.includes('..')) return undefined;
  const remaining = `/${[...done, ...todo].join('/')}`;
  return magic(remaining) ? remaining : undefined;
}

function leaveDirectory(
  fs: Pick<SyncFsPosixBridge, 'access' | 'owners'>,
  done: string[],
  kind: SearchKind,
  baseDepth: number,
  remaining: number
): void {
  if (fs.owners && done.length > 0) fs.access?.(`/${done.join('/')}`, X_OK, kind);
  done.pop();
  if (fs.owners && done.length < baseDepth && remaining)
    fs.access?.('/' + done.join('/'), X_OK, kind);
}

type LastLookup = 'follow' | 'entry' | 'create';

function walkStat(fs: Pick<SyncFsPosixBridge, 'lstat'>, at: string, last: LastLookup) {
  if (last === 'entry') return undefined;
  try {
    return fs.lstat(at);
  } catch (err) {
    if (last === 'create' && (err as { code?: string }).code === 'ENOENT') return undefined;
    throw err;
  }
}

type WalkFs = Pick<SyncFsPosixBridge, 'lstat' | 'readlink' | 'access' | 'links' | 'owners'>;

export function physical(
  fs: WalkFs,
  path: string,
  every = false,
  kind: SearchKind = 'eaccess',
  magic?: (remaining: string) => boolean,
  last: LastLookup = 'follow',
  budget = { hops: 0 }
): string {
  return physicalFrom(fs, [], path, every, kind, magic, last, budget);
}

function checkedPart(
  fs: Pick<SyncFsPosixBridge, 'access' | 'owners'>,
  done: string[],
  part: string,
  kind: SearchKind
): string {
  if (overName(part)) {
    if (fs.owners) fs.access?.('/' + done.join('/'), X_OK, kind);
    throw new WasiError('ENAMETOOLONG');
  }
  return part;
}

export function physicalFrom(
  fs: WalkFs,
  done: string[],
  path: string,
  every = false,
  kind: SearchKind = 'eaccess',
  magic?: (remaining: string) => boolean,
  last: LastLookup = 'follow',
  budget = { hops: 0 }
): string {
  const depth = done.length;
  let todo = path.split('/').filter((part) => part !== '' && part !== '.');
  while (todo.length > 0) {
    const remaining = magicTail(done, todo, magic);
    if (remaining !== undefined) return remaining;
    const part = checkedPart(fs, done, todo.shift() as string, kind);
    if (part === '..') {
      leaveDirectory(fs, done, kind, depth, todo.length);
      continue;
    }
    if (!every && !todo.includes('..')) {
      done.push(part);
      continue;
    }
    const at = `/${[...done, part].join('/')}`;
    const st = walkStat(fs, at, todo.length === 0 ? last : 'follow');
    if (st?.isSymbolicLink) {
      if (++budget.hops > MAX_LINKS) throw new WasiError('ELOOP');
      if (fs.links) fs.access?.(at, 0, 'follow', true);
      const target = fs.readlink(at, true);
      if (target.startsWith('/')) done = [];
      todo = [...target.split('/').filter((p) => p !== '' && p !== '.'), ...todo];
    } else if (todo.length > 0 && !st?.isDirectory) {
      throw new WasiError('ENOTDIR');
    } else {
      done.push(part);
    }
  }
  return `/${done.join('/')}`;
}

export function realFile(fs: WalkFs & Pick<SyncFsPosixBridge, 'stat'>, path: string): string {
  const real = physical(fs, path, true);
  if (slashed(path) && !fs.stat(real).isDirectory) throw new WasiError('ENOTDIR');
  return real;
}

export function realOf(fs: Pick<SyncFsPosixBridge, 'lstat' | 'readlink'>, path: string): string {
  let done: string[] = [];
  let todo = path.split('/').filter((part) => part !== '' && part !== '.');
  let hops = 0;
  while (todo.length > 0) {
    const part = todo.shift() as string;
    if (part === '..') {
      done.pop();
      continue;
    }
    const at = `/${[...done, part].join('/')}`;
    if (!fs.lstat(at).isSymbolicLink) {
      done.push(part);
      continue;
    }
    if (++hops > MAX_LINKS) throw new WasiError('ELOOP');
    const target = fs.readlink(at, true);
    if (target.startsWith('/')) done = [];
    todo = [...target.split('/').filter((p) => p !== '' && p !== '.'), ...todo];
  }
  return `/${done.join('/')}`;
}

export function resolveUnder(dir: string, path: string): string {
  return normalize(path.startsWith('/') ? path : `${dir}/${path}`);
}

export function pathInode(path: string): bigint {
  let h = 0xcbf29ce484222325n;
  for (let i = 0; i < path.length; i++) {
    h ^= BigInt(path.charCodeAt(i));
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h;
}

export const MISS_TTL_MS = 20;
const CACHE_CAP = 8192;

interface Miss {
  error: Error;
  until: number;
  gen?: number;
}

export const FS_GEN = 4;
export const CRED_GEN = 5;
export const UMASK = 6;
const RING = 8;
const RING_SIZE = 64;
const SLOT = 3;
export const FD_RING = RING + RING_SIZE * SLOT;
export const FD_RING_SIZE = 64;
export const DISPOSITIONS = FD_RING + FD_RING_SIZE * 2;
export const DISPOSITION_WORDS = 8;
export const LIVE_TIDS = DISPOSITIONS + DISPOSITION_WORDS;
export const SHARED_IDS_BYTES = (LIVE_TIDS + WASM_MAX_THREADS) * 4;

type Cached = SyncFsBridgeStat | Miss;

function inoKey(st: Cached): number {
  return 'ino' in st && typeof st.ino === 'number' ? (st.ino % 4294967296) | 0 : 0;
}

function pathHash(path: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < path.length; i++) h = Math.imul(h ^ path.charCodeAt(i), 0x01000193);
  return h === 0 ? 1 : h;
}

class StatCache {
  readonly stats = new Map<string, Cached>();
  readonly lstats = new Map<string, Cached>();
  private readonly byHash = new Map<number, Set<string>>();
  private readonly byIno = new Map<number, Set<string>>();
  private readonly missed = new Map<Map<string, Cached>, Set<string>>();
  private readonly shared: Int32Array | undefined;
  private seen: number;
  constructor(shared: Int32Array | undefined) {
    this.shared = shared;
    this.seen = shared ? Atomics.load(shared, FS_GEN) : 0;
  }

  put(map: Map<string, Cached>, path: string, entry: Cached): void {
    if (this.stats.size + this.lstats.size + this.byHash.size + this.byIno.size >= CACHE_CAP)
      this.clear();
    map.set(path, entry);
    if ('until' in entry) {
      const paths = this.missed.get(map) ?? new Set<string>();
      paths.add(path);
      this.missed.set(map, paths);
    }
    if (!this.shared) return;
    index(this.byHash, pathHash(path), path);
    const ino = inoKey(entry);
    if (ino !== 0) index(this.byIno, ino, path);
  }

  fresh(): void {
    if (!this.shared) return;
    const now = Atomics.load(this.shared, FS_GEN);
    if (now === this.seen) return;
    this.replay(now);
    this.seen = now;
  }

  changed(path: string | undefined, ino = 0): void {
    const key = (ino % 4294967296) | 0;
    if (this.shared) {
      const g = this.publish(this.shared, path === undefined ? 0 : pathHash(path), key);
      this.replay(g - 1);
      this.seen = g;
      if (path === undefined) this.clear();
      else this.drop(pathHash(path), key);
    }
    if (path === undefined) return;
    this.stats.delete(path);
    this.lstats.delete(path);
  }

  mutated(paths: readonly string[], ino = 0): void {
    const key = (ino % 4294967296) | 0;
    if (paths.length === 0 || !this.shared) this.clear();
    if (!this.shared) return;
    for (const [i, hash] of (paths.length > 0 ? paths.map(pathHash) : [0]).entries()) {
      const g = this.publish(this.shared, hash, i === 0 ? key : 0);
      if (paths.length > 0) this.replay(g - 1);
      this.seen = g;
    }
    if (paths.length === 0) return;
    for (const [i, path] of paths.entries()) {
      this.stats.delete(path);
      this.lstats.delete(path);
      this.drop(pathHash(path), i === 0 ? key : 0);
    }
    this.forgetMisses();
  }

  inoOf(path: string, look: () => SyncFsBridgeStat): number {
    if (!this.shared) return 0;
    this.fresh();
    const hit = this.stats.get(path);
    if (hit && 'ino' in hit && typeof hit.ino === 'number') return hit.ino;
    try {
      return look().ino ?? 0;
    } catch {
      return 0;
    }
  }

  private publish(shared: Int32Array, hash: number, ino: number): number {
    const g = Atomics.add(shared, FS_GEN, 1) + 1;
    const at = RING + (g % RING_SIZE) * SLOT;
    Atomics.store(shared, at, 0);
    Atomics.store(shared, at + 1, hash);
    Atomics.store(shared, at + 2, ino);
    Atomics.store(shared, at, g);
    return g;
  }

  private replay(upTo: number): void {
    const shared = this.shared as Int32Array;
    const missed: Array<[number, number]> = [];
    for (let g = this.seen + 1; g <= upTo && upTo - this.seen <= RING_SIZE; g++) {
      const at = RING + (g % RING_SIZE) * SLOT;
      const tag = Atomics.load(shared, at);
      const hash = Atomics.load(shared, at + 1);
      const ino = Atomics.load(shared, at + 2);
      if (tag !== g || hash === 0 || Atomics.load(shared, at) !== g) break;
      missed.push([hash, ino]);
    }
    if (missed.length < upTo - this.seen) this.clear();
    else for (const [hash, ino] of missed) this.drop(hash, ino);
  }

  private drop(hash: number, ino: number): void {
    const paths = [
      ...(this.byHash.get(hash) ?? []),
      ...(ino === 0 ? [] : (this.byIno.get(ino) ?? [])),
    ];
    for (const path of paths) {
      this.stats.delete(path);
      this.lstats.delete(path);
    }
    this.byHash.delete(hash);
    if (ino !== 0) this.byIno.delete(ino);
  }

  private forgetMisses(): void {
    for (const [map, paths] of this.missed) {
      for (const path of paths) if ('until' in (map.get(path) ?? {})) map.delete(path);
    }
    this.missed.clear();
  }

  private clear(): void {
    this.missed.clear();
    this.stats.clear();
    this.lstats.clear();
    this.byHash.clear();
    this.byIno.clear();
  }
}

function index(map: Map<number, Set<string>>, key: number, path: string): void {
  const paths = map.get(key) ?? new Set<string>();
  paths.add(path);
  map.set(key, paths);
}

const SEEN_CAP = 4096;

class SeenAt {
  private readonly view: ChangeView | undefined;
  private readonly lstats: Map<string, Cached>;
  private readonly links = new Map<string, number>();
  private readonly stats = new Map<string, number>();
  constructor(view: ChangeView | undefined, lstats: Map<string, Cached>) {
    this.view = view;
    this.lstats = lstats;
  }

  private of(map: Map<string, Cached>): Map<string, number> {
    return map === this.lstats ? this.links : this.stats;
  }

  lstat(path: string): number | undefined {
    return this.links.get(path);
  }

  saw(map: Map<string, Cached>, path: string, gen: number): void {
    const seen = this.of(map);
    if (seen.size >= SEEN_CAP) seen.clear();
    seen.set(path, gen);
  }

  changed(map: Map<string, Cached>, path: string): boolean {
    if (this.view === undefined) return false;
    const seen = this.of(map);
    const gen = seen.get(path);
    if (gen === undefined) return true;
    const since = this.view.changedSince(gen, path);
    if (!since.changed) seen.set(path, since.now);
    return since.changed;
  }
}

function goneAbove(
  maps: Array<Map<string, Cached>>,
  live: (miss: Miss, path: string) => boolean,
  path: string
): Miss | undefined {
  for (let at = path.lastIndexOf('/'); at > 0; at = path.lastIndexOf('/', at - 1)) {
    const up = path.slice(0, at);
    for (const map of maps) {
      const hit = map.get(up);
      const code = hit && 'until' in hit ? (hit.error as { code?: string }).code : undefined;
      if (hit && 'until' in hit && code === 'ENOENT' && live(hit, up)) return hit;
    }
  }
  return undefined;
}

const remember =
  (cache: StatCache, seen: SeenAt, blind: boolean, fill: (entry: object) => void) =>
  (path: string, made: SyncFsCreated | undefined | void): SyncFsCreated | undefined | void => {
    if (!made || blind) return made;
    const { seen: at, ...st } = made;
    fill(st);
    cache.put(cache.stats, path, st);
    if (at !== undefined) seen.saw(cache.stats, path, at);
    return made;
  };

function making(
  bridge: SyncFsPosixBridge,
  relabeling: <T>(path: string, op: () => T) => T,
  mutating: <T>(op: () => T, ...paths: string[]) => T,
  entry: (p: string) => string[]
): Pick<SyncFsPosixBridge, 'mkdir' | 'settle'> {
  const { settle } = bridge;
  return {
    mkdir: (p, ...how) => mutating(() => bridge.mkdir(p, ...how), ...entry(p)),
    ...(settle && {
      settle: (p, ...how) => relabeling(p, () => settle.call(bridge, p, ...how)),
    }),
  };
}

function copying(
  bridge: SyncFsPosixBridge,
  mutating: <T>(op: () => T, ...paths: string[]) => T,
  entry: (p: string) => string[]
): Pick<SyncFsPosixBridge, 'copy'> {
  const { copy } = bridge;
  if (!copy) return {};
  return {
    copy: (from, to, ...how) => mutating(() => copy.call(bridge, from, to, ...how), ...entry(to)),
  };
}

class Fills {
  private readonly at = new WeakMap<object, number>();
  private readonly view: ChangeView | undefined;
  private readonly now: () => number;
  constructor(view: ChangeView | undefined, now: () => number) {
    this.view = view;
    this.now = now;
  }

  set(entry: object, at = this.now()): void {
    this.at.set(entry, at);
  }

  young(entry: object): boolean {
    if (!this.view?.foreign()) return true;
    return this.now() - (this.at.get(entry) ?? Number.NEGATIVE_INFINITY) < SHARED_TTL_MS;
  }
}

function listed(
  { cache, seen, filled }: { cache: StatCache; seen: SeenAt; filled: Fills },
  p: string,
  list: ReturnType<SyncFsPosixBridge['readdirStat']>,
  gen: number | undefined,
  asked: number
): void {
  const base = p === '/' ? '' : p;
  for (const [name, st] of list) {
    if (!st) continue;
    filled.set(st, asked);
    const at = `${base}/${name}`;
    cache.put(cache.lstats, at, st);
    if (gen !== undefined) seen.saw(cache.lstats, at, gen);
    if (st.isSymbolicLink) continue;
    cache.put(cache.stats, at, st);
    if (gen !== undefined) seen.saw(cache.stats, at, gen);
  }
}

function fetched(
  {
    view,
    now,
    seen,
    filled,
    cache,
  }: {
    view: ChangeView | undefined;
    now: () => number;
    seen: SeenAt;
    filled: Fills;
    cache: StatCache;
  },
  map: Map<string, Cached>,
  path: string,
  get: () => SyncFsBridgeStat
): Cached {
  const gen = view?.now();
  const asked = now();
  let hit: Cached;
  try {
    hit = get();
    if (gen !== undefined) seen.saw(map, path, gen);
  } catch (e) {
    hit = { error: e as Error, until: asked + MISS_TTL_MS, ...(gen !== undefined ? { gen } : {}) };
  }
  filled.set(hit, asked);
  cache.put(map, path, hit);
  return hit;
}

function cachedRoutes(
  bridge: SyncFsPosixBridge,
  now: () => number,
  shared?: Int32Array
): Pick<SyncFsPosixBridge, 'fromDirectory' | 'unscoped' | 'room'> {
  const { fromDirectory, unscoped } = bridge;
  return {
    ...(bridge.room && { room: bridge.room.bind(bridge) }),
    ...(fromDirectory && {
      fromDirectory: (from, to) => cachingBridge(fromDirectory.call(bridge, from, to), now, shared),
    }),
    ...(unscoped && { unscoped: () => cachingBridge(unscoped.call(bridge), now, shared) }),
  };
}

function openStats(
  bridge: SyncFsPosixBridge,
  invalidate: () => void
): Pick<SyncFsPosixBridge, 'openStat' | 'sync'> {
  const open = bridge.openStat;
  const synced = bridge.sync && { sync: bridge.sync.bind(bridge) };
  if (!open) return { ...synced };
  return {
    ...synced,
    openStat: (path, follow, want) => {
      invalidate();
      return open.call(bridge, path, follow, want);
    },
  };
}

export function cachingBridge(
  bridge: SyncFsPosixBridge,
  now: () => number = () => performance.now(),
  shared?: Int32Array
): SyncFsPosixBridge & {
  invalidate(): void;
  touched(path?: string, ino?: number): void;
  threaded(): void;
} {
  const blind = shared !== undefined && shared.length * 4 < SHARED_IDS_BYTES;
  const cache = new StatCache(blind ? undefined : shared);
  const { stats, lstats } = cache;
  const view = bridge.changes;
  const filled = new Fills(view, now);
  const young = (entry: object) => filled.young(entry);
  const live = (miss: Miss, path: string) =>
    miss.until > now() &&
    young(miss) &&
    (view === undefined || miss.gen === undefined || !view.changedSince(miss.gen, path).changed);
  const seen = new SeenAt(view, lstats);
  const kept = remember(cache, seen, blind, (entry) => filled.set(entry));
  const gone = (path: string) => goneAbove([lstats, stats], live, path);
  const usable = (map: typeof stats, path: string): Cached | undefined => {
    const hit = map.get(path);
    if (hit === undefined) return undefined;
    if ('until' in hit) return live(hit, path) ? hit : undefined;
    return young(hit) && !seen.changed(map, path) ? hit : undefined;
  };
  const cached = (map: typeof stats, path: string, get: () => SyncFsBridgeStat) => {
    if (blind) return get();
    cache.fresh();
    let hit = usable(map, path);
    if (hit === undefined) {
      const missing = gone(path);
      if (missing) throw missing.error;
      hit = fetched({ view, now, seen, filled, cache }, map, path, get);
    }
    if ('until' in hit) throw hit.error;
    return hit;
  };
  const invalidate = () => cache.mutated([]);
  const touched = (path?: string, ino?: number) => cache.changed(path, ino);

  const { chown } = bridge;
  const mutating = <T>(op: () => T, ...paths: string[]): T => {
    try {
      return op();
    } finally {
      cache.mutated(paths);
    }
  };
  let exact = false;
  const threaded = () => {
    if (blind || shared === undefined || !bridge.identify) return;
    exact = true;
    bridge.identify();
  };
  const identified = <T>(p: string, op: () => T, also: string[]): T => {
    try {
      return op();
    } finally {
      const st = bridge.identified?.() ?? null;
      if (st) cache.mutated([p, ...also], st.ino);
      else cache.mutated([]);
    }
  };
  const relabeling = <T>(p: string, op: () => T): T => {
    if (exact || !bridge.identifyNext) return rewriting(p, op);
    bridge.identifyNext();
    try {
      return op();
    } finally {
      const st = bridge.identified?.() ?? null;
      if (st) cache.mutated([p], st.ino);
      else cache.mutated([]);
    }
  };
  const rewriting = <T>(p: string, op: () => T, ...also: string[]): T => {
    if (exact) return identified(p, op, also);
    const ino = cache.inoOf(p, () => bridge.stat(p));
    try {
      return op();
    } finally {
      cache.mutated([p, ...also], ino);
    }
  };
  const entry = (p: string) => [p, p.slice(0, p.lastIndexOf('/')) || '/'];
  return {
    ...cachedRoutes(bridge, now, shared),
    ...(bridge.changes ? { changes: bridge.changes } : {}),
    ...(bridge.renames ? { renames: bridge.renames.bind(bridge) } : {}),
    readFile: (p) => bridge.readFile(p),
    readdir: (p) => bridge.readdir(p),
    ...(bridge.tops && { tops: bridge.tops.bind(bridge) }),

    readdirStat: (p: string) => {
      const gen = view?.now();
      const asked = now();
      const list = bridge.readdirStat(p);
      if (!blind) listed({ cache, seen, filled }, p, list, gen, asked);
      return list;
    },
    readlink: (p, follow) => {
      if (!blind) cache.fresh();
      const known = blind ? undefined : lstats.get(p);
      const gen = seen.lstat(p);
      const current = view !== undefined && gen !== undefined && !view.changedSince(gen, p).changed;
      if (known && current && !('until' in known) && young(known) && !known.isSymbolicLink) {
        throw syncError('EINVAL', `'${p}' is not a symbolic link`);
      }
      return bridge.readlink(p, follow);
    },
    ...openStats(bridge, invalidate),
    stat: (p) => cached(stats, p, () => bridge.stat(p)),
    lstat: (p) => cached(lstats, p, () => bridge.lstat(p)),
    exists: (p) => {
      try {
        cached(stats, p, () => bridge.stat(p));
        return true;
      } catch {
        return false;
      }
    },
    writeFile: (p, bytes, open) =>
      rewriting(p, () => bridge.writeFile(p, bytes, open), ...entry(p).slice(1)),
    ...making(bridge, relabeling, mutating, entry),
    rm: (p) => mutating(() => bridge.rm(p)),
    rename: (from, to) => mutating(() => bridge.rename(from, to)),
    link: (from, to, follow) => mutating(() => bridge.link(from, to, follow)),
    unlink: (p) => mutating(() => bridge.unlink(p)),
    rmdir: (p) => mutating(() => bridge.rmdir(p)),
    symlink: (target, link) => mutating(() => bridge.symlink(target, link), ...entry(link)),
    chmod: (p, ...how) => relabeling(p, () => bridge.chmod(p, ...how)),
    utimes: (p, a, m, now) => relabeling(p, () => bridge.utimes(p, a, m, now)),
    lutimes: (p, a, m, now) => mutating(() => bridge.lutimes(p, a, m, now)),
    ...(bridge.hold ? { hold: bridge.hold.bind(bridge) } : {}),
    ...(bridge.heldReal ? { heldReal: bridge.heldReal.bind(bridge) } : {}),
    ...(bridge.openedStat ? { openedStat: bridge.openedStat.bind(bridge) } : {}),
    ...(bridge.access ? { access: bridge.access.bind(bridge) } : {}),
    ...(bridge.checkPath ? { checkPath: bridge.checkPath.bind(bridge) } : {}),
    ...(bridge.detachedAccess ? { detachedAccess: bridge.detachedAccess.bind(bridge) } : {}),
    ...(bridge.kept ? { kept: bridge.kept.bind(bridge) } : {}),
    ...(bridge.keptStat ? { keptStat: bridge.keptStat.bind(bridge) } : {}),
    ...(bridge.pinned ? { pinned: (handle: number) => pinnedIo(bridge, handle, rewriting) } : {}),
    ...(bridge.create
      ? {
          create: (...args: Parameters<NonNullable<SyncFsPosixBridge['create']>>) =>
            kept(
              args[0],
              mutating(() => bridge.create?.(...args), ...entry(args[0]))
            ),
        }
      : {}),
    ...(bridge.mkfifo
      ? {
          mkfifo: (p: string, mode: number) =>
            mutating(() => bridge.mkfifo?.(p, mode), ...entry(p)),
        }
      : {}),
    ...copying(bridge, mutating, entry),
    ...(chown
      ? {
          chown: (p: string, ...rest: ChownArgs) =>
            relabeling(p, () => chown.call(bridge, p, ...rest)),
        }
      : {}),
    ...(bridge.pread && bridge.pwrite && bridge.truncate
      ? {
          pread: bridge.pread.bind(bridge),
          pwrite: (p: string, at: number, bytes: Uint8Array, transfer?: boolean) =>
            rewriting(p, () => bridge.pwrite?.(p, at, bytes, transfer)),
          truncate: (p: string, size: number, grow?: boolean) =>
            rewriting(p, () => bridge.truncate?.(p, size, grow)),
        }
      : {}),
    ...(bridge.append
      ? {
          append: (p: string, bytes: Uint8Array) =>
            rewriting(p, () => (bridge.append as NonNullable<typeof bridge.append>)(p, bytes)),
        }
      : {}),
    ...(bridge.owners ? { owners: true } : {}),
    ...(bridge.links ? { links: true } : {}),
    invalidate,
    touched,
    threaded,
  };
}

function pinnedIo(
  bridge: SyncFsPosixBridge,
  handle: number,
  rewriting: <T>(p: string, op: () => T) => T
): SyncFsFileIo {
  const io = (bridge.pinned as NonNullable<SyncFsPosixBridge['pinned']>)(handle);
  const { pread, pwrite, truncate } = io as Required<SyncFsFileIo>;
  return {
    readFile: (p) => io.readFile(p),
    writeFile: (p, bytes, open) => rewriting(p, () => io.writeFile(p, bytes, open)),
    pread: (p, at, n, version) => pread(p, at, n, version),
    pwrite: (p, at, bytes, transfer) => rewriting(p, () => pwrite(p, at, bytes, transfer)),
    truncate: (p, size, grow) => rewriting(p, () => truncate(p, size, grow)),
    ...(io.append
      ? {
          append: (p: string, bytes: Uint8Array) =>
            rewriting(p, () => (io.append as NonNullable<typeof io.append>)(p, bytes)),
        }
      : {}),
  };
}
