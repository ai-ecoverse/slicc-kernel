import { fresh } from '../bytes.ts';
import { ancestryOf, OWN_BITS, permits, permOf, W_OK, X_OK } from '../fs/access.ts';
import { copyByBytes } from '../fs/copy.ts';
import { reachSame } from '../fs/dac.ts';
import { decodeText, nameError, namesItself, toOutsideName } from '../fs/name-bytes.ts';
import { chain } from '../fs/owners.ts';
import { SpelledMap } from '../fs/path-map.ts';
import { anySpelling } from '../fs/spelling.ts';
import {
  acrossLink,
  type BoundOptions,
  type CheckedDirectory,
  type CheckedParent,
  type CopyOptions,
  type DirectoryEntry,
  type DirectoryMatch,
  type DirectoryMode,
  directoryRef,
  type FsStat,
  HIDDEN_BITS,
  inodeOf,
  isOutdated,
  type KernelFs,
  type LinkSource,
  lutimesOf,
  type MkdirGuard,
  type MkdirOptions,
  mayLink,
  type NewOwner,
  normalizePath,
  type OwnerChange,
  outdated,
  type Perm,
  type PwriteOptions,
  publishForOpen,
  type Reach,
  type Reaching,
  type RmOptions,
  reach,
  redirectOf,
  refusesLinks,
  type TruncateOptions,
  UNSETTLED,
} from '../fs/types.ts';
import type { KeptFile, UnlinkHolder } from '../fs/unlinked.ts';
import { Unsettled } from '../fs/unsettled.ts';
import { view } from '../fs/view.ts';
import { joinName, realDir, realTarget } from '../fs/walk.ts';
import { HOLD_WRITE } from '../realm/sync-fs-wire.ts';
import { DriverConnection, type DriverPortLike, errnoError } from './connection.ts';
import type { LeftRename } from './picked-rename.ts';
import type {
  DriverAttr,
  DriverCall,
  DriverCapabilities,
  DriverEntry,
  DriverLinkSource,
  DriverOwner,
  DriverStatfs,
  PathKeys,
} from './protocol.ts';
import { lost, UnsavedError } from './unsaved.ts';

export interface MountSpec {
  type: string;
  source: string;
  target: string;
  options?: Record<string, string>;
}

export interface MountEntry {
  type: string;
  source: string;
  target: string;
  options: Record<string, string>;
  state: 'ok' | 'failed' | 'nomedium' | 'pending';
  error?: string;
  leftRenames?: LeftRename[];
  followsLinks?: true;
  checksByName?: true;
}

export interface ReturningDriver {
  port: DriverPortLike;
  back(kept: ReadonlySet<number>): void;
}

export interface OpenedDriver {
  port: DriverPortLike;
  dispose(): void;
  onCrash?(listener: (error: Error) => void): void;
  again?(): Promise<ReturningDriver | undefined>;
  present?(): boolean;
  leftRenames?(): readonly LeftRename[];
  idle?: true;
  callsBack?: true;
}

export interface MountDeps {
  open(type: string, spec: MountSpec): Promise<OpenedDriver>;
  busy(target: string): boolean;
  writing?(path: string): boolean;
  unheard?(err: unknown): void;
  changed?(...paths: string[]): void;
  doubted?(target: string): void;
  reshaped?(target: string): void;
  timeoutMs?: number;
  owners?: boolean;
}

interface Cached<T> {
  value: T;
  expires: number;
}

interface Mount extends MountEntry {
  dev: number;
  conn: DriverConnection;
  caps: DriverCapabilities;
  maxFile: number;
  attrs: Map<
    string,
    Cached<DriverAttr> & {
      under?: string | undefined;
      directoryIdentity?: { dev: number; id: number | string };
    }
  >;
  lists: Map<string, Cached<DriverEntry[]> & { of?: string | undefined }>;
  asked?: SpelledMap<true>;
  epoch: number;
  owners: boolean;
  callsBack: boolean;
  connect(port: DriverPortLike): Promise<DriverConnection>;
  again?(): Promise<ReturningDriver | undefined>;
  dispose(): void;
  present?(): boolean;
  renamesLeft?(): readonly LeftRename[];
}

const S_ISGID = 0o2000;
const GROUP_BITS = 0o070;
const OTHER_BITS = 0o007;
const ID = /^\d{1,10}$/;
const MASK = /^0*[0-7]{1,4}$/;
const MAX_ID = 0xfffffffe;

function leftIn(
  target: string,
  renames: readonly LeftRename[] = []
): Pick<MountEntry, 'leftRenames'> {
  if (renames.length === 0) return {};
  const at = (path: string) => joinName(target, path.slice(1));
  return {
    leftRenames: renames.map(({ from, to, left }) => ({
      from: at(from),
      to: at(to),
      left: left.map(at),
    })),
  };
}

function idOption(value: string | undefined): number {
  return value === undefined ? 0 : Number(value);
}

function maskOption(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  return Number.parseInt(value, 8) & 0o777;
}

function checkIds(options: Record<string, string>): void {
  for (const key of ['uid', 'gid']) {
    const value = options[key];
    if (value === undefined) continue;
    if (!ID.test(value) || Number(value) > MAX_ID) throw errnoError('EINVAL', `${key}=${value}`);
  }
}

function checkMasks(options: Record<string, string>): void {
  for (const key of ['umask', 'fmask', 'dmask']) {
    const value = options[key];
    if (value === undefined) continue;
    if (!MASK.test(value) || Number.parseInt(value, 8) > 0o777) {
      throw errnoError('EINVAL', `${key}=${value}`);
    }
  }
}

function checkNoOther({ noother }: Record<string, string>): void {
  if (noother !== undefined && noother !== '' && noother !== '1')
    throw errnoError('EINVAL', `noother=${noother}`);
}

const hidesOther = (mount: Mount): boolean => mount.options.noother !== undefined;

const closesOther = (mount: Mount, mode: number | undefined): mode is number =>
  mode !== undefined && (mode & GROUP_BITS) === 0 && hidesOther(mount);

type ModeChange = 'create' | 'chmod' | 'chown';
const UNSTORED = new Set(['ENOSPC', 'EIO']);

function modesOf(attr: DriverAttr, mount: Mount): Pick<FsStat, 'mode' | typeof HIDDEN_BITS> {
  const mode = maskedMode(attr, mount);
  if (!hidesOther(mount)) return { mode };
  return { mode: mode & ~OTHER_BITS, [HIDDEN_BITS]: mode & OTHER_BITS };
}

function typeOf({ kind }: DriverAttr): number {
  if (kind === 'directory') return 0o40000;
  if (kind === 'symlink') return 0o120000;
  return kind === 'fifo' ? 0o10000 : 0o100000;
}

function driverMode(attr: DriverAttr): number {
  const { kind, mode } = attr;
  return mode ?? typeOf(attr) | (kind === 'directory' ? 0o755 : kind === 'symlink' ? 0o777 : 0o644);
}

function maskedMode(attr: DriverAttr, mount: Mount): number {
  if (mount.caps.owners) return driverMode(attr);
  const umask = maskOption(mount.options.umask);
  const fmask = maskOption(mount.options.fmask) ?? umask;
  const dmask = maskOption(mount.options.dmask) ?? umask;
  const mask = attr.kind === 'directory' ? dmask : fmask;
  if (mask === undefined) return driverMode(attr);
  const base = attr.kind === 'directory' || attr.kind === 'symlink' ? 0o777 : 0o666;
  return typeOf(attr) | (base & ~mask);
}

const MAX_LINKS = 40;
const STALE_RETRIES = 3;
const MADE_KEPT = 256;
const READING = { write: false, create: false, truncate: false };
const CHECKED_HERE = new Set(['tmpfs', 'fsa']);
const SETTLE_ROUNDS = 4;
const DEFAULT_IO = 8 * 1024 * 1024;
const UNITS: Record<string, number> = { '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3, t: 1024 ** 4 };

export function parseSize(text: string): number {
  const match = /^(\d+(?:\.\d+)?)\s*([kmgt]?)i?b?$/i.exec(text.trim());
  if (!match) throw errnoError('EINVAL', `not a size: ${text}`);
  return Math.floor(Number(match[1]) * (UNITS[(match[2] as string).toLowerCase()] as number));
}

function linkedTo(mount: Mount, path: string): (attr: DriverAttr | undefined) => boolean {
  const own = mount.attrs.get(path)?.value;
  const ino = own?.kind === 'directory' ? undefined : own?.ino;
  return (attr) => {
    if (!attr || attr.kind === 'directory') return false;
    if (ino !== undefined) return attr.ino === ino;
    return own?.kind !== 'directory' && (attr.nlink ?? 1) > 1;
  };
}

const within = (path: string, target: string) =>
  path === target || target === '/' || path.startsWith(`${target}/`);
export type HeldWriter = (holds: HeldPaths, id: number, path: string, on: boolean) => void;

export class HeldSet extends Set<HeldPaths> {
  private readonly idle: (path: string) => void;
  private readonly moved: ((from: string, to: string) => void) | undefined;
  private readonly writer: HeldWriter | undefined;
  private readonly save: ((path: string) => Promise<void> | undefined) | undefined;

  constructor(
    idle: (path: string) => void,
    moved?: (from: string, to: string) => void,
    writer?: HeldWriter,
    save?: (path: string) => Promise<void> | undefined
  ) {
    super();
    this.idle = idle;
    this.moved = moved;
    this.writer = writer;
    this.save = save;
  }

  override add(holds: HeldPaths): this {
    holds.onIdle = this.idle;
    holds.onSave = (path) => this.save?.(path);
    holds.onMoved = this.moved;
    const { writer } = this;
    if (writer) holds.onWriter = (id, path, on) => writer(holds, id, path, on);
    return super.add(holds);
  }

  doubt(paths: readonly string[], over?: string): void {
    for (const holds of this) {
      for (const path of paths) holds.doubt(path, true);
      if (over !== undefined) holds.doubt(over);
    }
  }

  writes(path: string): boolean {
    for (const holds of this) if (holds.writtenPaths().includes(path)) return true;
    return false;
  }

  replace(path: string): void {
    for (const holds of this) holds.replace(path);
  }

  retiring(path: string): () => void {
    const found = [...this].map((holds) => [holds, holds.keyOf(path), holds.liveAt(path)] as const);
    return () => {
      for (const [holds, key, ids] of found) holds.retire(key, ids);
    };
  }

  async bindIds(id: (path: string) => Promise<string | undefined> | undefined): Promise<void> {
    for (const holds of [...this]) await holds.bindIds(id);
  }

  heldIds(): Array<[string, string | undefined]> {
    const out = new Map<string, string | undefined>();
    for (const holds of this) for (const [path, fid] of holds.heldIds()) out.set(path, fid);
    return [...out];
  }

  override delete(holds: HeldPaths): boolean {
    const there = this.has(holds);
    for (const saving of this.ended(holds)) void saving?.catch(lost);
    return there;
  }

  execed(holds: HeldPaths): void {
    const written = [...holds.keys()];
    holds.clear();
    for (const path of written) this.idle(path);
    for (const path of holds.writtenPaths()) void this.save?.(path)?.catch(lost);
  }

  ended(holds: HeldPaths): Array<Promise<void> | undefined> {
    super.delete(holds);
    for (const path of new Set([...holds.keys(), ...holds.opens.keys()])) this.idle(path);
    const saving = holds.writtenPaths().map((path) => this.save?.(path));
    holds.releaseAll();
    return saving;
  }
}

export function heldUnder(held: Iterable<Map<string, number>>, target: string): boolean {
  for (const paths of held) for (const path of paths.keys()) if (within(path, target)) return true;
  return false;
}

export interface MountedFileExtent {
  dev: number;
  size: number;
}

export class HeldPaths extends Map<string, number> implements UnlinkHolder {
  private readonly revoked = new Set<string>();
  readonly opens = new Map<string, number>();
  readonly unlinked = new Map<string, KeptFile>();
  private readonly aliases = new Map<string, string>();
  private readonly handles = new Map<number, string>();
  private readonly keptHandles = new Map<number, KeptFile>();
  private readonly uses = new Map<KeptFile, number>();
  private saving: Promise<void> | undefined;
  private lastHandle = 0;
  private owning: string | undefined;
  private readonly bound = new Map<
    number,
    { ino: number; fid?: string; mounted?: MountedFileExtent }
  >();
  private readonly modes = new Map<number, number>();
  private readonly refs = new Map<number, object>();
  private readonly doubted = new Map<number, number>();
  private readonly retired = new Set<number>();
  private readonly replaced = new Set<number>();
  private doubts = 0;

  onIdle?: (path: string) => void;

  onSave?: (path: string) => Promise<void> | undefined;

  takeSaving(): Promise<void> | undefined {
    const { saving } = this;
    this.saving = undefined;
    return saving;
  }

  writtenPaths(): string[] {
    const paths = new Set<string>();
    for (const [id, mode] of this.modes)
      if (mode & HOLD_WRITE && !this.keptHandles.has(id)) paths.add(this.handles.get(id) as string);
    return [...paths];
  }

  onWriter?: (id: number, path: string, on: boolean) => void;

  private dropMode(id: number): void {
    const mode = this.modes.get(id);
    this.modes.delete(id);
    if (mode !== undefined && mode & HOLD_WRITE) this.onWriter?.(id, '', false);
  }
  onMoved?: (from: string, to: string) => void;

  keyOf(path: string): string {
    return this.aliases.get(path) ?? path;
  }

  keptAt(path: string): KeptFile | undefined {
    return this.unlinked.get(this.keyOf(path));
  }

  holding(path: string): boolean {
    return this.opens.has(this.keyOf(path));
  }

  held(): Iterable<string> {
    return this.opens.keys();
  }

  isKept(path: string): boolean {
    const ids = this.handlesAt(path);
    return ids.length === 0
      ? this.unlinked.has(path)
      : ids.every((id) => this.keptHandles.has(id) || this.retired.has(id));
  }

  private handlesAt(path: string): number[] {
    return [...this.handles].filter(([, key]) => key === path).map(([id]) => id);
  }

  doubt(over: string, exact = false): void {
    if (this.bound.size === 0) return;
    for (const [handle, key] of this.handles) {
      if (!this.bound.has(handle) || this.keptHandles.has(handle)) continue;
      if (exact ? key === over : within(key, over)) this.doubted.set(handle, ++this.doubts);
    }
  }

  heldIdentity(
    handle: number
  ): { ino: number; fid?: string; mounted?: MountedFileExtent } | undefined {
    return this.bound.get(handle);
  }

  liveAt(path: string): number[] {
    return this.handlesAt(this.keyOf(path)).filter((id) => !this.keptHandles.has(id));
  }

  retire(key: string, ids: readonly number[]): void {
    for (const id of ids)
      if (this.handles.get(id) === key && !this.keptHandles.has(id)) this.retired.add(id);
  }

  isRetired(handle: number): boolean {
    return this.retired.has(handle);
  }

  replace(path: string): void {
    for (const [id, key] of this.handles) if (within(key, path)) this.replaced.add(id);
  }

  isReplaced(handle: number): boolean {
    return this.replaced.has(handle);
  }

  boundIno(handle: number): { ino: number; fid?: string; doubt: number } | undefined {
    const doubt = this.doubted.get(handle);
    const bound = this.bound.get(handle);
    return doubt === undefined || bound === undefined ? undefined : { ...bound, doubt };
  }

  async bindIds(id: (path: string) => Promise<string | undefined> | undefined): Promise<void> {
    for (const [handle, bound] of [...this.bound]) {
      const key = this.handles.get(handle);
      if (bound.fid !== undefined || key === undefined) continue;
      const fid = await id(key)?.catch(() => undefined);
      if (fid !== undefined && this.bound.get(handle) === bound)
        this.bound.set(handle, { ...bound, fid });
    }
  }

  heldIds(): Array<[string, string | undefined]> {
    const out: Array<[string, string | undefined]> = [];
    for (const [handle, key] of this.handles) {
      if (this.keptHandles.has(handle)) continue;
      out.push([key, this.bound.get(handle)?.fid]);
    }
    return out;
  }

  trust(handle: number, doubt: number): void {
    if (this.doubted.get(handle) === doubt) this.doubted.delete(handle);
  }

  pathOf(handle: number): string | undefined {
    return this.handles.get(handle);
  }

  keptFor(handle: number): KeptFile | undefined {
    return this.keptHandles.get(handle);
  }

  holdsHandle(handle: number): boolean {
    return this.handles.has(handle);
  }

  accessOf(handle: number): number | undefined {
    return this.modes.get(handle);
  }

  refOf(handle: number): object | undefined {
    return this.refs.get(handle);
  }

  keeps(hidden: string): boolean {
    for (const file of this.uses.keys()) if (file.hidden === hidden) return true;
    for (const file of this.unlinked.values()) if (file.hidden === hidden) return true;
    return false;
  }

  boundAt(path: string, fid: string | undefined): number[] {
    return this.handlesAt(path).filter(
      (id) => !this.keptHandles.has(id) && !this.retired.has(id) && this.bound.get(id)?.fid === fid
    );
  }

  keepBound(ids: readonly number[], path: string, file: KeptFile): void {
    for (const id of ids) this.keptHandles.set(id, file);
    this.uses.set(file, ids.length);
    this.unlinked.set(path, file);
  }

  keep(path: string, file: KeptFile): void {
    const fresh = this.handlesAt(path).filter(
      (id) => !this.keptHandles.has(id) && !this.retired.has(id)
    );
    for (const id of fresh) this.keptHandles.set(id, file);
    this.uses.set(file, Math.max(fresh.length, 1));
    this.unlinked.set(path, file);
  }

  unkeep(path: string, file: KeptFile): void {
    for (const [id, kept] of this.keptHandles) if (kept === file) this.keptHandles.delete(id);
    this.uses.delete(file);
    if (this.unlinked.get(path) === file) this.unlinked.delete(path);
  }

  private letGo(file: KeptFile, all = false): void {
    const left = all ? 0 : (this.uses.get(file) ?? 0) - 1;
    if (left > 0) {
      this.uses.set(file, left);
      return;
    }
    if (!this.uses.delete(file)) return;
    file.release();
    for (const [path, kept] of this.unlinked) if (kept === file) this.unlinked.delete(path);
  }

  releaseAll(): void {
    for (const file of [...this.uses.keys()]) this.letGo(file, true);
    this.keptHandles.clear();
  }

  hold(
    path: string,
    on: boolean,
    open = false,
    real?: string,
    handle?: number,
    ino?: number,
    fid?: string,
    access = 0,
    mounted?: MountedFileExtent,
    ref?: object
  ): number | undefined {
    if (open) {
      const made = this.holdOpen(path, on, real, handle);
      if (handle !== undefined) {
        this.bound.delete(handle);
        this.doubted.delete(handle);
        this.refs.delete(handle);
      }
      if (made !== undefined && ref !== undefined) this.refs.set(made, ref);
      if (made !== undefined && ino !== undefined)
        this.bound.set(made, {
          ino,
          ...(fid !== undefined && { fid }),
          ...(mounted && { mounted }),
        });
      if (made !== undefined) this.modes.set(made, access);
      if (made !== undefined && access & HOLD_WRITE)
        this.onWriter?.(made, this.handles.get(made) ?? path, true);
      return made;
    }
    this.holdWrite(path, on);
    return undefined;
  }

  private holdOpen(path: string, on: boolean, real?: string, handle?: number): number | undefined {
    const known = handle === undefined ? undefined : this.handles.get(handle);
    const key = known ?? real ?? this.keyOf(path);
    if (key !== path) this.aliases.set(path, key);
    const wrote = !on && this.writtenPaths().includes(key);
    if (handle !== undefined) {
      const kept = this.keptHandles.get(handle);
      this.handles.delete(handle);
      this.retired.delete(handle);
      this.replaced.delete(handle);
      this.dropMode(handle);
      this.keptHandles.delete(handle);
      if (kept) this.letGo(kept);
    }
    const count = (this.opens.get(key) ?? 0) + (on ? 1 : -1);
    if (count > 0) this.opens.set(key, count);
    else {
      this.opens.delete(key);
      for (const id of this.handlesAt(key)) {
        this.handles.delete(id);
        this.retired.delete(id);
        this.replaced.delete(id);
        this.dropMode(id);
        this.refs.delete(id);
      }
      const kept = this.unlinked.get(key);
      if (kept) this.letGo(kept, true);
      for (const [alias, target] of this.aliases) if (target === key) this.aliases.delete(alias);
      this.onIdle?.(key);
    }
    if (wrote && !this.writtenPaths().includes(key)) this.saving = this.onSave?.(key);
    if (!on) return undefined;
    this.handles.set(++this.lastHandle, key);
    return this.lastHandle;
  }

  private holdWrite(path: string, on: boolean): void {
    const count = (this.get(path) ?? 0) + (on ? 1 : -1);
    if (count > 0) this.set(path, count);
    else {
      this.delete(path);
      this.revoked.delete(path);
      this.onIdle?.(path);
    }
  }

  async own<T>(path: string, op: () => Promise<T>): Promise<T> {
    this.owning = path;
    try {
      return await op();
    } finally {
      this.owning = undefined;
    }
  }

  owns(path: string): boolean {
    return this.owning === path;
  }

  revoke(prefix: string): void {
    for (const path of this.keys()) if (within(path, prefix)) this.revoked.add(path);
  }

  renamed(from: string, to: string): void {
    for (const [path, count] of [...this]) {
      if (!within(path, from)) continue;
      const moved = to + path.slice(from.length);
      this.delete(path);
      this.set(moved, (this.get(moved) ?? 0) + count);
      if (this.revoked.delete(path)) this.revoked.add(moved);
    }
    for (const [path, count] of [...this.opens]) {
      if (!within(path, from)) continue;
      const moved = to + path.slice(from.length);
      this.opens.delete(path);
      this.opens.set(moved, (this.opens.get(moved) ?? 0) + count);
    }
    for (const [id, key] of this.handles) {
      if (within(key, from)) this.handles.set(id, to + key.slice(from.length));
    }
    this.onMoved?.(from, to);
  }

  isRevoked(path: string): boolean {
    return this.revoked.has(path);
  }
}

const parentOf = (path: string) => path.slice(0, path.lastIndexOf('/')) || '/';

const readonly = (mount: Mount): boolean =>
  mount.caps.readonly === true || mount.options.ro !== undefined;

function inodeless(mount: Mount, attr: DriverAttr): boolean {
  if (attr.ino !== undefined) return false;
  if (mount.caps.links) mount.caps = { ...mount.caps, links: false };
  return true;
}

interface MountedDirectory {
  mount: Mount;
  dev: number;
  path: string;
  id: number | string | undefined;
  opened: DriverAttr | undefined;
}

const checksKeys = ({ caps }: Pick<Mount, 'caps'>): boolean =>
  caps.nofollow === true && caps.checkedPaths === true && caps.setattrByHandle === true;

interface Way {
  above: Perm[];
  parent?: string;
}

const keysOf = (way: Way | undefined): PathKeys | undefined =>
  way?.parent === undefined ? undefined : { parent: way.parent };

const directoryRefs = new WeakMap<object, MountedDirectory>();

const inodeIn = (attr: DriverAttr) => (attr.pathIno ? undefined : attr.ino);

const boundId = (attr: DriverAttr) => attr.directoryKey ?? inodeIn(attr);

function sameDirectory(opened: DriverAttr | undefined, now: DriverAttr): boolean | undefined {
  if (!opened) return undefined;
  const ino = inodeIn(opened);
  const keyed = opened.directoryKey !== undefined;
  if (ino !== inodeIn(now) || keyed !== (now.directoryKey !== undefined)) return false;
  if (keyed && opened.directoryScope === now.directoryScope)
    return opened.directoryKey === now.directoryKey;
  return ino === undefined ? undefined : true;
}

function mountedDirectory(attr: DriverAttr, path: string, mount: Mount) {
  if (attr.kind !== 'directory') return {};
  const ref = {};
  directoryRefs.set(ref, {
    mount,
    dev: mount.dev,
    path,
    id: attr.directoryKey ?? attr.ino,
    opened: attr,
  });
  return { [directoryRef]: ref };
}

function keyOf(attr: DriverAttr, mount: Mount): Pick<FsStat, 'directoryKey' | 'boundKey'> {
  const { kind, directoryKey, directoryScope = '' } = attr;
  if (kind !== 'directory' || !mount.caps.checkedChmod || directoryKey === undefined) return {};
  const key = `${directoryScope}:${directoryKey}`;
  return inodeIn(attr) === undefined ? { directoryKey: key } : { boundKey: key };
}

const keyedOf = (attr: DriverAttr, mount: Mount): Pick<FsStat, 'keyed'> =>
  checksKeys(mount) && inodeIn(attr) !== undefined ? { keyed: true } : {};

function statOf(attr: DriverAttr, path: string, mount: Mount): FsStat {
  const mtime = new Date(attr.mtime);
  return {
    ...mountedDirectory(attr, path, mount),
    isFile: attr.kind === 'file',
    isDirectory: attr.kind === 'directory',
    isSymbolicLink: attr.kind === 'symlink',
    ...(attr.kind === 'fifo' ? { isFifo: true } : {}),
    size: attr.size,
    ...modesOf(attr, mount),
    mtime,
    atime: attr.atime === undefined ? mtime : new Date(attr.atime),
    ctime: mtime,
    ino: attr.ino ?? inodeOf(path),
    ...((attr.ino === undefined || attr.pathIno) && { pathIno: true as const }),
    ...keyOf(attr, mount),
    ...(!inodeless(mount, attr) && attr.nlink !== undefined ? { nlink: attr.nlink } : {}),
    dev: mount.dev,
    ...(readonly(mount) || attr.readonly === true ? { readonly: true } : {}),
    ...(mount.maxFile > 0 ? { maxFile: mount.maxFile } : {}),
    ...(mount.caps.ranges ? { ranged: true } : {}),
    ...(mount.caps.links ? { linkable: true } : {}),
    ...(attr.etag !== undefined ? { version: attr.etag } : {}),
    ...keyedOf(attr, mount),
    ...(mount.owners
      ? {
          uid: (mount.caps.owners ? attr.uid : undefined) ?? idOption(mount.options.uid),
          gid: (mount.caps.owners ? attr.gid : undefined) ?? idOption(mount.options.gid),
          ...(!mount.caps.owners &&
          !mount.caps.chmod &&
          (mount.options.umask !== undefined ||
            mount.options.fmask !== undefined ||
            mount.options.dmask !== undefined)
            ? { fat: true as const }
            : {}),
        }
      : {}),
  };
}

class Gathered {
  private bytes: Uint8Array = new Uint8Array(0);
  private owned = false;
  private readonly size: number;
  length = 0;

  constructor(size: number) {
    this.size = size;
  }

  add(chunk: Uint8Array): void {
    const need = this.length + chunk.length;
    if (this.length === 0) {
      this.bytes = chunk;
    } else {
      if (!this.owned || this.bytes.length < need) {
        const grown = new Uint8Array(
          Math.max(this.size, need, this.owned ? this.bytes.length * 2 : 0)
        );
        grown.set(this.bytes.subarray(0, this.length));
        this.bytes = grown;
        this.owned = true;
      }
      this.bytes.set(chunk, this.length);
    }
    this.length = need;
  }

  get whole(): Uint8Array {
    return this.length === this.bytes.length ? this.bytes : this.bytes.subarray(0, this.length);
  }
}

function concat(chunks: Uint8Array[], total: number): Uint8Array {
  if (chunks.length === 1 && chunks[0]?.length === total) return chunks[0];
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

function resized(bytes: Uint8Array, size: number): Uint8Array {
  if (size <= bytes.length) return bytes.subarray(0, size);
  const out = new Uint8Array(size);
  out.set(bytes);
  return out;
}

function handed(bytes: Uint8Array, transfer: boolean, chunk: number): boolean {
  const whole = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength;
  return transfer && whole && bytes.length <= chunk && bytes.buffer instanceof ArrayBuffer;
}

function spliced(bytes: Uint8Array, offset: number, part: Uint8Array): Uint8Array {
  const out = resized(bytes, Math.max(bytes.length, offset + part.length));
  out.set(part, offset);
  return out;
}

interface WriteSession {
  mount: Mount;
  fh: Promise<number>;
  extents: Array<[number, number]>;
  truncated: boolean;
  writes: Set<Promise<unknown>>;
  cut?: { size: number; at: number };
  number?: number;
  lost?: Error;
}

export type AtRoot = <T>(version: number, run: (release: () => void) => Promise<T>) => Promise<T>;

export type AttachMount = (spec: MountSpec, fs: KernelFs) => Promise<MountEntry>;

export class MountTable {
  private readonly mounts = new Map<string, Mount>();
  readonly unsettled = new Unsettled();
  private readonly sessions = new Map<string, WriteSession>();
  private readonly committing = new Map<string, { mount: Mount; done: Promise<void> }>();
  private readonly unsaved = new Map<string, unknown>();
  private readonly emptied = new Map<string, number>();
  private devices = 0;
  private rootGeneration = 0;
  private rootUsers = 0;
  private readonly openingFrom = new Set<readonly string[]>();

  async atDirectory<T>(paths: readonly string[], open: () => Promise<T>): Promise<T> {
    this.openingFrom.add(paths);
    try {
      return await open();
    } finally {
      this.openingFrom.delete(paths);
    }
  }

  async atRoot<T>(version: number, run: (release: () => void) => Promise<T>): Promise<T> {
    if (version !== this.rootGeneration) throw errnoError('ENOENT', '/proc root changed');
    this.rootUsers++;
    let held = true;
    const release = () => {
      if (held) this.rootUsers--;
      held = false;
    };
    try {
      return await run(release);
    } finally {
      release();
    }
  }

  private canReplace(target: string): void {
    if (target === '/' && this.rootUsers) throw errnoError('EBUSY', target);
    for (const paths of this.openingFrom)
      if (paths.some((p) => within(p, target))) throw errnoError('EBUSY', target);
  }

  get rootVersion(): number {
    return this.rootGeneration;
  }

  private reshaped(target: string): void {
    if (target === '/') {
      this.rootGeneration++;
      this.deps.changed?.('/');
    }
    this.deps.reshaped?.(target);
  }

  replaceMedium(target: string, changeDevice = true): void {
    const mount = this.mounts.get(target);
    if (!mount) return;
    if (changeDevice) {
      this.canReplace(target);
      mount.dev = 256 + ++this.devices;
    }
    this.forget(mount, target);
    this.reshaped(target);
  }
  private readonly pending = new Set<string>();
  private readonly notes = new Map<string, MountEntry>();
  private readonly system = new Set<string>();
  private readonly deps: MountDeps;

  constructor(deps: MountDeps) {
    this.deps = deps;
  }

  mounted(target: string): MountEntry | undefined {
    return this.mounts.get(target);
  }

  list(): MountEntry[] {
    const mounted = [...this.mounts.values()].map(
      ({
        type,
        source,
        target,
        options,
        state,
        error,
        present,
        renamesLeft,
        caps,
      }): MountEntry => ({
        type,
        source,
        target,
        options: { ...options },
        state: state === 'ok' && present?.() === false ? 'nomedium' : state,
        ...(error ? { error } : {}),
        ...(caps.nofollow ? {} : { followsLinks: true as const }),
        ...(CHECKED_HERE.has(type) || checksKeys({ caps }) ? {} : { checksByName: true as const }),
        ...leftIn(target, renamesLeft?.()),
      })
    );
    const noted = [...this.notes.values()].filter((note) => !this.mounts.has(note.target));
    return [...mounted, ...noted.map((note) => ({ ...note, options: { ...note.options } }))];
  }

  listed(): MountEntry[] {
    return this.list().filter((entry) => !this.system.has(entry.target));
  }

  async mountSystem(spec: MountSpec, fs: KernelFs): Promise<void> {
    await this.mount(spec, fs);
    this.system.add(normalizePath(spec.target));
  }

  note(spec: MountSpec, state: 'pending' | 'failed', error?: string): void {
    const target = normalizePath(spec.target);
    this.notes.set(target, {
      type: spec.type,
      source: spec.source,
      target,
      options: { ...spec.options },
      state,
      ...(error ? { error } : {}),
    });
  }

  get attaching(): ReadonlySet<string> {
    return this.pending;
  }

  under(path: string): boolean {
    for (const mount of this.mounts.values()) if (within(mount.target, path)) return true;
    return false;
  }

  holds(path: string): boolean {
    return [...this.mounts.keys(), ...this.pending].some((target) => within(target, path));
  }

  linksAt(path: string): boolean {
    return this.locate(path)?.mount.caps.links === true;
  }

  readOnlyAt(path: string): boolean {
    const found = this.locate(path);
    return found !== undefined && readonly(found.mount);
  }

  stuck(target: string): boolean {
    const mount = this.mounts.get(target);
    return mount?.callsBack === true && mount.conn.stuck();
  }

  locate(path: string): { mount: Mount; rel: string } | undefined {
    let best: Mount | undefined;
    for (const mount of this.mounts.values()) {
      if (within(path, mount.target) && (!best || mount.target.length > best.target.length))
        best = mount;
    }
    if (!best) return undefined;
    const rel = best.target === '/' ? path : path.slice(best.target.length);
    return { mount: best, rel: rel || '/' };
  }

  mount(spec: MountSpec, fs: KernelFs): Promise<MountEntry> {
    return this.exclusive(spec.target, (attach) => attach(spec, fs));
  }

  async exclusive<T>(path: string, work: (attach: AttachMount) => Promise<T>): Promise<T> {
    const target = normalizePath(path);
    if (this.mounts.has(target) || this.pending.has(target)) {
      throw errnoError('EBUSY', `${target} is already mounted`);
    }
    this.pending.add(target);
    try {
      return await work((spec, fs) => this.attach(spec, target, fs));
    } finally {
      this.pending.delete(target);
    }
  }

  private async attach(spec: MountSpec, target: string, fs: KernelFs): Promise<MountEntry> {
    const st = await fs.stat(target);
    if (!st.isDirectory) throw errnoError('ENOTDIR', target);
    const options = { ...spec.options };
    if (this.deps.owners) checkIds(options);
    checkMasks(options);
    checkNoOther(options);
    const maxFile = options.maxfile !== undefined ? parseSize(options.maxfile) : undefined;
    const source = toOutsideName(spec.source) ?? spec.source;
    const opened = await this.deps.open(spec.type, { ...spec, source, target, options });
    let mounted: Mount | undefined;
    const started = Promise.withResolvers<never>();
    opened.onCrash?.((error) => {
      if (mounted) this.crashed(mounted, error);
      else
        started.reject(
          errnoError('EIO', `the ${spec.type} driver failed to start: ${error.message}`)
        );
    });
    const connect = (port: DriverPortLike) =>
      DriverConnection.open(
        port,
        { source, options },
        {
          ...(this.deps.timeoutMs ? { timeoutMs: this.deps.timeoutMs } : {}),
          ...(opened.idle ? { idle: true } : {}),
          onInvalidate: (paths) => this.invalidated(target, paths),
          onFail: (error) => {
            if (mounted) this.crashed(mounted, error);
          },
        }
      );
    let conn: DriverConnection;
    try {
      conn = await Promise.race([connect(opened.port), started.promise]);
    } catch (err) {
      opened.dispose();
      throw err;
    }
    try {
      this.canReplace(target);
    } catch (err) {
      conn.close();
      opened.dispose();
      throw err;
    }
    const caps = conn.capabilities;
    const mount: Mount = {
      type: spec.type,
      source: spec.source,
      target,
      options,
      state: 'ok',
      dev: 256 + ++this.devices,
      conn,
      caps,
      maxFile: maxFile ?? caps.maxFile ?? 0,
      attrs: new Map(),
      lists: new Map(),
      ...(caps.caseInsensitive && { asked: new SpelledMap<true>() }),
      epoch: 0,
      owners: this.deps.owners === true,
      callsBack: opened.callsBack === true,
      connect,
      ...(opened.again ? { again: opened.again } : {}),
      dispose: () => opened.dispose(),
      ...(opened.present ? { present: opened.present } : {}),
      ...(opened.leftRenames ? { renamesLeft: opened.leftRenames } : {}),
    };
    mounted = mount;
    this.mounts.set(target, mount);
    this.reshaped(target);
    this.notes.delete(target);
    return this.list().find((m) => m.target === target) as MountEntry;
  }

  unnote(target: string): void {
    this.notes.delete(normalizePath(target));
  }

  umount(target: string, detach = false): void {
    const at = normalizePath(target);
    const mount = this.mounts.get(at);
    if (!mount && this.notes.delete(at)) return;
    if (!mount) throw errnoError('EINVAL', `${at} is not mounted`);
    if (!detach && this.deps.busy(at)) throw errnoError('EBUSY', `${at} has open files`);
    this.canReplace(at);
    this.system.delete(at);
    this.notes.delete(at);
    this.mounts.delete(at);
    this.reshaped(at);
    const waits = [...this.sessions]
      .filter(([, s]) => s.mount === mount)
      .map(([real]) => this.saved(real).catch(lost));
    for (const c of this.committing.values()) if (c.mount === mount) waits.push(c.done);
    const close = () => {
      mount.conn.close();
      mount.dispose();
    };
    if (waits.length === 0) close();
    else void Promise.allSettled(waits).then(close);
  }

  async ask(
    mount: Mount,
    call: DriverCall,
    straight: boolean,
    transfer: Transferable[] = [],
    keys?: PathKeys
  ): Promise<unknown> {
    if (!straight || mount.caps.nofollow !== true) return mount.conn.call(call, transfer);
    try {
      return await mount.conn.straight(call, transfer, keys);
    } catch (err) {
      const { code } = err as { code?: unknown };
      if (code === 'ELOOP' || (keys && code === 'ESTALE')) this.forget(mount, mount.target);
      throw keys && code === 'ESTALE' ? outdated(mount.target) : err;
    }
  }

  session(mount: Mount, real: string, rel: string, straight: boolean): WriteSession {
    let session = this.sessions.get(real);
    if (!session) {
      const open = () =>
        this.ask(
          mount,
          {
            op: 'open',
            path: rel,
            write: true,
            create: true,
            truncate: false,
            exclusive: false,
          },
          straight
        ) as Promise<number>;
      const before = this.committing.get(real)?.done ?? Promise.resolve();
      const opened = before.then(open, open);
      const again = this.emptied.delete(real);
      const fh = again ? opened.then((it) => this.cutTo(mount, rel, 0).then(() => it)) : opened;
      session = { mount, fh, extents: [], truncated: again, writes: new Set() };
      if (again) session.cut = { size: 0, at: Date.now() };
      const begun = session;
      this.sessions.set(real, begun);
      fh.then(
        (number) => {
          begun.number = number;
        },
        () => {
          this.missed(begun);
          if (!begun.lost) this.sessions.delete(real);
        }
      );
    }
    return session;
  }

  private cutTo(mount: Mount, rel: string, size: number): Promise<unknown> {
    return mount.conn.call({ op: 'setattr', path: rel, size });
  }

  async cut(mount: Mount, real: string, rel: string, size: number, straight: boolean) {
    const session = this.session(mount, real, rel, straight);
    session.truncated = true;
    session.cut = { size, at: Date.now() };
    session.extents = session.extents
      .filter(([from]) => from < size)
      .map(([from, end]) => [from, Math.min(end, size)]);
    await this.during(session, () => this.cutTo(mount, rel, size));
  }

  cuts(mount: Mount, real: string): boolean {
    if (!mount.caps.sessions || !mount.caps.cutsInSession) return false;
    return this.sessions.has(real) || this.deps.writing?.(real) === true;
  }

  unstored(real: string): { size: number; at: number } | undefined {
    const at = this.emptied.get(real);
    return this.sessions.get(real)?.cut ?? (at === undefined ? undefined : { size: 0, at });
  }

  writing(real: string): WriteSession | undefined {
    return this.sessions.get(real);
  }

  async commit(real: string): Promise<void> {
    const session = this.sessions.get(real);
    if (!session) return this.committing.get(real)?.done;
    this.sessions.delete(real);
    session.mount.epoch++;
    const done = (async () => {
      try {
        const fh = await session.fh;
        await Promise.allSettled(session.writes);
        if (session.lost) throw session.lost;
        await session.mount.conn.call({ op: 'release', fh });
      } catch (err) {
        this.unsaved.set(real, err);
        if (session.cut && this.deps.writing?.(real)) this.emptied.set(real, session.cut.at);
        throw err;
      } finally {
        this.forget(session.mount, real);
      }
    })();
    const entry = { mount: session.mount, done };
    this.committing.set(real, entry);
    const settle = () => {
      if (this.committing.get(real) === entry) this.committing.delete(real);
    };
    done.then(settle, settle);
    return done;
  }

  async saved(real: string): Promise<void> {
    await this.commit(real).catch(() => undefined);
    if (!this.deps.writing?.(real) && this.emptied.delete(real)) this.forgetAt(real);
    if (!this.unsaved.has(real)) return;
    const err = this.unsaved.get(real);
    this.unsaved.delete(real);
    const unsaved = new UnsavedError(real, err);
    this.deps.unheard?.(unsaved);
    throw unsaved;
  }

  private forgetAt(real: string): void {
    const found = this.locate(real);
    if (found) this.forget(found.mount, real);
  }

  async during<T>(session: WriteSession, op: (fh: number) => Promise<T>): Promise<T> {
    const run = session.fh.then((fh) => {
      if (session.lost) throw session.lost;
      return op(fh);
    });
    session.writes.add(run);
    try {
      return await run;
    } catch (err) {
      this.missed(session);
      throw err;
    } finally {
      session.writes.delete(run);
    }
  }

  private missed(session: WriteSession): void {
    const { failure } = session.mount.conn;
    if (failure) session.lost ??= failure;
  }

  async changing<T>(path: string, op: () => Promise<T>): Promise<T> {
    try {
      return await op();
    } catch (err) {
      this.refused(path);
      throw err;
    }
  }

  refused(path: string): void {
    const session = this.sessions.get(normalizePath(path));
    if (session) this.missed(session);
  }

  async commitUnder(prefix: string): Promise<void> {
    const at = normalizePath(prefix);
    const found = this.locate(at);
    const plain = (p: string) => (found?.mount.asked ? anySpelling(p) : p);
    await Promise.all(
      [...this.sessions.keys()]
        .filter((p) => within(plain(p), plain(at)))
        .map((p) => this.commit(p))
    );
  }

  async commitOverlapping(real: string, offset: number, length: number): Promise<void> {
    const session = this.sessions.get(real);
    if (!session) return;
    const end = offset + length;
    if (session.truncated || session.extents.some(([a, b]) => a < end && offset < b)) {
      await this.commit(real);
    }
  }

  private crashed(mount: Mount, error: Error): void {
    mount.state = 'failed';
    mount.attrs.clear();
    mount.lists.clear();
    mount.error = error.message;
    mount.conn.fail(
      errnoError('EIO', `the ${mount.type} driver for ${mount.target} failed: ${error.message}`)
    );
    if (mount.again) void this.comeBack(mount, mount.again).catch(lost);
  }

  private async comeBack(mount: Mount, again: NonNullable<Mount['again']>): Promise<void> {
    const driver = await again();
    if (!driver) return;
    const conn = await mount.connect(driver.port);
    if (this.mounts.get(mount.target) !== mount) return conn.close();
    const kept = new Set<number>();
    for (const [real, session] of this.sessions) {
      if (session.mount !== mount) continue;
      if (session.lost && !this.deps.writing?.(real)) this.sessions.delete(real);
      if (!session.lost && session.number !== undefined) kept.add(session.number);
    }
    mount.conn = conn;
    mount.state = 'ok';
    delete mount.error;
    this.invalidated(mount.target, true);
    driver.back(kept);
  }

  private invalidated(target: string, paths: string[] | true): void {
    const mount = this.mounts.get(target);
    if (!mount) return;
    if (paths === true) {
      mount.epoch++;
      mount.attrs.clear();
      mount.lists.clear();
      this.deps.doubted?.(target);
      this.deps.changed?.(target);
      return;
    }
    const full = paths.map((p) => normalizePath(`${target}/${p}`));
    for (const path of full) this.forget(mount, path);
    this.deps.changed?.(...full);
  }

  forget(mount: Mount, path: string): void {
    mount.epoch++;
    const linked = mount.caps.links ? linkedTo(mount, path) : () => false;
    for (const [key, cached] of [...mount.attrs])
      if (within(key, path) || linked(cached.value)) mount.attrs.delete(key);
    mount.lists.delete(path);
    mount.lists.delete(parentOf(path));
    for (const [key, cached] of [...mount.lists])
      if (within(key, path) || cached.value.some((e) => linked(e.attr))) mount.lists.delete(key);
    if (mount.asked) this.forgetSpellings(mount, mount.asked, path);
  }

  private forgetSpellings(mount: Mount, asked: SpelledMap<true>, path: string): void {
    const others = asked.spellings(path).flatMap((tree) => asked.subtree(tree));
    asked.forgetTree(path);
    for (const dir of asked.spellings(parentOf(path))) mount.lists.delete(dir);
    for (const other of others) {
      mount.attrs.delete(other);
      mount.lists.delete(other);
    }
    if (others.length > 0) this.deps.changed?.(...others);
  }

  async getattr(
    mount: Mount,
    path: string,
    rel: string,
    straight: boolean,
    settled = false,
    keys?: PathKeys
  ): Promise<DriverAttr> {
    const under = keys?.parent;
    for (let round = 1; ; round++) {
      if (mount.conn.failure) throw mount.conn.failure;
      if (settled) await this.committing.get(path)?.done.catch(() => undefined);
      const cached = mount.attrs.get(path);
      const known = cached && (under === undefined || cached.under === under);
      if (known && cached.expires > Date.now()) return cached.value;
      const seen = mount.epoch;
      mount.asked?.set(path, true);
      const session = this.sessions.get(path);
      const call = { op: 'getattr' as const, path: rel };
      const attr = (await this.ask(mount, call, straight, [], keys)) as DriverAttr;
      if (mount.epoch !== seen) {
        const moved = this.sessions.get(path) !== session || this.committing.has(path);
        if (settled && moved && round < SETTLE_ROUNDS) continue;
        return attr;
      }
      const ttl = mount.caps.attrTtl ?? 1000;
      if (ttl > 0) mount.attrs.set(path, { value: attr, expires: Date.now() + ttl, under });
      return attr;
    }
  }

  private readonly madeAt = new Map<string, number>();

  noteMade(path: string, ino: number): void {
    this.madeAt.delete(path);
    this.madeAt.set(path, ino);
    if (this.madeAt.size > MADE_KEPT) this.madeAt.delete(this.madeAt.keys().next().value as string);
  }

  wasMade(path: string, ino: number): boolean {
    return this.madeAt.get(path) === ino;
  }

  keyedAt(path: string): boolean {
    const found = this.locate(path);
    return found !== undefined && checksKeys(found.mount);
  }

  mountedExtent(path: string, ino: number): Promise<MountedFileExtent | undefined> | undefined {
    const found = this.locate(path);
    if (!found) return undefined;
    const { mount, rel } = found;
    const dev = mount.dev;
    return this.getattr(mount, path, rel, false, true).then(
      (attr) =>
        !attr.pathIno && attr.ino === ino && this.locate(path)?.mount === mount && mount.dev === dev
          ? { dev, size: this.unstored(path)?.size ?? attr.size }
          : undefined,
      () => undefined
    );
  }

  async mkdirAttr(
    mount: Mount,
    path: string,
    rel: string,
    expected: number | string | undefined | null,
    straight: boolean
  ) {
    if (mount.conn.failure) throw mount.conn.failure;
    const hit = mount.attrs.get(path),
      checked = hit?.directoryIdentity;
    if (
      hit &&
      checked &&
      hit.expires > Date.now() &&
      checked.dev === mount.dev &&
      checked.id === (hit.value.directoryKey ?? hit.value.ino) &&
      (expected === null || expected === checked.id)
    )
      return hit.value;
    const epoch = mount.epoch;
    mount.asked?.set(path, true);
    const value = (await this.ask(mount, { op: 'getattr', path: rel }, straight)) as DriverAttr;
    const id = value.directoryKey ?? value.ino,
      ttl = mount.caps.attrTtl ?? 1000;
    if (epoch === mount.epoch && value.kind === 'directory' && id !== undefined && ttl > 0) {
      mount.attrs.set(path, {
        value,
        expires: Date.now() + ttl,
        directoryIdentity: { dev: mount.dev, id },
      });
    }
    return value;
  }

  async readdir(
    mount: Mount,
    path: string,
    rel: string,
    straight: boolean,
    keys?: PathKeys
  ): Promise<DriverEntry[]> {
    if (mount.conn.failure) throw mount.conn.failure;
    const of = keys?.directory;
    const cached = mount.lists.get(path);
    const known = cached && (of === undefined || cached.of === of);
    if (known && cached.expires > Date.now()) return cached.value;
    mount.asked?.set(path, true);
    const entries = (await this.ask(
      mount,
      { op: 'readdir', path: rel },
      straight,
      [],
      keys
    )) as DriverEntry[];
    if (mount.asked) for (const { name } of entries) mount.asked.set(joinName(path, name), true);
    const ttl = mount.caps.entryTtl ?? mount.caps.attrTtl ?? 1000;
    if (ttl > 0) mount.lists.set(path, { value: entries, expires: Date.now() + ttl, of });
    return entries;
  }

  async statfs(path: string): Promise<{ quota: number; usage: number } | undefined> {
    const found = this.locate(normalizePath(path));
    if (!found) return undefined;
    const st = (await found.mount.conn.call({ op: 'statfs' })) as DriverStatfs | null;
    if (!st) return { quota: 0, usage: 0 };
    return { quota: st.blocks * st.bsize, usage: (st.blocks - st.bfree) * st.bsize };
  }

  wrap(base: KernelFs): KernelFs {
    base.crossings?.((path) => this.locate(normalizePath(path)) !== undefined);
    return new MountFs(this, base);
  }
}

type Located = { mount: Mount; rel: string };

function noteExtent(extents: Array<[number, number]>, from: number, to: number): void {
  const last = extents.at(-1);
  if (last && from <= last[1] && to >= last[0]) {
    last[0] = Math.min(last[0], from);
    last[1] = Math.max(last[1], to);
  } else extents.push([from, to]);
}

type Relinkable = (...args: unknown[]) => Promise<unknown>;

const RELINKED: ReadonlyArray<readonly [string, readonly number[]]> = [
  ['readFileBuffer', [0]],
  ['writeFile', [0]],
  ['pread', [0]],
  ['pwrite', [0]],
  ['append', [0]],
  ['truncate', [0]],
  ['lstat', [0]],
  ['stat', [0]],
  ['readdir', [0]],
  ['readdirStat', [0]],
  ['mkdir', [0]],
  ['rm', [0]],
  ['rename', [0, 1]],
  ['symlink', [1]],
  ['readlink', [0]],
  ['chown', [0]],
  ['chmod', [0]],
  ['utimes', [0]],
  ['lutimes', [0]],
];

const NAMED: ReadonlyArray<readonly [string, readonly number[]]> = [
  ...RELINKED.filter(([name]) => name !== 'symlink'),
  ['symlink', [0, 1]],
  ['readFile', [0]],
  ['copyFile', [0, 1]],
  ['createExclusive', [0]],
  ['link', [0, 1]],
  ['realpath', [0]],
  ['linkEntryStat', [0]],
  ['chmodIdentified', [0]],
];

class MountFs implements KernelFs {
  private readonly table: MountTable;
  private readonly base: KernelFs;
  private readonly rejectLinks: boolean;

  readonly bindsFiles?: true;

  constructor(table: MountTable, base: KernelFs, rejectLinks = false) {
    this.table = table;
    this.base = base;
    this.rejectLinks = rejectLinks;
    if (base.bindsFiles) this.bindsFiles = true;
  }

  bindsDirectory(path: string): boolean {
    return this.base.chmodDirectory !== undefined || this.at(path) !== undefined;
  }

  async statDirectory(ref: object): Promise<FsStat | undefined> {
    return directoryRefs.has(ref) ? undefined : this.base.statDirectory?.(ref);
  }

  chmodsByPath(path: string): boolean {
    const found = this.at(path);
    return found !== undefined && !found.mount.caps.checkedChmod;
  }

  async chmodDirectory(
    ref: object,
    mode: DirectoryMode,
    named?: DirectoryEntry
  ): Promise<string | undefined> {
    const opened = directoryRefs.get(ref);
    if (!opened) return this.base.chmodDirectory?.(ref, mode, named);
    return this.chmodMounted(opened, mode, named);
  }

  async chmodIdentified(path: string, mode: number, expected: CheckedDirectory): Promise<boolean> {
    const opened = directoryRefs.get(expected[directoryRef] ?? {});
    if (opened) {
      const unknown = expected.pathIno && !expected.keyed;
      const known = unknown ? { ...opened, opened: undefined } : opened;
      return (await this.chmodMounted(known, () => mode)) !== undefined;
    }
    const real = await this.follow(path);
    if (this.chmodsByPath(real)) return false;
    if (this.at(real)) throw errnoError('ENOTSUP', path);
    if (!this.base.chmodIdentified) return false;
    return this.base.chmodIdentified(real, mode, expected);
  }

  private async chmodMounted(
    { mount, dev, path: openedAt, opened }: MountedDirectory,
    mode: DirectoryMode,
    named: DirectoryEntry = { path: openedAt }
  ): Promise<string | undefined> {
    if (!mount.caps.chmod || !mount.caps.checkedChmod) return undefined;
    const path = normalizePath(named.path);
    for (let attempt = 1; ; attempt++) {
      const found = this.at(path);
      if (found?.mount !== mount || mount.dev !== dev) throw errnoError('ENOENT', path);
      const attr = (await this.ask(mount, { op: 'getattr', path: found.rel })) as DriverAttr;
      const same = sameDirectory(opened, attr);
      if (attr.kind !== 'directory' || same === false) throw errnoError('ENOENT', path);
      const wanted = mode(statOf(attr, path, mount), path);
      this.writable(mount, path);
      const id = boundId(attr);
      if (!same || id === undefined) throw errnoError('ENOTSUP', path);
      try {
        await this.setPermissions(found, path, { mode: wanted }, 'chmod', { id, attr });
        return path;
      } catch (err) {
        if ((err as { code?: unknown }).code !== 'ESTALE' || attempt >= STALE_RETRIES) throw err;
      }
    }
  }

  static {
    const proto = MountFs.prototype as unknown as Record<string, Relinkable>;
    for (const [name, at] of RELINKED) {
      const run = proto[name] as Relinkable;
      proto[name] = async function (this: MountFs, ...args: unknown[]) {
        try {
          return await run.apply(this, args);
        } catch (err) {
          const moved = await this.relinked(err, args, at);
          if (!moved) throw err;
          const again = (this as unknown as Record<string, Relinkable>)[name] as Relinkable;
          return again.apply(this, moved).catch((failed: unknown) => {
            throw acrossLink(failed);
          });
        }
      };
    }
    for (const [name, at] of NAMED) {
      const run = proto[name] as Relinkable;
      proto[name] = async function (this: MountFs, ...args: unknown[]) {
        for (const i of at) if (!namesItself(args[i] as string)) throw nameError(args[i] as string);
        return run.apply(this.viewFor(args, at), args);
      };
    }
  }

  private refusing: MountFs | undefined;

  private viewFor(args: readonly unknown[], at: readonly number[]): MountFs {
    if (this.rejectLinks || !refusesLinks(args)) return this;
    if (!at.some((i) => this.at(args[i] as string))) return this;
    this.refusing ??= new MountFs(this.table, this.base, true);
    return this.refusing;
  }

  private async relinked(
    err: unknown,
    args: unknown[],
    at: readonly number[]
  ): Promise<unknown[] | undefined> {
    if ((err as { code?: unknown } | null)?.code !== 'ENOTDIR') return undefined;
    const moved = [...args];
    let changed = false;
    for (const i of at) {
      const path = args[i];
      if (typeof path !== 'string' || !this.at(path)) continue;
      const named = await this.named(path).catch(() => undefined);
      if (named === undefined || named === normalizePath(path)) continue;
      if (this.rejectLinks) throw errnoError('ELOOP', path);
      moved[i] = named;
      changed = true;
    }
    return changed ? moved : undefined;
  }

  private ask(mount: Mount, call: DriverCall, keys?: PathKeys): Promise<unknown> {
    return this.table.ask(mount, call, this.rejectLinks, [], keys);
  }

  private async keysAt({ mount, rel }: Located): Promise<PathKeys | undefined> {
    let keys: PathKeys | undefined;
    for (const at of rel === '/' ? [] : chain(parentOf(rel))) {
      const path = normalizePath(`${mount.target}/${at}`);
      const attr = await this.table.getattr(mount, path, at, true, false, keys);
      if (attr.kind !== 'directory' || attr.directoryKey === undefined) return undefined;
      keys = { parent: attr.directoryKey };
    }
    return keys;
  }

  private async attrOf(found: Located, real: string, settled = false): Promise<DriverAttr> {
    const { mount, rel } = found;
    const get = (keys?: PathKeys) =>
      this.table.getattr(mount, real, rel, this.rejectLinks, settled, keys);
    if (!this.rejectLinks || !checksKeys(mount)) return get();
    for (let tries = 1; tries < STALE_RETRIES; tries++) {
      try {
        return await get(await this.keysAt(found));
      } catch (err) {
        if (!isOutdated(err)) throw err;
      }
    }
    return get();
  }

  private async wayTo(
    { mount, rel }: Located,
    real: string,
    may: Reach | undefined
  ): Promise<Way | undefined> {
    if (!may || !this.rejectLinks || !checksKeys(mount)) return undefined;
    const outside = mount.target === '/' ? [] : await this.ancestry(parentOf(mount.target));
    const way: Way = { above: outside.filter((perm) => perm !== undefined) };
    for (const at of rel === '/' ? [] : chain(parentOf(rel))) {
      const path = normalizePath(`${mount.target}/${at}`);
      const attr = await this.table.getattr(mount, path, at, true, false, keysOf(way));
      if (attr.kind !== 'directory') throw outdated(real);
      if (attr.directoryKey === undefined) throw errnoError('ENOTSUP', path);
      way.above.push(permOf(statOf(attr, path, mount)));
      way.parent = attr.directoryKey;
    }
    return way;
  }

  private settle(
    { above }: Way,
    may: Reach,
    { mount }: Located,
    real: string,
    attr?: DriverAttr
  ): void {
    const st = attr && this.shown(real, statOf(attr, real, mount));
    const link = attr?.kind === 'symlink' ? '' : undefined;
    const inherited = above.at(-1) as Perm;
    const last: Perm = st ? { ...permOf(st, link), ino: st.ino, there: true } : inherited;
    if (may([...above, last], real)) return;
    this.table.forget(mount, mount.target);
    throw outdated(real);
  }

  private async attrAt(
    found: Located,
    real: string,
    may: Reach | undefined,
    way: Way | undefined
  ): Promise<DriverAttr> {
    if (!way) return this.attrOf(found, real, true);
    const { mount, rel } = found;
    const attr = await this.table.getattr(mount, real, rel, true, true, keysOf(way));
    if (may) this.settle(way, may, found, real, attr);
    return attr;
  }

  private async openAt(
    found: Located,
    real: string,
    may: Reach | undefined,
    flags: {
      write: boolean;
      create: boolean;
      truncate: boolean;
      exclusive?: boolean;
      ifMatch?: string;
    },
    owner?: DriverOwner
  ): Promise<number> {
    const { mount, rel } = found;
    const way = await this.wayTo(found, real, may);
    if (way && may && flags.create) this.settle(way, may, found, real);
    const cut = way !== undefined && flags.truncate;
    const call = { op: 'open' as const, path: rel, exclusive: false, ...flags, ...owner };
    const fh = (await this.ask(
      mount,
      { ...call, truncate: flags.truncate && !cut },
      keysOf(way)
    )) as number;
    if (!way || !may) return fh;
    try {
      const attr = (await mount.conn.call({ op: 'opened', fh })) as DriverAttr;
      this.settle(way, may, found, real, attr);
      if (cut && attr.size > 0) await mount.conn.call({ op: 'set-opened', fh, size: 0 });
      return fh;
    } catch (err) {
      await mount.conn.call({ op: 'release', fh }).catch(() => undefined);
      throw err;
    }
  }

  private at(path: string): Located | undefined {
    return this.table.locate(normalizePath(path));
  }

  private writable(mount: Mount, path: string): void {
    if (readonly(mount)) throw errnoError('EROFS', path);
  }

  private async through(path: string): Promise<string> {
    const real = normalizePath(path);
    if (this.at(real)) return real;
    try {
      await this.base.stat(parentOf(real));
      return real;
    } catch (err) {
      const moved = redirectOf(err);
      return moved ? normalizePath(moved.to + real.slice(moved.of.length)) : real;
    }
  }

  private async renameKeys(
    ends: readonly Located[],
    paths: readonly string[],
    may: Reach | undefined
  ): Promise<PathKeys | undefined> {
    const keys: string[] = [];
    for (const [i, found] of ends.entries()) {
      const real = paths[i] as string;
      const way = await this.wayTo(found, real, may);
      if (!way || !may) return undefined;
      const attr = await this.attrAt(found, real, undefined, way).catch((err: unknown) => {
        if (i === 0 || (err as { code?: unknown }).code !== 'ENOENT') throw err;
        return undefined;
      });
      this.settle(way, may, found, real, attr);
      keys.push(way.parent as string);
    }
    const [fromParent, toParent] = keys as [string, string];
    return { fromParent, toParent };
  }

  private async setOpened(
    found: Located,
    real: string,
    may: Reach | undefined,
    change: { size?: number; mtime?: number }
  ): Promise<void> {
    const { conn } = found.mount;
    const flags = { write: true, create: false, truncate: false };
    const fh = await this.openAt(found, real, may, flags);
    try {
      await conn.call({ op: 'set-opened', fh, ...change });
    } finally {
      await conn.call({ op: 'release', fh });
    }
  }

  private async across(from: string, to: string, redirects: number): Promise<[string, string]> {
    const moved: [string, string] = [await this.through(from), await this.through(to)];
    const same = moved[0] === normalizePath(from) && moved[1] === normalizePath(to);
    if (same || redirects >= MAX_LINKS) throw errnoError('EXDEV', `${from} -> ${to}`);
    return moved;
  }

  private async based<T>(
    paths: string[],
    redirects: number,
    run: () => Promise<T>,
    again: (moved: string[], redirects: number) => Promise<T>
  ): Promise<T> {
    try {
      return await run();
    } catch (err) {
      const moved = redirectOf(err);
      if (!moved) throw err;
      if (redirects >= MAX_LINKS) throw errnoError('ELOOP', paths[0] as string);
      const at = paths.map((path) => {
        const real = normalizePath(path);
        return within(real, moved.of)
          ? normalizePath(moved.to + real.slice(moved.of.length))
          : real;
      });
      return again(at, redirects + 1).catch((failed: unknown) => {
        throw acrossLink(failed);
      });
    }
  }

  private async follow(path: string, hops = 0, create = false, may?: Reach): Promise<string> {
    const found = this.at(path);
    if (!found) return path;
    const real = normalizePath(path);
    let attr: DriverAttr;
    try {
      attr = await this.attrOf(found, real);
    } catch (err) {
      if (create && (err as { code?: unknown }).code === 'ENOENT') return real;
      throw err;
    }
    if (attr.kind !== 'symlink') return real;
    if (this.rejectLinks) throw errnoError('ELOOP', path);
    if (hops >= MAX_LINKS) throw errnoError('ELOOP', path);
    const target = (await this.ask(found.mount, { op: 'readlink', path: found.rel })) as string;
    return this.follow(this.base.resolvePath(parentOf(real), target), hops + 1, create);
  }

  private async driverOwner(
    found: Located,
    real: string,
    owner: NewOwner | undefined,
    directory: boolean
  ): Promise<DriverOwner | undefined> {
    const { mount, rel } = found;
    if (!owner) return undefined;
    let mode = closesOther(mount, owner.mode) ? owner.mode & ~OTHER_BITS : owner.mode;
    if (!mount.owners || !mount.caps.owners) return mode === undefined ? undefined : { mode };
    const dir = parentOf(real);
    const above = statOf(
      await this.table.getattr(mount, dir, parentOf(rel), this.rejectLinks),
      dir,
      mount
    );
    const setgid = (above.mode & S_ISGID) !== 0;
    if (directory && setgid) mode = (mode ?? 0o755) | S_ISGID;
    return {
      uid: owner.uid,
      gid: setgid ? (above.gid as number) : owner.gid,
      ...(mode !== undefined ? { mode } : {}),
    };
  }

  resolvePath(base: string, path: string): string {
    return this.base.resolvePath(base, path);
  }

  async readFile(path: string, names?: true): Promise<string> {
    return decodeText(await this.readFileBuffer(path), names);
  }

  async readFileBuffer(path: string, options?: BoundOptions, redirects = 0): Promise<Uint8Array> {
    if (options?.bound) return this.base.readFileBuffer(path, options);
    const may = options?.[reach];
    const real = await this.follow(path, 0, false, may);
    const found = this.at(real);
    if (!found) {
      return this.based(
        [real],
        redirects,
        () => this.base.readFileBuffer(real, options),
        ([to], n) => this.readFileBuffer(to as string, options, n)
      );
    }
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.readWhole(found, real, may);
      } catch (err) {
        if ((err as { code?: unknown }).code !== 'ESTALE' || attempt >= STALE_RETRIES) throw err;
        this.table.forget(found.mount, real);
      }
    }
  }

  private async readWhole(found: Located, real: string, may?: Reach): Promise<Uint8Array> {
    const { mount } = found;
    if (this.table.unstored(real)?.size === 0) return new Uint8Array(0);
    await this.table.commit(real);
    const attr = await this.attrAt(found, real, may, await this.wayTo(found, real, may));
    if (attr.kind === 'directory') throw errnoError('EISDIR', real);
    if (mount.maxFile > 0 && attr.size > mount.maxFile) {
      throw errnoError('EFBIG', `${real} is larger than this mount's maxfile (${mount.maxFile})`);
    }
    const fh = await this.openAt(found, real, may, READING);
    const chunk = mount.caps.maxIo ?? DEFAULT_IO;
    const out = new Gathered(attr.size);
    try {
      for (;;) {
        const bytes = (await mount.conn.call({
          op: 'read',
          fh,
          offset: out.length,
          size: chunk,
        })) as Uint8Array;
        if (bytes.length === 0) break;
        out.add(bytes);
        if (bytes.length < chunk && out.length >= attr.size) break;
      }
    } finally {
      await mount.conn.call({ op: 'release', fh });
    }
    return out.whole;
  }

  async writeFile(
    path: string,
    content: Uint8Array | string,
    owner?: NewOwner,
    options?: BoundOptions,
    redirects = 0
  ): Promise<void> {
    if (options?.bound) return this.base.writeFile(path, content, owner, options);
    const may = options?.[reach];
    const real = await this.follow(path, 0, true, may);
    const found = this.at(real);
    if (!found) {
      const write = () => this.base.writeFile(real, content, owner, options);
      return this.based([real], redirects, write, ([to], n) =>
        this.writeFile(to as string, content, owner, options, n)
      );
    }
    const { mount } = found;
    this.writable(mount, real);
    if (owner?.fifo) return this.mkfifo(found, real, owner);
    const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
    if (mount.maxFile > 0 && bytes.length > mount.maxFile) {
      throw errnoError(
        'EFBIG',
        `${real} would be larger than this mount's maxfile (${mount.maxFile})`
      );
    }
    const made = owner?.existing ? undefined : await this.driverOwner(found, real, owner, false);
    if (made && closesOther(mount, owner?.mode))
      await this.createMounted(found, real, owner).catch((err: unknown) => {
        if ((err as { code?: unknown }).code !== 'EEXIST') throw err;
      });
    for (let attempt = 1; ; attempt++) {
      try {
        const making = owner?.existing !== true;
        return await this.writeWhole(found, real, bytes, {
          made,
          making,
          fresh: owner?.fresh,
          may,
        });
      } catch (err) {
        if ((err as { code?: unknown }).code !== 'ESTALE' || attempt >= STALE_RETRIES) throw err;
      }
    }
  }

  private async mkfifo(found: Located, real: string, owner: NewOwner): Promise<void> {
    const { mount, rel } = found;
    if (!mount.caps.fifos) throw errnoError('EPERM', `${real}: this mount has no FIFOs`);
    const made = await this.driverOwner(found, real, owner, false);
    await this.table.commit(real);
    this.table.forget(mount, real);
    try {
      await this.ask(mount, { op: 'mkfifo', path: rel, ...made });
      await this.closeNew(found, real, owner.mode);
    } finally {
      this.table.forget(mount, real);
    }
  }

  private async writeWhole(
    found: Located,
    real: string,
    bytes: Uint8Array,
    {
      made,
      making,
      fresh: only,
      may,
    }: {
      made?: DriverOwner | undefined;
      making: boolean;
      fresh?: boolean | undefined;
      may?: Reach | undefined;
    }
  ) {
    const { mount } = found;
    await this.table.commit(real);
    this.table.forget(mount, real);
    const keyed = may !== undefined && checksKeys(mount) && this.rejectLinks;
    const create = making && (!keyed || only === true);
    const flags = { write: true, create, truncate: true, exclusive: keyed && create };
    const fh = await this.openAt(found, real, may, flags, made).catch((err: unknown) => {
      const { code } = err as { code?: unknown };
      const other = keyed && making && code === (create ? 'EEXIST' : 'ENOENT');
      throw other ? outdated(real) : err;
    });
    const chunk = mount.caps.maxIo ?? DEFAULT_IO;
    try {
      for (let offset = 0; offset < bytes.length; offset += chunk) {
        const part = fresh(bytes, offset, offset + chunk);
        await mount.conn.call({ op: 'write', fh, offset, bytes: part }, [part.buffer]);
      }
    } finally {
      await mount.conn.call({ op: 'release', fh });
      this.table.forget(mount, real);
    }
  }

  async pread(
    path: string,
    offset: number,
    length: number,
    version?: string,
    options?: BoundOptions,
    redirects = 0
  ): Promise<Uint8Array> {
    if (options?.bound && this.base.pread)
      return this.base.pread(path, offset, length, version, options);
    const gone =
      (at: string) =>
      (err: unknown): never => {
        const stale = version !== undefined && (err as { code?: unknown }).code === 'ENOENT';
        throw stale ? errnoError('ESTALE', `${at} is gone from the host`) : err;
      };
    const may = options?.[reach];
    const real = await this.follow(path, 0, false, may).catch(gone(path));
    const found = this.at(real);
    const { pread } = this.base;
    if (!found && pread) {
      return this.based(
        [real],
        redirects,
        () => pread.call(this.base, real, offset, length, version, options),
        ([to], n) => this.pread(to as string, offset, length, version, options, n)
      );
    }
    if (!found) return (await this.base.readFileBuffer(real)).slice(offset, offset + length);
    const { mount } = found;
    const attr = await this.wayTo(found, real, may)
      .then((way) => this.attrAt(found, real, undefined, way))
      .catch(gone(real));
    if (attr.kind === 'directory') throw errnoError('EISDIR', real);
    if (offset >= (this.table.unstored(real)?.size ?? Number.POSITIVE_INFINITY))
      return new Uint8Array(0);
    await this.table.commitOverlapping(real, offset, length);
    const same = { ...READING, ...(version !== undefined ? { ifMatch: version } : {}) };
    const fh = await this.openAt(found, real, may, same).catch(gone(real));
    const chunk = mount.caps.maxIo ?? DEFAULT_IO;
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (total < length) {
        const bytes = (await mount.conn.call({
          op: 'read',
          fh,
          offset: offset + total,
          size: Math.min(chunk, length - total),
        })) as Uint8Array;
        if (bytes.length === 0) break;
        chunks.push(bytes);
        total += bytes.length;
      }
    } finally {
      await mount.conn.call({ op: 'release', fh });
    }
    return concat(chunks, total);
  }

  private fits(mount: Mount, real: string, end: number): void {
    if (mount.maxFile > 0 && end > mount.maxFile) {
      throw errnoError(
        'EFBIG',
        `${real} would be larger than this mount's maxfile (${mount.maxFile})`
      );
    }
  }

  async append(
    path: string,
    bytes: Uint8Array,
    options?: PwriteOptions,
    redirects = 0
  ): Promise<number> {
    const { append } = this.base;
    if (options?.bound && append) return append.call(this.base, path, bytes, options);
    const real = await this.follow(path, 0, true);
    if (!this.at(real) && append) {
      return this.based(
        [real],
        redirects,
        () => append.call(this.base, real, bytes, options),
        ([to], n) => this.append(to as string, bytes, options, n)
      );
    }
    throw errnoError('ENOTSUP', `${real}: appended by position on a mount`);
  }

  pwrite(
    path: string,
    offset: number,
    bytes: Uint8Array,
    transfer = false,
    options?: PwriteOptions,
    redirects = 0
  ): Promise<void> {
    return this.table.changing(path, () =>
      this.put(path, offset, bytes, transfer, options, redirects)
    );
  }

  private async put(
    path: string,
    offset: number,
    bytes: Uint8Array,
    transfer: boolean,
    options: PwriteOptions | undefined,
    redirects: number
  ): Promise<void> {
    const { pwrite } = this.base;
    if (options?.bound && pwrite)
      return pwrite.call(this.base, path, offset, bytes, false, options);
    const may = options?.[reach];
    const real = await this.follow(path, 0, true, may);
    const found = this.at(real);
    if (!found && pwrite) {
      return this.based(
        [real],
        redirects,
        () => pwrite.call(this.base, real, offset, bytes, false, options),
        ([to], n) => this.pwrite(to as string, offset, bytes, transfer, options, n)
      );
    }
    if (!found)
      return this.base.writeFile(
        real,
        spliced(await this.base.readFileBuffer(real), offset, bytes)
      );
    const { mount, rel } = found;
    this.writable(mount, real);
    this.fits(mount, real, offset + bytes.length);
    this.table.forget(mount, real);
    if (mount.caps.sessions) {
      const session = this.table.session(mount, real, rel, this.rejectLinks);
      const end = offset + bytes.length;
      await this.table.during(session, (fh) => this.writeRuns(mount, fh, offset, bytes, transfer));
      noteExtent(session.extents, offset, end);
      if (session.cut) session.cut = { size: Math.max(session.cut.size, end), at: Date.now() };
      this.table.forget(mount, real);
      return;
    }
    const create = options?.create !== false && !(may && checksKeys(mount));
    const fh = await this.openAt(found, real, may, { write: true, create, truncate: false });
    try {
      await this.writeRuns(mount, fh, offset, bytes, transfer);
    } finally {
      await mount.conn.call({ op: 'release', fh });
      this.table.forget(mount, real);
    }
  }

  private async writeRuns(
    mount: Mount,
    fh: number,
    offset: number,
    bytes: Uint8Array,
    transfer: boolean
  ): Promise<void> {
    const chunk = mount.caps.maxIo ?? DEFAULT_IO;
    for (let at = 0; at < bytes.length; at += chunk) {
      const part = handed(bytes, transfer, chunk) ? bytes : fresh(bytes, at, at + chunk);
      await mount.conn.call({ op: 'write', fh, offset: offset + at, bytes: part }, [part.buffer]);
    }
  }

  truncate(path: string, size: number, options?: TruncateOptions, redirects = 0): Promise<void> {
    return this.table.changing(path, () => this.resize(path, size, options, redirects));
  }

  private async resize(
    path: string,
    size: number,
    options: TruncateOptions | undefined,
    redirects: number
  ): Promise<void> {
    const { truncate } = this.base;
    if (options?.bound && truncate) return truncate.call(this.base, path, size, options);
    const may = options?.[reach];
    const real = await this.follow(path, 0, false, may);
    const found = this.at(real);
    if (!found && truncate) {
      return this.based(
        [real],
        redirects,
        () => truncate.call(this.base, real, size, options),
        ([to], n) => this.truncate(to as string, size, options, n)
      );
    }
    const grow = options?.grow && { grow: true as const };
    if (grow && !found?.mount.caps.growth) {
      if ((await this.stat(real)).size >= size) return;
      throw errnoError('ENOTSUP', real);
    }
    if (!found?.mount.caps.ranges) {
      return this.writeFile(real, resized(await this.readFileBuffer(real), size));
    }
    const { mount, rel } = found;
    this.writable(mount, real);
    this.fits(mount, real, size);
    this.table.forget(mount, real);
    if (!grow && this.table.cuts(mount, real)) {
      await this.table
        .cut(mount, real, rel, size, this.rejectLinks)
        .finally(() => this.table.forget(mount, real));
      return;
    }
    const session = this.table.writing(real);
    if (session) session.truncated = true;
    const resize = async () =>
      (await this.wayTo(found, real, may))
        ? this.setOpened(found, real, may, { size })
        : this.ask(mount, { op: 'setattr', path: rel, size, ...grow });
    try {
      await (session ? this.table.during(session, resize) : resize());
    } finally {
      this.table.forget(mount, real);
    }
  }

  async exists(path: string, options?: Reaching, redirects = 0): Promise<boolean> {
    if (!this.at(path)) {
      return this.based(
        [path],
        redirects,
        () => this.base.exists(path, options),
        ([to], n) => this.exists(to as string, options, n)
      );
    }
    try {
      await this.stat(path, options);
      return true;
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return false;
      throw err;
    }
  }

  async copyFile(from: string, to: string, options: CopyOptions, redirects = 0): Promise<void> {
    const named = normalizePath(from);
    const source = this.rejectLinks ? named : await realTarget(this, named);
    const a = this.at(source);
    const b = this.at(to);
    const copy = this.base.copyFile?.bind(this.base);
    if (!a && !b && copy) {
      return this.based(
        [source, to],
        redirects,
        () => copy(source, to, options),
        ([f, t], n) => this.copyFile(f as string, t as string, options, n)
      );
    }
    if (a?.mount !== b?.mount) throw errnoError('EXDEV', `${from} -> ${to}`);
    if (a && !options.exclusive) this.writable(a.mount, normalizePath(to));
    return copyByBytes(this, source, to, options);
  }

  private async asked(
    path: string,
    owner: NewOwner | undefined,
    make: (owner: NewOwner | undefined) => Promise<void>
  ): Promise<void> {
    if (!owner?.unasked) return make(owner);
    const { unasked, ...rest } = owner;
    const { unsettled } = this.table;
    const opens = this.at(path) || !this.base.peered?.() ? undefined : rest.mode;
    let made: number | undefined;
    const numbered = (ino: number) => {
      made = ino;
    };
    const open = async (at: string) => {
      if (opens === undefined || made === undefined) return;
      await this.chmod(at, opens, true, { [reach]: reachSame(made) });
    };
    unsettled.add(path, unasked, opens === undefined ? {} : { opens, open });
    try {
      await make(opens === undefined ? rest : { ...rest, mode: opens & OWN_BITS, numbered });
    } catch (err) {
      await unsettled.settle(unasked.id, true);
      throw err;
    }
    await unsettled.made(unasked);
  }

  private async askedMode(path: string, mode: number, set: () => Promise<void>): Promise<void> {
    try {
      await set();
    } catch (err) {
      const { unsettled } = this.table;
      const refused = UNSTORED.has((err as { code?: string }).code ?? '');
      if (refused && unsettled.has(path) && unsettled.opensAt(path) === undefined)
        await this.base.keepRights?.(path, { mode }, true);
      throw err;
    }
  }

  private shown(path: string, st: FsStat): FsStat {
    const { unsettled } = this.table;
    const real = normalizePath(path);
    if (!unsettled.has(real)) return st;
    const opens = unsettled.opensAt(real);
    return {
      ...st,
      ...(opens !== undefined && { mode: (st.mode & ~0o7777) | opens }),
      [UNSETTLED]: true,
    };
  }

  createExclusive(path: string, owner?: NewOwner, into?: CheckedParent): Promise<void> {
    return this.asked(path, owner, (given) => this.makeExclusive(path, given, into));
  }

  private async makeExclusive(
    path: string,
    owner?: NewOwner,
    into?: CheckedParent,
    redirects = 0
  ): Promise<void> {
    const real = normalizePath(path);
    const found = this.at(real);
    if (found) return this.createMounted(found, real, owner, into);
    if (into) await this.entryParent(real, found, into.parent, into.checkedAs, 'checkedCreate');
    const exclusive = this.base.createExclusive?.bind(this.base);
    if (exclusive) {
      return this.based(
        [path],
        redirects,
        () => exclusive(path, owner, into),
        ([to], n) => {
          this.table.unsettled.moved(real, to as string);
          return this.makeExclusive(to as string, owner, into, n);
        }
      );
    }
    const there = await this.lstat(path).then(
      () => true,
      () => false
    );
    if (there) throw errnoError('EEXIST', path);
    if (into) throw errnoError('ENOTSUP', path);
    await this.writeFile(path, new Uint8Array(0), owner);
  }

  private async createMounted(
    found: Located,
    real: string,
    owner?: NewOwner,
    into?: CheckedParent
  ): Promise<void> {
    const { mount, rel } = found;
    if (rel === '/') throw errnoError('EEXIST', real);
    await this.ask(mount, { op: 'getattr', path: rel }).then(
      () => {
        throw errnoError('EEXIST', real);
      },
      (err: unknown) => {
        if ((err as { code?: string })?.code !== 'ENOENT') throw err;
      }
    );
    this.writable(mount, real);
    if (owner?.fifo && !mount.caps.fifos) throw errnoError('EPERM', real);
    const parentId =
      into && (await this.entryParent(real, found, into.parent, into.checkedAs, 'checkedCreate'));
    if (parentId !== undefined) return this.checkedFile(found, real, parentId, owner);
    if (owner?.fifo) return this.mkfifo(found, real, owner);
    const made = await this.driverOwner(found, real, owner, false);
    const defer = owner?.plainCreate === true && mount.caps.deferredCreate === true;
    await this.table.commit(real);
    this.table.forget(mount, real);
    const may = owner?.[reach];
    const way = await this.wayTo(found, real, may);
    if (way && may) this.settle(way, may, found, real);
    try {
      const call = {
        op: 'open' as const,
        path: rel,
        write: true,
        create: true,
        exclusive: !defer,
        ...(defer ? { newEntry: true as const } : {}),
        truncate: false,
        ...made,
      };
      const fh = await this.ask(mount, call, keysOf(way));
      if (typeof fh !== 'number' || !Number.isSafeInteger(fh) || fh < 0)
        throw errnoError('EIO', real);
      if (way) this.noteMade(mount, real, await mount.conn.call({ op: 'opened', fh }));
      await mount.conn.call({ op: 'release', fh });
      await this.closeNew(found, real, owner?.mode);
    } finally {
      this.table.forget(mount, real);
    }
  }

  private noteMade(mount: Mount, real: string, attr: unknown): void {
    const { ino } = (attr ?? {}) as Partial<DriverAttr>;
    if (checksKeys(mount) && ino !== undefined) this.table.noteMade(real, ino);
  }

  private async checkedFile(
    found: Located,
    real: string,
    parentId: number | string,
    owner?: NewOwner
  ): Promise<void> {
    const { mount, rel } = found,
      made = await this.driverOwner(found, real, owner, false);
    await this.table.commit(real);
    this.table.forget(mount, real);
    try {
      const attr = await this.ask(mount, {
        op: 'create-checked',
        path: rel,
        parentId,
        kind: owner?.fifo ? 'fifo' : 'file',
        ...made,
      });
      this.noteMade(mount, real, attr);
      await this.closeNew(found, real, owner?.mode);
    } finally {
      this.table.forget(mount, real);
    }
  }

  async lstat(path: string, options?: Reaching, redirects = 0, exact = false): Promise<FsStat> {
    return this.shown(path, await this.lookedAt(path, options, redirects, exact));
  }

  private async lookedAt(
    path: string,
    options: Reaching | undefined,
    redirects: number,
    exact: boolean
  ): Promise<FsStat> {
    const found = this.at(path);
    if (!found) {
      return this.based(
        [path],
        redirects,
        () =>
          exact && this.base.linkEntryStat
            ? this.base.linkEntryStat(path, false, options)
            : this.base.lstat(path, options),
        ([to], n) => this.lstat(to as string, options, n, exact)
      );
    }
    const real = normalizePath(path);
    const session = this.table.writing(real);
    if (session?.truncated && !session.cut) await this.table.commit(real);
    const may = options?.[reach];
    const attr = await this.attrAt(found, real, may, await this.wayTo(found, real, may));
    const st = this.statWriting(attr, real, found.mount);
    if (st.keyed && this.table.wasMade(real, st.ino)) st.justMade = true;
    return st;
  }

  private statWriting(attr: DriverAttr, real: string, mount: Mount): FsStat {
    const ends = (this.table.writing(real)?.extents ?? []).map(([, end]) => end);
    const cut = this.table.unstored(real);
    const now = cut
      ? { size: cut.size, mtime: Math.max(attr.mtime, cut.at) }
      : { size: Math.max(attr.size, ...ends) };
    const st = statOf({ ...attr, ...now }, real, mount);
    if (attr.pendingIdentity)
      st[publishForOpen] = async () => {
        const found = this.at(real);
        if (found?.mount !== mount) throw errnoError('ESTALE', real);
        await this.table.commit(real);
        try {
          await this.ask(mount, { op: 'getattr', path: found.rel, forOpen: true });
        } finally {
          this.table.forget(mount, real);
        }
      };
    return st;
  }

  async stat(path: string, options?: BoundOptions, redirects = 0, exact = false): Promise<FsStat> {
    if (options?.bound) return this.base.stat(path, options);
    return this.shown(path, await this.followed(path, options, redirects, exact));
  }

  private async followed(
    path: string,
    options: BoundOptions | undefined,
    redirects: number,
    exact: boolean
  ): Promise<FsStat> {
    const real = await this.follow(path, 0, false, options?.[reach]);
    if (this.at(real)) return this.lstat(real, options, redirects, exact);
    return this.based(
      [real],
      redirects,
      () =>
        exact && this.base.linkEntryStat
          ? this.base.linkEntryStat(real, true, options)
          : this.base.stat(real, options),
      ([to], n) => this.stat(to as string, options, n, exact)
    );
  }

  private async entries(
    path: string,
    may?: Reach
  ): Promise<{ real: string; mount: Mount; list: DriverEntry[] }> {
    const real = await this.follow(path, 0, false, may);
    const found = this.at(real);
    if (!found) throw errnoError('ENOTDIR', real);
    const { mount, rel } = found;
    const way = await this.wayTo(found, real, may);
    const own = way && (await this.attrAt(found, real, may, way));
    const keys = own?.directoryKey === undefined ? undefined : { directory: own.directoryKey };
    const list = await this.table.readdir(mount, real, rel, this.rejectLinks, keys);
    return { real, mount, list };
  }

  async readdir(path: string, options?: Reaching, redirects = 0): Promise<string[]> {
    if (!this.at(path)) {
      return this.based(
        [path],
        redirects,
        async () => (await this.base.readdir(path, options)).filter(namesItself),
        ([to], n) => this.readdir(to as string, options, n)
      );
    }
    return (await this.entries(path, options?.[reach])).list.map((e) => e.name);
  }

  async readdirStat(
    path: string,
    options?: Reaching,
    redirects = 0
  ): Promise<Array<[string, FsStat | null]>> {
    if (!this.at(path)) {
      return this.based(
        [path],
        redirects,
        async () =>
          (await this.base.readdirStat(path, options)).filter(([name]) => namesItself(name)),
        ([to], n) => this.readdirStat(to as string, options, n)
      );
    }
    const { real, mount, list } = await this.entries(path, options?.[reach]);
    return Promise.all(
      list.map(async (entry): Promise<[string, FsStat | null]> => {
        const child = normalizePath(`${real}/${entry.name}`);
        if (entry.attr && mount.caps.listingStats) {
          return [entry.name, this.statWriting(entry.attr, child, mount)];
        }
        return [entry.name, await this.lstat(child).catch(() => null)];
      })
    );
  }

  mkdir(path: string, options: MkdirOptions = {}): Promise<void> {
    return this.asked(path, options.owner, (owner) =>
      this.makeDirectory(path, owner === options.owner ? options : { ...options, owner })
    );
  }

  private async makeDirectory(path: string, options: MkdirOptions, redirects = 0): Promise<void> {
    const found = this.at(path);
    const parentId =
      options.parent &&
      (await this.entryParent(path, found, options.parent, options.checkedAs, 'checkedMkdir'));
    if (!found) {
      return this.based(
        [path],
        redirects,
        () => this.base.mkdir(path, options),
        ([to], n) => {
          this.table.unsettled.moved(normalizePath(path), to as string);
          return this.makeDirectory(to as string, options, n);
        }
      );
    }
    const { mount, rel } = found;
    const real = normalizePath(path);
    this.writable(mount, real);
    const { owner } = options;
    if (!options.recursive || options.parent) {
      if (rel === '/') throw errnoError('EEXIST', real);
      const made = await this.driverOwner(found, real, owner, true);
      this.forgetMkdir(mount, real, options.checkedAs);
      await this.ask(mount, {
        op: 'mkdir',
        path: rel,
        ...(parentId !== undefined && { parentId }),
        ...made,
      });
      return this.closeNew(found, real, owner?.mode);
    }
    const parts = rel.split('/').filter(Boolean);
    for (let n = 1; n <= parts.length; n++) {
      const sub = `/${parts.slice(0, n).join('/')}`;
      const full = normalizePath(`${mount.target}${sub}`);
      const exists = await this.table
        .getattr(mount, full, sub, this.rejectLinks)
        .catch(() => undefined);
      if (exists?.kind === 'directory') continue;
      if (exists) throw errnoError('ENOTDIR', full);
      const own = n === parts.length ? owner : owner && { ...owner, mode: owner.parents };
      const made = await this.driverOwner({ mount, rel: sub }, full, own, true);
      this.table.forget(mount, full);
      await this.ask(mount, { op: 'mkdir', path: sub, ...made });
      await this.closeNew({ mount, rel: sub }, full, own?.mode);
    }
  }

  private async entryParent(
    path: string,
    found: Located | undefined,
    ref: object,
    caller: CheckedParent['checkedAs'],
    capability: 'checkedCreate' | 'checkedMkdir'
  ): Promise<number | string | undefined> {
    const expected = directoryRefs.get(ref);
    if (!expected && !found) return;
    if (
      !expected ||
      expected.mount !== found?.mount ||
      expected.dev !== found.mount.dev ||
      expected.path !== parentOf(path)
    )
      throw errnoError('ESTALE', path);
    if (found.mount.caps[capability]) {
      if (expected.id === undefined) throw errnoError('ENOTSUP', path);
      return expected.id;
    }
    if (caller === 'report') return;
    if (!caller) throw errnoError('EACCES', path);
    await this.privateMkdirParent(found, expected.id, caller);
  }

  private readonly checkedPrefixes = new WeakMap<
    MkdirGuard,
    { mount: Mount; dev: number; path: string; epoch: number }
  >();

  private forgetMkdir(mount: Mount, path: string, caller: MkdirOptions['checkedAs']) {
    const prefix = typeof caller === 'object' ? this.checkedPrefixes.get(caller) : undefined;
    const seen = mount.epoch;
    this.table.forget(mount, path);
    if (prefix?.mount === mount && prefix.epoch === seen) prefix.epoch = mount.epoch;
  }

  private async privateMkdirParent(
    { mount, rel }: Located,
    id: DriverAttr['ino'] | string,
    caller: MkdirGuard
  ): Promise<void> {
    const parent = parentOf(rel);
    const last = this.checkedPrefixes.get(caller),
      epoch = mount.epoch;
    const next =
      last?.mount === mount &&
      last.epoch === epoch &&
      last.dev === mount.dev &&
      last.path !== parent &&
      last.path === parentOf(parent)
        ? [last.path, parent]
        : chain(parent);
    for (const at of next) {
      const path = normalizePath(mount.target + '/' + at);
      const attr = await this.table.mkdirAttr(
        mount,
        path,
        at,
        at === parent ? id : null,
        this.rejectLinks
      );
      if (
        attr.kind !== 'directory' ||
        (at === parent && id !== undefined && id !== (attr.directoryKey ?? attr.ino))
      )
        throw errnoError('ESTALE', path);
      const st = statOf(attr, path, mount);
      if (st.readonly && at === parent) throw errnoError('EROFS', path);
      const perm = permOf(st);
      if (
        !permits(caller.cred, perm, at === parent ? W_OK | X_OK : X_OK) ||
        (at !== parent &&
          ((perm.uid !== 0 && perm.uid !== caller.cred.euid) ||
            st.mode & 0o002 ||
            (st.mode & 0o020 && !(await caller.privateGroup(perm.gid)))))
      )
        throw errnoError('EACCES', path);
    }
    this.checkedPrefixes.set(caller, { mount, dev: mount.dev, path: parent, epoch });
  }

  private checkAttaching(entry: string, options: { recursive?: boolean; file?: boolean }): void {
    for (const target of this.table.attaching) {
      if (target === entry || (options.recursive && within(target, entry)))
        throw errnoError(options.file ? 'EISDIR' : 'EBUSY', target);
    }
  }

  async rm(path: string, options: RmOptions = {}, redirects = 0): Promise<void> {
    const at = options.recursive || this.table.attaching.size ? await this.named(path) : path;
    return this.removeEntry(at, options, redirects);
  }

  private async removeEntry(path: string, options: RmOptions, redirects = 0): Promise<void> {
    this.checkAttaching(path, options);
    const found = this.at(path);
    if (options.recursive && this.table.under(path) && found?.rel !== '/')
      return this.rmAround(path, options);
    if (!found) {
      return this.based(
        [path],
        redirects,
        () => this.base.rm(path, options),
        ([to], n) => this.rm(to as string, options, n)
      );
    }
    const { mount, rel } = found;
    const real = normalizePath(path);
    if (options.file && rel === '/') throw errnoError('EISDIR', real);
    if (rel === '/' && options.recursive) await this.rmEach(real, mount, rel, options);
    if (rel === '/') throw errnoError('EBUSY', `${real} is a mount point`);
    this.writable(mount, real);
    await this.table.commitUnder(real);
    const may = options[reach];
    const way = await this.wayTo(found, real, may);
    let attr: DriverAttr;
    try {
      attr = await this.table.getattr(mount, real, rel, this.rejectLinks, false, keysOf(way));
    } catch (err) {
      if (options.force && (err as { code?: unknown }).code === 'ENOENT') return;
      throw err;
    }
    if (options.file && attr.kind === 'directory') throw errnoError('EISDIR', real);
    if (way && may) this.settle(way, may, found, real, attr);
    this.table.forget(mount, real);
    if (attr.kind === 'directory' && options.recursive) {
      const { force = false } = options;
      await this.rmEach(real, mount, rel, { recursive: true, force, [reach]: may });
      this.table.forget(mount, real);
    }
    const op = attr.kind === 'directory' ? 'rmdir' : 'unlink';
    await this.ask(mount, { op, path: rel }, keysOf(way));
    this.table.forget(mount, real);
  }

  private async rmEach(real: string, mount: Mount, rel: string, options: RmOptions): Promise<void> {
    let first: unknown;
    for (const entry of await this.table.readdir(mount, real, rel, this.rejectLinks)) {
      await this.removeEntry(joinName(real, entry.name), options).catch((err: unknown) => {
        first ??= err;
      });
    }
    if (first) throw first;
  }

  private async rmAround(
    path: string,
    options: { recursive?: boolean; force?: boolean }
  ): Promise<void> {
    const st = await this.lstat(path);
    if (!st.isDirectory || st.isSymbolicLink) throw errnoError('EBUSY', path);
    let first: unknown;
    for (const name of await this.readdir(path)) {
      await this.removeEntry(joinName(path, name), options).catch((err: unknown) => {
        first ??= err;
      });
    }
    throw first ?? errnoError('EBUSY', `${path} holds a mount point`);
  }

  async mayMatchDirectory(paths: readonly string[], matches: DirectoryMatch): Promise<boolean> {
    if (paths.some((p) => this.at(p))) return true;
    return this.base.mayMatchDirectory?.(paths, matches) ?? true;
  }

  async rename(from: string, to: string, options?: Reaching, redirects = 0): Promise<void> {
    const operand = (path: string, original: string) =>
      original.endsWith('/') && !path.endsWith('/') ? path + '/' : path;
    const source = (path: string) => operand(path, from);
    from = operand(await this.named(from), from);
    to = operand(await this.named(to), to);
    for (const path of [from, to]) {
      const entry = normalizePath(path);
      this.checkAttaching(entry, { recursive: true });
      if (this.table.under(entry)) throw errnoError('EBUSY', entry);
    }
    const moved = () => this.table.unsettled.moved(normalizePath(from), normalizePath(to));
    const a = this.at(from);
    const b = this.at(to);
    if (!a && !b) {
      return this.based(
        [from, to],
        redirects,
        () => this.base.rename(from, to, options).then(moved),
        ([f, t], n) => this.rename(source(f as string), t as string, options, n)
      );
    }
    if (!a || !b) {
      const [f, t] = await this.across(from, to, redirects);
      return this.rename(source(f), t, options, redirects + 1);
    }
    if (a.mount !== b.mount) throw errnoError('EXDEV', `${from} -> ${to}`);
    this.writable(a.mount, normalizePath(to));
    await this.table.commitUnder(from);
    await this.table.commitUnder(to);
    this.table.forget(a.mount, normalizePath(from));
    this.table.forget(a.mount, normalizePath(to));
    try {
      const keys = await this.renameKeys([a, b], [from, to].map(normalizePath), options?.[reach]);
      await this.ask(a.mount, { op: 'rename', from: source(a.rel), to: b.rel }, keys);
      moved();
    } finally {
      this.table.forget(a.mount, normalizePath(from));
      this.table.forget(a.mount, normalizePath(to));
    }
  }

  refreshParentMiss(path: string): boolean {
    return !this.at(path) && (this.base.refreshParentMiss?.(path) ?? false);
  }

  async linkEntryStat(path: string, follow: boolean, options?: Reaching): Promise<FsStat> {
    return follow ? this.stat(path, options, 0, true) : this.lstat(path, options, 0, true);
  }

  links(path: string): boolean {
    const found = this.at(path);
    return found ? found.mount.caps.links === true : mayLink(this.base, path);
  }

  private elsewhere(path: string): Error {
    const mount = this.at(path)?.mount;
    if (mount) this.table.forget(mount, mount.target);
    return errnoError('ELOOP', path);
  }

  private async named(path: string): Promise<string> {
    const at = normalizePath(path);
    const entry = joinName(await realDir(this, parentOf(at)), at.slice(at.lastIndexOf('/') + 1));
    if (this.rejectLinks && entry !== at) throw this.elsewhere(path);
    return entry;
  }

  private async checkedSource(
    mount: Mount,
    path: string,
    rel: string,
    expected: LinkSource
  ): Promise<DriverLinkSource> {
    const attr = (await this.ask(mount, { op: 'getattr', path: rel })) as DriverAttr;
    const st = statOf(attr, path, mount);
    if (attr.ino === undefined) throw errnoError('EPERM', path);
    if (
      st.dev !== expected.dev ||
      st.ino !== expected.ino ||
      st.mode !== expected.mode ||
      st.uid !== expected.uid ||
      st.gid !== expected.gid
    )
      throw errnoError('ESTALE', path);
    const { kind, ino, mode, uid, gid } = attr;
    return {
      kind,
      ino,
      ...(mode !== undefined && { mode }),
      ...(uid !== undefined && { uid }),
      ...(gid !== undefined && { gid }),
    };
  }

  async link(source: string, target: string, follow = false, expected?: LinkSource): Promise<void> {
    const from = follow ? await realTarget(this, normalizePath(source)) : await this.named(source);
    const to = await this.named(target);
    const a = this.at(from);
    const b = this.at(to);
    if (!a && !b) return this.base.link(from, to, false, expected);
    if (!a || !b || a.mount !== b.mount) throw errnoError('EXDEV', `${from} -> ${to}`);
    this.writable(a.mount, normalizePath(to));
    if (a.mount.caps.links) await this.lstat(from);
    if (!a.mount.caps.links) {
      if ((await this.lstat(parentOf(to)).catch(() => undefined))?.readonly) {
        throw errnoError('EROFS', to);
      }
      throw errnoError('EPERM', `${from}: this file system has no hard links`);
    }
    await this.table.commitUnder(from);
    try {
      const checked = expected && (await this.checkedSource(a.mount, from, a.rel, expected));
      await this.ask(a.mount, {
        op: 'link',
        from: a.rel,
        to: b.rel,
        ...(checked && { expected: checked }),
      });
    } finally {
      this.table.forget(a.mount, normalizePath(from));
      this.table.forget(a.mount, normalizePath(to));
    }
  }

  async symlink(target: string, path: string, owner?: NewOwner, redirects = 0): Promise<void> {
    const found = this.at(path);
    if (!found) {
      const make = () => this.base.symlink(target, path, owner);
      return this.based([path], redirects, make, ([to], n) =>
        this.symlink(target, to as string, owner, n)
      );
    }
    this.writable(found.mount, normalizePath(path));
    if (!found.mount.caps.symlinks)
      throw errnoError('EPERM', `${path}: this file system has no symlinks`);
    const link = owner && { uid: owner.uid, gid: owner.gid };
    const made = await this.driverOwner(found, normalizePath(path), link, false);
    this.table.forget(found.mount, normalizePath(path));
    const may = owner?.[reach];
    const way = await this.wayTo(found, normalizePath(path), may);
    if (way && may) this.settle(way, may, found, normalizePath(path));
    await this.ask(found.mount, { op: 'symlink', target, path: found.rel, ...made }, keysOf(way));
  }

  async realpath(path: string, follow: boolean): Promise<string> {
    const { realpath } = this.base;
    if (!this.at(path) && realpath) {
      const real = await realpath.call(this.base, path, follow).catch((err: unknown) => {
        if (redirectOf(err)) return undefined;
        throw err;
      });
      if (real !== undefined && !this.at(real)) return real;
    }
    const real = follow ? await realTarget(this, normalizePath(path)) : await this.named(path);
    if (this.rejectLinks && real !== normalizePath(path)) throw this.elsewhere(path);
    await this.lstat(real);
    return real;
  }

  async hasOwner(path: string): Promise<boolean> {
    if (this.at(path)) return true;
    return (await this.base.hasOwner?.(path)) ?? true;
  }

  async hasMode(path: string): Promise<boolean> {
    if (this.at(path)) return true;
    return (await this.base.hasMode?.(path)) ?? true;
  }

  async ancestry(path: string): Promise<Array<Perm | undefined>> {
    const perms = await this.permsAlong(path);
    const names = chain(normalizePath(path));
    return perms.map((perm, i) =>
      perm && this.table.unsettled.has(names[i] as string)
        ? { ...perm, mode: (perm.mode ?? OWN_BITS) & OWN_BITS }
        : perm
    );
  }

  private async permsAlong(path: string): Promise<Array<Perm | undefined>> {
    const names = chain(normalizePath(path));
    const first = names.findIndex((name) => this.at(name));
    if (first < 0) return ancestryOf(this.base, path);
    const out = first === 0 ? [] : await ancestryOf(this.base, names[first - 1] as string);
    if (out.length < first || out.some((perm) => perm?.link !== undefined)) return out;
    for (const name of names.slice(first)) {
      const st = await this.lstat(name).catch(() => undefined);
      if (!st) break;
      out.push(permOf(st, st.isSymbolicLink ? await this.readlink(name) : undefined));
      if (st.isSymbolicLink) break;
    }
    return out;
  }

  async readlink(path: string, options?: Reaching, redirects = 0): Promise<string> {
    const found = this.at(path);
    if (!found) {
      return this.based(
        [path],
        redirects,
        () => this.base.readlink(path, options),
        ([to], n) => this.readlink(to as string, options, n)
      );
    }
    const may = options?.[reach];
    const way = await this.wayTo(found, normalizePath(path), may);
    if (way && may) this.settle(way, may, found, normalizePath(path));
    const call = { op: 'readlink' as const, path: found.rel };
    return (await this.ask(found.mount, call, keysOf(way))) as string;
  }

  async chown(path: string, change: OwnerChange, redirects = 0): Promise<void> {
    const real = change.follow === false || change.kind === 'new' ? path : await this.follow(path);
    const found = this.at(real);
    if (found) return this.chownMounted(found, normalizePath(real), change);
    const { chown } = this.base;
    if (!chown) throw errnoError('EPERM', path);
    return this.based(
      [real],
      redirects,
      () => chown.call(this.base, real, change),
      ([to], n) => this.chown(to as string, change, n)
    );
  }

  private async chownMounted(found: Located, real: string, change: OwnerChange): Promise<void> {
    const { mount, rel } = found;
    if (!mount.owners || !mount.caps.owners) {
      if (change.kind === 'new') return;
      throw errnoError('EPERM', `${real}: this file system keeps no owners`);
    }
    this.writable(mount, real);
    const { uid, gid, mode } = change;
    const fresh = change.kind === 'new' && ({ uid, gid, mode } as NewOwner);
    const set = (fresh ? await this.driverOwner(found, real, fresh, false) : change) as DriverOwner;
    const attrs = Object.entries({ uid: set.uid, gid: set.gid, mode: set.mode });
    await this.setPermissions(
      { mount, rel },
      real,
      Object.fromEntries(attrs.filter(([, value]) => value !== undefined)),
      fresh ? 'create' : 'chown'
    );
  }

  private async closeNew({ mount, rel }: Located, real: string, asked?: number): Promise<void> {
    if (!closesOther(mount, asked) || !mount.caps.chmod) return;
    const attr = (await this.ask(mount, { op: 'getattr', path: rel })) as DriverAttr;
    const { mode = asked | OTHER_BITS } = attr;
    if ((mode & OTHER_BITS) === 0) return;
    await this.setPermissions({ mount, rel }, real, { mode: mode & 0o7770 }, 'create');
  }

  private async modeUnderNoOther(
    { mount, rel }: Located,
    mode: number,
    by: ModeChange,
    known?: DriverAttr
  ): Promise<number> {
    const most = by === 'chown' ? OTHER_BITS : (mode >> 3) & OTHER_BITS;
    if (most === 0) return mode & ~OTHER_BITS;
    if (by === 'create') return mode;
    const attr = known ?? ((await this.ask(mount, { op: 'getattr', path: rel })) as DriverAttr);
    return (mode & ~OTHER_BITS) | ((attr.mode ?? 0) & most);
  }

  private async setPermissions(
    { mount, rel }: Located,
    real: string,
    change: DriverOwner,
    by: ModeChange,
    directory?: { id: number | string; attr: DriverAttr },
    keys?: PathKeys
  ) {
    this.table.forget(mount, real);
    try {
      if (change.mode !== undefined && hidesOther(mount)) {
        const mode = await this.modeUnderNoOther({ mount, rel }, change.mode, by, directory?.attr);
        change = { ...change, mode };
      }
      const bound = directory && { directoryId: directory.id };
      await this.ask(mount, { op: 'setattr', path: rel, ...change, ...bound }, keys);
    } finally {
      this.table.forget(mount, real);
    }
  }

  async chmod(
    path: string,
    mode: number,
    exact = false,
    options?: Reaching,
    redirects = 0
  ): Promise<void> {
    const may = options?.[reach];
    const real = await this.follow(path, 0, false, may);
    const found = this.at(real);
    if (!found) {
      return this.based(
        [real],
        redirects,
        () => this.askedMode(real, mode, () => this.base.chmod(real, mode, exact, options)),
        ([to], n) => this.chmod(to as string, mode, exact, options, n)
      );
    }
    this.writable(found.mount, real);
    if (!found.mount.caps.chmod) return;
    const way = await this.wayTo(found, real, may);
    if (way) await this.attrAt(found, real, may, way);
    const by = exact ? 'create' : 'chmod';
    await this.setPermissions(found, real, { mode }, by, undefined, keysOf(way));
  }

  async utimes(
    path: string,
    atime: Date,
    mtime: Date,
    options?: Reaching,
    redirects = 0
  ): Promise<void> {
    const real = await this.follow(path, 0, false, options?.[reach]);
    const found = this.at(real);
    if (!found) {
      const set = () => this.base.utimes(real, atime, mtime, options);
      return this.based([real], redirects, set, ([to], n) =>
        this.utimes(to as string, atime, mtime, options, n)
      );
    }
    await this.setTimes(found, real, atime, mtime, options?.[reach]);
  }

  async lutimes(
    path: string,
    atime: Date,
    mtime: Date,
    options?: Reaching,
    redirects = 0
  ): Promise<void> {
    const found = this.at(path);
    if (!found) {
      const set = () => lutimesOf(this.base, path, atime, mtime, options);
      return this.based([path], redirects, set, ([to], n) =>
        this.lutimes(to as string, atime, mtime, options, n)
      );
    }
    const real = normalizePath(path);
    if (!found.mount.caps.linkTimes && (await this.lstat(real)).isSymbolicLink) {
      throw errnoError('EOPNOTSUPP', path);
    }
    await this.setTimes(found, real, atime, mtime, options?.[reach]);
  }

  private async setTimes(
    found: Located,
    real: string,
    atime: Date,
    mtime: Date,
    may?: Reach
  ): Promise<void> {
    this.writable(found.mount, real);
    this.table.forget(found.mount, real);
    const times = { mtime: mtime.getTime(), atime: atime.getTime() };
    try {
      const way = await this.wayTo(found, real, may);
      if (way && may) {
        const attr = await this.attrAt(found, real, may, way);
        const closed = permOf(statOf({ ...attr, mode: 0 }, real, found.mount));
        const owns = attr.kind !== 'file' || may([...way.above, closed], real);
        if (!owns) return await this.setOpened(found, real, may, { mtime: times.mtime });
      }
      await this.ask(found.mount, { op: 'setattr', path: found.rel, ...times }, keysOf(way));
    } finally {
      this.table.forget(found.mount, real);
    }
  }

  noLinks(): KernelFs {
    const noLinkBase = (this.base.noLinks as () => KernelFs).call(this.base);
    return view(this, { rejectLinks: true, base: noLinkBase }) as unknown as KernelFs;
  }

  refusesLinks(path: string): boolean {
    return !this.at(path) && this.base.refusesLinks?.(path) === true;
  }
}
