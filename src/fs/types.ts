import type { Cred } from '../kernel/cred.ts';
import type { NprocStore } from './nproc.ts';
import type { QuotaUsage } from './quota.ts';
import type { Unasked } from './unsettled.ts';

export interface HeardChange {
  removed?: FsStat;
  parentId?: string;
  descendants?: readonly FsStat[];
  paths: readonly string[];
  trees?: readonly string[];
  moved?: { from: string; to: string };
  content?: true;
  outside?: true;
}

export const directoryRef = Symbol('directoryRef');
export const fileRef = Symbol('fileRef');
export const publishForOpen = Symbol('publishForOpen');
export const askRoom = Symbol('askRoom');
export const reach = Symbol('reach');

export interface MkdirGuard {
  cred: Readonly<Cred>;
  privateGroup(gid: number): Promise<boolean>;
}

export interface CreateTarget {
  path: string;
  createIn: CheckedParent & { checkedAs: MkdirGuard | 'report' };
}

export interface CheckedParent extends Reaching {
  parent: object;
  checkedAs?: MkdirGuard | 'report';
}

export interface MkdirOptions extends Partial<CheckedParent>, Reaching {
  recursive?: boolean;
  owner?: NewOwner;
}

export const HIDDEN_BITS = Symbol('permission bits a mount hides');
export const UNSETTLED = Symbol('a new file whose mode its program may still set');

export interface FsStat {
  [HIDDEN_BITS]?: number;
  [UNSETTLED]?: true;
  [directoryRef]?: object | null;
  [fileRef]?: object;
  [publishForOpen]?: () => Promise<void>;
  [askRoom]?: () => Promise<number>;
  directoryPath?: string;
  isFile: boolean;
  isDirectory: boolean;
  isSymbolicLink: boolean;
  isSocket?: boolean;
  isFifo?: boolean;
  size: number;
  mode: number;
  mtime: Date;
  atime: Date;
  ctime: Date;
  ino: number;
  pathIno?: true;
  directoryKey?: string;
  boundKey?: string;
  fid?: string;
  nlink?: number;
  dev?: number;
  keyed?: true;
  justMade?: true;
  readonly?: boolean;
  maxFile?: number;
  metered?: true;
  ranged?: boolean;
  linkable?: boolean;
  version?: string;
  stamp?: string;
  uid?: number;
  gid?: number;
  fat?: true;
}

export const fullMode = (st: FsStat): number => st.mode | (st[HIDDEN_BITS] ?? 0);

export async function emptyWithMode(fs: KernelFs, path: string, mode: number): Promise<void> {
  const made = !(await fs.exists(path));
  await fs.writeFile(path, '');
  await fs.chmod(path, mode, made);
}

export async function writeNew(fs: KernelFs, path: string, text: string): Promise<void> {
  if (await fs.exists(path)) return;
  try {
    await fs.writeFile(path, text);
  } catch (err) {
    await fs.rm(path, { force: true }).catch(() => undefined);
    throw err;
  }
}

export type MakeStep = (what: string, step: () => Promise<unknown>) => Promise<void>;

export const makeStep: MakeStep = async (_, step) => void (await step());

export type UsersMode = 'off' | 'report' | 'enforce';

export const DEFAULT_USERS: UsersMode = 'enforce';

export interface Owner {
  uid: number;
  gid: number;
}

export interface Perm {
  uid: number;
  gid: number;
  mode?: number;
  link?: string;
  ino?: number;
  was?: number;
  there?: true;
}

export type Reach = (perms: readonly Perm[], path: string) => boolean;

export interface LinkOptions {
  nofollow?: true;
}

export interface Reaching extends LinkOptions {
  [reach]?: Reach | undefined;
}

export function reachOf(args: readonly unknown[]): Reach | undefined {
  for (const arg of args) {
    const found = typeof arg === 'object' && arg !== null ? (arg as Reaching)[reach] : undefined;
    if (found) return found;
  }
  return undefined;
}

export interface NewOwner extends Owner, Reaching {
  mode?: number;
  parents?: number;
  socket?: boolean;
  fifo?: boolean;
  existing?: true;
  plainCreate?: true;
  fresh?: true;
  unasked?: Unasked;
  numbered?: (ino: number) => void;
}

export function outdated(path: string): Error & { code: string; outdated: true } {
  return Object.assign(fsError('ESTALE', path), { outdated: true as const });
}

export function isOutdated(err: unknown): boolean {
  return (err as { outdated?: unknown } | null)?.outdated === true;
}

export interface CopyOptions extends Reaching {
  exclusive: boolean;
  over?: Reach | undefined;
  owner?: NewOwner;
}

export interface OwnerChange extends Reaching {
  uid?: number;
  gid?: number;
  follow?: boolean;
  kind?: 'chown' | 'adopt' | 'new';
  mode?: number;
}

export interface HeldEntry {
  writeFile: KernelFs['writeFile'];
  direct: boolean;
}

export interface Peers {
  joined(): Promise<unknown>;
  crowded(): boolean;
  watch(listener: (crowded: boolean) => void): void;
  fresh?(): void;
}

export type DirectoryMatch = (path: string, id: string) => boolean;
export type RenameCheck = (view: KernelFs) => Promise<void>;
export type LinkSource = Pick<FsStat, 'ino' | 'dev' | 'uid' | 'gid' | 'mode'>;
export type DirectoryMode = (st: FsStat, path: string) => number;
export interface DirectoryEntry {
  path: string;
  ino?: number;
}

export interface RmOptions extends Reaching {
  recursive?: boolean;
  force?: boolean;
  file?: boolean;
}

export type CheckedDirectory = Pick<FsStat, 'ino' | 'pathIno' | typeof directoryRef> & {
  keyed?: true;
};

export interface KernelFs {
  resolvePath(base: string, path: string): string;
  exclusive?<T>(path: string, run: (held: HeldEntry) => Promise<T>, follow?: boolean): Promise<T>;
  readFile(path: string, names?: true): Promise<string>;
  readFileBuffer(path: string, options?: BoundOptions): Promise<Uint8Array>;
  writeFile(
    path: string,
    content: Uint8Array | string,
    owner?: NewOwner,
    options?: BoundOptions
  ): Promise<void>;
  exists(path: string, options?: Reaching): Promise<boolean>;
  stat(path: string, options?: BoundOptions): Promise<FsStat>;
  linkEntryStat?(path: string, follow: boolean, options?: Reaching): Promise<FsStat>;
  refreshParentMiss?(parent: string): boolean;
  lstat(path: string, options?: Reaching): Promise<FsStat>;
  readdir(path: string, options?: Reaching): Promise<string[]>;
  readdirStat(path: string, options?: Reaching): Promise<Array<[string, FsStat | null]>>;
  mkdir(path: string, options?: MkdirOptions): Promise<void>;
  rm(path: string, options?: RmOptions): Promise<void>;
  rename(from: string, to: string, options?: Reaching): Promise<void>;
  checkedRename?(from: string, to: string, check: RenameCheck, options?: Reaching): Promise<void>;
  mayMatchDirectory?(paths: readonly string[], matches: DirectoryMatch): Promise<boolean>;
  link(from: string, to: string, follow?: boolean, expected?: LinkSource): Promise<void>;
  links?(path: string): boolean;
  symlink(target: string, path: string, owner?: NewOwner): Promise<void>;
  readlink(path: string, options?: Reaching): Promise<string>;
  realpath?(path: string, follow: boolean): Promise<string>;
  createExclusive?(path: string, owner?: NewOwner, into?: CheckedParent): Promise<void>;
  copyFile?(from: string, to: string, options: CopyOptions): Promise<void>;
  readonly rootName?: string;
  withoutDirectoryChanges?<T>(op: () => Promise<T>): Promise<T>;
  chown?(path: string, change: OwnerChange): Promise<void>;
  trackOwners?(): void;
  setUserQuota?(uid: number, limit: number | undefined): Promise<void>;
  userQuota?(uid: number): Promise<QuotaUsage | undefined>;
  readonly nproc?: NprocStore;
  onPeer?(settle: () => Promise<void>): void;
  heldBy?(held: (dir: string) => readonly string[]): void;
  directoryHolds?(held: (dir: string) => string[]): void;
  fileId?(path: string): Promise<string>;
  bindId?(path: string): Promise<string | undefined>;
  remoteChanges?(listener: (change: HeardChange) => void): () => void;
  refresh?(trees: readonly string[]): void;
  peers?(): Peers | undefined;
  crossings?(mounted: (path: string) => boolean): void;
  ancestry?(path: string): Promise<Array<Perm | undefined>>;
  hasOwner?(path: string): Promise<boolean>;
  hasMode?(path: string): Promise<boolean>;
  keepRights?(path: string, change: OwnerChange, owed?: boolean): Promise<boolean>;
  unstored?(path: string): (() => Promise<void>) | undefined;
  peered?(): boolean;
  chmod(path: string, mode: number, exact?: boolean, options?: Reaching): Promise<void>;
  chmodDirectory?(
    ref: object,
    mode: DirectoryMode,
    named?: DirectoryEntry
  ): Promise<string | undefined>;
  chmodIdentified?(path: string, mode: number, expected: CheckedDirectory): Promise<boolean>;
  statDirectory?(ref: object): Promise<FsStat | undefined>;
  bindsDirectory?(path: string): boolean;
  chmodsByPath?(path: string): boolean;
  readonly bindsFiles?: true;
  append?(path: string, bytes: Uint8Array, options?: PwriteOptions): Promise<number>;
  utimes(path: string, atime: Date, mtime: Date, options?: Reaching): Promise<void>;
  lutimes?(path: string, atime: Date, mtime: Date, options?: Reaching): Promise<void>;
  pread?(
    path: string,
    offset: number,
    length: number,
    version?: string,
    options?: BoundOptions
  ): Promise<Uint8Array>;
  pwrite?(
    path: string,
    offset: number,
    bytes: Uint8Array,
    transfer?: boolean,
    options?: PwriteOptions
  ): Promise<void>;
  truncate?(path: string, size: number, options?: TruncateOptions): Promise<void>;
  protect?(prefixes: readonly string[], versions?: boolean): void;
  unguarded?(): KernelFs;
  noLinks?(): KernelFs;
  refusesLinks?(path: string): boolean;
  programs?(): KernelFs;
  mayChange?(path: string, follow: boolean, whole?: boolean): Promise<void>;
  mayWrite?(path: string): Promise<void>;
  commandTarget?(path: string): Promise<string | undefined>;
  readVersioned?(path: string, cached?: boolean): Promise<{ bytes: Uint8Array; version: string }>;
  version?(path: string, cached?: boolean): Promise<string>;
  opfsCalls?(): number;
  renameWaits?(): {
    acks: number;
    busy: number;
    waits: number;
    queries: number;
    ackMs: readonly number[];
  };
  opfsOps?(): number;
  metaTransactions?(): { reads: number; writes: number } | undefined;
  fileIdWrites?(): number;
  announceHolds?(
    add: ReadonlyArray<[string, string | undefined]>,
    drop: readonly string[],
    wait: boolean
  ): Promise<void>;
  holdCounts?(): { mine: number; peers: number; sent: number; held: string[] } | undefined;
  peerHolds?(listener: (paths: string[]) => void): void;
  rehold?(from: string, to: string): void;
  onRelease?(releasing: (path: string) => Promise<(replaced: boolean) => void>): void;
  writesLanded?(path: string): Promise<void>;
  joinReleases?(joining: (path: string, ended: Promise<void>) => void): Promise<void> | undefined;
  holdWrite?(path: string): Promise<{ readonly path: string; release(): void } | undefined>;
  pauseHolds?(path: string): Promise<((replaced: boolean) => void) | undefined>;
  peerKeeps?(): PeerKeeps | undefined;
  askPeers?(target: string, how: PeerQuestion): Promise<() => void>;
  servePeerKeeps?(
    instance: string,
    handlers: {
      keeping(tab: string, paths: readonly string[]): Promise<void>;
      kept(
        tab: string,
        items: ReadonlyArray<{
          path: string;
          hidden: string | undefined;
          fid: string | undefined;
        }>,
        paths: readonly string[]
      ): Promise<void>;
      left(tab: string): void;
    }
  ): void;
}

export interface PeerQuestion {
  from?: string;
  recursive?: boolean;
}

export interface PeerKeeps {
  shared(): boolean;
  heldWithin(
    path: string
  ): Array<{ tab: string; path: string; fid: string | undefined; instance: string | undefined }>;
  ask(
    to: string,
    body: {
      keeping?: { paths: string[] };
      kept?: {
        items: Array<{
          path: string;
          hidden: string | undefined;
          fid: string | undefined;
        }>;
        paths?: string[];
      };
    },
    cap: number
  ): Promise<boolean>;
}

export const refusesLinks = (args: readonly unknown[]): boolean =>
  args.some(
    (arg) => typeof arg === 'object' && arg !== null && (arg as LinkOptions).nofollow === true
  );

export interface BoundOptions extends Reaching {
  bound?: object;
}

export interface TruncateOptions extends BoundOptions {
  grow?: true;
}

export interface PwriteOptions extends BoundOptions {
  create?: false;
  alone?: true;
}

export type RangedOps = Required<Pick<KernelFs, 'pread' | 'pwrite' | 'truncate'>>;

export function rangedOps(fs: Partial<RangedOps>): RangedOps | undefined {
  const { pread, pwrite, truncate } = fs;
  if (!pread || !pwrite || !truncate) return undefined;
  return { pread: pread.bind(fs), pwrite: pwrite.bind(fs), truncate: truncate.bind(fs) };
}

export async function lutimesOf(
  fs: KernelFs,
  path: string,
  atime: Date,
  mtime: Date,
  options?: Reaching
): Promise<void> {
  if (fs.lutimes) return fs.lutimes(path, atime, mtime, options);
  if ((await fs.lstat(path, options)).isSymbolicLink) throw fsError('EOPNOTSUPP', path);
  return fs.utimes(path, atime, mtime, options);
}

export function mayLink(fs: { links?(path: string): boolean }, path: string): boolean {
  return fs.links?.(path) ?? true;
}

export function modeOption(mode: unknown): number {
  if (!Number.isInteger(mode) || (mode as number) < 0 || (mode as number) > 0o7777) {
    throw fsError('EINVAL', `not a mode: ${String(mode)}`);
  }
  return mode as number;
}

export function fsError(code: string, path: string): Error & { code: string } {
  return Object.assign(new Error(`${code}: ${path}`), { code });
}

const crossings = new WeakSet<object>();

export function acrossLink(err: unknown): unknown {
  if (typeof err === 'object' && err !== null) crossings.add(err);
  return err;
}

export function crossedLink(err: unknown): boolean {
  return crossings.has(err as object);
}

export function wrapRename(
  fs: KernelFs,
  around: (
    from: string,
    to: string,
    move: () => Promise<void>,
    check?: RenameCheck
  ) => Promise<void>
): Pick<KernelFs, 'rename' | 'checkedRename'> {
  const checked = fs.checkedRename;
  return {
    rename: (from, to, options) => around(from, to, () => fs.rename(from, to, options)),
    ...(checked && {
      checkedRename: (from, to, check, options) =>
        around(from, to, () => checked.call(fs, from, to, check, options), check),
    }),
  };
}

export function normalizePath(path: string): string {
  const parts: string[] = [];
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return `/${parts.join('/')}`;
}

export function resolvePath(base: string, path: string): string {
  return normalizePath(path.startsWith('/') ? path : `${base}/${path}`);
}

export function inodeOf(path: string): number {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < path.length; i++) {
    const c = path.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0) || 1;
}

export interface Redirect {
  of: string;
  to: string;
}

export function redirected(of: string, to: string): Error {
  return Object.assign(fsError('EXDEV', `${of} leads to the mount at ${to}`), {
    redirect: { of: normalizePath(of), to: normalizePath(to) },
  });
}

export function redirectOf(err: unknown): Redirect | undefined {
  return (err as { redirect?: Redirect } | null)?.redirect;
}
