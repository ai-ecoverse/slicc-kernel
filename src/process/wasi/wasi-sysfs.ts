import type { DeviceNodeInfo } from '../../kernel/devices.ts';
import { inSys, SysTree } from '../../kernel/sysfs.ts';
import {
  type SyncFsBridgeStat,
  type SyncFsPosixBridge,
  syncError,
} from '../../realm/sync-fs-wire.ts';
import { physical } from './wasi-files.ts';
import { directMiss } from './wasi-procfs.ts';

const ONE = [
  'writeFile',
  'mkdir',
  'rm',
  'unlink',
  'rmdir',
  'chmod',
  'utimes',
  'lutimes',
  'create',
  'mkfifo',
  'chown',
  'pwrite',
  'truncate',
  'append',
] as const;
const TWO = ['rename', 'link', 'copy'] as const;

function refuse(p: string): never {
  throw syncError('EROFS', p);
}

function listed(tree: SysTree, p: string): Array<[string, SyncFsBridgeStat | null]> {
  const out: Array<[string, SyncFsBridgeStat | null]> = [];
  for (const name of tree.readdir(p)) out.push([name, tree.stat(`${p}/${name}`, false)]);
  return out;
}

function linked(
  fs: SyncFsPosixBridge,
  nodes: () => readonly DeviceNodeInfo[],
  p: string,
  follow: boolean,
  err: unknown
): { tree: SysTree; at: string } {
  if ((err as { code?: unknown } | null)?.code !== 'ENOENT' || directMiss(err, p)) throw err;
  const tree = new SysTree(nodes);
  let entered = false;
  const { access } = fs;
  const walk: Parameters<typeof physical>[0] = {
    lstat: (q) => {
      if (!inSys(q)) return fs.lstat(q);
      entered = true;
      return tree.stat(q, false);
    },
    readlink: (q, deep) => (inSys(q) ? tree.readlink(q) : fs.readlink(q, deep)),
    access: (q, ...rest) => {
      if (!inSys(q)) access?.call(fs, q, ...rest);
    },
    ...(fs.links && { links: true }),
    ...(fs.owners && { owners: true }),
  };
  let at: string;
  try {
    at = physical(walk, p, true, 'eaccess', undefined, follow ? 'follow' : 'entry');
  } catch (walked) {
    throw entered ? walked : err;
  }
  if (!inSys(at)) throw err;
  return { tree, at };
}

export function sysfsBridge<T extends SyncFsPosixBridge>(
  fs: T,
  nodes: () => readonly DeviceNodeInfo[]
): T {
  const tree = (): SysTree => new SysTree(nodes);
  const viaLink = (p: string, follow: boolean, own: () => SyncFsBridgeStat): SyncFsBridgeStat => {
    try {
      return own();
    } catch (err) {
      const to = linked(fs, nodes, p, follow, err);
      return { ...to.tree.stat(to.at, follow), escape: to.at };
    }
  };
  const over: Partial<SyncFsPosixBridge> = {
    ...(fs.unscoped && { unscoped: () => sysfsBridge(fs.unscoped!(), nodes) }),
    ...(fs.fromDirectory && {
      fromDirectory: (route, target) => sysfsBridge(fs.fromDirectory!(route, target), nodes),
    }),
    readFile: (p: string) => (inSys(p) ? tree().read(p) : fs.readFile(p)),
    stat: (p: string) => (inSys(p) ? tree().stat(p) : viaLink(p, true, () => fs.stat(p))),
    lstat: (p: string) => (inSys(p) ? tree().stat(p, false) : viaLink(p, false, () => fs.lstat(p))),
    readlink: (p: string, follow) => {
      if (inSys(p)) return tree().readlink(p);
      try {
        return fs.readlink(p, follow);
      } catch (err) {
        const to = linked(fs, nodes, p, false, err);
        return to.tree.readlink(to.at);
      }
    },
    exists: (p: string) => (inSys(p) ? tree().exists(p) : fs.exists(p)),
    readdir: (p: string) => {
      if (inSys(p)) return tree().readdir(p);
      const names = fs.readdir(p);
      return p !== '/' || names.includes('sys') ? names : [...names, 'sys'];
    },
    readdirStat: (p: string) => {
      if (inSys(p)) return listed(tree(), p);
      const entries = fs.readdirStat(p);
      if (p !== '/' || entries.some(([name]) => name === 'sys')) return entries;
      return [...entries, ['sys', new SysTree(() => []).stat('/sys')]];
    },
    symlink: (target: string, link: string) =>
      inSys(link) ? refuse(link) : fs.symlink(target, link),
  };
  const { access, hold, pread } = fs;
  if (access)
    over.access = (p, mode, ...rest) =>
      inSys(p) ? tree().access(p, mode) : access.call(fs, p, mode, ...rest);
  if (hold) over.hold = (p, ...rest) => (inSys(p) ? undefined : hold.call(fs, p, ...rest));
  if (pread)
    over.pread = (p, at, n, version) =>
      inSys(p)
        ? tree()
            .read(p)
            .subarray(at, at + n)
        : pread.call(fs, p, at, n, version);
  for (const name of ONE) {
    const fn = fs[name] as ((p: string, ...rest: unknown[]) => unknown) | undefined;
    if (!fn) continue;
    (over as Record<string, unknown>)[name] = ((p: string, ...rest: unknown[]) =>
      inSys(p) ? refuse(p) : fn.call(fs, p, ...rest)) as SyncFsPosixBridge[typeof name];
  }
  for (const name of TWO) {
    const fn = fs[name] as ((from: string, to: string, ...rest: unknown[]) => unknown) | undefined;
    if (!fn) continue;
    (over as Record<string, unknown>)[name] = ((from: string, to: string, ...rest: unknown[]) =>
      inSys(to) || (name !== 'copy' && inSys(from))
        ? refuse(inSys(to) ? to : from)
        : fn.call(fs, from, to, ...rest)) as SyncFsPosixBridge[typeof name];
  }
  return new Proxy(fs, {
    get: (target, key, receiver) =>
      key in over ? over[key as keyof SyncFsPosixBridge] : Reflect.get(target, key, receiver),
  });
}
