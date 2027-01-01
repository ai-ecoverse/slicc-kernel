import { cwdMoves, type HeldCwd } from '../kernel/held-cwd.ts';
import { wasiErrno } from '../process/wasi-errno.ts';
import {
  finalDots,
  flushLiveVfs,
  invalidateLiveVfs,
  type LiveCred,
  type LiveFsNode,
  type LiveMountFsApi,
  leftToRoot,
  liveRoot,
  mountLiveVfsDirs,
  readingLinks,
  useLiveChown,
} from './live-vfs-fs.ts';
import type { SyncFsPosixBridge } from './sync-fs-wire.ts';

const MODULE_OWNED_DIRS = new Set(['dev', 'proc', 'sys']);

const SYNTHETIC_DIRS = ['/usr', '/bin'];

export interface EmscriptenFsForHook extends LiveMountFsApi {
  chdir(path: string): void;
  ignorePermissions?: boolean;
  sliccChdirAt?(path: string): void;
  sliccFchdir?(fd: number): void;
  sliccHeldCwd?(): string;
  sliccCwdGone?(): boolean;
  sliccCwdParent?(): { root: string; id: string };
  sliccCwdOperand?(path: string): string;
  chown?(path: string | object, uid: number, gid: number, dontFollow?: boolean): void;
}

export interface EmscriptenVfsHandle {
  mounted: string[];
  enterCwd(): void;
  flush(): void;
  flushDirty(): void;
  invalidate(): void;
}

export interface EmscriptenVfsHookDeps {
  bridge: SyncFsPosixBridge;
  cwd: string;
  held?: Pick<HeldCwd, 'alive' | 'path'> | undefined;
  warn: (message: string) => void;
  cred?: LiveCred;
}

const KERNEL_DEV_DIRS = ['/dev/shm'];

function kernelDevDirs(bridge: SyncFsPosixBridge): string[] {
  return KERNEL_DEV_DIRS.filter((dir) => {
    try {
      return bridge.stat(dir).isDirectory;
    } catch {
      return false;
    }
  });
}

const MEMORY_DIRS = ['/tmp', '/home/web_user', '/home', '/dev/shm/tmp', '/dev/shm'];

function dropMemoryDirs(Fs: EmscriptenFsForHook, stored: readonly string[]): void {
  const kept = (path: string) => stored.some((dir) => path === dir || path.startsWith(`${dir}/`));
  for (const path of MEMORY_DIRS) {
    if (kept(path)) continue;
    try {
      Fs.rmdir?.(path);
    } catch {}
  }
}

function topLevelDirs(
  bridge: SyncFsPosixBridge,
  warn: (message: string) => void
): string[] | undefined {
  let names: string[];
  try {
    names = bridge.readdir('/');
  } catch (err) {
    warn(`cannot list the VFS root, nothing mounted: ${String(err)}`);
    return undefined;
  }
  const candidates = names
    .filter((name) => name && !name.includes('/') && !MODULE_OWNED_DIRS.has(name))
    .map((name) => `/${name}`);
  for (const dir of SYNTHETIC_DIRS) if (!candidates.includes(dir)) candidates.push(dir);
  const dirs: string[] = [];
  for (const dir of candidates) {
    try {
      if (bridge.lstat(dir).isDirectory) dirs.push(dir);
    } catch {}
  }
  return dirs;
}

interface MayDeleteFs {
  mayDelete?(dir: object, name: string, isdir: boolean): number;
  lookupNode?(parent: object, name: string): { parent?: object; mode: number };
  nodePermissions?(node: object, perms: string): number;
}

function storeSymlinks(
  Fs: EmscriptenFsForHook & { mayCreate?(parent: LiveFsNode, name: string): number }
): void {
  if (!Fs.symlink || !Fs.mayCreate || !Fs.lookupPath) return;
  Fs.symlink = (target, path) => {
    if (!target || !path) throw new Fs.ErrnoError(wasiErrno('ENOENT'));
    const parent = Fs.lookupPath!(path, { parent: true }).node as LiveFsNode;
    const name = path.slice(path.lastIndexOf('/') + 1);
    const refused = Fs.mayCreate!(parent, name);
    if (refused) throw new Fs.ErrnoError(refused);
    if (!parent.node_ops.symlink) throw new Fs.ErrnoError(wasiErrno('EPERM'));
    return parent.node_ops.symlink(parent, name, target);
  };
}

function linuxRmdir(Fs: EmscriptenFsForHook): void {
  const raw = Fs as unknown as MayDeleteFs;
  const { mayDelete, lookupNode } = raw;
  if (!mayDelete || !lookupNode) return;
  raw.mayDelete = (dir: object, name: string, isdir: boolean): number => {
    if (isdir && raw.nodePermissions && Fs.sliccCwdGone?.()) {
      const node = lookupNode.call(raw, dir, name);
      const code = raw.nodePermissions(dir, 'wx');
      if (code) return code;
      if (!Fs.isDir(node.mode)) return wasiErrno('ENOTDIR');
      return node === node.parent ? wasiErrno('EBUSY') : 0;
    }
    const code = mayDelete.call(raw, dir, name, isdir);
    if (code !== 10 || !isdir) return code;
    try {
      const node = lookupNode.call(raw, dir, name) as { parent?: object };
      if (node === node.parent) return 10;
    } catch {
      return code;
    }
    return 0;
  };
}

export function mountVfsIntoEmscripten(
  Fs: EmscriptenFsForHook,
  deps: EmscriptenVfsHookDeps
): EmscriptenVfsHandle {
  const { bridge, warn } = deps;
  const dirs = topLevelDirs(bridge, warn);
  const own = kernelDevDirs(bridge);
  if (dirs) dropMemoryDirs(Fs, [...dirs, ...own]);
  storeSymlinks(Fs);
  const mounts = [...(dirs ?? []).filter((dir) => !leftToRoot(Fs, dir)), ...own];
  const { plugin, mounted } = mountLiveVfsDirs(Fs, bridge, mounts, warn);
  if (dirs) liveRoot(Fs, bridge);
  if (bridge.owners && Fs.lookupPath) useLiveChown(Fs as Parameters<typeof useLiveChown>[0]);
  if (bridge.links && Fs.lookupPath) readingLinks(Fs as Parameters<typeof readingLinks>[0]);
  linuxRmdir(Fs);
  finalDots(Fs);
  if (deps.cred) Fs.sliccCred = deps.cred;
  const chdir = Fs.sliccChdirAt ?? Fs.chdir;
  const enterCwd = () => {
    const { held } = deps;
    const previous = Fs.ignorePermissions;
    const moved = cwdMoves(() => (held?.alive() ? held.path : undefined));
    const enter = (): number | undefined => {
      if (held && !held.alive()) return undefined;
      const cwd = held?.path ?? deps.cwd;
      try {
        chdir.call(Fs, cwd);
        return undefined;
      } catch (err) {
        const { errno } = err as { errno?: number };
        if (errno === wasiErrno('ENOENT') && held && (moved() || !held.alive())) return errno;
        warn(`cannot chdir to ${cwd}: errno ${errno}`);
        return undefined;
      }
    };
    try {
      if (!bridge.owners) Fs.ignorePermissions = true;
      while (enter() !== undefined);
    } finally {
      Fs.ignorePermissions = previous;
    }
  };
  return {
    mounted,
    enterCwd,
    flush: () => flushLiveVfs(Fs, plugin),
    flushDirty: () => plugin.flushDirty(),
    invalidate: () => invalidateLiveVfs(Fs, plugin),
  };
}
