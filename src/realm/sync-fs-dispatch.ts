import { permits, permOf, present, R_OK, trustedLink, W_OK, walk, X_OK } from '../fs/access.ts';
import { acting, type Claims, looking, steady, type Targets } from '../fs/acting.ts';
import { type Seen, unchanged } from '../fs/changes.ts';
import { callerStat } from '../fs/command-stat.ts';
import { copyByBytes } from '../fs/copy.ts';
import {
  chmodMode,
  creatable,
  deny,
  exclusiveEntryTarget,
  fileWritable,
  followedCreationTarget,
  type Guard,
  inParent,
  linkable,
  listable,
  mkdirParents,
  movable,
  need,
  operationGuard,
  reachContent,
  reachGone,
  reachListing,
  reachLook,
  reachMine,
  reachMoved,
  reachNew,
  reachSame,
  reachTimes,
  reachWritten,
  readable,
  realIds,
  refuseFenced,
  renamable,
  retimable,
  searchable,
  seesStats,
  treeRemovable,
  writable,
} from '../fs/dac.ts';
import { detachedError } from '../fs/detached-inode.ts';
import { devCreation, devRemoval, inSys } from '../fs/dev-removal.ts';
import { chownAs, ownerOf } from '../fs/owners.ts';
import { checkPathAccess } from '../fs/path-access.ts';
import { enteredAsync, physicalPathAsync } from '../fs/physical-path.ts';
import {
  askRoom,
  type BoundOptions,
  type CheckedParent,
  type FsStat,
  fileRef,
  type HeldEntry,
  HIDDEN_BITS,
  isOutdated,
  type KernelFs,
  type LinkSource,
  lutimesOf,
  mayLink,
  type NewOwner,
  outdated,
  type PwriteOptions,
  publishForOpen,
  type Reach,
  type Reaching,
  rangedOps,
  reach,
} from '../fs/types.ts';
import { joinName, parentOf, realTarget } from '../fs/walk.ts';
import type { Cred } from '../kernel/cred.ts';
import type { MountedFileExtent } from '../mount/mount-fs.ts';
import { resolveSyncFsToken, type SyncFsTokenEntry } from './sync-fs-token-registry.ts';
import {
  type DirectoryRoute,
  HOLD_CREATED,
  HOLD_CURRENT,
  HOLD_QUIET,
  HOLD_READ,
  HOLD_RELOOKUP,
  HOLD_SYNC,
  HOLD_WRITE,
  type SyncFsBridgeStat,
  type SyncFsOp,
  type SyncFsRequest,
  type SyncFsResult,
  type SyncFsUsage,
  syncError,
} from './sync-fs-wire.ts';

export function toErrno(err: unknown): SyncFsResult {
  const message = err instanceof Error ? err.message : String(err);
  const code = (err as { code?: unknown })?.code;
  if (typeof code === 'string' && /^E[A-Z]+$/.test(code)) {
    return { ok: false, errno: code, message };
  }
  return { ok: false, errno: 'EIO', message };
}

export interface SyncFsStatJson {
  [HIDDEN_BITS]?: number;
  gen?: number;
  pendingIdentity?: true;
  pathIno?: true;
  isDirectory: boolean;
  isFile: boolean;
  isSymbolicLink: boolean;
  isSocket?: boolean;
  isFifo?: boolean;
  size: number;
  mode: number;
  mtimeMs: number;
  atimeMs: number;
  ctimeMs: number;
  ino: number;
  fid?: string;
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
}

export function statJson(s: FsStat): SyncFsStatJson {
  return {
    isDirectory: s.isDirectory,
    isFile: s.isFile,
    isSymbolicLink: s.isSymbolicLink,
    ...(s.isSocket ? { isSocket: true } : {}),
    ...(s.isFifo ? { isFifo: true } : {}),
    size: s.size,
    mode: s.mode,
    mtimeMs: s.mtime.getTime(),
    atimeMs: s.atime.getTime(),
    ctimeMs: s.ctime.getTime(),
    ino: s.ino,
    ...(s.pathIno && { pathIno: true as const }),
    ...(s[publishForOpen] && { pendingIdentity: true as const }),
    ...(s.directoryKey !== undefined ? { directoryKey: s.directoryKey } : {}),
    ...(s.boundKey !== undefined ? { boundKey: s.boundKey } : {}),
    ...(s.fid !== undefined ? { fid: s.fid } : {}),
    ...(s.nlink !== undefined ? { nlink: s.nlink } : {}),
    ...(s.dev !== undefined ? { dev: s.dev } : {}),
    ...(s.readonly ? { readonly: true } : {}),
    ...(s.maxFile ? { maxFile: s.maxFile } : {}),
    ...(s.metered ? { metered: true } : {}),
    ...(s[askRoom] ? { slack: 0 } : {}),
    ...(s.ranged ? { ranged: true } : {}),
    ...(s.linkable ? { linkable: true } : {}),
    ...(s.version !== undefined ? { version: s.version } : {}),
    ...(s.stamp !== undefined ? { stamp: s.stamp } : {}),
    ...(s.uid !== undefined ? { uid: s.uid } : {}),
    ...(s.gid !== undefined ? { gid: s.gid } : {}),
    ...(s[HIDDEN_BITS] !== undefined && {
      hidesOther: true as const,
      [HIDDEN_BITS]: s[HIDDEN_BITS],
    }),
  };
}

function typeOnly(st: FsStat): SyncFsBridgeStat {
  const { isDirectory, isFile, isSymbolicLink, ino } = st;
  return {
    typeOnly: true,
    isDirectory,
    isFile,
    isSymbolicLink,
    ...(st.isSocket && { isSocket: true }),
    ...(st.isFifo && { isFifo: true }),
    size: 0,
    mode: st.mode & S_IFMT,
    ino,
  };
}

async function readdirStat(
  entry: SyncFsTokenEntry,
  dir: string,
  options?: Reaching
): Promise<Array<[string, SyncFsStatJson | SyncFsBridgeStat | null]>> {
  const { fs } = entry;
  const g = guardOf(entry);
  const listed = await fs.readdirStat(dir, options);
  if (entry.typesOnly) return listed.map(([name, stat]) => [name, stat && typeOnly(stat)]);
  const shown = async (name: string, stat: FsStat | null) =>
    stat && statJson(await callerStat(g, joinName(dir, name), stat));
  return Promise.all(listed.map(async ([name, stat]) => [name, await shown(name, stat)]));
}

async function visibleRenames(
  entry: SyncFsTokenEntry,
  req: SyncFsRequest
): Promise<{ now: number; renames: Array<[string, string]> }> {
  const answer = entry.renames?.(req.offset ?? 0, heldPaths(req.arg2)) ?? { now: 0, renames: [] };
  const g = guardOf(entry);
  if (!g?.dac.enforcing) return answer;
  const searchable = async (path: string) => {
    const dir = path.slice(0, Math.max(1, path.lastIndexOf('/')));
    const w = await walk(g.fs, g.cred, dir, true, g.links).catch(nothing);
    if (w === false || w.denied || w.perm === undefined || !permits(g.cred, w.perm, X_OK))
      return false;
    return g.fs.stat(w.path).then((st) => st.isDirectory, nothing);
  };
  const shown: Array<[string, string]> = [];
  for (const [from, to] of answer.renames) {
    if ((await searchable(from)) && (await searchable(to))) shown.push([from, to]);
  }
  return { now: answer.now, renames: shown };
}

function nothing(): false {
  return false;
}

function heldPaths(arg: string | undefined): string[] {
  const held: unknown = JSON.parse(arg ?? '[]');
  return Array.isArray(held) ? held.filter((path): path is string => typeof path === 'string') : [];
}

async function usageAt(entry: SyncFsTokenEntry, path: string): Promise<SyncFsUsage | undefined> {
  if (!entry.statfs) return undefined;
  const real = await realTarget(entry.fs, path).catch(() => path);
  return entry.statfs(real);
}

async function storageUsage(): Promise<SyncFsUsage | null> {
  const estimate = await globalThis.navigator?.storage?.estimate?.();
  if (typeof estimate?.quota !== 'number') return null;
  return { quota: estimate.quota, usage: estimate.usage ?? 0 };
}

const S_IFMT = 0o170000;
const PLAIN_DIR_MODE = 0o755;
const done: SyncFsResult = { ok: true, kind: 'void' };

function json(value: unknown): SyncFsResult {
  return { ok: true, kind: 'json', json: value };
}

function ownerFor(entry: SyncFsTokenEntry, mode?: number): NewOwner | undefined {
  const cred = entry.cred?.();
  if (!cred) return undefined;
  return ownerOf(cred, mode === undefined ? undefined : mode & ~(entry.umask?.() ?? 0o022));
}

function madeBy(entry: SyncFsTokenEntry, mode: number): NewOwner {
  const { umask } = entry;
  return ownerFor(entry, mode) ?? { uid: 0, gid: 0, mode: mode & ~(umask?.() ?? 0o022) };
}

function askedLater(entry: SyncFsTokenEntry, { settles, token }: SyncFsRequest, owner: NewOwner) {
  const shared = ((owner.mode ?? 0) & 0o077) !== 0;
  return settles && entry.settles && shared
    ? { ...owner, unasked: { id: settles, by: token, ended: () => !resolveSyncFsToken(token) } }
    : owner;
}

function createOwner(entry: SyncFsTokenEntry, req: SyncFsRequest): NewOwner {
  const owner = askedLater(entry, req, madeBy(entry, (req.mode ?? 0o666) & 0o7777));
  if (req.op === 'mkfifo') return { ...owner, fifo: true };
  return req.exclusive === false ? { ...owner, plainCreate: true } : owner;
}

function writeOwner(entry: SyncFsTokenEntry, req: SyncFsRequest): NewOwner | undefined {
  const owner = ownerFor(entry, 0o666);
  if (entry.absent && owner) return { ...owner, fresh: true };
  if (req.handle === undefined || req.mode !== 1) return owner;
  return { ...(owner ?? ({} as NewOwner)), existing: true };
}

function plainDirMode(entry: SyncFsTokenEntry, mode: number | undefined): number | undefined {
  if (entry.cred || mode === undefined) return undefined;
  const wanted = mode & 0o7777 & ~(entry.umask?.() ?? 0o022);
  return wanted === PLAIN_DIR_MODE ? undefined : wanted;
}

function plainParentsMode(entry: SyncFsTokenEntry): number | undefined {
  if (entry.cred) return undefined;
  const wanted = (0o777 & ~(entry.umask?.() ?? 0o022)) | 0o300;
  return wanted === PLAIN_DIR_MODE ? undefined : wanted;
}

async function missingParents(
  fs: KernelFs,
  path: string,
  mode: number
): Promise<() => Promise<void>> {
  const parts = path.split('/').filter(Boolean);
  const dirs: string[] = [];
  for (let i = 1; i < parts.length; i++) {
    const p = `/${parts.slice(0, i).join('/')}`;
    if (!(await fs.exists(p))) dirs.push(p);
  }
  return async () => {
    for (const p of dirs) await fs.chmod(p, mode, true);
  };
}

function mkdirOptions(entry: SyncFsTokenEntry, mode?: number) {
  const parents = (0o777 & ~(entry.umask?.() ?? 0o022)) | 0o300;
  return { recursive: true, owner: { ...madeBy(entry, mode ?? 0o777), parents } };
}

async function mkdirExclusive(entry: SyncFsTokenEntry, path: string, req: SyncFsRequest) {
  const owner = askedLater(entry, req, madeBy(entry, req.mode ?? 0o777));
  await entry.fs.mkdir(path, { ...entry.createIn, owner });
}

async function chown(entry: SyncFsTokenEntry, path: string, req: SyncFsRequest) {
  const real = req.handle !== undefined ? await keptOr(entry, path, req.handle) : path;
  const cred = entry.cred?.();
  if (!cred) {
    await (req.op === 'chown' ? entry.fs.stat(real) : entry.fs.lstat(real));
    return done;
  }
  await chownAs(entry.fs, cred, real, {
    ...(req.uid !== undefined ? { uid: req.uid } : {}),
    ...(req.gid !== undefined ? { gid: req.gid } : {}),
    follow: req.op === 'chown',
    [reach]: req.handle === undefined ? reachMine(guardOf(entry)) : undefined,
  });
  return done;
}

async function runMkdir(
  entry: SyncFsTokenEntry,
  path: string,
  req: SyncFsRequest
): Promise<SyncFsResult> {
  const { fs } = entry;
  const plain = plainDirMode(entry, req.mode);
  const parentsMode = !req.exclusive ? plainParentsMode(entry) : undefined;
  const fixParents =
    parentsMode !== undefined ? await missingParents(fs, path, parentsMode) : undefined;
  const fresh = plain !== undefined && !(await fs.exists(path));
  await (req.exclusive
    ? mkdirExclusive(entry, path, req)
    : fs.mkdir(path, mkdirOptions(entry, req.mode)));
  await fixParents?.();
  if (fresh) await fs.chmod(path, plain, true);
  if (req.mode === undefined) await remember(entry, path);
  return done;
}

async function remember({ fs, made }: SyncFsTokenEntry, path: string): Promise<void> {
  const st = made && (await fs.stat(path));
  if (st?.[HIDDEN_BITS] === undefined) return;
  const publish = st[publishForOpen];
  await publish?.();
  made?.add(publish ? await fs.stat(path) : st);
}

async function shownAs(entry: SyncFsTokenEntry, path: string, st: FsStat): Promise<FsStat> {
  const real = st.isFile && st.size === 0 ? entry.fs.realpath?.(path, true) : undefined;
  return callerStat(guardOf(entry), (await real?.catch(() => path)) ?? path, st);
}

function reachFor(entry: SyncFsTokenEntry, path: string, req: SyncFsRequest): Reach | undefined {
  const g = guardOf(entry);
  const look = reachLook(g);
  if (!g || !look || !claimsOf(entry)) return undefined;
  if (req.handle !== undefined) {
    const known = entry.keptFor?.(req.handle) ? undefined : entry.heldIdentity?.(req.handle);
    return known && reachSame(known.ino);
  }
  if (req.op === 'rename') return reachMoved(g, path);
  if (REMOVALS.has(req.op)) return reachGone(g);
  if (CREATIONS.has(req.op) && (req.op !== 'write' || entry.absent)) return reachNew(g);
  if (req.op === 'utimes' || req.op === 'lutimes') return reachTimes(g, req.now === true);
  if (LISTINGS.has(req.op)) return reachListing(g, req.op === 'readdir-stat' && !entry.typesOnly);
  const need = CONTENT_NEEDS.get(req.op);
  return need === undefined ? look : reachContent(g, need === HOLD_READ ? R_OK : W_OK);
}

function readSource(
  entry: SyncFsTokenEntry,
  path: string,
  bound?: BoundOptions
): Promise<Uint8Array> {
  if (bound?.bound) return entry.fs.readFileBuffer(path, bound);
  const plain = () => entry.fs.readFileBuffer(path, bound);
  return entry.source ? entry.source.read(path, plain) : plain();
}

function renameSource(path: string, raw: string): string {
  return raw.endsWith('/') ? `${path}/` : path;
}

async function runLink(
  entry: SyncFsTokenEntry,
  path: string,
  req: SyncFsRequest
): Promise<SyncFsResult> {
  const dest = entry.fs.resolvePath(entry.cwd, req.arg2 ?? '');
  await entry.fs.link(path, dest, !entry.linkSource && req.mode === 1, entry.linkSource);
  return done;
}

async function roomStat(st: FsStat, req: SyncFsRequest): Promise<SyncFsStatJson> {
  const shown = statJson(st);
  return req.room && st[askRoom] ? { ...shown, slack: await st[askRoom]() } : shown;
}

async function requestStat(
  entry: SyncFsTokenEntry,
  path: string,
  req: SyncFsRequest,
  options: Reaching | undefined
): Promise<FsStat> {
  if (req.forOpen) return statForOpen(entry, path, req, options);
  if (req.op === 'stat') return entry.fs.stat(path, options);
  if (req.freshParent && entry.fs.linkEntryStat)
    return entry.fs.linkEntryStat(path, false, options);
  return entry.fs.lstat(path, options);
}

async function statForOpen(
  entry: SyncFsTokenEntry,
  path: string,
  req: SyncFsRequest,
  options: Reaching | undefined
): Promise<FsStat> {
  const look = () =>
    req.op === 'stat' ? entry.fs.stat(path, options) : entry.fs.lstat(path, options);
  const st = await look();
  const publish = st[publishForOpen];
  if (!publish) return st;
  const want = (req.mode ?? 0) & (HOLD_READ | HOLD_WRITE);
  await opening(entry, path, want);
  await writing(entry, path, want);
  if (want) await entry.source?.open(path);
  await publish();
  const current = await look();
  if (current[publishForOpen]) throw syncError('ESTALE', path);
  return current;
}

async function run(
  entry: SyncFsTokenEntry,
  path: string,
  req: SyncFsRequest,
  held?: BoundOptions
): Promise<SyncFsResult> {
  const { fs, cwd } = entry;
  const may = reachFor(entry, path, req);
  const bound = may ? { ...held, [reach]: may } : held;
  switch (req.op) {
    case 'read':
      return { ok: true, kind: 'bytes', bytes: await readSource(entry, path, bound) };
    case 'write':
      await fs.writeFile(path, req.body ?? new Uint8Array(0), writeOwner(entry, req), bound);
      return done;
    case 'exists':
      return json(await fs.exists(path, bound));
    case 'stat': {
      const gen = entry.replacements?.generation();
      const found = await shownAs(entry, path, await requestStat(entry, path, req, bound));
      const st = {
        ...(await roomStat(found, req)),
        ...(found.isDirectory && found.directoryPath === req.path ? { plainDir: true } : {}),
      };
      return json(gen === undefined ? st : { ...st, gen });
    }
    case 'lstat': {
      const gen = entry.replacements?.generation();
      const found = await requestStat(entry, path, req, bound);
      const st = statJson(await shownAs(entry, path, found));
      return json(gen === undefined ? st : { ...st, gen });
    }
    case 'readdir':
      return json(await fs.readdir(path, bound));
    case 'readdir-stat':
      return json(await readdirStat(entry, path, bound));
    case 'mkdir':
      return runMkdir(entry, path, req);
    case 'rm': {
      const g = guardOf(entry);
      if (g?.claims) await treeRemovable(g, 'rm', path);
      await fs.rm(path, { recursive: true, [reach]: may });
      return done;
    }
    case 'rename':
      return runRename(entry, path, fs.resolvePath(cwd, req.arg2 ?? ''), req.path, may);
    case 'link':
      return runLink(entry, path, req);
    case 'unlink':
      await fs.rm(path, { file: true, [reach]: may });
      return done;
    case 'rmdir':
      return rmdir(fs, path, may);
    case 'symlink': {
      const owner = ownerFor(entry);
      await fs.symlink(req.arg2 ?? '', path, owner && { ...owner, [reach]: may });
      return done;
    }
    case 'copy':
      return copyOp(entry, path, req);
    case 'mkfifo':
    case 'create': {
      await createExclusive(fs, path, createOwner(entry, req), entry.createIn);
      if (req.op === 'create' && req.opening && !claimsOf(entry)) entry.created?.add(path);
      entry.fresh?.(path);
      return done;
    }
    case 'readlink':
      return json(await fs.readlink(path, bound));
    case 'chmod': {
      const g = guardOf(entry);
      const mode = g ? await chmodMode(g, path, req.mode ?? 0) : (req.mode ?? 0);
      const exact = req.made === true && entry.made?.has(await fs.stat(path));
      await fs.chmod(path, mode, exact, { [reach]: reachMine(g) });
      return done;
    }
    case 'utimes':
      await fs.utimes(path, ...(await timesOf(entry, path, req)), bound);
      return done;
    case 'lutimes':
      await lutimesOf(fs, path, ...(await timesOf(entry, path, req)), bound);
      return done;
    case 'chown':
    case 'lchown':
      return chown(entry, path, req);
    case 'pread':
    case 'pwrite':
    case 'truncate':
      return ranged(fs, path, req, bound);
    case 'append':
      return json(await appended(fs, path, req.body ?? new Uint8Array(0), req.handle, bound));
    default:
      return { ok: false, errno: 'EINVAL', message: `sync-fs: unknown op '${req.op as string}'` };
  }
}

async function timesOf(
  entry: SyncFsTokenEntry,
  path: string,
  req: SyncFsRequest
): Promise<[Date, Date]> {
  const given: [Date, Date] = [new Date(req.atimeMs ?? 0), new Date(req.mtimeMs ?? 0)];
  const g = req.now === true ? guardOf(entry) : undefined;
  if (!g || g.cred.euid === 0) return given;
  const look = req.op === 'lutimes' ? entry.fs.lstat : entry.fs.stat;
  const st = await look.call(entry.fs, path).catch(() => undefined);
  if (!st || (st.uid ?? 0) === g.cred.euid) return given;
  const now = new Date();
  const kept = (ms: number | undefined, stored: Date) => (ms === stored.getTime() ? stored : now);
  return [kept(req.atimeMs, st.atime), kept(req.mtimeMs, st.mtime)];
}

export function guardOf(entry: SyncFsTokenEntry): Guard | undefined {
  const cred = entry.dac && entry.cred?.();
  if (!cred || !entry.dac) return undefined;
  const links = entry.links === undefined ? {} : { links: entry.links };
  const claims = claimsOf(entry);
  return {
    fs: entry.fs,
    cred,
    pid: entry.pid ?? 0,
    dac: entry.dac,
    start: entry.start,
    ...links,
    ...(claims && { claims, refuse: (path: string) => refuseOutside(entry, [path]) }),
  };
}

function claimsOf(entry: SyncFsTokenEntry): Claims | undefined {
  const ruled = entry.dac?.enforcing && entry.cred && entry.noLinks && entry.acts;
  return ruled ? entry.claims : undefined;
}

const LOOKING = new Set<SyncFsOp>([
  'read',
  'pread',
  'exists',
  'stat',
  'lstat',
  'readlink',
  'readdir',
  'readdir-stat',
  'statfs',
]);
const FOLLOWING = new Set<SyncFsOp>(['exists', 'stat', 'chown', 'statfs']);
const LOOKS = new Set<SyncFsOp>(['exists', 'stat', 'lstat']);
const LISTINGS = new Set<SyncFsOp>(['readdir', 'readdir-stat']);
const NOT_FOLLOWING = new Set<SyncFsOp>(['lstat', 'readlink', 'lchown']);

async function walkSafe(g: Guard, path: string, follow: boolean): Promise<string> {
  try {
    const walked = await walk(g.fs, g.cred, path, follow, g.links, g.start);
    return walked.path;
  } catch {
    return path;
  }
}

interface GuardPaths {
  expected?: LinkSource;
  createIn?: NonNullable<SyncFsTokenEntry['createIn']>;
  path: string;
  arg2?: string;
  absent?: true;
  typesOnly?: true;
}

const CONTENT_NEEDS: ReadonlyMap<SyncFsOp, number> = new Map<SyncFsOp, number>([
  ['read', HOLD_READ],
  ['pread', HOLD_READ],
  ['write', HOLD_WRITE],
  ['pwrite', HOLD_WRITE],
  ['append', HOLD_WRITE],
  ['truncate', HOLD_WRITE],
]);

function validHandle(entry: SyncFsTokenEntry, req: SyncFsRequest): boolean {
  if (req.handle === undefined) return true;
  const access = entry.accessOf?.(req.handle);
  if (access === undefined) return false;
  if (req.op === 'stat' || req.op === 'kept' || (req.op === 'access' && req.arg2 === 'resize'))
    return true;
  if (req.op === 'hold')
    return (
      ((req.mode as number) & ~HOLD_QUIET) === 2 ||
      req.mode === HOLD_SYNC ||
      ((req.mode === 0 || req.mode === 1) && (access & HOLD_WRITE) !== 0)
    );
  if (CHOWN_OPS.has(req.op)) return access !== 0;
  const need = CONTENT_NEEDS.get(req.op);
  return need !== undefined && (access & need) === need;
}

async function copyDestination(target: Guard, to: string, exclusive: boolean): Promise<string> {
  if (exclusive) return inParent(target, 'copy', to, 'exclusive');
  const refreshed = target.fs.refreshParentMiss?.(parentOf(to)) === true;
  const walked = await need(target, 'copy', to, 0, { follow: true });
  const st = await target.fs.stat(walked.path).catch((err: { code?: string }) => {
    if (err.code !== 'ENOENT') throw err;
  });
  if (st?.readonly) throw syncError('EROFS', to);
  const checked = st
    ? await writable(target, 'copy', to)
    : await creatable(target, 'copy', to, refreshed);
  return checked.path;
}

async function guard(
  g: Guard,
  path: string,
  req: SyncFsRequest,
  cwd: string,
  target: Guard
): Promise<GuardPaths | undefined> {
  const { op } = req;
  if (g.claims && req.handle !== undefined && CONTENT_NEEDS.has(op)) return { path };
  if (FOLLOWING.has(op) || NOT_FOLLOWING.has(op)) {
    const walked = await need(g, op, path, 0, { follow: FOLLOWING.has(op) });
    return { path: walked.path };
  }
  const other = () => g.fs.resolvePath(cwd, req.arg2 ?? '');
  switch (op) {
    case 'readdir':
    case 'readdir-stat': {
      const walked = await listable(g, op, path);
      return { path: walked.path, ...(!seesStats(g, walked) && { typesOnly: true }) };
    }
    case 'mkdir':
    case 'mkfifo':
      return exclusiveEntryTarget(g, op, path);
    case 'create':
      return req.exclusive === false
        ? followedCreationTarget(g, path)
        : exclusiveEntryTarget(g, op, path);
    case 'symlink':
      return { path: await inParent(g, op, path, 'exclusive') };
    case 'unlink':
    case 'rmdir':
      return { path: await inParent(g, op, path, true) };
    case 'rm': {
      const at = await inParent(g, op, path, true);
      if (!g.claims) await treeRemovable(g, op, at);
      return { path: at };
    }
    case 'rename': {
      const [from, to] = await renamable(g, path, other(), target);
      return { path: from, arg2: to };
    }
    case 'copy': {
      const { path: from } = await readable(g, op, path);
      return { path: from, arg2: await copyDestination(target, other(), req.exclusive === true) };
    }
    case 'link': {
      const to = other();
      const follow = req.mode === 1;
      return linkable(g, path, to, follow, target);
    }
    case 'utimes':
    case 'lutimes':
      return { path: await retimable(g, op, path, req.now === true) };
    case 'read':
    case 'pread': {
      if (req.handle !== undefined) return { path: await walkSafe(g, path, true) };
      const { path: at, content = at } = await readable(g, op, path);
      return { path: content };
    }
    case 'pwrite':
    case 'append':
    case 'truncate':
      if (req.handle !== undefined) return { path: await walkSafe(g, path, true) };
      return { path: (await fileWritable(g, op, path)).path };
    case 'write': {
      if (req.handle !== undefined) return { path: await walkSafe(g, path, true) };
      const { path: at, absent } = await writable(g, op, path);
      return { path: at, ...(absent && { absent }) };
    }
    default:
      return { path: await walkSafe(g, path, true) };
  }
}

async function opening(
  entry: SyncFsTokenEntry,
  path: string,
  mode: number,
  follow = true
): Promise<string | undefined> {
  const g = guardOf(entry);
  const want = (mode & HOLD_READ ? R_OK : 0) | (mode & HOLD_WRITE ? W_OK : 0);
  const created = (mode & HOLD_CREATED) !== 0 ? entry.created?.take(path) : undefined;
  if (created !== undefined || !g) return created;
  const walked = await need(g, 'open', path, want, { directory: false, follow });
  return walked.missing ? undefined : walked.path;
}

type LookupState = 'same' | 'missing' | 'replaced';

async function lookupState(
  entry: SyncFsTokenEntry,
  path: string,
  real: string | undefined,
  req: SyncFsRequest
): Promise<LookupState> {
  const r = entry.replacements;
  if (!r) return 'same';
  const changed = (p: string) =>
    req.gen === undefined ? req.ino !== undefined : r.changedSince(p, req.gen);
  const at = real ?? path;
  const unresolved = real === undefined && req.ino !== undefined;
  if (!unresolved && !changed(path) && (at === path || !changed(at))) return 'same';
  const st = await entry.fs.stat(at).catch(() => undefined);
  if (!st) return 'missing';
  return req.ino === undefined || st.ino === req.ino ? 'same' : 'replaced';
}

async function writing(entry: SyncFsTokenEntry, path: string, mode: number): Promise<void> {
  if (mode & HOLD_WRITE) await entry.fs.mayWrite?.(path);
}

const ACCESS_BITS = HOLD_READ | HOLD_WRITE;

async function holdOp(entry: SyncFsTokenEntry, path: string, req: SyncFsRequest) {
  const mode = req.mode ?? 0;
  const [on, open] = [(mode & 1) === 1, (mode & 2) === 2];
  if (mode === HOLD_SYNC) {
    await entry.synced?.(path);
    return done;
  }
  const claims = claimsOf(entry);
  if (req.handle === undefined && entry.confined && !(claims && on && open)) {
    const shown = async () => entry.confined?.content(path, !req.nofollow);
    await (claims ? steady(claims, [path], shown) : shown());
  }
  if (!(on && open)) {
    entry.hold?.(path, on, open, undefined, req.handle);
    if (open) await entry.saved?.((mode & HOLD_QUIET) !== 0);
    return done;
  }
  const r = entry.replacements;
  const current = !!(mode & HOLD_CURRENT && mode & HOLD_RELOOKUP && !(mode & HOLD_CREATED));
  if (claims) return claimedHold(entry, claims, path, req, current);
  const openIt = () => registerHold(entry, path, req, mode, current);
  return current && r?.metadata ? r.metadata(path, openIt) : openIt();
}

async function claimedHold(
  given: SyncFsTokenEntry,
  claims: Claims,
  path: string,
  req: SyncFsRequest,
  current: boolean
) {
  const mode = req.mode ?? 0;
  const entry = { ...given, fs: given.noLinks as KernelFs };
  await entry.replacements?.settled(path);
  const check = async () => {
    const real = await opening(given, path, mode, !req.nofollow);
    const at = real ?? path;
    if (req.nofollow && (await entry.fs.lstat(at).catch(() => undefined))?.isSymbolicLink)
      throw syncError('ELOOP', path);
    refuseOutside(entry, [at]);
    await writing(entry, at, mode);
    if (mode & ACCESS_BITS) await entry.source?.open(path, real);
    return { real, files: [at] };
  };
  const look = async ({ real }: { real: string | undefined }) => {
    const observed = await observedHold(entry, path, real, req, current);
    const ino = await heldAs(entry, real ?? path, mode);
    const known = observed.bound.ino;
    const other = ino !== undefined && known !== undefined && known !== ino;
    const state = other && observed.state === 'same' ? 'replaced' : observed.state;
    const bound = { ...observed.bound, ino: known ?? ino };
    const [fid, mounted] = await holdIds(entry, real ?? path, bound.ino);
    const ref = await openedRef(entry, real ?? path, observed.stat);
    return { stat: observed.stat, bound, state, held: [fid, mounted, ref] as const };
  };
  return json(
    await looking(claims, [path], check, look, ({ stat, bound, state, held }, { real }) =>
      heldOpen(entry, path, real, bound, held, state, stat)
    )
  );
}

async function registerHold(
  entry: SyncFsTokenEntry,
  path: string,
  req: SyncFsRequest,
  mode: number,
  current: boolean
) {
  for (;;) {
    const r = entry.replacements;
    await r?.settled(path);
    const gen = r?.generation() ?? 0;
    await opening(entry, path, mode);
    if (req.nofollow && (await entry.fs.lstat(path).catch(() => undefined))?.isSymbolicLink) {
      throw syncError('ELOOP', path);
    }
    const asked = (await entry.confined?.content(path, !req.nofollow)) ?? path;
    const real = await entry.fs.realpath?.(asked, true).catch(() => undefined);
    await writing(entry, real ?? path, mode);
    if (mode & ACCESS_BITS) await entry.source?.open(path, real);
    const at = real ?? path;
    const { stat, bound, state } = await observedHold(entry, path, real, req, current);
    if (req.nofollow && !(await ownEntry(entry, path, at))) continue;
    const [fid, mounted] = await holdIds(entry, at, bound.ino);
    const ref = await openedRef(entry, at, stat);
    const changed = (p: string) => r?.missed(p) || r?.changedSince(p, gen) || r?.inFlight?.(p);
    if (!changed(path) && (at === path || !changed(at)))
      return json(await heldOpen(entry, path, real, bound, [fid, mounted, ref], state, stat));
    if (at !== path) await r?.landed?.(at);
  }
}

async function heldAs(
  entry: SyncFsTokenEntry,
  at: string,
  mode: number
): Promise<number | undefined> {
  const g = guardOf(entry);
  const look = reachLook(g);
  if (!g || !look || !claimsOf(entry)?.shared(at)) return undefined;
  const st = await entry.fs.stat(at, { [reach]: look });
  if (!st.isFile || (st.dev !== undefined && !st.keyed)) return undefined;
  const want = (mode & HOLD_READ ? R_OK : 0) | (mode & HOLD_WRITE ? W_OK : 0);
  const own = st.dev === undefined ? st.uid === g.cred.euid : st.justMade === true;
  const mine = (mode & HOLD_CREATED) !== 0 && own;
  if (!mine && !permits(g.cred, permOf(st), want, false)) throw outdated(at);
  return st.ino;
}

async function observedHold(
  entry: SyncFsTokenEntry,
  path: string,
  real: string | undefined,
  req: SyncFsRequest,
  current: boolean
): Promise<{ stat?: FsStat; bound: SyncFsRequest; state: LookupState }> {
  if (!current) return { bound: req, state: await lookupState(entry, path, real, req) };
  const stat = await entry.fs.stat(real ?? path);
  if (!stat.isFile) throw syncError(stat.isDirectory ? 'EISDIR' : 'ENXIO', path);
  if (stat.readonly && (req.mode ?? 0) & HOLD_WRITE) throw syncError('EROFS', path);
  return { stat, bound: { ...req, ino: stat.ino }, state: 'same' };
}

async function heldOpen(
  entry: SyncFsTokenEntry,
  path: string,
  real: string | undefined,
  req: SyncFsRequest,
  [fid, mounted, ref]: readonly [string | undefined, MountedFileExtent | undefined, object?],
  state: LookupState,
  stat?: FsStat
): Promise<
  number | { handle: number; real: string; stat?: SyncFsStatJson } | { relookup: true } | null
> {
  const mode = req.mode ?? 0;
  if (state === 'replaced' && mode & HOLD_RELOOKUP) return { relookup: true };
  if (state !== 'same') throw syncError('ENOENT', path);
  const access = mode & ACCESS_BITS;
  const handle = entry.hold?.(
    path,
    true,
    true,
    real,
    undefined,
    req.ino,
    fid,
    access,
    mounted,
    ref
  );
  if (handle === undefined) return null;
  await entry.announceHold?.(real ?? path, fid, ((req.mode ?? 0) & HOLD_CREATED) !== 0);
  if (stat) return { handle, real: real ?? path, stat: statJson(stat) };
  return real !== undefined && real !== path ? { handle, real } : handle;
}

async function openedRef(
  entry: SyncFsTokenEntry,
  at: string,
  stat?: FsStat
): Promise<object | undefined> {
  if (!entry.fs.bindsFiles) return undefined;
  const st = stat ?? (await entry.fs.stat(at).catch(() => undefined));
  return st?.isFile ? st[fileRef] : undefined;
}

async function holdIds(
  entry: SyncFsTokenEntry,
  path: string,
  ino?: number
): Promise<readonly [string | undefined, MountedFileExtent | undefined]> {
  if (ino === undefined) return [undefined, undefined];
  return Promise.all([idOf(entry, path), entry.mountedExtent?.(path, ino)]);
}

async function idOf(entry: SyncFsTokenEntry, path: string): Promise<string | undefined> {
  return (await entry.fileId?.(path)?.catch(() => undefined)) ?? undefined;
}

async function ownEntry(entry: SyncFsTokenEntry, path: string, real: string): Promise<boolean> {
  const own = await entry.fs.realpath?.(path, false).catch((err: unknown) => {
    if ((err as { code?: unknown }).code !== 'ENOENT') throw err;
    return path;
  });
  if (own !== undefined && own !== real) return false;
  const st = await entry.fs.lstat(path);
  if (st.isSymbolicLink) throw syncError('ELOOP', path);
  return true;
}

async function followed(g: Guard, path: string) {
  const st = await g.fs.lstat(path).catch(() => undefined);
  if (st?.isSymbolicLink && !trustedLink(permOf(st), g.links)) deny(g, 'follow', path);
  return done;
}

async function resizeAccess(entry: SyncFsTokenEntry, path: string, handle: number, g: Guard) {
  const changes = entry.replacements;
  const gen = changes?.generation() ?? 0;
  const identity = entry.heldIdentity?.(handle);
  const held = entry.heldAt?.(handle);
  if (!identity || !held || entry.keptFor?.(handle)) throw syncError('ESTALE', path);
  const real = (await entry.fs.realpath?.(path, true)) ?? path;
  const st = await entry.fs.stat(real);
  if (!st.isFile || st.ino !== identity.ino) throw syncError('ESTALE', path);
  if (identity.fid !== undefined && (st.fid ?? (await idOf(entry, real))) !== identity.fid)
    throw syncError('ESTALE', path);
  if (held !== real) {
    if ((st.nlink ?? 1) < 2) throw syncError('ESTALE', path);
    const other = await entry.fs.stat(held);
    if (other.ino !== st.ino || other.dev !== st.dev) throw syncError('ESTALE', path);
  }
  if (st.readonly) throw syncError('EROFS', path);
  await need(g, 'open', path, W_OK, { directory: false });
  await writing(entry, real, HOLD_WRITE);
  if (
    entry.heldAt?.(handle) !== held ||
    entry.keptFor?.(handle) ||
    [path, real, held].some((p) => changes?.inFlight?.(p) || changes?.changedSince(p, gen))
  )
    throw syncError('ESTALE', path);
  return done;
}

function unsigned(value: unknown, max: number): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max;
}

function validDetached(req: SyncFsRequest): boolean {
  const held = req.detached;
  return (
    req.op === 'access' &&
    (held?.op === 'open' || held?.op === 'fchmod') &&
    unsigned(held.inode?.uid, 0xfffffffe) &&
    unsigned(held.inode?.gid, 0xfffffffe) &&
    unsigned(held.inode?.mode, 0o177777) &&
    typeof held.inode?.readonly === 'boolean' &&
    unsigned(req.mode, 0xffffffff) &&
    (held.op !== 'fchmod' || req.mode === 0)
  );
}

async function moveAccess(entry: SyncFsTokenEntry, path: string, g: Guard | undefined) {
  if (g) await movable(g, path);
  await entry.fs.mayChange?.(path, false, true);
  const real = (await entry.fs.realpath?.(path, false)) ?? path;
  if (entry.holdsMount?.(real)) throw syncError('EBUSY', path);
  return done;
}

async function accessOp(entry: SyncFsTokenEntry, path: string, req: SyncFsRequest) {
  const g = guardOf(entry);
  if (req.detached) {
    const { inode, op } = req.detached;
    const error = detachedError(inode, req.mode ?? 0, op, g?.cred);
    if (error === 'EROFS') throw syncError(error, path);
    if (error && g) deny(g, op, path, error);
    return done;
  }
  if (req.accessPath !== undefined) {
    return json(
      g
        ? await checkPathAccess(
            g,
            path,
            req.accessPath,
            req.mode ?? 0,
            req.effective === true,
            req.nofollow === true
          )
        : false
    );
  }
  if (req.arg2 === 'move') return moveAccess(entry, path, g);
  if (!g) return done;
  if (req.arg2 === 'resize') return resizeAccess(entry, path, req.handle ?? -1, g);
  if (req.arg2 === 'follow') return followed(g, path);
  const open = req.arg2 === 'open';
  const cred = open || req.arg2 === 'eaccess' ? g.cred : realIds(g.cred);
  const options = { follow: req.nofollow !== true, ...(open ? { directory: false } : {}) };
  await need({ ...g, cred }, open ? 'open' : 'access', path, req.mode ?? 0, options);
  return done;
}

const CHANGING = new Set<SyncFsOp>([
  'mkdir',
  'create',
  'mkfifo',
  'symlink',
  'unlink',
  'rmdir',
  'rm',
  'rename',
  'link',
  'utimes',
  'lutimes',
  'chmod',
  'chown',
  'lchown',
]);

const CONTENT = new Set<SyncFsOp>(['write', 'pwrite', 'append', 'truncate']);

const REMOVING = new Set<SyncFsOp>(['unlink', 'rmdir', 'rm', 'rename']);

function exclusiveEntry(req: SyncFsRequest): boolean {
  return (
    req.op === 'mkdir' ||
    req.op === 'mkfifo' ||
    req.op === 'symlink' ||
    req.op === 'link' ||
    (req.op === 'copy' && req.exclusive === true) ||
    (req.op === 'create' && req.exclusive !== false)
  );
}

async function mayChange(
  entry: SyncFsTokenEntry,
  path: string,
  req: SyncFsRequest,
  g: Guard,
  target: Guard
) {
  const { mayChange } = entry.fs;
  if (!mayChange) return;
  const { op } = req;
  const check = async (
    guard: Guard,
    at: string,
    follow: boolean,
    whole = false,
    destination = true
  ) => {
    await searchable(guard, op, at, follow);
    if (destination && exclusiveEntry(req) && (await present(guard.fs, at, false)))
      throw syncError('EEXIST', at);
    await mayChange.call(entry.fs, at, follow, whole);
  };
  if (op === 'copy') {
    return check(target, entry.fs.resolvePath(entry.cwd, req.arg2 ?? ''), !req.exclusive);
  }
  if (CONTENT.has(op) && req.handle === undefined) return check(g, path, true);
  if (!CHANGING.has(op)) return;
  const follow = op === 'utimes' || op === 'chmod' || op === 'chown';
  await check(g, path, follow, REMOVING.has(op), op !== 'link');
  if (op === 'rename' || op === 'link') {
    const to = entry.fs.resolvePath(entry.cwd, req.arg2 ?? '');
    await check(target, to, false, op === 'rename');
  }
}

async function guarded(
  entry: SyncFsTokenEntry,
  path: string,
  req: SyncFsRequest
): Promise<{ result: SyncFsResult } | { paths?: GuardPaths; kept?: true }> {
  const g = operationGuard(guardOf(entry));
  if (!g) return (await inShadowedTree(entry, req, path)) ? { result: treeMiss(req, path) } : {};
  if (LOOKS.has(req.op) && (await entry.holdsKept?.(path))) return { kept: true };
  try {
    const target = entry.targetStart === g.start ? g : { ...g, start: entry.targetStart };
    if (await inShadowedTree(entry, req, path)) {
      const [first, second] = namedPaths(entry, req, path);
      await searchable(g, req.op, first as string, followsLast(req));
      if (second !== undefined) await searchable(target, req.op, second, false);
      return { result: treeMiss(req, path) };
    }
    if (req.op === 'mkdir' && !req.exclusive) {
      const owner = mkdirOptions(entry, req.mode).owner;
      if (entry.revoked?.(path)) throw syncError('EIO', path);
      const plain = g.links !== undefined && entry.noLinks ? entry.noLinks : entry.fs;
      const fs = (g.claims && entry.acts) ?? plain;
      await mkdirParents(g, path, fs, owner);
      return { result: done };
    }
    const removing = REMOVING.has(req.op);
    if (!removing) await mayChange(entry, path, req, g, target);
    const paths = await guard(g, path, req, entry.cwd, target);
    if (removing) await mayChange(entry, path, req, g, target);
    return { paths };
  } catch (err) {
    const { code } = err as { code?: unknown };
    const refusal = code === 'EACCES' || code === 'ENOTDIR' || code === 'ELOOP';
    const refused = req.op === 'exists' && refusal ? json(false) : toErrno(err);
    return { result: refused };
  }
}

async function copyOp(
  entry: SyncFsTokenEntry,
  path: string,
  req: SyncFsRequest
): Promise<SyncFsResult> {
  const { fs, cwd } = entry;
  const to = fs.resolvePath(cwd, req.arg2 ?? '');
  const hidden = req.keepsMode ? ((await fs.stat(path))[HIDDEN_BITS] ?? 0) : 0;
  const mode = ((req.mode ?? 0o666) | hidden) & 0o7777 & ~(entry.umask?.() ?? 0o022);
  const owner = ownerFor(entry, mode);
  const made = !owner && (req.exclusive === true || !(await fs.exists(to)));
  const g = guardOf(entry);
  const options = {
    exclusive: req.exclusive === true,
    [reach]: reachContent(g, R_OK),
    over: reachWritten(g),
    ...(owner ? { owner: { ...owner, [reach]: reachNew(g) } } : {}),
  };
  await (fs.copyFile ? fs.copyFile(path, to, options) : copyByBytes(fs, path, to, options));
  if (!owner) await fs.chmod(to, mode, made);
  entry.fresh?.(to);
  return done;
}

const SAME_PREOPEN = Symbol('same preopen');

async function runRename(
  entry: SyncFsTokenEntry,
  from: string,
  to: string,
  raw: string,
  may: Reach | undefined
): Promise<SyncFsResult> {
  const { fs, preopened } = entry;
  const source = renameSource(from, raw);
  if (preopened && fs.checkedRename) {
    try {
      const check = async (view: KernelFs) => {
        if (await samePreopen(view, entry, preopened, from, to)) throw SAME_PREOPEN;
      };
      await fs.checkedRename(source, to, check, { [reach]: may });
    } catch (err) {
      if (err === SAME_PREOPEN) return done;
      throw err;
    }
  } else {
    if (preopened && (await samePreopen(fs, entry, preopened, from, to))) return done;
    await fs.rename(source, to, { [reach]: may });
  }
  entry.renamed?.(from, to);
  const seq = entry.renameSeq?.(from, to);
  return seq === undefined ? done : json({ seq });
}

async function samePreopen(
  fs: KernelFs,
  { holdsMount }: Pick<SyncFsTokenEntry, 'holdsMount'>,
  preopened: NonNullable<SyncFsTokenEntry['preopened']>,
  from: string,
  to: string
): Promise<boolean> {
  if (from !== to && fs.mayMatchDirectory && !(await fs.mayMatchDirectory([from, to], preopened)))
    return false;
  const source = await fs.lstat(from);
  if (!source.isDirectory) return false;
  const dest = await fs.lstat(to).catch((err: unknown) => {
    if ((err as { code?: string })?.code !== 'ENOENT') throw err;
    return undefined;
  });
  const root = async (path: string, st: FsStat | undefined) => {
    if (!st?.isDirectory) return false;
    const id = `${st.dev ?? 0}:${st.ino}`;
    if (preopened(path, id)) return true;
    const real = await fs.realpath?.(path, false);
    return real !== undefined && real !== path && preopened(real, id);
  };
  if (!(await root(from, source)) && !(await root(to, dest))) return false;
  if (from === to || (dest && source.ino === dest.ino && source.dev === dest.dev)) return true;
  const parent = parentOf(to);
  const dir = await fs.stat(parent);
  if (!dir.isDirectory) throw syncError('ENOTDIR', to);
  const old = (await fs.realpath?.(from, false)) ?? from;
  if ((source.dev ?? 0) !== (dir.dev ?? 0))
    throw syncError(holdsMount?.(old) ? 'EBUSY' : 'EXDEV', to);
  const physical = (await fs.realpath?.(parent, true)) ?? parent;
  if (physical === old || physical.startsWith(old === '/' ? '/' : old + '/'))
    throw syncError('EINVAL', to);
  if (dest && !dest.isDirectory) throw syncError('ENOTDIR', to);
  throw syncError('EBUSY', to);
}

async function rmdir(fs: KernelFs, path: string, may: Reach | undefined): Promise<SyncFsResult> {
  const st = await fs.lstat(path);
  if (!st.isDirectory) throw syncError('ENOTDIR', path);
  if (st.readonly) throw syncError('EROFS', path);
  if ((await fs.readdir(path)).length > 0) throw syncError('ENOTEMPTY', path);
  await fs.rm(path, { [reach]: may });
  return done;
}

async function createExclusive(
  fs: KernelFs,
  path: string,
  owner?: NewOwner,
  into?: CheckedParent
): Promise<void> {
  if (fs.createExclusive) return fs.createExclusive(path, owner, into);
  if (
    await fs.lstat(path).then(
      () => true,
      () => false
    )
  )
    throw syncError('EEXIST', path);
  if (into) throw syncError('ENOTSUP', path);
  await fs.writeFile(path, new Uint8Array(0), owner);
}

const appending = new Map<string, Promise<unknown>>();

async function appended(
  fs: KernelFs,
  path: string,
  body: Uint8Array,
  handle?: number,
  bound?: BoundOptions
): Promise<number> {
  const key = (await fs.realpath?.(path, true).catch(() => undefined)) ?? path;
  const before = appending.get(key) ?? Promise.resolve();
  const run = before.then(async () => {
    if (fs.append) return fs.append(path, body, bound);
    const size = (await fs.stat(path, bound)).size;
    const ops = rangedOps(fs);
    if (ops) await ops.pwrite(path, size, body, true, { ...noCreate(handle), ...bound });
    else {
      const whole = new Uint8Array(size + body.length);
      whole.set(await fs.readFileBuffer(path));
      whole.set(body, size);
      await fs.writeFile(path, whole);
    }
    return size + body.length;
  });
  const settled = run.catch(() => undefined);
  appending.set(key, settled);
  void settled.then(() => {
    if (appending.get(key) === settled) appending.delete(key);
  });
  return run;
}

function noCreate(handle: number | undefined): PwriteOptions | undefined {
  return handle === undefined ? undefined : { create: false };
}

async function ranged(
  fs: KernelFs,
  path: string,
  req: SyncFsRequest,
  bound?: BoundOptions
): Promise<SyncFsResult> {
  const ops = rangedOps(fs);
  if (!ops) throw syncError('ENOSYS', path);
  const offset = req.offset ?? 0;
  if (req.op === 'pread')
    return {
      ok: true,
      kind: 'bytes',
      bytes: await ops.pread(path, offset, req.length ?? 0, req.version, bound),
    };
  if (req.op === 'pwrite')
    await ops.pwrite(path, offset, req.body ?? new Uint8Array(0), true, {
      ...noCreate(req.handle),
      ...bound,
    });
  else await ops.truncate(path, req.length ?? 0, req.grow ? { ...bound, grow: true } : bound);
  return done;
}

const CHOWN_OPS = new Set<SyncFsOp>(['chown', 'lchown']);
const UNLINKED_OPS = new Set<SyncFsOp>(['read', 'pread', 'pwrite', 'append', 'truncate']);
const OWN_OPS = new Set<SyncFsOp>(['rm', 'unlink', 'rmdir', 'rename', 'link']);
const TWO_PATHS = new Set<SyncFsOp>(['rename', 'link']);
const UNLINKING_OPS = new Set<SyncFsOp>(['rm', 'unlink', 'rename']);

async function linkedElsewhere(fs: KernelFs, path: string, from?: string): Promise<boolean> {
  if (!mayLink(fs, path)) return false;
  const st = await fs.lstat(path).catch(() => undefined);
  if (!st || (st.nlink ?? 1) < 2) return false;
  const source = from === undefined ? undefined : await fs.lstat(from).catch(() => undefined);
  return !(source && source.ino === st.ino && source.dev === st.dev);
}

const HELD_TRIES = 6;
const HELD_WAIT_MS = 5;

async function gatedByHandle(
  entry: SyncFsTokenEntry,
  opEntry: SyncFsTokenEntry,
  path: string,
  req: SyncFsRequest,
  opReq: SyncFsRequest
): Promise<SyncFsResult> {
  const heldAt = () => (req.handle === undefined ? undefined : opEntry.heldAt?.(req.handle));
  for (let tries = 1; ; tries++) {
    if (req.handle !== undefined) await opEntry.replacements?.landed?.(heldAt() ?? path);
    const at = heldAt() ?? path;
    const bound = boundTo(opEntry, req.handle);
    const serve = async () => {
      const real = await keptOr(opEntry, at, req.handle);
      return run(real === at ? opEntry : opened(opEntry), real, opReq, bound);
    };
    try {
      return await (entry.gate ? entry.gate(at, serve) : serve());
    } catch (err) {
      if (!isOutdated(err) || req.handle === undefined || tries >= HELD_TRIES) throw err;
      await new Promise((resolve) => setTimeout(resolve, tries * HELD_WAIT_MS));
    }
  }
}

function boundTo(entry: SyncFsTokenEntry, handle?: number): BoundOptions | undefined {
  const ref = handle === undefined ? undefined : entry.heldRef?.(handle);
  return ref === undefined ? undefined : { bound: ref };
}

async function keptOr(entry: SyncFsTokenEntry, path: string, handle?: number): Promise<string> {
  if (handle !== undefined) {
    const gate = entry.replacements?.released?.(entry.heldAt?.(handle) ?? path);
    if (gate !== undefined)
      await gate.catch(() => {
        throw syncError('EBUSY', path);
      });
    if (entry.replaced?.(handle)) {
      staleFds++;
      throw syncError('ESTALE', path);
    }
    const hidden = entry.keptFor?.(handle)?.hidden;
    if (hidden !== undefined) return hidden;
    if (entry.heldRef?.(handle) !== undefined) return entry.heldAt?.(handle) ?? path;
    if (entry.retired?.(handle)) {
      staleFds++;
      throw syncError('ESTALE', path);
    }
    const at = entry.heldAt?.(handle) ?? path;
    await bound(entry, at, handle);
    return at;
  }
  const kept = entry.unlinked?.(path);
  return kept && !(await entry.fs.exists(path)) ? kept.hidden : path;
}

async function bound(entry: SyncFsTokenEntry, path: string, handle: number): Promise<void> {
  const bound = entry.boundIno?.(handle);
  if (bound === undefined) return;
  const now = await entry.fs.stat(path).catch(() => undefined);
  if (
    now === undefined &&
    bound.fid !== undefined &&
    !(await entry.fs.lstat(path).catch(() => undefined))
  )
    throw syncError('ENOENT', path);
  const same =
    bound.fid === undefined
      ? now?.ino === bound.ino
      : now?.fid === bound.fid || (await idOf(entry, path)) === bound.fid;
  if (same) {
    entry.trust?.(handle, bound.doubt);
    return;
  }
  staleFds++;
  throw syncError('ESTALE', path);
}

async function keptStat(entry: SyncFsTokenEntry, req: SyncFsRequest): Promise<SyncFsResult> {
  const handle = req.handle!;
  if (req.identity) {
    const path = await keptOr(entry, req.path, handle);
    return json(await roomStat(await entry.fs.stat(path, boundTo(entry, handle)), req));
  }
  const hidden = entry.keptFor?.(handle)?.hidden;
  if (hidden === undefined)
    return { ok: false, errno: 'ENOENT', message: 'the handle keeps no file' };
  return json({ nlink: 0, ...statJson(await entry.fs.stat(hidden)) });
}

async function owned(
  entry: SyncFsTokenEntry,
  own: NonNullable<SyncFsTokenEntry['own']>,
  req: SyncFsRequest,
  path: string,
  target: string
): Promise<SyncFsResult> {
  const source = target === path ? undefined : path;
  if (UNLINKING_OPS.has(req.op) && (await linkedElsewhere(entry.fs, target, source))) {
    return run(entry, path, req);
  }
  return own(target, () => run(entry, path, req));
}

const IDENTITY_OPS = new Set<SyncFsOp>([
  'write',
  'pwrite',
  'truncate',
  'chmod',
  'utimes',
  'chown',
  'lchown',
]);

let served = 0;

export function servedFsCalls(): number {
  return served;
}

let staleFds = 0;

export function staleFdCount(): number {
  return staleFds;
}

export async function dispatchSyncFs(
  req: SyncFsRequest,
  viewer?: Readonly<Cred>,
  cancelled?: AbortSignal
): Promise<SyncFsResult> {
  served++;
  const original = resolveSyncFsToken(req.token);
  const entry =
    original && viewer && original.cred ? { ...original, cred: () => viewer } : original;
  if (!entry) return { ok: false, errno: 'EACCES', message: 'sync-fs: unknown or revoked token' };
  if (req.op === 'tops') return topsOp(entry, req.token);
  if (req.detached !== undefined && !validDetached(req))
    return { ok: false, errno: 'EINVAL', message: 'invalid detached access request' };
  if (!validHandle(entry, req)) return { ok: false, errno: 'EBADF', message: req.path };
  if (req.handle !== undefined && req.op !== 'access') {
    return heldRequest(entry, req, req.handle);
  }
  if (!req.directory && !req.targetDirectory) return serveRequest(entry, req);
  return routedRequest(entry, req, cancelled);
}

const HELD_OPS = new Set<SyncFsOp>([...CONTENT_NEEDS.keys(), 'chown', 'lchown']);

async function heldRequest(
  entry: SyncFsTokenEntry,
  req: SyncFsRequest,
  handle: number
): Promise<SyncFsResult> {
  const claims = HELD_OPS.has(req.op) ? claimsOf(entry) : undefined;
  for (;;) {
    const path = entry.heldAt?.(handle);
    if (path === undefined) return { ok: false, errno: 'EBADF', message: req.path };
    const serve = () => serveRequest(opened(entry), { ...req, path });
    if (!claims || entry.heldRef?.(handle) !== undefined || entry.keptFor?.(handle)) return serve();
    const result = await claims
      .claimed([], [path], async () =>
        entry.heldAt?.(handle) === path && !entry.keptFor?.(handle) ? serve() : undefined
      )
      .catch(toErrno);
    if (result) return result;
  }
}

function opened(entry: SyncFsTokenEntry): SyncFsTokenEntry {
  const open = entry.confined?.open ?? (claimsOf(entry) && entry.noLinks);
  return open ? { ...entry, fs: open, noLinks: open } : entry;
}

function beneath(path: string, root: string): boolean {
  return root === '/' || path === root || path.startsWith(`${root}/`);
}

async function rebase(
  entry: SyncFsTokenEntry,
  route: DirectoryRoute | undefined,
  path: string,
  cancelled?: AbortSignal
) {
  if (!route || !beneath(path, route.root)) return { path };
  const root = await entry.directoryPath?.(route.fd, route.id, cancelled);
  if (root === undefined) throw syncError('EBADF', path);
  const tail = path.slice(route.root.length).replace(/^\/+/, '');
  return { path: tail ? joinName(root, tail) : root, start: root };
}

const REBASES = 8;

async function routedRequest(
  entry: SyncFsTokenEntry,
  req: SyncFsRequest,
  cancelled?: AbortSignal
): Promise<SyncFsResult> {
  try {
    const pair = NAMING.has(req.op);
    const src =
      !pair && req.targetDirectory?.path === req.path ? req.targetDirectory : req.directory;
    const claims = claimsOf(entry);
    for (let tries = 1; ; tries++) {
      const gen = claims?.generation() ?? 0;
      const from = await rebase(entry, src, req.path, cancelled);
      const to = pair
        ? await rebase(entry, req.targetDirectory, req.arg2 ?? '', cancelled)
        : undefined;
      const starts = [from.start, to?.start].filter((start) => start !== undefined);
      const strayed = () => starts.some((start) => claims?.changedSince(start, gen));
      const result = await serveRequest(
        {
          ...entry,
          ...(from.start && { start: from.start }),
          ...(to?.start && { targetStart: to.start }),
          strayed,
        },
        { ...req, path: from.path, ...(to && { arg2: to.path }) }
      );
      if (result.ok || result.errno !== 'ENOENT' || tries >= REBASES || !strayed()) return result;
    }
  } catch (e) {
    return toErrno(e);
  }
}

const TOPS = ['/proc', '/sys'];

async function topsOp(entry: SyncFsTokenEntry, token: string): Promise<SyncFsResult> {
  const found: string[] = [];
  for (const path of TOPS) {
    const r = await dispatchOne(entry, { token, op: 'stat', path });
    found.push(r.ok ? 'ok' : r.errno);
  }
  return json(found);
}

async function serveRequest(entry: SyncFsTokenEntry, req: SyncFsRequest): Promise<SyncFsResult> {
  if (req.identity && req.op === 'create') return created(entry, req);
  const claimed = req.handle === undefined && claimsOf(entry) !== undefined;
  if (claimed || !req.identity || !IDENTITY_OPS.has(req.op))
    return devsOf(entry, req, await dispatchOne(entry, req));
  const { fs, cwd } = entry;
  const path = fs.resolvePath(cwd, req.path);
  const identified = async (held?: HeldEntry): Promise<SyncFsResult> => {
    const own = held ? { ...entry, fs: { ...fs, writeFile: held.writeFile } } : entry;
    const result = await dispatchOne(own, req);
    if (!result.ok) return result;
    if (held && !held.direct) return json(null);
    const look = req.op === 'lchown' ? fs.lstat : fs.stat;
    const st = await look.call(fs, path).catch(() => undefined);
    return json(st ? statJson(st) : null);
  };
  try {
    return await (fs.exclusive
      ? fs.exclusive(path, identified, req.op !== 'lchown')
      : identified());
  } catch (err) {
    return toErrno(err);
  }
}

const DEV_PROBES: ReadonlySet<string> = new Set([
  'stat',
  'lstat',
  'read',
  'exists',
  'chmod',
  'chown',
  'utimes',
]);

const TREE_PROBES: ReadonlySet<string> = new Set([
  'stat',
  'lstat',
  'read',
  'exists',
  'readdir',
  'readlink',
]);

const NAME_OPS: ReadonlySet<string> = new Set([
  'mkdir',
  'rm',
  'unlink',
  'symlink',
  'link',
  'rename',
]);

const PAIRED: ReadonlySet<string> = new Set(['link', 'rename']);

const SHADOW_OPS: ReadonlySet<string> = new Set([
  ...TREE_PROBES,
  'chmod',
  'chown',
  'utimes',
  ...NAME_OPS,
]);

function recursiveMkdir(req: SyncFsRequest): boolean {
  return req.op === 'mkdir' && !req.exclusive;
}

function followsLast(req: SyncFsRequest): boolean {
  return recursiveMkdir(req) || (!NOT_FOLLOWING.has(req.op) && !NAME_OPS.has(req.op));
}

function namedPaths(entry: SyncFsTokenEntry, req: SyncFsRequest, path: string): string[] {
  return PAIRED.has(req.op) ? [path, entry.fs.resolvePath(entry.cwd, req.arg2 ?? '')] : [path];
}

function inTree(path: string): boolean {
  return path === '/proc' || path.startsWith('/proc/') || inSys(path);
}

const ABSENT: ReadonlySet<unknown> = new Set(['ENOENT', 'ENOTDIR']);
const SHADOWS = new WeakMap<object, Seen & { found: boolean }>();

async function shadowed(entry: SyncFsTokenEntry): Promise<boolean> {
  const { fs, changes } = entry;
  const now = performance.now();
  const seen = SHADOWS.get(fs);
  if (changes && seen && unchanged(changes, seen, TOPS, now)) return seen.found;
  const gen = changes?.now();
  const codes = await Promise.all(
    TOPS.map((top) =>
      fs.lstat(top).then(
        () => 'ok',
        (err: { code?: unknown } | null) => err?.code
      )
    )
  );
  const found = codes.includes('ok');
  if (gen === undefined || !codes.every((code) => code === 'ok' || ABSENT.has(code)))
    SHADOWS.delete(fs);
  else SHADOWS.set(fs, { gen, at: now, found });
  return found;
}

async function inShadowedTree(
  entry: SyncFsTokenEntry,
  req: SyncFsRequest,
  path: string
): Promise<boolean> {
  if (req.trees !== true || !SHADOW_OPS.has(req.op)) return false;
  const outside = namedPaths(entry, req, path).filter((p) => !inTree(p));
  if (outside.length === 0 || !(await shadowed(entry))) return false;
  for (const p of outside) {
    if (await enteredAsync(entry.fs, p, followsLast(req), inTree)) return true;
  }
  return false;
}

function treeMiss(req: SyncFsRequest, path: string): SyncFsResult {
  return req.op === 'exists'
    ? json({ tree: true })
    : { ok: false, errno: 'ENOENT', message: `${path}: in a generated tree`, tree: true };
}

async function devsOf(
  entry: SyncFsTokenEntry,
  req: SyncFsRequest,
  result: SyncFsResult
): Promise<SyncFsResult> {
  const devs = req.devs === true && DEV_PROBES.has(req.op);
  const trees = req.trees === true && (TREE_PROBES.has(req.op) || recursiveMkdir(req));
  if (!devs && !trees) return result;
  const absent = result.ok
    ? result.kind === 'json' && result.json === false
    : result.errno === 'ENOENT' && !result.tree;
  if (!absent) return result;
  const path = entry.fs.resolvePath(entry.cwd, req.path);
  const resolved = await missTarget(entry, req, path);
  if (resolved === path) return result;
  if (devs && (resolved === '/dev' || resolved.startsWith('/dev/')))
    return result.ok ? json({ dev: resolved }) : { ...result, dev: resolved };
  if (trees && inTree(resolved))
    return result.ok ? json({ tree: true }) : { ...result, tree: true };
  return result;
}

async function missTarget(
  entry: SyncFsTokenEntry,
  req: SyncFsRequest,
  path: string
): Promise<string> {
  const look = async (op: 'lstat' | 'readlink', at: string) => {
    const r = await dispatchPath(entry, { token: req.token, op, path: at });
    if (!r.ok) throw new Error(r.errno);
    return (r as { json?: unknown }).json;
  };
  return physicalPathAsync(
    {
      lstat: async (p) => (await look('lstat', p)) as { isSymbolicLink?: boolean },
      readlink: async (p) => String(await look('readlink', p)),
    },
    path
  );
}

async function created(entry: SyncFsTokenEntry, req: SyncFsRequest): Promise<SyncFsResult> {
  const result = await dispatchOne(entry, req);
  if (!result.ok) return result;
  const seen = entry.changes?.now();
  const looked = await dispatchOne(entry, { ...req, op: 'stat' });
  if (!looked.ok || looked.kind !== 'json') return json(null);
  const hidden = (looked.json as SyncFsStatJson)[HIDDEN_BITS];
  if (hidden !== undefined) await remember(entry, entry.fs.resolvePath(entry.cwd, req.path));
  return json({
    ...(looked.json as object),
    ...(seen !== undefined && { seen }),
    ...(hidden !== undefined && { hidden }),
  });
}

const DENIED: ReadonlySet<string> = new Set(['EACCES', 'EPERM']);

async function rmPermitted(
  entry: SyncFsTokenEntry,
  path: string,
  req: SyncFsRequest,
  refused: SyncFsResult
): Promise<SyncFsResult> {
  const st = await entry.fs.lstat(path).catch(() => undefined);
  if (!st?.isDirectory || st.readonly) return refused;
  const unlisted = await guarded(entry, path, { ...req, op: 'readdir' });
  if ('result' in unlisted) return unlisted.result;
  const names = await entry.fs.readdir(path).catch(() => undefined);
  if (!names) return refused;
  let first: SyncFsResult | undefined;
  for (const name of names) {
    const child = await dispatchOne(entry, {
      ...req,
      path: joinName(path, name),
    });
    if (!child.ok) first ??= child;
  }
  if (first) return first;
  const g = guardOf(entry);
  if (g?.claims) return dispatchPath(entry, { ...req, op: 'rmdir' });
  if (g) {
    try {
      await inParent(g, 'rm', path, true);
    } catch (err) {
      return toErrno(err);
    }
  }
  return await run(entry, path, req);
}

async function byHandle(
  entry: SyncFsTokenEntry,
  path: string,
  req: SyncFsRequest
): Promise<SyncFsResult | undefined> {
  if (req.op === 'kept') return json(entry.keptFor?.(req.handle ?? -1) !== undefined);
  if (req.op === 'stat' && req.handle !== undefined) return keptStat(entry, req);
  if (CHOWN_OPS.has(req.op) && entry.keptFor?.(req.handle ?? -1)) return chown(entry, path, req);
  return undefined;
}

interface Resolved {
  path: string;
  arg2?: string;
  entry: SyncFsTokenEntry;
}

async function guardAndResolve(
  entry: SyncFsTokenEntry,
  path: string,
  req: SyncFsRequest
): Promise<SyncFsResult | Resolved> {
  const result = await guarded(entry, path, req);
  if ('result' in result) return result.result;
  const { noLinks } = entry;
  const { paths } = result;
  if (result.kept) return { path, entry: opened(entry) };
  const plain = entry.links === undefined ? undefined : noLinks;
  const fs =
    claimsOf(entry) && !LOOKING.has(req.op) ? entry.acts : claimsOf(entry) ? noLinks : plain;
  if (paths?.expected || paths?.createIn)
    return {
      ...paths,
      entry: {
        ...entry,
        fs: fs ?? entry.fs,
        ...(paths.expected && { linkSource: paths.expected }),
        ...(paths.createIn && { createIn: paths.createIn }),
      },
    };
  const typesOnly = paths?.typesOnly && { typesOnly: true as const };
  if (!fs || !paths) return { path, entry: typesOnly ? { ...entry, ...typesOnly } : entry };
  return {
    path: paths.path,
    ...(paths.arg2 ? { arg2: paths.arg2 } : {}),
    entry: { ...entry, fs, ...(paths.absent && { absent: true }), ...typesOnly },
  };
}

function refuseOutside(entry: SyncFsTokenEntry, paths: readonly string[]): void {
  const folders = entry.confined?.folders;
  for (const path of folders ? paths : [])
    if (!folders?.has(path)) throw syncError(folders?.shows(path) ? 'EACCES' : 'ENOENT', path);
}

function targetsOf({ op }: SyncFsRequest, { path, arg2 = path, entry }: Resolved): Targets {
  if (op === 'rename') return { names: [path, arg2], left: path === arg2 ? [] : [path] };
  if (NAMING.has(op)) return { files: [path], names: [arg2] };
  if (REMOVALS.has(op)) return { names: [path], left: [path] };
  if (CREATIONS.has(op) && (op !== 'write' || entry.absent)) return { names: [path] };
  return { files: [path] };
}

class Answered extends Error {
  readonly result: SyncFsResult;

  constructor(result: SyncFsResult) {
    super('answered');
    this.result = result;
  }
}

interface Served extends Targets {
  answer?: SyncFsResult;
  resolved?: Resolved;
}

async function claimedOp(
  entry: SyncFsTokenEntry,
  claims: Claims,
  path: string,
  req: SyncFsRequest
): Promise<SyncFsResult> {
  const pair = NAMING.has(req.op);
  const asked = pair ? [path, entry.fs.resolvePath(entry.cwd, req.arg2 ?? '')] : [path];
  const g = guardOf(entry) as Guard;
  const check = async (): Promise<Served> => {
    if (entry.strayed?.()) throw syncError('ENOENT', path);
    const resolved = await guardAndResolve(entry, path, req);
    if (!('entry' in resolved)) {
      if (!resolved.ok) throw new Answered(resolved);
      return { answer: resolved };
    }
    const targets = targetsOf(req, resolved);
    if (LOOKING.has(req.op)) return { ...targets, resolved };
    const changed = [...(targets.names ?? []), ...(pair ? [] : (targets.files ?? []))];
    refuseOutside(entry, [...(targets.names ?? []), ...(targets.files ?? [])]);
    if (asked[0] !== asked[1]) for (const at of changed) refuseFenced(g, req.op, at);
    return { ...targets, resolved };
  };
  const serve = async ({ answer, resolved }: Served) => {
    if (!resolved) return answer as SyncFsResult;
    if (!req.identity || !IDENTITY_OPS.has(req.op)) return serveResolved(entry, resolved, req);
    return identifiedOp(entry, resolved, path, req);
  };
  if (LOOKING.has(req.op)) return looking(claims, asked, check, serve);
  const opened = req.op === 'create' && req.opening === true;
  const done = ({ resolved }: Served) => {
    if (opened && resolved) entry.created?.add(path, resolved.path);
  };
  const before = async ({ resolved, names = [] }: Served) => {
    const how = req.op === 'rename' ? { from: names[0] as string } : { recursive: req.op === 'rm' };
    const ask = resolved?.entry.fs.askPeers;
    return (await ask?.(names.at(-1) as string, how)) ?? (() => undefined);
  };
  const leaves = req.op === 'rename' || REMOVALS.has(req.op);
  return acting(claims, asked, check, serve, done, leaves ? before : undefined);
}

async function identifiedOp(
  entry: SyncFsTokenEntry,
  resolved: Resolved,
  path: string,
  req: SyncFsRequest
): Promise<SyncFsResult> {
  const { fs } = resolved.entry;
  const run = async (held?: HeldEntry): Promise<SyncFsResult> => {
    const own = held ? { ...fs, writeFile: held.writeFile } : fs;
    const at = { ...resolved, entry: { ...resolved.entry, fs: own } };
    const result = await serveResolved(entry, at, req);
    if (!result.ok) return result;
    if (resolved.path !== path) return json(null);
    const look = req.op === 'lchown' ? fs.lstat : fs.stat;
    const st = await look.call(fs, path).catch(() => undefined);
    return json(st ? statJson(st) : null);
  };
  return fs.exclusive ? fs.exclusive(resolved.path, run, false) : run();
}

const REMOVALS: ReadonlySet<SyncFsOp> = new Set<SyncFsOp>(['unlink', 'rmdir', 'rm']);
const CREATIONS: ReadonlySet<SyncFsOp> = new Set<SyncFsOp>([
  'write',
  'mkdir',
  'symlink',
  'create',
  'mkfifo',
]);
const NAMING: ReadonlySet<SyncFsOp> = new Set<SyncFsOp>(['link', 'rename', 'copy']);

async function newDevName(
  entry: SyncFsTokenEntry,
  path: string,
  req: SyncFsRequest
): Promise<SyncFsResult | undefined> {
  const named = NAMING.has(req.op);
  if (!named && !CREATIONS.has(req.op)) return undefined;
  const target = named ? entry.fs.resolvePath(entry.cwd, req.arg2 ?? '') : path;
  const refused = devCreation(target, entry.cred?.());
  if (!refused) return undefined;
  const there = await entry.fs.lstat(target).then(
    () => true,
    () => false
  );
  if (there) return undefined;
  return { ok: false, errno: refused, message: `${target}: no new names in /dev or /proc` };
}

const MISS_OPS: ReadonlySet<SyncFsOp> = new Set(['stat', 'lstat']);

async function linkFree(fs: SyncFsTokenEntry['fs'], path: string): Promise<boolean> {
  for (let at = path.indexOf('/', 1); ; at = path.indexOf('/', at + 1)) {
    let st: FsStat;
    try {
      st = await fs.lstat(at === -1 ? path : path.slice(0, at));
    } catch (err) {
      return (err as { code?: unknown }).code === 'ENOENT';
    }
    if (st.isSymbolicLink || at === -1) return false;
  }
}

async function dispatchOne(entry: SyncFsTokenEntry, req: SyncFsRequest): Promise<SyncFsResult> {
  if (req.op === 'renames') return json(await visibleRenames(entry, req));
  const result = await dispatchPath(entry, req);
  if (
    result.ok ||
    result.errno !== 'ENOENT' ||
    !req.direct ||
    !MISS_OPS.has(req.op) ||
    req.handle !== undefined
  ) {
    return result;
  }
  const path = entry.fs.resolvePath(entry.cwd, req.path);
  return (await linkFree(entry.fs, path)) ? { ...result, direct: true } : result;
}

async function dispatchPath(entry: SyncFsTokenEntry, req: SyncFsRequest): Promise<SyncFsResult> {
  const { fs, cwd } = entry;
  try {
    const path = fs.resolvePath(cwd, req.path);
    const device = REMOVALS.has(req.op) ? devRemoval(path, entry.cred?.()) : undefined;
    if (device) return { ok: false, errno: device, message: `${path}: a device entry stays` };
    const made = await newDevName(entry, path, req);
    if (made) return made;
    const held = await byHandle(entry, path, req);
    if (held) return held;
    if (req.op === 'access') return await accessOp(entry, path, req);
    if (req.op === 'hold') return await holdOp(entry, path, req);
    const claims = req.handle === undefined ? claimsOf(entry) : undefined;
    if (claims) {
      const result = await claimedOp(entry, claims, path, req).catch(answered);
      return req.op === 'rm' && !result.ok && DENIED.has(result.errno)
        ? await rmPermitted(entry, path, req, result)
        : result;
    }
    const resolved = await guardAndResolve(entry, path, req);
    if ('entry' in resolved) return await serveResolved(entry, resolved, req);
    if (req.op === 'rm' && !resolved.ok && DENIED.has(resolved.errno))
      return await rmPermitted(entry, path, req, resolved);
    return resolved;
  } catch (err) {
    return toErrno(err);
  }
}

function answered(err: unknown): SyncFsResult {
  return err instanceof Answered ? err.result : toErrno(err);
}

async function serveResolved(
  entry: SyncFsTokenEntry,
  { path, arg2, entry: opEntry }: Resolved,
  req: SyncFsRequest
): Promise<SyncFsResult> {
  const opReq = arg2 ? { ...req, arg2 } : req;
  if (req.op === 'statfs') return json((await usageAt(entry, path)) ?? (await storageUsage()));
  if (entry.revoked?.(path)) return { ok: false, errno: 'EIO', message: `${path} was unmounted` };
  if (
    (req.op === 'write' && (req.mode === 1 || req.handle !== undefined)) ||
    UNLINKED_OPS.has(req.op)
  ) {
    return gatedByHandle(entry, opEntry, path, req, opReq);
  }
  if (!entry.own || !OWN_OPS.has(req.op)) return run(opEntry, path, opReq);
  const named = TWO_PATHS.has(req.op) ? entry.fs.resolvePath(entry.cwd, req.arg2 ?? '') : path;
  return owned(opEntry, entry.own, opReq, path, arg2 ?? named);
}
