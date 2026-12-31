import type { DeviceNodeInfo } from '../../kernel/devices.ts';
import { inSys, SysTree } from '../../kernel/sysfs.ts';
import {
  type SyncFsBridgeStat,
  type SyncFsPosixBridge,
  syncError,
} from '../../realm/sync-fs-wire.ts';
import { physical } from './wasi-files.ts';
import { directMiss, physicalTop } from './wasi-procfs.ts';

type Last = 'follow' | 'entry' | 'create';

const ONE = {
  writeFile: 'follow',
  mkdir: 'entry',
  rm: 'entry',
  unlink: 'entry',
  rmdir: 'entry',
  chmod: 'follow',
  utimes: 'follow',
  lutimes: 'entry',
  create: 'create',
  mkfifo: 'entry',
  chown: 'entry',
  pwrite: 'follow',
  truncate: 'follow',
  append: 'follow',
} as const satisfies Record<string, Last>;
const META: ReadonlySet<string> = new Set(['chmod', 'chown', 'utimes', 'lutimes']);
const TWO = ['rename', 'link', 'copy'] as const;

function refuse(p: string): never {
  throw syncError('EROFS', p);
}

function lastOf(name: keyof typeof ONE, rest: unknown[]): Last {
  if (name === 'create') return rest[2] === true ? 'entry' : 'create';
  if (name === 'chown') return rest[2] === true ? 'follow' : 'entry';
  return ONE[name];
}

function listed(tree: SysTree, p: string): Array<[string, SyncFsBridgeStat | null]> {
  const out: Array<[string, SyncFsBridgeStat | null]> = [];
  for (const name of tree.readdir(p)) out.push([name, tree.stat(`${p}/${name}`, false)]);
  return out;
}

function sysWalk(fs: SyncFsPosixBridge, tree: SysTree, p: string, last: Last): string | undefined {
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
    at = physical(walk, p, true, 'eaccess', undefined, last);
  } catch (walked) {
    if (entered) throw walked;
    return undefined;
  }
  return inSys(at) ? at : undefined;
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
  const at = sysWalk(fs, tree, p, follow ? 'follow' : 'entry');
  if (at === undefined) throw err;
  return { tree, at };
}

export function sysfsBridge<T extends SyncFsPosixBridge>(
  fs: T,
  nodes: () => readonly DeviceNodeInfo[],
  shadowing: () => boolean = fs.physicalTop
    ? () => fs.physicalTop?.('sys') === true
    : physicalTop(fs, 'sys')
): T {
  const tree = (): SysTree => new SysTree(nodes);
  const shadowed = (p: string, last: Last): { tree: SysTree; at: string } | undefined => {
    if (!shadowing()) return undefined;
    const t = tree();
    const at = sysWalk(fs, t, p, last);
    return at === undefined ? undefined : { tree: t, at };
  };
  const routed = <R>(
    p: string,
    last: Last,
    inner: (t: SysTree, at: string) => R,
    own: () => R,
    miss = false
  ): R => {
    if (inSys(p)) return inner(tree(), p);
    const to = shadowed(p, last);
    if (to) return inner(to.tree, to.at);
    if (!miss) return own();
    try {
      return own();
    } catch (err) {
      const found = linked(fs, nodes, p, last === 'follow', err);
      return inner(found.tree, found.at);
    }
  };
  const viaLink = (p: string, follow: boolean, own: () => SyncFsBridgeStat): SyncFsBridgeStat => {
    if (inSys(p)) return tree().stat(p, follow);
    return routed(
      p,
      follow ? 'follow' : 'entry',
      (t, at) => ({ ...t.stat(at, follow), escape: at }),
      own,
      true
    );
  };
  const guard = <R>(paths: Array<[string, Last]>, run: () => R): R => {
    for (const [p, last] of paths) {
      if (inSys(p) || shadowed(p, last)) refuse(p);
    }
    return run();
  };
  const over: Partial<SyncFsPosixBridge> = {
    ...(fs.unscoped && { unscoped: () => sysfsBridge(fs.unscoped!(), nodes, shadowing) }),
    ...(fs.fromDirectory && {
      fromDirectory: (route, target) =>
        sysfsBridge(fs.fromDirectory!(route, target), nodes, shadowing),
    }),
    readFile: (p: string) =>
      routed(
        p,
        'follow',
        (t, at) => t.read(at),
        () => fs.readFile(p)
      ),
    stat: (p: string) => viaLink(p, true, () => fs.stat(p)),
    lstat: (p: string) => viaLink(p, false, () => fs.lstat(p)),
    readlink: (p: string, follow) =>
      routed(
        p,
        'entry',
        (t, at) => t.readlink(at),
        () => fs.readlink(p, follow),
        true
      ),
    exists: (p: string) => {
      if (inSys(p)) return tree().exists(p);
      let to: ReturnType<typeof shadowed>;
      try {
        to = shadowed(p, 'follow');
      } catch {
        return false;
      }
      return to ? to.tree.exists(to.at) : fs.exists(p);
    },
    readdir: (p: string) =>
      routed(
        p,
        'follow',
        (t, at) => t.readdir(at),
        () => {
          const names = fs.readdir(p);
          return p !== '/' || names.includes('sys') ? names : [...names, 'sys'];
        }
      ),
    readdirStat: (p: string) =>
      routed(
        p,
        'follow',
        (t, at) => listed(t, at),
        () => {
          const entries = fs.readdirStat(p);
          if (p !== '/' || entries.some(([name]) => name === 'sys')) return entries;
          return [...entries, ['sys', new SysTree(() => []).stat('/sys')]];
        }
      ),
    symlink: (target: string, link: string) =>
      guard([[link, 'entry']], () => fs.symlink(target, link)),
  };
  const { access, hold, pread, checkPath } = fs;
  if (access)
    over.access = (p, mode, ...rest) =>
      routed(
        p,
        rest[1] ? 'entry' : 'follow',
        (t, at) => t.access(at, mode),
        () => access.call(fs, p, mode, ...rest)
      );
  if (checkPath)
    over.checkPath = (raw, dir, mode, effective, nofollow) => {
      const p = raw.startsWith('/') ? raw : `${dir}/${raw}`;
      try {
        if (shadowed(p, nofollow ? 'entry' : 'follow')) return false;
      } catch {
        return false;
      }
      return checkPath.call(fs, raw, dir, mode, effective, nofollow);
    };
  if (hold) over.hold = (p, ...rest) => (inSys(p) ? undefined : hold.call(fs, p, ...rest));
  if (pread)
    over.pread = (p, at, n, version) =>
      routed(
        p,
        'follow',
        (t, q) => t.read(q).subarray(at, at + n),
        () => pread.call(fs, p, at, n, version)
      );
  for (const name of Object.keys(ONE) as Array<keyof typeof ONE>) {
    const fn = fs[name] as ((p: string, ...rest: unknown[]) => unknown) | undefined;
    if (!fn) continue;
    (over as Record<string, unknown>)[name] = ((p: string, ...rest: unknown[]) =>
      guard([[p, lastOf(name, rest)]], () => {
        try {
          return fn.call(fs, p, ...rest);
        } catch (err) {
          if (!META.has(name)) throw err;
          const found = linked(fs, nodes, p, lastOf(name, rest) === 'follow', err);
          found.tree.stat(found.at, false);
          return refuse(p);
        }
      })) as SyncFsPosixBridge[typeof name];
  }
  for (const name of TWO) {
    const fn = fs[name] as ((from: string, to: string, ...rest: unknown[]) => unknown) | undefined;
    if (!fn) continue;
    (over as Record<string, unknown>)[name] = ((from: string, to: string, ...rest: unknown[]) => {
      const source: Array<[string, Last]> =
        name === 'copy' ? [] : [[from, name === 'link' && rest[0] === true ? 'follow' : 'entry']];
      const target: [string, Last] = [to, name === 'copy' && rest[1] !== true ? 'create' : 'entry'];
      return guard([target, ...source], () => fn.call(fs, from, to, ...rest));
    }) as SyncFsPosixBridge[typeof name];
  }
  return new Proxy(fs, {
    get: (target, key, receiver) =>
      key in over ? over[key as keyof SyncFsPosixBridge] : Reflect.get(target, key, receiver),
  });
}
