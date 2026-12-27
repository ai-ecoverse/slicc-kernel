import { permits, permOf, present, R_OK, trustedLink, W_OK, walk, X_OK } from '../fs/access.ts';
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
  readable,
  realIds,
  removable,
  renamable,
  retimable,
  searchable,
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
  type KernelFs,
  type LinkSource,
  lutimesOf,
  mayLink,
  type NewOwner,
  type PwriteOptions,
  publishForOpen,
  rangedOps,
} from '../fs/types.ts';
import { joinName, parentOf, realTarget } from '../fs/walk.ts';
import type { Cred } from '../kernel/cred.ts';
import type { MountedFileExtent } from '../mount/mount-fs.ts';
import { resolveSyncFsToken, type SyncFsTokenEntry } from './sync-fs-token-registry.ts';
import {
  type DirectoryRoute,
  HOLD_CREATED,
  HOLD_CURRENT,
  HOLD_READ,
  HOLD_RELOOKUP,
  HOLD_WRITE,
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
    ...(s[publishForOpen] && { pendingIdentity: true as const }),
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
    ...(s.uid !== undefined ? { uid: s.uid } : {}),
    ...(s.gid !== undefined ? { gid: s.gid } : {}),
    ...(s[HIDDEN_BITS] !== undefined && {
      hidesOther: true as const,
      [HIDDEN_BITS]: s[HIDDEN_BITS],
    }),
  };
}

async function readdirStat(
  fs: KernelFs,
  dir: string,
  g?: Guard
): Promise<Array<[string, SyncFsStatJson | null]>> {
  const listed = await fs.readdirStat(dir);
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

function createOwner(entry: SyncFsTokenEntry, req: SyncFsRequest): NewOwner {
  const mode = (req.mode ?? 0o666) & 0o7777;
  const owner = ownerFor(entry, mode) ?? {
    uid: 0,
    gid: 0,
    mode: mode & ~(entry.umask?.() ?? 0o022),
  };
  if (req.op === 'mkfifo') return { ...owner, fifo: true };
  return req.exclusive === false ? { ...owner, plainCreate: true } : owner;
}

function writeOwner(entry: SyncFsTokenEntry, req: SyncFsRequest): NewOwner | undefined {
  const owner = ownerFor(entry, 0o666);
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

function mkdirOptions(entry: SyncFsTokenEntry, mode = 0o777) {
  const owner = ownerFor(entry, mode);
  if (!owner) return { recursive: true };
  const parents = (0o777 & ~(entry.umask?.() ?? 0o022)) | 0o300;
  return { recursive: true, owner: { ...owner, parents } };
}

async function mkdirExclusive(entry: SyncFsTokenEntry, path: string, mode?: number) {
  const owner = ownerFor(entry, mode ?? 0o777);
  await entry.fs.mkdir(path, { ...entry.createIn, ...(owner && { owner }) });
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
    ? mkdirExclusive(entry, path, req.mode)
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

function readSource(
  entry: SyncFsTokenEntry,
  path: string,
  bound?: BoundOptions
): Promise<Uint8Array> {
  if (bound) return entry.fs.readFileBuffer(path, bound);
  const plain = () => entry.fs.readFileBuffer(path);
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
  req: SyncFsRequest
): Promise<FsStat> {
  if (req.forOpen) return statForOpen(entry, path, req);
  if (req.op === 'stat') return entry.fs.stat(path);
  if (req.freshParent && entry.fs.linkEntryStat) return entry.fs.linkEntryStat(path, false);
  return entry.fs.lstat(path);
}

async function statForOpen(
  entry: SyncFsTokenEntry,
  path: string,
  req: SyncFsRequest
): Promise<FsStat> {
  const look = () => (req.op === 'stat' ? entry.fs.stat(path) : entry.fs.lstat(path));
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
  bound?: BoundOptions
): Promise<SyncFsResult> {
  const { fs, cwd } = entry;
  switch (req.op) {
    case 'read':
      return { ok: true, kind: 'bytes', bytes: await readSource(entry, path, bound) };
    case 'write':
      await fs.writeFile(path, req.body ?? new Uint8Array(0), writeOwner(entry, req), bound);
      return done;
    case 'exists':
      return json(await fs.exists(path));
    case 'stat': {
      const gen = entry.replacements?.generation();
      const found = await shownAs(entry, path, await requestStat(entry, path, req));
      const st = {
        ...(await roomStat(found, req)),
        ...(found.isDirectory && found.directoryPath === req.path ? { plainDir: true } : {}),
      };
      return json(gen === undefined ? st : { ...st, gen });
    }
    case 'lstat': {
      const gen = entry.replacements?.generation();
      const found = await requestStat(entry, path, req);
      const st = statJson(await shownAs(entry, path, found));
      return json(gen === undefined ? st : { ...st, gen });
    }
    case 'readdir':
      return json(await fs.readdir(path));
    case 'readdir-stat':
      return json(await readdirStat(fs, path, guardOf(entry)));
    case 'mkdir':
      return runMkdir(entry, path, req);
    case 'rm':
      await fs.rm(path, { recursive: true });
      return done;
    case 'rename':
      return runRename(entry, path, fs.resolvePath(cwd, req.arg2 ?? ''), req.path);
    case 'link':
      return runLink(entry, path, req);
    case 'unlink':
      await fs.rm(path, { file: true });
      return done;
    case 'rmdir':
      return rmdir(fs, path);
    case 'symlink':
      await fs.symlink(req.arg2 ?? '', path, ownerFor(entry));
      return done;
    case 'copy':
      return copyOp(entry, path, req);
    case 'mkfifo':
    case 'create': {
      await createExclusive(fs, path, createOwner(entry, req), entry.createIn);
      if (req.op === 'create' && req.opening) entry.created?.add(path);
      entry.fresh?.(path);
      return done;
    }
    case 'readlink':
      return json(await fs.readlink(path));
    case 'chmod': {
      const g = guardOf(entry);
      const mode = g ? await chmodMode(g, path, req.mode ?? 0) : (req.mode ?? 0);
      await fs.chmod(path, mode, req.made === true && entry.made?.has(await fs.stat(path)));
      return done;
    }
    case 'utimes':
      await fs.utimes(path, ...(await timesOf(entry, path, req)));
      return done;
    case 'lutimes':
      await lutimesOf(fs, path, ...(await timesOf(entry, path, req)));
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
  return { fs: entry.fs, cred, pid: entry.pid ?? 0, dac: entry.dac, start: entry.start, ...links };
}

const FOLLOWING = new Set<SyncFsOp>(['exists', 'stat', 'chown', 'statfs']);
const LOOKS = new Set<SyncFsOp>(['exists', 'stat', 'lstat']);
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
    return req.mode === 2 || ((req.mode === 0 || req.mode === 1) && (access & HOLD_WRITE) !== 0);
  if (CHOWN_OPS.has(req.op)) return access !== 0;
  const need = CONTENT_NEEDS.get(req.op);
  return need !== undefined && (access & need) === need;
}

async function copyDestination(target: Guard, to: string, exclusive: boolean): Promise<void> {
  if (exclusive) return inParent(target, 'copy', to, 'exclusive');
  const refreshed = target.fs.refreshParentMiss?.(parentOf(to)) === true;
  const walked = await need(target, 'copy', to, 0, { follow: true });
  const st = await target.fs.stat(walked.path).catch((err: { code?: string }) => {
    if (err.code !== 'ENOENT') throw err;
  });
  if (st?.readonly) throw syncError('EROFS', to);
  if (st) await writable(target, 'copy', to);
  else await creatable(target, 'copy', to, refreshed);
}

async function guard(
  g: Guard,
  path: string,
  req: SyncFsRequest,
  cwd: string,
  target: Guard
): Promise<GuardPaths | undefined> {
  const { op } = req;
  if (FOLLOWING.has(op) || NOT_FOLLOWING.has(op)) {
    const walked = await need(g, op, path, 0, { follow: FOLLOWING.has(op) });
    return { path: walked.path };
  }
  const other = () => g.fs.resolvePath(cwd, req.arg2 ?? '');
  switch (op) {
    case 'readdir':
    case 'readdir-stat': {
      await listable(g, op, path);
      const w = await walkSafe(g, path, true);
      return { path: w };
    }
    case 'mkdir':
    case 'mkfifo':
      return exclusiveEntryTarget(g, op, path);
    case 'create':
      return req.exclusive === false
        ? followedCreationTarget(g, path)
        : exclusiveEntryTarget(g, op, path);
    case 'symlink':
      await inParent(g, op, path, 'exclusive');
      return { path: await walkSafe(g, path, false) };
    case 'unlink':
    case 'rmdir': {
      await inParent(g, op, path, true);
      const w = await walkSafe(g, path, false);
      return { path: w };
    }
    case 'rm': {
      await removable(g, op, path);
      const w = await walkSafe(g, path, false);
      return { path: w };
    }
    case 'rename': {
      const to = other();
      await renamable(g, path, to, target);
      const fromWalked = await walkSafe(g, path, false);
      const toWalked = await walkSafe(target, to, false);
      return { path: fromWalked, arg2: toWalked };
    }
    case 'copy': {
      const to = other();
      await readable(g, op, path);
      await copyDestination(target, to, req.exclusive === true);
      return { path: await walkSafe(g, path, true), arg2: await walkSafe(target, to, false) };
    }
    case 'link': {
      const to = other();
      const follow = req.mode === 1;
      return linkable(g, path, to, follow, target);
    }
    case 'utimes':
    case 'lutimes': {
      await retimable(g, op, path, req.now === true);
      const follow = op === 'utimes';
      const w = await walkSafe(g, path, follow);
      return { path: w };
    }
    case 'read':
    case 'pread':
      if (req.handle === undefined) await readable(g, op, path);
      return { path: await walkSafe(g, path, true) };
    case 'pwrite':
    case 'append':
    case 'truncate':
      if (req.handle === undefined) await fileWritable(g, op, path);
      return { path: await walkSafe(g, path, true) };
    case 'write':
      if (req.handle === undefined) await writable(g, op, path);
      return { path: await walkSafe(g, path, true) };
    default:
      return { path: await walkSafe(g, path, true) };
  }
}

async function opening(entry: SyncFsTokenEntry, path: string, mode: number): Promise<void> {
  const g = guardOf(entry);
  const want = (mode & HOLD_READ ? R_OK : 0) | (mode & HOLD_WRITE ? W_OK : 0);
  const created = (mode & HOLD_CREATED) !== 0 && entry.created?.take(path) === true;
  if (g && !created) {
    await need(g, 'open', path, want, { directory: false });
  }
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
  if (req.handle === undefined) await entry.confined?.content(path, !req.nofollow);
  if (!(on && open)) {
    entry.hold?.(path, on, open, undefined, req.handle);
    return done;
  }
  const r = entry.replacements;
  const current = !!(mode & HOLD_CURRENT && mode & HOLD_RELOOKUP && !(mode & HOLD_CREATED));
  const openIt = () => registerHold(entry, path, req, mode, current);
  return current && r?.metadata ? r.metadata(path, openIt) : openIt();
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
      const fs = g.links !== undefined && entry.noLinks ? entry.noLinks : entry.fs;
      await mkdirParents(g, path, fs, owner);
      return { result: done };
    }
    const removing = REMOVING.has(req.op);
    if (!removing) await mayChange(entry, path, req, g, target);
    const paths = await guard(g, path, req, entry.cwd, target);
    if (removing) await mayChange(entry, path, req, g, target);
    return { paths };
  } catch (err) {
    const refusal = (err as { code?: unknown }).code === 'EACCES';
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
  const options = { exclusive: req.exclusive === true, ...(owner ? { owner } : {}) };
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
  raw: string
): Promise<SyncFsResult> {
  const { fs, preopened } = entry;
  const source = renameSource(from, raw);
  if (preopened && fs.checkedRename) {
    try {
      await fs.checkedRename(source, to, async (view) => {
        if (await samePreopen(view, entry, preopened, from, to)) throw SAME_PREOPEN;
      });
    } catch (err) {
      if (err === SAME_PREOPEN) return done;
      throw err;
    }
  } else {
    if (preopened && (await samePreopen(fs, entry, preopened, from, to))) return done;
    await fs.rename(source, to);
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

async function rmdir(fs: KernelFs, path: string): Promise<SyncFsResult> {
  const st = await fs.lstat(path);
  if (!st.isDirectory) throw syncError('ENOTDIR', path);
  if (st.readonly) throw syncError('EROFS', path);
  if ((await fs.readdir(path)).length > 0) throw syncError('ENOTEMPTY', path);
  await fs.rm(path);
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

async function gatedByHandle(
  entry: SyncFsTokenEntry,
  opEntry: SyncFsTokenEntry,
  path: string,
  req: SyncFsRequest,
  opReq: SyncFsRequest
): Promise<SyncFsResult> {
  const heldAt = () => (req.handle === undefined ? undefined : opEntry.heldAt?.(req.handle));
  if (req.handle !== undefined) await opEntry.replacements?.landed?.(heldAt() ?? path);
  const at = heldAt() ?? path;
  const bound = boundTo(opEntry, req.handle);
  const serve = async () => {
    const real = await keptOr(opEntry, at, req.handle);
    return run(real === at ? opEntry : opened(opEntry), real, opReq, bound);
  };
  return entry.gate ? entry.gate(at, serve) : serve();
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
    const path = entry.heldAt?.(req.handle);
    if (path === undefined) return { ok: false, errno: 'EBADF', message: req.path };
    return serveRequest(opened(entry), { ...req, path });
  }
  if (!req.directory && !req.targetDirectory) return serveRequest(entry, req);
  return routedRequest(entry, req, cancelled);
}

function opened(entry: SyncFsTokenEntry): SyncFsTokenEntry {
  const open = entry.confined?.open;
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

async function routedRequest(
  entry: SyncFsTokenEntry,
  req: SyncFsRequest,
  cancelled?: AbortSignal
): Promise<SyncFsResult> {
  try {
    const pair = NAMING.has(req.op);
    const src =
      !pair && req.targetDirectory?.path === req.path ? req.targetDirectory : req.directory;
    const from = await rebase(entry, src, req.path, cancelled);
    const to = pair
      ? await rebase(entry, req.targetDirectory, req.arg2 ?? '', cancelled)
      : undefined;
    return await serveRequest(
      {
        ...entry,
        ...(from.start && { start: from.start }),
        ...(to?.start && { targetStart: to.start }),
      },
      { ...req, path: from.path, ...(to && { arg2: to.path }) }
    );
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
  if (!req.identity || !IDENTITY_OPS.has(req.op))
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
  if (paths?.expected || paths?.createIn)
    return {
      ...paths,
      entry: {
        ...entry,
        fs: entry.links !== undefined && noLinks ? noLinks : entry.fs,
        ...(paths.expected && { linkSource: paths.expected }),
        ...(paths.createIn && { createIn: paths.createIn }),
      },
    };
  if (entry.links === undefined || !noLinks || !paths) return { path, entry };
  return {
    path: paths.path,
    ...(paths.arg2 ? { arg2: paths.arg2 } : {}),
    entry: { ...entry, fs: noLinks },
  };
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
    const resolved = await guardAndResolve(entry, path, req);
    if (!('entry' in resolved)) {
      if (req.op === 'rm' && !resolved.ok && DENIED.has(resolved.errno))
        return await rmPermitted(entry, path, req, resolved);
      return resolved;
    }
    const { path: resolvedPath, arg2: resolvedArg2, entry: opEntry } = resolved;
    const opReq = resolvedArg2 ? { ...req, arg2: resolvedArg2 } : req;
    if (req.op === 'statfs')
      return json((await usageAt(entry, resolvedPath)) ?? (await storageUsage()));
    if (entry.revoked?.(resolvedPath))
      return { ok: false, errno: 'EIO', message: `${resolvedPath} was unmounted` };
    if (
      (req.op === 'write' && (req.mode === 1 || req.handle !== undefined)) ||
      UNLINKED_OPS.has(req.op)
    ) {
      return await gatedByHandle(entry, opEntry, resolvedPath, req, opReq);
    }
    if (!entry.own || !OWN_OPS.has(req.op)) return await run(opEntry, resolvedPath, opReq);
    const target =
      resolvedArg2 ?? (TWO_PATHS.has(req.op) ? fs.resolvePath(cwd, req.arg2 ?? '') : resolvedPath);
    return await owned(opEntry, entry.own, opReq, resolvedPath, target);
  } catch (err) {
    return toErrno(err);
  }
}
