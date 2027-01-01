import type { ChangeView } from '../fs/changes.ts';
import { type DetachedInode, detachedError } from '../fs/detached-inode.ts';
import type { Cred } from '../kernel/cred.ts';
export const SYNC_FS_OPS = [
  'read',
  'write',
  'exists',
  'stat',
  'lstat',
  'readdir',
  'readdir-stat',
  'mkdir',
  'rm',
  'rename',
  'link',
  'copy',
  'unlink',
  'rmdir',
  'symlink',
  'readlink',
  'chmod',
  'utimes',
  'lutimes',
  'statfs',
  'hold',
  'create',
  'mkfifo',
  'kept',
  'pread',
  'pwrite',
  'append',
  'truncate',
  'chown',
  'lchown',
  'access',
  'renames',
  'tops',
] as const;

export type AccessKind = 'open' | 'access' | 'eaccess' | 'follow' | 'move';

export const HOLD_READ = 4;
export const HOLD_WRITE = 8;
export const HOLD_CREATED = 16;
export const HOLD_RELOOKUP = 32;

export const HOLD_CURRENT = 64;

export const HOLD_SYNC = 128;
export const HOLD_QUIET = 256;

export class ReplacedLookup extends Error {}

const MAX_OPEN_RELOOKUPS = 16;

export function retryOpenLookup<T>(open: (current: boolean) => T, refresh?: () => void): T {
  for (let retries = 0; ; retries++) {
    try {
      return open(retries >= MAX_OPEN_RELOOKUPS);
    } catch (err) {
      if (!(err instanceof ReplacedLookup)) throw err;
      refresh?.();
    }
  }
}

export type SyncFsOp = (typeof SYNC_FS_OPS)[number];

export const DEPARTED_PARENT = -3;

export interface DirectoryRoute {
  fd: number;
  root: string;
  id: string;
  path: string;
}

export interface DirectoryBasis {
  fd: number;
  id: string;
  suffix: string;
}

export function directoryBasis(
  route: DirectoryRoute | undefined,
  path: string
): DirectoryBasis | undefined {
  if (!route || route.fd < 0) return undefined;
  const prefix = route.root === '/' ? '/' : route.root + '/';
  if (path !== route.root && !path.startsWith(prefix)) return undefined;
  return {
    fd: route.fd,
    id: route.id,
    suffix: path === route.root ? '' : path.slice(prefix.length),
  };
}

export interface SyncFsRequest {
  token: string;
  directory?: DirectoryRoute;
  targetDirectory?: DirectoryRoute;
  op: SyncFsOp;
  path: string;
  accessPath?: string;
  detached?: { inode: DetachedInode; op: 'open' | 'fchmod' };
  effective?: boolean;
  body?: Uint8Array;
  arg2?: string;
  mode?: number;
  atimeMs?: number;
  mtimeMs?: number;
  offset?: number;
  length?: number;
  grow?: true;
  version?: string;
  handle?: number;
  gen?: number;
  ino?: number;
  uid?: number;
  gid?: number;
  exclusive?: boolean;
  keepsMode?: true;
  made?: true;
  settles?: string;
  identity?: boolean;
  now?: boolean;
  nofollow?: boolean;
  direct?: boolean;
  freshParent?: true;
  forOpen?: true;
  room?: true;
  opening?: boolean;
  devs?: true;
  trees?: true;
}

export type SyncFsResult =
  | { ok: true; kind: 'bytes'; bytes: Uint8Array }
  | { ok: true; kind: 'json'; json: unknown }
  | { ok: true; kind: 'void' }
  | {
      ok: false;
      errno: string;
      message: string;
      direct?: true;
      dev?: string;
      tree?: true;
      detail?: 'transport' | 'placeholder' | 'forbidden-header';
    };

export const SYNC_FS_REQUEST_TIMEOUT_MS = 25_000;

export const SYNC_FS_READ_ONLY: ReadonlySet<string> = new Set([
  'read',
  'pread',
  'exists',
  'stat',
  'lstat',
  'readdir',
  'readdir-stat',
  'readlink',
  'statfs',
  'kept',
  'access',
  'renames',
  'tops',
]);

export interface SyncFsBridgeStat {
  pendingIdentity?: true;
  typeOnly?: true;
  plainDir?: true;
  isFile: boolean;
  isDirectory: boolean;
  isSymbolicLink?: boolean;
  isSocket?: boolean;
  isFifo?: boolean;
  size: number;
  mode?: number;
  mtimeMs?: number;
  atimeMs?: number;
  ctimeMs?: number;
  ino?: number;
  pathIno?: true;
  directoryKey?: string;
  boundKey?: string;
  fid?: string;
  escape?: string;
  nlink?: number;
  dev?: number;
  readonly?: boolean;
  maxFile?: number;
  metered?: true;
  slack?: number;
  ranged?: boolean;
  linkable?: boolean;
  hidesOther?: true;
  version?: string;
  stamp?: string;
  uid?: number;
  gid?: number;
  gen?: number;
}

const scopeOf = (key: string): string => key.slice(0, key.indexOf(':'));

export function sameKey(known?: string, found?: string): boolean | undefined {
  if (known === undefined || found === undefined) return undefined;
  return scopeOf(known) === scopeOf(found) ? known === found : undefined;
}

function keysIn({ directoryKey, boundKey }: Partial<SyncFsBridgeStat>) {
  return {
    ...(typeof directoryKey === 'string' && { directoryKey }),
    ...(typeof boundKey === 'string' && { boundKey }),
  };
}

export const boundKeyOf = (st: {
  directoryKey?: string | undefined;
  boundKey?: string | undefined;
}): string | undefined => st.boundKey ?? st.directoryKey;

export function sameDirectory(
  known: { id?: string | undefined; key?: string | undefined },
  st: Pick<SyncFsBridgeStat, 'isDirectory' | 'dev' | 'ino' | 'directoryKey'>
): boolean {
  if (!st.isDirectory) return false;
  return sameKey(known.key, st.directoryKey) ?? known.id === `${st.dev ?? 0}:${st.ino}`;
}

export type SyncFsCreated = SyncFsBridgeStat & { seen?: number; hidden?: number };

export interface SyncFsUsage {
  quota: number;
  usage: number;
}

export function parseSyncFsUsage(json: unknown): SyncFsUsage | null {
  const u = json as Partial<SyncFsUsage> | null;
  if (!u || typeof u.quota !== 'number' || typeof u.usage !== 'number') return null;
  return { quota: u.quota, usage: u.usage };
}

export type SyncFsFileIo = Pick<
  SyncFsPosixBridge,
  'readFile' | 'writeFile' | 'pread' | 'pwrite' | 'truncate' | 'append'
>;

export type ChownArgs = [
  uid: number | undefined,
  gid: number | undefined,
  follow?: boolean,
  handle?: number,
];

export interface SyncFsPosixBridge {
  fromDirectory?(route: DirectoryRoute | undefined, target?: DirectoryRoute): SyncFsPosixBridge;
  unscoped?(): SyncFsPosixBridge;
  changes?: ChangeView;
  pinned?(handle: number): SyncFsFileIo;
  kept?(handle: number): boolean;
  generatedSnapshot?(handle: number): boolean;
  keptStat?(handle: number, identity?: true): SyncFsBridgeStat;
  readFile(path: string): Uint8Array;
  writeFile(path: string, bytes: Uint8Array, open?: boolean): void;
  stat(path: string): SyncFsBridgeStat;
  room?(path: string, handle?: number): number;
  lstat(path: string, freshParent?: true): SyncFsBridgeStat;
  openStat?(path: string, follow: boolean, want: number): SyncFsBridgeStat;
  readdir(path: string): string[];
  exists(path: string): boolean;
  mkdir(path: string, mode?: number, settles?: string): void;
  rm(path: string): void;
  rename(from: string, to: string): number | undefined | void;
  link(from: string, to: string, follow?: boolean): void;
  unlink(path: string): void;
  rmdir(path: string): void;
  symlink(target: string, linkPath: string): void;
  readlink(path: string, follow?: boolean): string;
  escape?(path: string): string | undefined;
  physicalTop?(top: 'proc' | 'sys'): boolean;
  tops?(): string[] | undefined;
  chmod(path: string, mode: number, made?: boolean): void;
  utimes(path: string, atimeMs: number, mtimeMs: number, now?: boolean): void;
  lutimes(path: string, atimeMs: number, mtimeMs: number, now?: boolean): void;
  hold?(
    path: string,
    held: boolean,
    open?: boolean,
    handle?: number,
    want?: number,
    seen?: { gen?: number; nofollow?: boolean; ino?: number }
  ): number | undefined;
  sync?(path: string, handle?: number): void;
  heldReal?(handle: number): string | undefined;
  openedStat?(handle: number): SyncFsBridgeStat | undefined;
  checkPath?(
    raw: string,
    dir: string,
    mode: number,
    effective: boolean,
    nofollow: boolean
  ): boolean | string;
  detachedAccess?(path: string, inode: DetachedInode, op: 'open' | 'fchmod', flags: number): void;
  resizeAccess?(path: string, handle: number): void;
  access?(path: string, mode: number, kind?: AccessKind, nofollow?: boolean): void;
  create?(
    path: string,
    mode?: number,
    opening?: boolean,
    exclusive?: boolean,
    settles?: string
  ): SyncFsCreated | undefined | void;
  mkfifo?(path: string, mode: number): void;
  copy?(from: string, to: string, mode: number, exclusive: boolean, keepsMode?: boolean): void;
  chown?(path: string, ...rest: ChownArgs): void;
  owners?: boolean;
  links?: boolean;
  readdirStat(path: string): Array<[string, SyncFsBridgeStat | null]>;
  statfs?(path?: string): SyncFsUsage | null;
  pread?(path: string, offset: number, length: number, version?: string): Uint8Array;
  pwrite?(path: string, offset: number, bytes: Uint8Array, transfer?: boolean): void;
  truncate?(path: string, size: number, grow?: boolean): void;
  append?(path: string, bytes: Uint8Array): number;
  identify?(): void;
  identifyNext?(): void;
  identified?(): SyncFsBridgeStat | null;
  renames?(since: number, held: readonly string[]): SyncFsRenames;
}

export interface SyncFsRenames {
  now: number;
  renames: Array<[string, string]>;
}

export function backedOpenStat(
  fs: SyncFsPosixBridge,
  path: string,
  follow: boolean,
  want: number
): SyncFsBridgeStat {
  const st = fs.openStat?.(path, follow, want);
  if (!st || st.pendingIdentity) throw syncError('ESTALE', path);
  return st;
}

export function withWriteHold<T>(
  fs: SyncFsPosixBridge,
  path: string,
  st: SyncFsBridgeStat,
  run: (io: SyncFsFileIo, real: string) => T
): T {
  if (st.readonly) throw syncError('EROFS', path);
  if (!fs.hold) {
    if (fs.owners) fs.access?.(path, 2, 'open');
    return run(fs, path);
  }
  const handle = fs.hold(path, true, true, undefined, HOLD_WRITE, { gen: st.gen, ino: st.ino });
  try {
    return handle === undefined
      ? run(fs, path)
      : run(fs.pinned?.(handle) ?? fs, fs.heldReal?.(handle) ?? path);
  } finally {
    fs.hold(path, false, true, handle);
  }
}

export function checkDetachedAccess(
  fs: SyncFsPosixBridge,
  path: string,
  inode: DetachedInode,
  op: 'open' | 'fchmod',
  flags: number,
  cred: () => Readonly<Cred> | undefined
): void {
  if (fs.owners && fs.detachedAccess) {
    fs.detachedAccess(path, inode, op, flags);
    return;
  }
  const error = detachedError(inode, flags, op, fs.owners ? cred() : undefined);
  if (error) throw syncError(error, path);
}

export function syncError(code: string, label: string): Error & { code: string } {
  return Object.assign(new Error(`${code}: ${label}`), { code });
}

export function roomLeft(
  bridge: SyncFsPosixBridge,
  path: string,
  handle: number | undefined
): number {
  try {
    return bridge.room?.(path, handle) ?? 0;
  } catch {
    return 0;
  }
}

function allowanceIn(s: Partial<SyncFsBridgeStat>): Pick<SyncFsBridgeStat, 'metered' | 'slack'> {
  if (s.metered === true) return { metered: true };
  return typeof s.slack === 'number' ? { slack: s.slack } : {};
}

function marksIn(
  s: Partial<SyncFsBridgeStat>
): Pick<SyncFsBridgeStat, 'pendingIdentity' | 'typeOnly' | 'pathIno'> {
  return {
    ...(s.pendingIdentity === true && { pendingIdentity: true }),
    ...(s.typeOnly === true && { typeOnly: true }),
    ...(s.pathIno === true && { pathIno: true }),
  };
}

export function parseSyncFsStat(json: unknown): SyncFsBridgeStat | null {
  const s = json as Partial<SyncFsBridgeStat> | null;
  if (
    !s ||
    typeof s.isFile !== 'boolean' ||
    typeof s.isDirectory !== 'boolean' ||
    typeof s.size !== 'number'
  ) {
    return null;
  }
  return {
    isFile: s.isFile,
    isDirectory: s.isDirectory,
    ...(s.plainDir === true && s.isDirectory ? { plainDir: true } : {}),
    ...marksIn(s),
    isSymbolicLink: s.isSymbolicLink,
    ...(s.isSocket === true ? { isSocket: true } : {}),
    ...(s.isFifo === true ? { isFifo: true } : {}),
    size: s.size,
    ...(typeof s.mode === 'number' ? { mode: s.mode } : {}),
    ...(typeof s.mtimeMs === 'number' ? { mtimeMs: s.mtimeMs } : {}),
    ...(typeof s.atimeMs === 'number' ? { atimeMs: s.atimeMs } : {}),
    ...(typeof s.ctimeMs === 'number' ? { ctimeMs: s.ctimeMs } : {}),
    ...(typeof s.ino === 'number' ? { ino: s.ino } : {}),
    ...keysIn(s),
    ...(typeof s.fid === 'string' ? { fid: s.fid } : {}),
    ...(typeof s.nlink === 'number' ? { nlink: s.nlink } : {}),
    ...(typeof s.dev === 'number' ? { dev: s.dev } : {}),
    ...(s.readonly === true ? { readonly: true } : {}),
    ...(typeof s.maxFile === 'number' ? { maxFile: s.maxFile } : {}),
    ...allowanceIn(s),
    ...(s.ranged === true ? { ranged: true } : {}),
    ...(s.linkable === true ? { linkable: true } : {}),
    ...(s.hidesOther === true ? { hidesOther: true } : {}),
    ...(typeof s.version === 'string' ? { version: s.version } : {}),
    ...(typeof s.stamp === 'string' ? { stamp: s.stamp } : {}),
    ...(typeof s.gen === 'number' ? { gen: s.gen } : {}),
    ...(typeof s.uid === 'number' ? { uid: s.uid } : {}),
    ...(typeof s.gid === 'number' ? { gid: s.gid } : {}),
  };
}
