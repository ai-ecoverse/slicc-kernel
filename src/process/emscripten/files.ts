import { detachedLinks } from '../../fs/detached-inode.ts';
import { devCreation, devRemoval, heldDirectoryPath } from '../../fs/dev-removal.ts';
import { longParent, overPath } from '../../fs/limits.ts';
import { encodeName, nameSize } from '../../fs/name-bytes.ts';
import { physicalPath } from '../../fs/physical-path.ts';
import { inodeOf } from '../../fs/types.ts';
import { joinName } from '../../fs/walk.ts';
import type { Cred } from '../../kernel/cred.ts';
import { PIPEFS_DEV } from '../../kernel/fd-table.ts';
import { hostnameOf, hostsFile, initHostname } from '../../kernel/net/loopback-names.ts';
import { type MountLine, PROC_FD_DIR_MODE } from '../../kernel/proc-info.ts';
import type { FdInfo } from '../../kernel/process.ts';
import { EMSCRIPTEN_FIXED_DIRS } from '../../realm/emscripten-mounts.ts';
import type { SyncFsBridgeStat, SyncFsUsage } from '../../realm/sync-fs-wire.ts';
import { OS_RELEASE } from '../../version.ts';
import { descriptorPath } from '../fd-path.ts';
import {
  devFdStat,
  devMeta,
  devReaddir,
  devResolveTarget,
  devStat,
  devSync,
  inDev,
} from '../js/js-dev.ts';
import { accounts } from '../process-fds.ts';
import { FDFLAGS, OFLAGS, RIGHTS } from '../wasi/wasi-abi.ts';
import { deviceOf } from '../wasi/wasi-fds.ts';
import {
  finalOf,
  type SearchKind,
  slashed,
  type WasiEntry,
  dirOf as within,
} from '../wasi/wasi-files.ts';
import type { WasiMemory } from '../wasi/wasi-memory.ts';
import { wasiErrno } from '../wasi-errno.ts';
import type { EmContext } from './context.ts';
import { AT_FDCWD } from './cwd.ts';
import { EM, EmError, errnoOf, negated } from './errno.ts';
import { pair64, signed64 } from './i64.ts';
import {
  DIRENT_SIZE,
  type EmStat,
  putString,
  S_IFCHR,
  S_IFDIR,
  S_IFIFO,
  S_IFLNK,
  S_IFMT,
  S_IFREG,
  S_IFSOCK,
  writeDirent,
  writeStat,
  writeStatfs,
} from './layout.ts';

export const O_ACCMODE = 0o3;
export const O_WRONLY = 0o1;
export const O_RDWR = 0o2;
export const O_CREAT = 0o100;
export const O_EXCL = 0o200;
export const O_TRUNC = 0o1000;
export const O_APPEND = 0o2000;
export const O_NONBLOCK = 0o4000;
export const O_DIRECTORY = 0o200000;
export const O_NOFOLLOW = 0o400000;
export const O_CLOEXEC = 0o2000000;
export const O_PATH = 0o10000000;

const PATH_FLAGS = O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC;

const AT_SYMLINK_NOFOLLOW = 0x100;
const AT_REMOVEDIR = 0x200;
const AT_SYMLINK_FOLLOW = 0x400;
const AT_EACCESS = 0x200;
const AT_EMPTY_PATH = 0x1000;

const UTIME_NOW = 0x3fffffff;
const UTIME_OMIT = 0x3ffffffe;

const DT_CHR = 2;
const DT_DIR = 4;
const DT_REG = 8;
const DT_LNK = 10;

interface Listing {
  names: string[];
  stats: Map<string, SyncFsBridgeStat | null>;
  path: string;
}

export interface FilesState {
  listings: WeakMap<object, { listing: Listing; pos: number }>;
}

export function fdAlias(ctx: EmContext, path: string): number | undefined {
  const alias = descriptorPath(path, '/', ctx.pid);
  return alias?.tail ? undefined : alias?.fd;
}

function credOf(ctx: EmContext): Cred {
  return ctx.call({ op: 'proc-cred' }) as Cred;
}

function typeOf(st: SyncFsBridgeStat): number {
  if (st.isSymbolicLink) return S_IFLNK;
  if (st.isDirectory) return S_IFDIR;
  if (st.isSocket) return S_IFSOCK;
  if (st.isFifo) return S_IFIFO;
  if (st.isFile) return S_IFREG;
  const own = (st.mode ?? 0) & S_IFMT;
  return own || S_IFREG;
}

const RDEV: Readonly<Record<string, number>> = {
  '/dev/null': 0x103,
  '/dev/zero': 0x105,
  '/dev/full': 0x107,
  '/dev/random': 0x4000,
  '/dev/urandom': 0x4100,
  '/dev/tty': 0x500,
  '/dev/ptmx': 0x502,
  '/dev/sealed': 0xafa,
  '/dev/clipboard': 0xafb,
  '/dev/embedder': 0xafc,
};

const PTS = /^\/dev\/pts\/(\d+)$/;

function rdevOf(path: string): number {
  const n = PTS.exec(path)?.[1];
  if (n === undefined) return RDEV[path] ?? 0;
  const minor = Number(n);
  return ((minor & 0xfff00) << 12) | (136 << 8) | (minor & 0xff);
}

export function emStat(ctx: EmContext, path: string, st: SyncFsBridgeStat, size?: number): EmStat {
  const owners = ctx.host.o.fs.owners === true;
  const type = typeOf(st);
  const fallback = type === S_IFDIR || type === S_IFLNK ? 0o777 : 0o666;
  const perm = (st.mode ?? fallback) & 0o7777;
  const mode = type | (owners ? perm : perm || fallback);
  const bytes = type === S_IFDIR ? 4096 : (size ?? st.size);
  const mtimeMs = st.mtimeMs ?? 0;
  let uid = owners ? (st.uid ?? 0) : 0;
  let gid = owners ? (st.gid ?? 0) : 0;
  if (!ctx.init.owners && !ctx.credAbi) {
    uid = 1000;
    gid = 1000;
  } else if (!ctx.init.owners) {
    const cred = credOf(ctx);
    uid = cred.euid;
    gid = cred.egid;
  }
  return {
    dev: st.dev ?? 1,
    ino: st.ino ?? inodeOf(path),
    mode,
    nlink: st.nlink ?? 1,
    uid,
    gid,
    rdev: type === S_IFCHR ? rdevOf(path) : 0,
    size: bytes,
    atimeMs: st.atimeMs ?? mtimeMs,
    mtimeMs,
    ctimeMs: st.ctimeMs ?? mtimeMs,
    blocks: Math.ceil(bytes / 4096) * 8,
  };
}

function devKernel(ctx: EmContext) {
  return { json: (req: Parameters<EmContext['call']>[0]) => ctx.call(req) };
}

const PTMX = '/dev/ptmx';

function bridgeStat(ctx: EmContext, path: string, follow: boolean, flush = true): SyncFsBridgeStat {
  const fs = ctx.host.o.fs;
  if (path === PTMX && ctx.sys.openPty) return devSync(devKernel(ctx), devStat(PTMX, true));
  if (inDev(path)) {
    try {
      return devSync(devKernel(ctx), devStat(path, follow));
    } catch (err) {
      if ((err as { code?: string }).code !== 'ENOENT') throw err;
    }
  }
  if (flush) ctx.host.fds.flushPath(path);
  try {
    return follow ? fs.stat(path) : fs.lstat(path);
  } catch (err) {
    const real = follow && missing(err) ? devTarget(ctx, path) : undefined;
    if (real === undefined) throw err;
    return bridgeStat(ctx, real, true, flush);
  }
}

function linkTarget(ctx: EmContext, path: string): string | undefined {
  try {
    const real = physicalPath(ctx.host.o.fs, path);
    return real === path ? undefined : real;
  } catch {
    return undefined;
  }
}

function devTarget(ctx: EmContext, path: string): string | undefined {
  const real = linkTarget(ctx, path);
  return real !== undefined && inDev(real) ? real : undefined;
}

function openTarget(ctx: EmContext, path: string): string | undefined {
  const real = linkTarget(ctx, path);
  if (real === undefined) return undefined;
  const alias = fdAlias(ctx, real);
  const open = alias === undefined ? inDev(real) : ctx.host.fds.find(alias) !== undefined;
  return open ? real : undefined;
}

function linkStat(target: string): SyncFsBridgeStat {
  return {
    isFile: false,
    isDirectory: false,
    isSymbolicLink: true,
    size: nameSize(target),
    mode: S_IFLNK | 0o777,
    mtimeMs: Date.now(),
  };
}

export function fdTarget(ctx: EmContext, fd: number, display = false): string {
  const e = ctx.host.fds.get(fd);
  if (e.type === 'file') return e.file.path;
  if (e.type === 'dir') return e.path;
  if (e.type === 'device') return `/dev/${e.device}`;
  if (ctx.host.fds.kind(fd, e) === 'stream') {
    const info = ctx.call({ op: 'fd-info', fd }) as Pick<FdInfo, 'fifo' | 'fifoStat'>;
    if (info.fifo !== undefined) return info.fifo;
    if (display && info.fifoStat) return `pipe:[${info.fifoStat.ino}]`;
  }
  if (display && e.pathOnly) return referenceTarget(ctx, fd);
  const target = devSync(devKernel(ctx), devResolveTarget(`/dev/fd/${fd}`));
  return target ?? `pipe:[${fd}]`;
}

function referenceTarget(ctx: EmContext, fd: number): string {
  let retained: SyncFsBridgeStat | undefined;
  const kernel = {
    json: (req: Parameters<EmContext['call']>[0]) => {
      const answer = ctx.call(req);
      if (req.op === 'fd-vfs-stat') retained = (answer as { stat?: SyncFsBridgeStat }).stat;
      return answer;
    },
  };
  const target = devSync(kernel, devResolveTarget(`/dev/fd/${fd}`));
  const ino = retained?.ino;
  if (
    retained?.isFifo &&
    retained.dev === PIPEFS_DEV &&
    ino !== undefined &&
    Number.isSafeInteger(ino) &&
    ino > 0
  )
    return `pipe:[${ino}]`;
  return target ?? `pipe:[${fd}]`;
}

function unvisited(seen: Set<number>, fd: number): void {
  if (seen.has(fd)) throw new EmError(EM.BADF);
  seen.add(fd);
}

export function pathStat(
  ctx: EmContext,
  path: string,
  follow: boolean,
  seen = new Set<number>()
): EmStat {
  const alias = fdAlias(ctx, path);
  if (alias !== undefined) {
    if (follow) return fdStat(ctx, alias, seen);
    const target = /^\/dev\/std/.test(path) ? '' : fdTarget(ctx, alias);
    if (/^\/dev\/std/.test(path)) return emStat(ctx, path, linkStat(`/proc/self/fd/${alias}`));
    return emStat(ctx, path, {
      ...linkStat(target),
      ...ctx.host.procFdOwner(),
      size: 0,
      mode: S_IFLNK | 0o700,
    });
  }
  if (procFdDir(ctx, path)) {
    return emStat(ctx, path, {
      isFile: false,
      isDirectory: true,
      size: 0,
      ...ctx.host.procFdOwner(),
      mode: PROC_FD_DIR_MODE,
      mtimeMs: Date.now(),
    });
  }
  return emStat(ctx, path, bridgeStat(ctx, path, follow));
}

function kernelFdStat(ctx: EmContext, fd: number, kind: string, pathOnly = false): EmStat {
  if (kind === 'file') {
    const st = ctx.call({ op: 'fd-vfs-stat', fd, full: true }) as {
      path: string;
      size: number;
      stat?: SyncFsBridgeStat;
      times?: Pick<SyncFsBridgeStat, 'atimeMs' | 'mtimeMs' | 'ctimeMs'>;
      orphan?: true;
      kept?: true;
    };
    if (
      pathOnly &&
      !st.orphan &&
      !st.kept &&
      st.stat?.isFile &&
      ctx.host.fds.flushBuffered(st.path, st.stat)
    )
      return kernelFdStat(ctx, fd, kind);
    const base = st.stat ?? { isDirectory: false, isFile: true, size: st.size };
    const links = st.orphan && detachedLinks(st);
    return emStat(ctx, st.path, { ...base, ...st.times, ...links }, st.size);
  }
  if (kind === 'tty' || kind === 'device' || kind === 'stream') {
    return emStat(ctx, fdTarget(ctx, fd), devSync(devKernel(ctx), devFdStat(fd)));
  }
  const type = kind === 'socket' ? S_IFSOCK : S_IFCHR;
  const now = Date.now();
  return emStat(ctx, `pipe:${fd}`, {
    isFile: false,
    isDirectory: false,
    ...(type === S_IFSOCK ? { isSocket: true } : {}),
    size: 0,
    mode: type | 0o600,
    mtimeMs: now,
  });
}

function writeUsage(mem: WasiMemory, buf: number, usage: SyncFsUsage | null): void {
  const free = usage ? Math.max(0, Math.floor((usage.quota - usage.usage) / 4096)) : 500000;
  writeStatfs(mem, buf, {
    bsize: 4096,
    blocks: usage ? Math.ceil(usage.quota / 4096) : 1000000,
    bfree: free,
    bavail: free,
    files: 1000000,
    ffree: 500000,
    fsid: 42,
    flags: 2,
    namelen: 255,
  });
}

function openPathOf(ctx: EmContext, fd: number): string {
  const e = ctx.host.fds.get(fd);
  if (e.type !== 'kernel' || ctx.host.fds.kind(fd, e) !== 'file') return fdTarget(ctx, fd);
  return (ctx.call({ op: 'fd-vfs-stat', fd }) as { path: string }).path;
}

function fdUsage(ctx: EmContext, fd: number): SyncFsUsage | null {
  const path = openPathOf(ctx, fd);
  if (!path.startsWith('/')) return null;
  try {
    return ctx.statfs(path);
  } catch (e) {
    if (errnoOf(e) === undefined) throw e;
    const targets = (ctx.call({ op: 'mount-list' }) as MountLine[]).map(({ target }) => target);
    const above = targets.filter((target) => path.startsWith(`${target}/`));
    return ctx.statfs(above.reduce((far, at) => (at.length > far.length ? at : far), '/'));
  }
}

export function fdStat(ctx: EmContext, fd: number, seen = new Set<number>()): EmStat {
  const { fds } = ctx.host;
  const dir = fds.find(fd);
  if (dir?.type === 'dir' && heldDirectoryPath(dir.path)) {
    unvisited(seen, fd);
    return emStat(ctx, dir.path, fds.directoryStat(fd));
  }
  const e = fds.get(fd);
  unvisited(seen, fd);
  if (e.type === 'dir')
    return e.detached ? emStat(ctx, e.path, e.detached) : pathStat(ctx, e.path, true, seen);
  if (e.type === 'device') {
    return emStat(ctx, `/dev/${e.device}`, bridgeStat(ctx, `/dev/${e.device}`, true));
  }
  if (e.type === 'file') {
    const file = e.file;
    let st: SyncFsBridgeStat | undefined;
    const kept = (): SyncFsBridgeStat | undefined => {
      const handle = file.buffer.handle;
      try {
        return handle === undefined ? undefined : ctx.host.o.fs.keptStat?.(handle);
      } catch {
        return undefined;
      }
    };
    try {
      file.buffer.flush();
      st = ctx.host.o.fs.stat(file.path);
    } catch {
      st = kept();
    }
    const bound = file.buffer.bound;
    if (st && bound?.ino !== undefined && st.ino !== bound.ino) st = kept() ?? bound;
    const base = st ?? { isFile: true, isDirectory: false, size: 0, ...bound, nlink: 0 };
    const orphan = file.buffer.isOrphan();
    return emStat(ctx, file.path, orphan ? { ...base, nlink: 0 } : base, file.size());
  }
  return kernelFdStat(ctx, fd, fds.kind(fd, e), e.pathOnly);
}

export function pathOnly(ctx: EmContext, fd: number): boolean {
  const e = ctx.host.fds.find(fd);
  return (e?.type === 'dir' || e?.type === 'kernel') && e.pathOnly === true;
}

export function refusePathOnly(ctx: EmContext, fd: number): void {
  if (pathOnly(ctx, fd)) throw new EmError(EM.BADF);
}

function accessFlags(ctx: EmContext, fd: number, e: WasiEntry): number {
  if (e.type === 'dir') return O_DIRECTORY | (e.pathOnly ? O_PATH : 0);
  if (e.type === 'file') {
    const acc = e.file.writable ? (e.file.readable ? O_RDWR : O_WRONLY) : 0;
    return acc | (e.file.append ? O_APPEND : 0) | (e.file.nonblock ? O_NONBLOCK : 0);
  }
  if (e.type === 'device')
    return e.access === 'read' ? 0 : e.access === 'write' ? O_WRONLY : O_RDWR;
  const { access, flags } = ctx.host.fds.status(fd);
  if (access === 'path') return O_PATH;
  const acc = access === 'read' ? 0 : access === 'write' ? O_WRONLY : O_RDWR;
  return acc | (flags & (O_APPEND | O_NONBLOCK));
}

function rightsOf(flags: number): bigint {
  const acc = flags & O_ACCMODE;
  if (acc === O_WRONLY) return RIGHTS.ALL & ~RIGHTS.FD_READ;
  if (acc !== 0) return RIGHTS.ALL;
  return RIGHTS.ALL & ~RIGHTS.FD_WRITE;
}

function oflagsOf(flags: number): number {
  return (
    (flags & O_CREAT ? OFLAGS.CREAT : 0) |
    (flags & O_DIRECTORY ? OFLAGS.DIRECTORY : 0) |
    (flags & O_EXCL ? OFLAGS.EXCL : 0) |
    (flags & O_TRUNC ? OFLAGS.TRUNC : 0)
  );
}

function fdflagsOf(flags: number): number {
  return (flags & O_APPEND ? FDFLAGS.APPEND : 0) | (flags & O_NONBLOCK ? FDFLAGS.NONBLOCK : 0);
}

function refusedCreation(ctx: EmContext, path: string): void {
  const cred = ctx.host.o.fs.owners ? credOf(ctx) : undefined;
  const refused = devCreation(path, cred);
  if (!refused) return;
  try {
    bridgeStat(ctx, path, false);
  } catch {
    throw new EmError(wasiErrno(refused));
  }
}

function etcDefaults(ctx: EmContext): Record<string, string> {
  const env = { ...ctx.init.env, HOSTNAME: initHostname(ctx.init) };
  const { passwd, group } = accounts(env);
  return {
    '/etc/passwd': passwd,
    '/etc/group': group,
    '/etc/hosts': hostsFile(hostnameOf(env)),
    '/etc/hostname': `${hostnameOf(env)}\n`,
  };
}

function seed(ctx: EmContext, path: string, text: string): void {
  const fs = ctx.host.o.fs;
  if (fs.exists(path)) return;
  try {
    fs.create?.(path, fs.owners ? 0o644 : undefined, false);
    fs.writeFile(path, encodeName(text));
    if (((fs.stat(path).mode ?? 0o644) & 0o7777) !== 0o644) fs.chmod(path, 0o644);
  } catch {}
}

function missing(err: unknown): boolean {
  return (err as { code?: unknown }).code === 'ENOENT';
}

export function openPath(ctx: EmContext, path: string, asked: number, mode: number): number {
  const flags = asked & O_PATH ? asked & PATH_FLAGS : asked;
  const writes = (flags & (O_ACCMODE | O_CREAT)) !== 0;
  const own = !ctx.init.noEtc;
  const text = own && path.startsWith('/etc/') ? etcDefaults(ctx)[path] : undefined;
  if (text !== undefined && writes) seed(ctx, path, text);
  if (writes || (text === undefined && !(own && path === '/etc/mtab')))
    return openAt(ctx, path, flags, mode);
  try {
    return openAt(ctx, path, flags, mode);
  } catch (err) {
    if (!missing(err)) throw err;
    if (text === undefined) return openAt(ctx, '/proc/mounts', flags, mode);
    const fd = ctx.sys.openVfs(path, flags & O_PATH, 0, {
      contents: encodeName(text),
      orphan: { uid: 0, gid: 0, mode: 0o444, readonly: true },
    });
    if (flags & O_PATH) ctx.host.fds.adoptPathOnly(fd, path);
    else ctx.host.fds.adopt(fd, 'file', false);
    if (flags & O_CLOEXEC) ctx.host.fds.setCloexec(fd, true);
    return fd;
  }
}

const O_NOCTTY = 0o400;

function openPty(ctx: EmContext, path: string, flags: number): number | undefined {
  const pts = PTS.exec(path)?.[1];
  if (path !== PTMX && pts === undefined) return undefined;
  const { openPty: master, openPts } = ctx.sys;
  if (!master || !openPts) return undefined;
  const fd =
    pts === undefined
      ? master.call(ctx.sys, flags)
      : openPts.call(ctx.sys, Number(pts), (flags & O_NOCTTY) !== 0, flags);
  ctx.host.fds.adopt(fd, 'tty', (flags & O_NONBLOCK) !== 0);
  if (flags & O_CLOEXEC) ctx.host.fds.setCloexec(fd, true);
  return fd;
}

function openAt(ctx: EmContext, path: string, flags: number, mode: number): number {
  const pty = flags & O_PATH ? undefined : openPty(ctx, path, flags);
  if (pty !== undefined) return pty;
  try {
    return openFile(ctx, path, flags, mode);
  } catch (err) {
    const real = missing(err) && !(flags & O_NOFOLLOW) ? openTarget(ctx, path) : undefined;
    if (real === undefined) throw err;
    const held = fdAlias(ctx, real) !== undefined;
    return openAt(ctx, real, held ? flags & ~O_CREAT : flags, mode);
  }
}

function openFile(ctx: EmContext, path: string, flags: number, mode: number): number {
  const { fds } = ctx.host;
  const alias = fdAlias(ctx, path);
  if (flags & O_CREAT && (alias === undefined || !fds.find(alias))) refusedCreation(ctx, path);
  const target = alias !== undefined && alias > 2 ? `/dev/fd/${alias}` : path;
  const reopened = alias === undefined ? undefined : reopenAlias(ctx, alias, flags, mode);
  if (reopened !== undefined) return reopened;
  if (procFdDir(ctx, path) || path === '/dev/fd') {
    if ((flags & O_ACCMODE) !== 0 || flags & (O_CREAT | O_TRUNC)) throw new EmError(EM.ISDIR);
    const fd = fds.preopenAt(path, '', (flags & O_PATH) !== 0, 0);
    if (flags & O_CLOEXEC) fds.setCloexec(fd, true);
    return fd;
  }
  if (flags & O_PATH) {
    const named = alias === undefined || path.startsWith('/dev/') ? target : `/dev/fd/${alias}`;
    return heldPathOnly(ctx, alias, flags) ?? openPathOnly(ctx, named, flags);
  }
  const umask = ctx.host.umask();
  const created = flags & O_CREAT ? mode & 0o7777 & ~umask : undefined;
  const nofollow = (flags & O_NOFOLLOW) !== 0;
  if (deviceOf(target)) ctx.host.interrupted?.();
  if (target === path && !deviceOf(path) && !inDev(path)) refusedLookup(ctx, path);
  const opened = readOnlyCreate(ctx, target, flags, created);
  const fd = fds.open(
    alias === undefined ? target : `/dev/fd/${alias}`,
    oflagsOf(opened),
    rightsOf(flags),
    fdflagsOf(flags),
    created,
    nofollow,
    true
  );
  dirAccess(ctx, fd, flags);
  if (flags & O_CLOEXEC) fds.setCloexec(fd, true);
  return fd;
}

interface AliasTarget {
  path: string;
  orphan?: boolean;
  kept?: true;
  stat?: { isSymbolicLink?: boolean };
}

function reopenAlias(
  ctx: EmContext,
  alias: number,
  flags: number,
  mode: number
): number | undefined {
  const { fds } = ctx.host;
  const src = fds.get(alias);
  const linked: AliasTarget | undefined =
    src.type === 'file'
      ? { path: src.file.path, orphan: src.file.buffer.isOrphan() }
      : src.type === 'kernel' && fds.kind(alias, src) === 'file'
        ? (ctx.call({ op: 'fd-vfs-stat', fd: alias }) as AliasTarget)
        : undefined;
  if (!linked || inDev(linked.path) || fdAlias(ctx, linked.path) !== undefined) return undefined;
  if (flags & O_EXCL && flags & O_CREAT) throw new EmError(EM.EXIST);
  if (flags & O_NOFOLLOW) {
    if (flags & O_PATH) return undefined;
    throw new EmError(EM.LOOP);
  }
  if (linked.stat?.isSymbolicLink) {
    if (!(flags & O_PATH)) throw new EmError(EM.LOOP);
    return reopenPathOnly(ctx, alias, flags, linked.path);
  }
  const named = !linked.orphan && !linked.kept;
  if (named && (flags & O_PATH || !heldDirectoryPath(linked.path)))
    return openPath(ctx, linked.path, flags & ~O_CREAT, mode);
  if (flags & O_DIRECTORY) throw new EmError(EM.NOTDIR);
  if (flags & O_PATH) return reopenPathOnly(ctx, alias, flags, linked.path);
  const fd = named
    ? fds.reopenHeld(alias, linked.path, flags)
    : reopenDetached(ctx, alias, src, flags);
  if (flags & O_CLOEXEC) fds.setCloexec(fd, true);
  return fd;
}

function reopenDetached(ctx: EmContext, alias: number, src: WasiEntry, flags: number): number {
  const { fds } = ctx.host;
  if (src.type === 'file') return fds.detachedFile(src.file, flags);
  const fd = ctx.call({ op: 'fd-reopen', fd: alias, flags, ifAvailable: true }) as number | null;
  if (fd === null) throw new EmError(EM.BADF);
  fds.adopt(fd, 'file', !!(flags & O_NONBLOCK));
  return fd;
}

function reopenPathOnly(ctx: EmContext, alias: number, flags: number, path: string): number {
  const { fds } = ctx.host;
  fds.promote(alias);
  const fd = ctx.call({ op: 'fd-reopen', fd: alias, flags }) as number;
  fds.adoptPathOnly(fd, path);
  if (flags & O_CLOEXEC) fds.setCloexec(fd, true);
  return fd;
}

function heldPathOnly(ctx: EmContext, alias: number | undefined, flags: number) {
  if (alias === undefined || flags & O_NOFOLLOW) return undefined;
  const fd = ctx.host.fds.reopenDirectory(alias);
  if (fd !== undefined && flags & O_CLOEXEC) ctx.host.fds.setCloexec(fd, true);
  return fd;
}

function openPathOnly(ctx: EmContext, path: string, flags: number): number {
  const nofollow = (flags & O_NOFOLLOW) !== 0;
  const st = bridgeStat(ctx, path, !nofollow);
  const { fds } = ctx.host;
  let fd: number;
  if (st.isDirectory) fd = fds.openDirectory(path, st, true);
  else {
    if (flags & O_DIRECTORY) throw new EmError(EM.NOTDIR);
    fd =
      st.isFile && !inDev(path)
        ? ctx.sys.openVfs(path, O_PATH, 0, nofollow ? { nofollow: true } : undefined)
        : (ctx.call({ op: 'fd-open-ref', path, stat: st }) as number);
    fds.adoptPathOnly(fd, path);
  }
  if (flags & O_CLOEXEC) fds.setCloexec(fd, true);
  return fd;
}

function refusedLookup(ctx: EmContext, path: string): void {
  try {
    ctx.host.o.fs.lstat(path);
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (code === 'EACCES' || code === 'EPERM') throw err;
  }
}

function readOnlyCreate(
  ctx: EmContext,
  path: string,
  flags: number,
  mode: number | undefined
): number {
  if (!(flags & O_CREAT) || (flags & O_ACCMODE) !== 0 || flags & O_DIRECTORY) return flags;
  if (deviceOf(path) || fdAlias(ctx, path) !== undefined || inDev(path)) return flags;
  const fs = ctx.host.o.fs;
  let st: SyncFsBridgeStat | undefined;
  try {
    st = fs.lstat(path);
  } catch (err) {
    if (!missing(err)) throw err;
  }
  if (st && flags & O_EXCL) throw new EmError(EM.EXIST);
  if (st && namesDirectory(ctx, path, st, flags)) return flags;
  if (!st) {
    try {
      if (fs.create) fs.create(path, mode, false, (flags & O_EXCL) !== 0);
      else fs.writeFile(path, new Uint8Array(0));
    } catch (err) {
      if ((err as { code?: unknown }).code !== 'EEXIST' || flags & O_EXCL) throw err;
    }
  }
  return flags & ~(O_CREAT | O_EXCL);
}

function namesDirectory(
  ctx: EmContext,
  path: string,
  st: SyncFsBridgeStat,
  flags: number
): boolean {
  if (st.isDirectory) return true;
  if (!st.isSymbolicLink || flags & O_NOFOLLOW) return false;
  try {
    return ctx.host.o.fs.stat(path).isDirectory;
  } catch {
    return false;
  }
}

function dirAccess(ctx: EmContext, fd: number, flags: number): void {
  const fs = ctx.host.o.fs;
  if (!fs.owners || !fs.access || flags & O_PATH) return;
  const e = ctx.host.fds.find(fd);
  if (e?.type !== 'dir') return;
  const acc = flags & O_ACCMODE;
  const want = (acc === O_WRONLY ? 0 : 4) | (acc !== 0 || flags & O_TRUNC ? 2 : 0);
  try {
    fs.access(e.path, want, 'open');
  } catch (err) {
    ctx.host.fds.close(fd);
    throw err;
  }
}

function times(ctx: EmContext, ptr: number): [number | null, number | null] {
  const now = Date.now();
  if (!ptr) return [now, now];
  const v = ctx.mem.view();
  const one = (at: number): number | null => {
    const nsec = v.getInt32(at + 8, true);
    if (nsec === UTIME_NOW) return now;
    if (nsec === UTIME_OMIT) return null;
    const sec = v.getUint32(at, true) + v.getInt32(at + 4, true) * 4294967296;
    return sec * 1000 + nsec / 1e6;
  };
  return [one(ptr), one(ptr + 16)];
}

function touching(ctx: EmContext, ptr: number): boolean {
  if (!ptr) return true;
  const v = ctx.mem.view();
  const a = v.getInt32(ptr + 8, true);
  const m = v.getInt32(ptr + 24, true);
  return (a === UTIME_NOW || a === UTIME_OMIT) && (m === UTIME_NOW || m === UTIME_OMIT);
}

function setTimes(
  ctx: EmContext,
  path: string,
  atime: number | null,
  mtime: number | null,
  follow: boolean,
  now: boolean
): void {
  ctx.host.fds.flushPath(path);
  ctx.host.devChange(path, follow, { atimeMs: atime, mtimeMs: mtime, now }, () =>
    fileTimes(ctx, path, atime, mtime, follow, now)
  );
}

function fileTimes(
  ctx: EmContext,
  path: string,
  atime: number | null,
  mtime: number | null,
  follow: boolean,
  now: boolean
): void {
  const fs = ctx.host.o.fs;
  let a = atime;
  let m = mtime;
  if (a === null || m === null) {
    const st = follow ? fs.stat(path) : fs.lstat(path);
    a ??= st.atimeMs ?? st.mtimeMs ?? Date.now();
    m ??= st.mtimeMs ?? Date.now();
  }
  (follow ? fs.utimes : fs.lutimes).call(fs, path, a, m, now);
}

const PROC_FD = /^\/proc\/(self|[1-9]\d*)\/fd$/;

function procFdDir(ctx: EmContext, path: string): boolean {
  const m = PROC_FD.exec(path);
  return m !== null && (m[1] === 'self' || Number(m[1]) === ctx.pid);
}

function fdNames(ctx: EmContext): string[] {
  const listed = ctx.call({ op: 'fd-list' }) as Array<{ fd: number }>;
  const fds: number[] = [];
  for (const entry of listed) fds.push(entry.fd);
  fds.sort((a, b) => a - b);
  const names: string[] = [];
  for (const fd of fds) names.push(String(fd));
  return names;
}

const PROC_PID = /^\/proc\/(self|[1-9]\d*)$/;

function procListing(
  ctx: EmContext,
  path: string,
  listed: Array<[string, SyncFsBridgeStat | null]>
): Listing {
  const stats = new Map<string, SyncFsBridgeStat | null>();
  for (const [name, st] of listed) if (name !== 'task') stats.set(name, st);
  if (procFdDir(ctx, childPath(path, 'fd')))
    stats.set('fd', { isFile: false, isDirectory: true, size: 0, mode: PROC_FD_DIR_MODE });
  const sorted = [...stats.keys()].sort();
  return { names: ['.', '..', ...sorted], stats, path };
}

function listing(ctx: EmContext, path: string): Listing {
  if (procFdDir(ctx, path) || path === '/dev/fd') {
    const names = ['.', '..'];
    const stats = new Map<string, SyncFsBridgeStat | null>();
    for (const name of fdNames(ctx)) {
      names.push(name);
      stats.set(name, { ...linkStat(''), mode: S_IFLNK | 0o700 });
    }
    return { names, stats, path };
  }
  if (inDev(path) && path !== '/dev/shm' && !path.startsWith('/dev/shm/')) {
    const names = ['.', '..'];
    const stats = new Map<string, SyncFsBridgeStat | null>();
    const listed = devSync(devKernel(ctx), devReaddir(path));
    if (path === '/dev' && !listed.includes('fd')) listed.push('fd');
    if (path === '/dev' && ctx.sys.openPty && !listed.includes('ptmx')) listed.push('ptmx');
    listed.sort();
    for (const name of listed) {
      names.push(name);
      const child = childPath(path, name);
      try {
        stats.set(name, bridgeStat(ctx, child, false));
      } catch {
        stats.set(name, null);
      }
    }
    return { names, stats, path };
  }
  const listed = ctx.host.o.fs.readdirStat(path);
  if (PROC_PID.test(path)) return procListing(ctx, path, listed);
  const names = ['.', '..'];
  const stats = new Map<string, SyncFsBridgeStat | null>();
  for (const [name, st] of listed) {
    names.push(name);
    stats.set(name, st);
  }
  return { names, stats, path };
}

function direntType(st: SyncFsBridgeStat | null): number {
  if (!st) return DT_REG;
  if (st.isDirectory) return DT_DIR;
  if (st.isSymbolicLink) return DT_LNK;
  if (!st.isFile && ((st.mode ?? 0) & S_IFMT) === S_IFCHR) return DT_CHR;
  return DT_REG;
}

function childPath(dir: string, name: string): string {
  return dir === '/' ? `/${name}` : `${dir}/${name}`;
}

export function dirOf(ctx: EmContext, fd: number): Extract<WasiEntry, { type: 'dir' }> {
  const e = ctx.host.fds.get(fd);
  if (e.type !== 'dir') throw new EmError(EM.NOTDIR);
  return e;
}

function getdents(ctx: EmContext, state: FilesState, fd: number, dirp: number, count: number) {
  refusePathOnly(ctx, fd);
  const dir = dirOf(ctx, fd);
  let held = state.listings.get(dir);
  if (!held) {
    held = { listing: listing(ctx, dir.path), pos: 0 };
    state.listings.set(dir, held);
  }
  const { names, stats, path } = held.listing;
  const start = Math.floor(held.pos / DIRENT_SIZE);
  const end = Math.min(names.length, start + Math.floor(count / DIRENT_SIZE));
  let pos = 0;
  let idx = start;
  for (; idx < end; idx++) {
    const name = names[idx] as string;
    let ino: number;
    let type: number;
    if (name === '.' || name === '..') {
      const at = name === '.' ? path : parentOf(path);
      ino = inodeOf(at);
      type = DT_DIR;
      try {
        ino = ctx.host.o.fs.stat(at).ino ?? ino;
      } catch {}
    } else {
      const full = childPath(path, name);
      let st = stats.get(name) ?? null;
      if (st === null) {
        try {
          st = ctx.host.o.fs.lstat(full);
        } catch {
          st = null;
        }
      }
      ino = st?.ino ?? inodeOf(full);
      type = direntType(st);
    }
    writeDirent(ctx.mem, dirp + pos, ino, (idx + 1) * DIRENT_SIZE, type, name);
    pos += DIRENT_SIZE;
  }
  held.pos = idx * DIRENT_SIZE;
  return pos;
}

export function seekDir(state: FilesState, entry: object, offset: number, whence: number): number {
  const held = state.listings.get(entry);
  const base = whence === 1 ? (held?.pos ?? 0) : 0;
  const pos = base + offset;
  if (pos < 0) throw new EmError(EM.INVAL);
  if (pos === 0 && whence === 0) {
    state.listings.delete(entry);
    return 0;
  }
  if (held) held.pos = pos;
  return pos;
}

const UTS_FIELD = 65;

function unameHost(ctx: EmContext): string {
  return initHostname(ctx.init);
}

function chown(ctx: EmContext, path: string, uid: number, gid: number, follow: boolean): void {
  const fs = ctx.host.o.fs;
  if (!fs.chown) throw new EmError(EM.NOSYS);
  const id = (v: number) => (v >>> 0 === 0xffffffff ? undefined : v >>> 0);
  const own = fs.chown;
  const ids = { uid: id(uid), gid: id(gid) };
  ctx.host.devChange(path, follow, ids, () => own.call(fs, path, ids.uid, ids.gid, follow));
}

function chmodReference(ctx: EmContext, fd: number, mode: number): void {
  const held = ctx.call({ op: 'fd-vfs-stat', fd }) as {
    path: string;
    stat?: SyncFsBridgeStat;
  };
  if (held.stat && [S_IFIFO, S_IFSOCK, S_IFCHR].includes(typeOf(held.stat))) {
    const current = bridgeStat(ctx, held.path, true, false);
    if (
      typeOf(current) !== typeOf(held.stat) ||
      (held.stat.ino !== undefined &&
        (held.stat.ino !== current.ino || held.stat.dev !== current.dev)) ||
      (held.stat.fid !== undefined && held.stat.fid !== current.fid)
    )
      throw new EmError(EM.NOENT);
    if (!devSync(devKernel(ctx), devMeta(held.path, true, { mode: mode & 0o7777 })))
      ctx.host.o.fs.chmod(held.path, mode & 0o7777);
  } else ctx.call({ op: 'fd-chmod', fd, mode: mode & 0o7777, viaAlias: true });
}

function kernelMetadataFd(ctx: EmContext, fd: number, e: WasiEntry): boolean {
  if (e.type === 'dir') return e.held === true && !e.pathOnly;
  if (e.type === 'device') return true;
  const kind = e.type === 'kernel' && !e.pathOnly ? ctx.host.fds.kind(fd, e) : undefined;
  return kind === 'file' || kind === 'tty';
}

function chmodPath(
  ctx: EmContext,
  path: string,
  mode: number,
  follow: boolean,
  seen = new Set<number>()
): void {
  const fs = ctx.host.o.fs;
  const alias = fdAlias(ctx, path);
  if (alias !== undefined && follow) {
    const entry = ctx.host.fds.get(alias);
    unvisited(seen, alias);
    if (entry.type === 'kernel' && entry.pathOnly) chmodReference(ctx, alias, mode);
    else if (entry.type === 'dir' && entry.pathOnly) {
      if (entry.held) ctx.call({ op: 'fd-chmod', fd: alias, mode: mode & 0o7777, viaAlias: true });
      else chmodPath(ctx, entry.path, mode, true, seen);
    } else chmodFd(ctx, alias, mode);
    return;
  }
  if (!follow && !inDev(path) && fs.lstat(path).isSymbolicLink) throw new EmError(EM.NOTSUP);
  const bits = mode & 0o7777;
  ctx.host.devChange(path, follow, { mode: bits }, () =>
    fs.chmod(follow ? physicalPath(fs, path) : path, bits)
  );
}

function chmodFd(ctx: EmContext, fd: number, mode: number): void {
  refusePathOnly(ctx, fd);
  ctx.host.fds.promote(fd, true);
  const e = ctx.host.fds.get(fd);
  if (kernelMetadataFd(ctx, fd, e) || (e.type === 'dir' && heldDirectoryPath(e.path))) {
    ctx.sys.fdChmod?.(fd, mode & 0o7777);
    return;
  }
  if (e.type === 'dir') return void ctx.host.o.fs.chmod(e.path, mode & 0o7777);
  if (e.type === 'file') return void ctx.host.o.fs.chmod(e.file.path, mode & 0o7777);
  throw new EmError(EM.PERM);
}

function access(
  ctx: EmContext,
  path: string,
  amode: number,
  flags: number,
  kind: SearchKind
): void {
  if (amode & ~7) throw new EmError(EM.INVAL);
  const fs = ctx.host.o.fs;
  const follow = (flags & AT_SYMLINK_NOFOLLOW) === 0;
  const alias = fdAlias(ctx, path);
  if (alias !== undefined) {
    ctx.host.fds.get(alias);
    return;
  }
  const st = bridgeStat(ctx, path, follow);
  if (amode & 2 && st.readonly) throw new EmError(69);
  if (!fs.owners || !fs.access || inDev(path)) return;
  fs.access(path, amode & 7, kind, !follow);
}

function devRemove(ctx: EmContext, path: string): void {
  const cred = ctx.host.o.fs.owners ? credOf(ctx) : undefined;
  const refused = devRemoval(path, cred);
  if (refused) throw new EmError(wasiErrno(refused));
}

function unlinkPath(ctx: EmContext, path: string): void {
  devRemove(ctx, path);
  const fs = ctx.host.o.fs;
  const { fds } = ctx.host;
  const st = fs.lstat(path);
  if (st.isDirectory) throw new EmError(EM.ISDIR);
  const linked = (st.nlink ?? 1) > 1 ? st : undefined;
  fds.unlinking(path, st);
  fs.unlink(path);
  fds.unlinked(path, linked);
}

function parentOf(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash <= 0 ? '/' : path.slice(0, slash);
}

function mountOf(dir: string): string {
  if (dir === '/dev/shm' || dir.startsWith('/dev/shm/')) return '/dev/shm';
  if (dir === '/') return '/';
  const top = `/${dir.split('/')[1]}`;
  return OWN_MOUNTS.has(top.slice(1)) ? top : '/';
}

const OWN_MOUNTS: ReadonlySet<string> = new Set(['dev', 'proc', 'sys']);

function fixedPoint(fs: Pick<EmContext['host']['o']['fs'], 'lstat'>, path: string): boolean {
  if (OWN_MOUNTS.has(path.slice(1))) return true;
  if (!EMSCRIPTEN_FIXED_DIRS.includes(path)) return false;
  try {
    return fs.lstat(path).isDirectory;
  } catch {
    return false;
  }
}

const FIXED_LEAVES = new Set([
  ...OWN_MOUNTS,
  ...EMSCRIPTEN_FIXED_DIRS.map((p) => p.slice(p.lastIndexOf('/') + 1)),
]);

function physicalEntry(
  fs: Pick<EmContext['host']['o']['fs'], 'lstat' | 'readlink'>,
  path: string
): string {
  const parent = parentOf(path);
  return parent === '/'
    ? path
    : joinName(physicalPath(fs, parent), path.slice(path.lastIndexOf('/') + 1));
}

function removeDir(ctx: EmContext, path: string): void {
  const fs = ctx.host.o.fs;
  const name = path.slice(path.lastIndexOf('/') + 1);
  const entry = FIXED_LEAVES.has(name) ? physicalEntry(fs, path) : path;
  devRemove(ctx, entry);
  if (entry === '/' || OWN_MOUNTS.has(entry.slice(1)) || EMSCRIPTEN_FIXED_DIRS.includes(entry)) {
    if (!fs.lstat(entry).isDirectory) throw new EmError(EM.NOTDIR);
    throw new EmError(EM.BUSY);
  }
  fs.rmdir(entry);
}

function renamePath(ctx: EmContext, from: string, to: string, directory: boolean): void {
  const fs = ctx.host.o.fs;
  const { fds } = ctx.host;
  const source = physicalEntry(fs, from);
  const target = physicalEntry(fs, to);
  if (fixedPoint(fs, source) || fixedPoint(fs, target)) {
    fs.lstat(source);
    throw new EmError(EM.BUSY);
  }
  if (mountOf(parentOf(source)) !== mountOf(parentOf(target))) {
    fs.lstat(source);
    fs.access?.(source, 0, 'move');
    throw new EmError(EM.XDEV);
  }
  fds.flushPath(from);
  let replaced: SyncFsBridgeStat | undefined;
  if (fds.holdsUnder(to)) {
    try {
      const st = fs.lstat(target);
      replaced = (st.nlink ?? 1) > 1 ? st : undefined;
    } catch {}
  }
  if (replaced === undefined) fds.replacing(to);
  const seq = fs.rename(directory ? `${source}/` : source, target);
  fds.renamed(from, to, replaced);
  fds.ownRename(typeof seq === 'number' ? seq : undefined);
}

function linkPath(ctx: EmContext, from: string, to: string, follow: boolean): void {
  const fs = ctx.host.o.fs;
  const { fds } = ctx.host;
  const source = follow ? physicalPath(fs, from) : from;
  fds.flushPath(from);
  if (source !== from) fds.flushPath(source);
  try {
    fs.link(from, to, follow);
  } catch (err) {
    if ((err as { code?: unknown }).code !== 'EPERM' || linkable(ctx, source)) throw err;
    if (fs.lstat(source).isDirectory) throw err;
    throw new EmError(EM.MLINK);
  }
  fds.linked(from, to);
  if (source !== from) fds.linked(source, to);
}

function linkable(ctx: EmContext, path: string): boolean {
  try {
    return ctx.host.o.fs.lstat(path).linkable === true;
  } catch {
    return false;
  }
}

function truncateFd(ctx: EmContext, fd: number, size: number): void {
  refusePathOnly(ctx, fd);
  const e = ctx.host.fds.get(fd);
  if (e.type === 'file') {
    if (!e.file.writable) throw new EmError(EM.INVAL);
    e.file.buffer.truncate(size);
    return;
  }
  if (e.type === 'kernel' && ctx.host.fds.kind(fd, e) === 'file') {
    ctx.call({ op: 'fd-resize', fd, size, posix: true });
    ctx.host.o.fs.touched?.(e.path, e.ino);
    return;
  }
  throw new EmError(EM.INVAL);
}

function allocate(ctx: EmContext, fd: number, mode: number, at: bigint, length: bigint): number {
  refusePathOnly(ctx, fd);
  const { fds } = ctx.host;
  const e = fds.get(fd);
  if (at < 0n || length <= 0n) return -EM.INVAL;
  if (mode !== 0) return -EM.NOTSUP;
  if (e.type === 'dir' || (fdFlags(ctx, fd) & 3) === 0) return -EM.BADF;
  const kind = e.type === 'kernel' ? fds.kind(fd, e) : e.type;
  if (kind !== 'file') return kind === 'stream' ? -EM.SPIPE : -EM.NODEV;
  const size = Number(at + length);
  if (!Number.isSafeInteger(size)) return -EM.FBIG;
  if (e.type === 'file') {
    e.file.buffer.truncate(size, true);
    return 0;
  }
  ctx.call({ op: 'fd-resize', fd, size, grow: true });
  if (e.type === 'kernel') ctx.host.o.fs.touched?.(e.path, e.ino);
  return 0;
}

function truncatePath(ctx: EmContext, raw: string, size: number): void {
  const path = ctx.cwd.resolve(AT_FDCWD, raw, false, undefined, true);
  if (slashed(raw) || dotted(raw)) {
    if (!procFdDir(ctx, path) && path !== DEV_FD) ctx.host.looked(path, raw);
    throw new EmError(EM.ISDIR);
  }
  const alias = fdAlias(ctx, path);
  if (alias !== undefined) {
    truncateAlias(ctx, alias, size);
    return;
  }
  try {
    truncateNamed(ctx, path, size);
  } catch (err) {
    const real = missing(err) ? openTarget(ctx, path) : undefined;
    const held = real === undefined ? undefined : fdAlias(ctx, real);
    if (held === undefined) throw err;
    truncateAlias(ctx, held, size);
  }
}

function truncateNamed(ctx: EmContext, path: string, size: number): void {
  const st = bridgeStat(ctx, path, true, false);
  if (st.isDirectory) throw new EmError(EM.ISDIR);
  if (!st.isFile) throw new EmError(EM.INVAL);
  ctx.host.fds.resizePath(path, st, size);
}

function truncateAlias(ctx: EmContext, alias: number, size: number): void {
  const { fds } = ctx.host;
  if (fds.get(alias).type === 'dir') throw new EmError(EM.ISDIR);
  fds.promote(alias);
  const e = fds.get(alias);
  if (e.type !== 'kernel' || fds.kind(alias, e) !== 'file') throw new EmError(EM.INVAL);
  if (!Number.isSafeInteger(size)) throw new EmError(EM.FBIG);
  ctx.call({ op: 'fd-truncate', fd: alias, size });
  ctx.host.o.fs.touched?.(e.path, e.ino);
}

function syncFd(ctx: EmContext, fd: number): void {
  refusePathOnly(ctx, fd);
  const e = ctx.host.fds.get(fd);
  if (e.type === 'file') ctx.host.fds.synced(e.file);
  else if (e.type === 'kernel' && ctx.host.fds.kind(fd, e) === 'file') ctx.sys.flush(fd);
}

function readlink(ctx: EmContext, path: string): string {
  const alias = fdAlias(ctx, path);
  if (alias !== undefined) {
    if (/^\/dev\/(stdin|stdout|stderr)$/.test(path)) return `/proc/self/fd/${alias}`;
    const e = ctx.host.fds.get(alias);
    return e.type === 'dir' && e.detached ? `${e.path} (deleted)` : fdTarget(ctx, alias, true);
  }
  return ctx.host.o.fs.readlink(path);
}

function utimensAt(
  ctx: EmContext,
  dirfd: number,
  raw: string | undefined,
  ptr: number,
  flags: number
): void {
  const [atime, mtime] = times(ctx, ptr);
  if ((mtime ?? atime) === null) return;
  const now = touching(ctx, ptr);
  if (dirfd !== AT_FDCWD && (raw === undefined || (flags & AT_EMPTY_PATH && !raw))) {
    if (raw === undefined) refusePathOnly(ctx, dirfd);
    const e = ctx.host.fds.get(dirfd);
    if (kernelMetadataFd(ctx, dirfd, e) || (e.type === 'kernel' && !e.pathOnly)) {
      ctx.call({ op: 'fd-utimes', fd: dirfd, atimeMs: atime, mtimeMs: mtime, now });
      return;
    }
  }
  const follow = (flags & AT_SYMLINK_NOFOLLOW) === 0;
  const run = () => {
    const path = lookup(ctx, dirfd, raw ?? '', true, undefined, follow);
    const alias = raw && follow ? fdAlias(ctx, path) : undefined;
    if (alias === undefined) return setTimes(ctx, path, atime, mtime, follow, now);
    if (!ctx.host.fds.find(alias)) throw new EmError(EM.NOENT);
    return utimensAt(ctx, alias, '', ptr, AT_EMPTY_PATH);
  };
  const path = aliasOperand(ctx, dirfd, raw ?? '');
  if (path) ctx.host.withDirectoryAliases([path], run);
  else run();
}

export function fileImports(ctx: EmContext, state: FilesState): WebAssembly.ModuleImports {
  const { mem } = ctx;
  let names: Map<number, string> | undefined;
  const str = (ptr: number) => names?.get(ptr) ?? mem.cString(ptr);
  const at = (dirfd: number, ptr: number, empty = false, follow = true) =>
    lookup(ctx, dirfd, str(ptr), empty, undefined, follow);
  const fds = () => ctx.host.fds;
  const table: WebAssembly.ModuleImports = {
    __syscall_chdir: negated((p: number) => {
      const raw = str(p);
      if (ctx.cwd.up(raw)) return;
      const path = lookup(ctx, AT_FDCWD, raw);
      const held = heldAlias(ctx, path);
      if (held) ctx.cwd.enter(...held);
      else ctx.cwd.chdir(path);
    }),
    __syscall_fchdir: negated((fd: number) => ctx.cwd.fchdir(fd)),
    __syscall_getcwd: negated((buf: number, size: number) => {
      if (size === 0) return -EM.INVAL;
      if (ctx.cwd.gone()) return -EM.NOENT;
      const cwd = ctx.cwd.path;
      const n = nameSize(cwd) + 1;
      if (size < n) return -EM.RANGE;
      putString(mem, buf, cwd, size);
      return n;
    }),
    __syscall_chmod: negated((p: number, mode: number) =>
      chmodPath(ctx, at(AT_FDCWD, p), mode, true)
    ),
    __syscall_fchmod: negated((fd: number, mode: number) => chmodFd(ctx, fd, mode)),
    __syscall_fchmodat2: negated((dirfd: number, p: number, mode: number, flags: number) =>
      chmodPath(
        ctx,
        at(dirfd, p, false, !(flags & AT_SYMLINK_NOFOLLOW)),
        mode,
        !(flags & AT_SYMLINK_NOFOLLOW)
      )
    ),
    __syscall_fchown32: negated((fd: number, uid: number, gid: number) => {
      refusePathOnly(ctx, fd);
      const e = fds().get(fd);
      if (kernelMetadataFd(ctx, fd, e)) {
        const id = (v: number) => (v >>> 0 === 0xffffffff ? undefined : v >>> 0);
        ctx.sys.fdChown?.(fd, id(uid), id(gid));
        return;
      }
      chown(ctx, fdTarget(ctx, fd), uid, gid, true);
    }),
    __syscall_fchownat: negated(
      (dirfd: number, p: number, uid: number, gid: number, flags: number) =>
        chown(
          ctx,
          at(dirfd, p, (flags & AT_EMPTY_PATH) !== 0, !(flags & AT_SYMLINK_NOFOLLOW)),
          uid,
          gid,
          !(flags & AT_SYMLINK_NOFOLLOW)
        )
    ),
    __syscall_faccessat: negated((dirfd: number, p: number, amode: number, flags: number) => {
      const kind = flags & AT_EACCESS ? 'eaccess' : 'access';
      let raw = str(p);
      if (amode & ~7) return -EM.INVAL;
      if (overPath(raw)) return -EM.NAMETOOLONG;
      if (ctx.host.o.fs.owners && (raw.startsWith('/') || !ctx.cwd.gone())) {
        const base = raw.startsWith('/') ? '/' : ctx.cwd.base(dirfd);
        const checked = ctx.host.checkAccess(
          raw,
          base,
          amode,
          kind === 'eaccess',
          !!(flags & AT_SYMLINK_NOFOLLOW)
        );
        if (checked === true) return;
        if (typeof checked === 'string') raw = checked;
      }
      access(
        ctx,
        lookup(ctx, dirfd, raw, false, kind, !(flags & AT_SYMLINK_NOFOLLOW)),
        amode,
        flags,
        kind
      );
    }),
    __syscall_fadvise64: () => 0,
    __syscall_fdatasync: negated((fd: number) => syncFd(ctx, fd)),
    __syscall_fstat64: negated((fd: number, buf: number) => writeStat(mem, buf, fdStat(ctx, fd))),
    __syscall_stat64: negated((p: number, buf: number) =>
      writeStat(mem, buf, pathStat(ctx, at(AT_FDCWD, p), true))
    ),
    __syscall_lstat64: negated((p: number, buf: number) =>
      writeStat(mem, buf, pathStat(ctx, at(AT_FDCWD, p, false, false), false))
    ),
    __syscall_newfstatat: negated((dirfd: number, p: number, buf: number, flags: number) => {
      const raw = str(p);
      if (raw === '' && flags & AT_EMPTY_PATH) {
        if (dirfd !== AT_FDCWD) return writeStat(mem, buf, fdStat(ctx, dirfd));
        if (ctx.cwd.gone()) {
          const { stat } = ctx.call({ op: 'cwd-check' }) as { stat?: SyncFsBridgeStat };
          if (!stat) throw new EmError(EM.NOENT);
          return writeStat(mem, buf, emStat(ctx, '.', stat));
        }
      }
      const path = lookup(
        ctx,
        dirfd,
        raw,
        (flags & AT_EMPTY_PATH) !== 0,
        undefined,
        !(flags & AT_SYMLINK_NOFOLLOW)
      );
      writeStat(mem, buf, pathStat(ctx, path, (flags & AT_SYMLINK_NOFOLLOW) === 0));
    }),
    __syscall_statfs64: negated((p: number, _size: number, buf: number) => {
      const path = at(AT_FDCWD, p);
      bridgeStat(ctx, path, true);
      writeUsage(mem, buf, ctx.statfs(path));
    }),
    __syscall_fstatfs64: negated((fd: number, _size: number, buf: number) =>
      writeUsage(mem, buf, fdUsage(ctx, fd))
    ),
    __syscall_truncate64: negated((p: number, low: number | bigint, high?: number) => {
      const length = signed64(low, high);
      if (length < 0n) return -EM.INVAL;
      truncatePath(ctx, str(p), Number(length));
    }),
    __syscall_ftruncate64: negated((fd: number, low: number | bigint, high?: number) => {
      const size = Number(signed64(low, high));
      if (!Number.isSafeInteger(size)) return -EM.OVERFLOW;
      if (size < 0) return -EM.INVAL;
      truncateFd(ctx, fd, size);
    }),
    __syscall_fallocate: negated((fd: number, mode: number, ...range: (number | bigint)[]) =>
      allocate(ctx, fd, mode, ...pair64(range))
    ),
    ...moreFileImports(ctx, state, str),
  };
  const routed = routedFiles(ctx, table, (saved, fn) => {
    const old = names;
    names = saved;
    try {
      return fn();
    } finally {
      names = old;
    }
  });
  return followed(ctx, routed);
}

function followed(ctx: EmContext, table: WebAssembly.ModuleImports): WebAssembly.ModuleImports {
  for (const [name, pairs] of [...Object.entries(ALIAS_PATHS), ['utimensat', [[0, 1]]] as const]) {
    const key = `__syscall_${name}`;
    const fn = table[key] as (...args: number[]) => number;
    table[key] = (...args: number[]) => {
      const dirs: number[] = [];
      for (const [fd] of pairs) if (fd !== -1) dirs.push(args[fd] as number);
      return ctx.cwd.following(() => fn(...args), dirs);
    };
  }
  return table;
}

function aliasOperand(ctx: EmContext, dirfd: number, raw: string): string | undefined {
  if (!raw || overPath(raw)) return undefined;
  const entry = !raw.startsWith('/') && dirfd !== AT_FDCWD ? ctx.host.fds.find(dirfd) : undefined;
  const cwd = raw.startsWith('/')
    ? '/'
    : dirfd === AT_FDCWD
      ? ctx.cwd.path
      : entry?.type === 'dir'
        ? entry.path
        : undefined;
  if (cwd === undefined) return undefined;
  const parsed = descriptorPath(raw, cwd, ctx.pid);
  if (parsed?.tail) return raw.startsWith('/') ? raw : cwd + '/' + raw;
  if (entry?.type === 'dir' && entry.preopen === undefined && !parsed)
    return '/proc/self/fd/' + dirfd + '/' + raw;
  return undefined;
}

const ALIAS_PATHS: Record<string, readonly (readonly [number, number])[]> = {
  chdir: [[-1, 0]],
  chmod: [[-1, 0]],
  fchmodat2: [[0, 1]],
  fchownat: [[0, 1]],
  faccessat: [[0, 1]],
  stat64: [[-1, 0]],
  lstat64: [[-1, 0]],
  newfstatat: [[0, 1]],
  statfs64: [[-1, 0]],
  truncate64: [[-1, 0]],
  mkdirat: [[0, 1]],
  mknodat: [[0, 1]],
  openat: [[0, 1]],
  readlinkat: [[0, 1]],
  renameat: [
    [0, 1],
    [2, 3],
  ],
  rmdir: [[-1, 0]],
  symlinkat: [[1, 2]],
  linkat: [
    [0, 1],
    [2, 3],
  ],
  unlinkat: [[0, 1]],
};

function routedFiles(
  ctx: EmContext,
  table: WebAssembly.ModuleImports,
  captured: (names: Map<number, string>, run: () => number) => number
) {
  for (const [name, pair] of Object.entries(ALIAS_PATHS)) {
    const key = '__syscall_' + name,
      fn = table[key] as (...args: number[]) => number;
    table[key] = negated((...args: number[]) => {
      const names = new Map<number, string>();
      for (const [, ptr] of pair) names.set(args[ptr]!, ctx.mem.cString(args[ptr]!));
      if (name === 'symlinkat') names.set(args[0]!, ctx.mem.cString(args[0]!));
      const paths = [];
      for (const [fd, ptr] of pair)
        paths.push(aliasOperand(ctx, fd === -1 ? AT_FDCWD : args[fd]!, names.get(args[ptr]!)!));
      const run = () => captured(names, () => fn(...args));
      return paths.some(Boolean)
        ? ctx.host.withDirectoryAliases(
            paths.map((path) => path ?? '/'),
            run
          )
        : run();
    });
  }
  return table;
}

const DEV_FD = '/dev/fd';

function checkFdTail(ctx: EmContext, dirfd: number, raw: string, creation?: number): void {
  if (!raw) return;
  if (overPath(raw)) throw new EmError(EM.NAMETOOLONG);
  const alias = descriptorPath(raw, raw.startsWith('/') ? '/' : ctx.cwd.base(dirfd), ctx.pid);
  if (alias?.tail) {
    if (
      creation &&
      /^\/+$/.test(alias.tail) &&
      (creation === EM.ISDIR || ctx.host.fds.find(alias.fd))
    )
      throw new EmError(creation);
    if (!ctx.host.fds.find(alias.fd)) throw new EmError(EM.NOENT);
    if ((fdStat(ctx, alias.fd).mode & S_IFMT) !== S_IFDIR) throw new EmError(EM.NOTDIR);
  }
}

function lookup(
  ctx: EmContext,
  dirfd: number,
  raw: string,
  empty = false,
  kind?: SearchKind,
  follow = true
): string {
  checkFdTail(ctx, dirfd, raw);
  const path = ctx.cwd.resolve(dirfd, raw, empty, kind, follow || slashed(raw));
  if (finalOf(raw) !== '.' && !slashed(raw)) return path;
  const own = path === DEV_FD ? '/proc/self/fd' : path;
  if (procFdDir(ctx, own)) return own;
  const alias = fdAlias(ctx, own);
  const entry = alias === undefined ? undefined : ctx.host.fds.get(alias);
  if (entry?.type === 'dir' && (entry.path === DEV_FD || procFdDir(ctx, entry.path)))
    return entry.path;
  return ctx.host.looked(path, raw, kind);
}

function heldAlias(
  ctx: EmContext,
  path: string
): [number, Extract<WasiEntry, { type: 'dir' }>] | undefined {
  const fd = fdAlias(ctx, path);
  if (fd === undefined || !ctx.host.fds.find(fd)) return undefined;
  const e = ctx.host.fds.get(fd);
  return e.type === 'dir' && e.held && !e.detached ? [fd, e] : undefined;
}

function dotted(raw: string): '.' | '..' | undefined {
  const last = finalOf(raw);
  return last === '.' || last === '..' ? last : undefined;
}

function named(ctx: EmContext, dirfd: number, raw: string, dot: number, dotdot = dot): string {
  const last = dotted(raw);
  if (last === undefined) {
    checkFdTail(ctx, dirfd, raw, dot === EM.EXIST ? EM.EXIST : undefined);
    return ctx.cwd.resolve(dirfd, raw);
  }
  lookup(ctx, dirfd, raw);
  throw new EmError(last === '.' ? dot : dotdot);
}

function free(ctx: EmContext, raw: string, path: string): string {
  if (!slashed(raw)) return path;
  ctx.host.o.fs.lstat(path);
  throw new EmError(EM.EXIST);
}

function parentsOf(ctx: EmContext, dirfd: number, raw: string): void {
  lookup(ctx, dirfd, raw);
  if (dotted(raw) === undefined) lookup(ctx, dirfd, `${within(raw)}.`);
}

function moreFileImports(
  ctx: EmContext,
  state: FilesState,
  str: (ptr: number) => string
): WebAssembly.ModuleImports {
  const { mem } = ctx;
  const at = (dirfd: number, ptr: number, empty = false, follow = true) =>
    lookup(ctx, dirfd, str(ptr), empty, undefined, follow);
  return {
    __syscall_getdents64: negated((fd: number, dirp: number, count: number) =>
      getdents(ctx, state, fd, dirp, count)
    ),
    __syscall_mkdirat: negated((dirfd: number, p: number, mode: number) => {
      const path = named(ctx, dirfd, str(p), EM.EXIST);
      refusedCreation(ctx, path);
      const fs = ctx.host.o.fs;
      if (fs.exists(path)) throw new EmError(EM.EXIST);
      const perm = mode & 0o7777 & ~ctx.host.umask();
      fs.mkdir(path, perm);
    }),
    __syscall_mknodat: negated((dirfd: number, p: number, mode: number) => {
      const type = mode & S_IFMT;
      if (
        type !== S_IFREG &&
        type !== S_IFCHR &&
        type !== 0o060000 &&
        type !== S_IFIFO &&
        type !== S_IFSOCK
      ) {
        return -EM.INVAL;
      }
      const raw = str(p);
      const path = free(ctx, raw, named(ctx, dirfd, raw, EM.EXIST));
      refusedCreation(ctx, path);
      const fs = ctx.host.o.fs;
      const perm = mode & 0o7777 & ~ctx.host.umask();
      if (type === S_IFIFO && fs.mkfifo) return void fs.mkfifo(path, perm);
      if (type === S_IFREG) {
        if (fs.exists(path)) throw new EmError(EM.EXIST);
        if (fs.create) fs.create(path, perm);
        else fs.writeFile(path, new Uint8Array(0));
        return;
      }
      throw new EmError(EM.PERM);
    }),
    __syscall_openat: negated((dirfd: number, p: number, flags: number, varargs: number) => {
      const mode = varargs ? mem.view().getInt32(varargs, true) : 0;
      const raw = str(p);
      if (overPath(raw)) return -EM.NAMETOOLONG;
      if (flags & O_CREAT && dotted(raw) === undefined && slashed(raw)) {
        checkFdTail(ctx, dirfd, raw, EM.ISDIR);
        if (longParent(raw) !== undefined) ctx.cwd.resolve(dirfd, raw);
        lookup(ctx, dirfd, `${within(raw)}.`);
        throw new EmError(EM.ISDIR);
      }
      const follow = !(flags & O_NOFOLLOW) && !(flags & O_CREAT && flags & O_EXCL);
      const path = lookup(ctx, dirfd, raw, false, undefined, follow);
      if (dotted(raw) === undefined && !slashed(raw)) return openPath(ctx, path, flags, mode);
      if ((flags & O_ACCMODE) !== 0 || flags & (O_CREAT | O_TRUNC)) {
        throw new EmError(flags & O_CREAT && flags & O_EXCL ? EM.EXIST : EM.ISDIR);
      }
      return openPath(ctx, path, flags | O_DIRECTORY, mode);
    }),
    __syscall_readlinkat: negated((dirfd: number, p: number, buf: number, bufsize: number) => {
      const path = at(dirfd, p, false, false);
      if (bufsize <= 0) return -EM.INVAL;
      const target = encodeName(readlink(ctx, path));
      const n = Math.min(bufsize, target.length);
      mem.bytes(buf, n).set(target.subarray(0, n));
      return n;
    }),
    __syscall_renameat: negated((od: number, op: number, nd: number, np: number) => {
      const [from, to] = [str(op), str(np)];
      if (overPath(from) || overPath(to)) return -EM.NAMETOOLONG;
      if (dotted(from) === undefined && dotted(to) === undefined) {
        checkFdTail(ctx, od, from);
        checkFdTail(ctx, nd, to);
        const [source, target] = [ctx.cwd.resolve(od, from), ctx.cwd.resolve(nd, to)];
        const directory = slashed(from) || slashed(to);
        if (directory) {
          lookup(ctx, od, `${within(from)}.`);
          lookup(ctx, nd, `${within(to)}.`);
        }
        return void renamePath(ctx, source, target, directory);
      }
      parentsOf(ctx, od, from);
      parentsOf(ctx, nd, to);
      throw new EmError(EM.BUSY);
    }),
    __syscall_rmdir: negated((p: number) =>
      removeDir(ctx, named(ctx, AT_FDCWD, str(p), EM.INVAL, EM.NOTEMPTY))
    ),
    __syscall_symlinkat: negated((target: number, dirfd: number, p: number) => {
      const [to, raw] = [str(target), str(p)];
      if (overPath(to)) throw new EmError(EM.NAMETOOLONG);
      if (to === '') throw new EmError(EM.NOENT);
      const path = free(ctx, raw, named(ctx, dirfd, raw, EM.EXIST));
      refusedCreation(ctx, path);
      ctx.host.o.fs.symlink(to, path);
    }),
    __syscall_linkat: negated((od: number, op: number, nd: number, np: number, flags: number) => {
      const follow = (flags & AT_SYMLINK_FOLLOW) !== 0;
      const source = str(op);
      const raw = str(np);
      if (overPath(source) || overPath(raw)) return -EM.NAMETOOLONG;
      const from = lookup(ctx, od, source, false, undefined, follow);
      if (dotted(raw) !== undefined || slashed(raw)) {
        if (follow) ctx.host.o.fs.stat(from);
        else ctx.host.o.fs.lstat(from);
      }
      linkPath(ctx, from, free(ctx, raw, named(ctx, nd, raw, EM.EXIST)), follow);
    }),
    __syscall_unlinkat: negated((dirfd: number, p: number, flags: number) => {
      if (flags !== 0 && flags !== AT_REMOVEDIR) return -EM.INVAL;
      const raw = str(p);
      if (flags === 0 && slashed(raw) && dotted(raw) === undefined) {
        checkFdTail(ctx, dirfd, raw);
        const st = ctx.host.o.fs.lstat(ctx.cwd.resolve(dirfd, raw));
        throw new EmError(st.isDirectory ? EM.ISDIR : EM.NOTDIR);
      }
      if (flags === 0) return void unlinkPath(ctx, named(ctx, dirfd, raw, EM.ISDIR));
      removeDir(ctx, named(ctx, dirfd, raw, EM.INVAL, EM.NOTEMPTY));
    }),
    __syscall_utimensat: negated((dirfd: number, p: number, ptr: number, flags: number) =>
      utimensAt(ctx, dirfd, p ? str(p) : undefined, ptr, flags)
    ),
    __syscall_umask: (mask: number) => ctx.host.umask(mask & 0o777),
    __syscall_prlimit64: negated((pid: number, resource: number, next: number, old: number) =>
      ctx.host.prlimit(pid, resource, next, old)
    ),
    __syscall_uname: negated((buf: number) => {
      if (!buf) return -EM.FAULT;
      const fields = [
        'Linux',
        unameHost(ctx),
        OS_RELEASE,
        '#1 SMP PREEMPT_DYNAMIC',
        'wasm32',
        '(none)',
      ];
      mem.bytes(buf, UTS_FIELD * fields.length).fill(0);
      for (let i = 0; i < fields.length; i++) {
        putString(mem, buf + i * UTS_FIELD, fields[i] as string, UTS_FIELD);
      }
    }),
  };
}

export function fdFlags(ctx: EmContext, fd: number): number {
  return accessFlags(ctx, fd, ctx.host.fds.get(fd));
}
