import { emscriptenMountDirs } from './emscripten-mounts.ts';
import {
  finalDots,
  flushLiveVfs,
  invalidateLiveVfs,
  type LiveCred,
  type LiveMountFsApi,
  liveRoot,
  mountLiveVfsDirs,
  readingLinks,
  useLiveChown,
} from './live-vfs-fs.ts';
import type { SyncFsPosixBridge } from './sync-fs-wire.ts';

export interface EmscriptenFsForHook extends LiveMountFsApi {
  chdir(path: string): void;
  sliccChdirAt?(path: string): void;
  sliccHeldCwd?(): string;
  sliccCwdGone?(): boolean;
  chown?(path: string | object, uid: number, gid: number, dontFollow?: boolean): void;
}

export interface EmscriptenVfsHandle {
  mounted: string[];
  flush(): void;
  flushDirty(): void;
  invalidate(): void;
}

export interface EmscriptenVfsHookDeps {
  bridge: SyncFsPosixBridge;
  cwd: string;
  warn: (message: string) => void;
  cred?: LiveCred;
}

interface MayDeleteFs {
  mayDelete?(dir: object, name: string, isdir: boolean): number;
  lookupNode?(parent: object, name: string): { parent?: object };
}

function linuxRmdir(Fs: EmscriptenFsForHook): void {
  const raw = Fs as unknown as MayDeleteFs;
  const { mayDelete, lookupNode } = raw;
  if (!mayDelete || !lookupNode) return;
  raw.mayDelete = (dir: object, name: string, isdir: boolean): number => {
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
  const { plugin, mounted } = mountLiveVfsDirs(Fs, bridge, emscriptenMountDirs(bridge), warn);
  liveRoot(Fs, bridge);
  if (bridge.owners && Fs.lookupPath) useLiveChown(Fs as Parameters<typeof useLiveChown>[0]);
  if (bridge.links && Fs.lookupPath) readingLinks(Fs as Parameters<typeof readingLinks>[0]);
  linuxRmdir(Fs);
  finalDots(Fs);
  if (deps.cred) Fs.sliccCred = deps.cred;
  try {
    (Fs.sliccChdirAt ?? Fs.chdir).call(Fs, deps.cwd);
  } catch (err) {
    warn(`cannot chdir to ${deps.cwd}: errno ${(err as { errno?: unknown }).errno}`);
  }
  return {
    mounted,
    flush: () => flushLiveVfs(Fs, plugin),
    flushDirty: () => plugin.flushDirty(),
    invalidate: () => invalidateLiveVfs(Fs, plugin),
  };
}
