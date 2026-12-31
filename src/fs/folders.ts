import { MAX_LINKS } from './limits.ts';
import { chain } from './owners.ts';
import {
  directoryRef,
  fsError,
  type HeldEntry,
  isOutdated,
  type KernelFs,
  lutimesOf,
  mayLink,
  normalizePath,
  type Perm,
} from './types.ts';
import { joinName, parentOf } from './walk.ts';

function within(path: string, dir: string): boolean {
  return dir === '/' || path === dir || path.startsWith(`${dir}/`);
}

export class Folders {
  readonly entries: readonly string[];

  constructor(paths: Iterable<string>) {
    this.entries = Object.freeze([...new Set([...paths].map(normalizePath))]);
  }

  has(path: string): boolean {
    return this.entries.some((entry) => within(path, entry));
  }

  shows(path: string): boolean {
    return path === '/' || this.entries.some((e) => within(path, e) || within(e, path));
  }

  and(other: Folders | undefined): Folders {
    if (!other) return this;
    return new Folders([
      ...this.entries.filter((entry) => other.has(entry)),
      ...other.entries.filter((entry) => this.has(entry)),
    ]);
  }
}

function folderPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.startsWith('/') &&
    !value.includes('\0') &&
    !value.split('/').includes('..')
  );
}

export function folderList(value: unknown): value is string[] {
  return Array.isArray(value) && Array.from(value).every(folderPath);
}

export function foldersOption(value: unknown): Folders | undefined {
  if (value === undefined) return undefined;
  if (!folderList(value)) {
    throw new TypeError("connect: folders must be a list of absolute paths without '..'");
  }
  return new Folders(value);
}

export interface Confined {
  readonly folders: Folders;
  readonly fs: KernelFs;
  readonly open: KernelFs;
  place(path: string, follow: boolean): Promise<string>;
  content(path: string, follow: boolean): Promise<string>;
}

const KERNEL_ONLY = [
  'announceHolds',
  'bindId',
  'crossings',
  'directoryHolds',
  'fileId',
  'fileIdWrites',
  'hasMode',
  'hasOwner',
  'heldBy',
  'holdCounts',
  'holdWrite',
  'joinReleases',
  'keepRights',
  'peered',
  'metaTransactions',
  'noLinks',
  'nproc',
  'onPeer',
  'onRelease',
  'opfsCalls',
  'opfsOps',
  'pauseHolds',
  'peerHolds',
  'peerKeeps',
  'askPeers',
  'peers',
  'programs',
  'protect',
  'readVersioned',
  'refresh',
  'refusesLinks',
  'rehold',
  'remoteChanges',
  'renameWaits',
  'rootName',
  'servePeerKeeps',
  'setUserQuota',
  'trackOwners',
  'unguarded',
  'unstored',
  'userQuota',
  'version',
  'withoutDirectoryChanges',
  'writesLanded',
] as const satisfies ReadonlyArray<keyof KernelFs>;

type Shown = Exclude<keyof KernelFs, (typeof KERNEL_ONLY)[number]>;
type View = { [K in Shown]-?: KernelFs[K] | undefined };

function codeOf(err: unknown): unknown {
  return (err as { code?: unknown } | null)?.code;
}

function bound<K extends keyof KernelFs>(fs: KernelFs, name: K): KernelFs[K] {
  const method = fs[name];
  return (typeof method === 'function' ? method.bind(fs) : method) as KernelFs[K];
}

const namesIn = (path: string) => path.split('/').filter((name) => name !== '' && name !== '.');

const missing = (path: string) => fsError('ENOENT', path);

const absent = (err: unknown) => {
  if (codeOf(err) === 'ENOENT') return undefined;
  throw err;
};

export interface ViewOptions {
  links?: 'followed';
  dev?: false;
}

class Places {
  readonly folders: Folders;
  readonly open: KernelFs;
  private readonly how: ViewOptions;

  constructor(folders: Folders, open: KernelFs, how: ViewOptions) {
    this.folders = folders;
    this.open = open;
    this.how = how;
  }

  shows(path: string): boolean {
    return this.folders.shows(path) || (path === '/dev' && this.how.dev !== false);
  }

  async place(path: string, follow: boolean): Promise<string> {
    let todo = namesIn(path);
    let at = '/';
    for (let hops = 0; todo.length > 0; ) {
      const [name, ...rest] = todo as [string, ...string[]];
      todo = rest;
      if (name === '..') {
        at = parentOf(at);
        continue;
      }
      const next = joinName(at, name);
      if (!this.shows(next)) throw missing(path);
      if (rest.length === 0 && !follow) return next;
      const st = await this.open.lstat(next).catch(absent);
      if (!st) return this.unmade(path, next, rest);
      if (!st.isSymbolicLink) {
        if (rest.length > 0 && !st.isDirectory) throw fsError('ENOTDIR', path);
        at = next;
        continue;
      }
      if (++hops > MAX_LINKS) throw fsError('ELOOP', path);
      const target = await this.open.readlink(next);
      if (target.startsWith('/')) at = '/';
      todo = [...namesIn(target), ...rest];
    }
    return at;
  }

  private unmade(path: string, at: string, rest: readonly string[]): string {
    const left = normalizePath([at, ...rest].join('/'));
    if (rest.includes('..') || !this.shows(left)) throw missing(path);
    return left;
  }

  private async straight(path: string, follow: boolean): Promise<boolean> {
    const { open } = this;
    if (!this.folders.has(path) || !open.refusesLinks?.(path) || !open.realpath) return false;
    const at = follow ? path : parentOf(path);
    return open.realpath(at, true).then(
      (real) => real === at,
      (err) => codeOf(err) === 'ENOENT'
    );
  }

  async reach(path: string, follow: boolean): Promise<string> {
    return (await this.straight(path, follow)) ? path : this.place(path, follow);
  }

  async look<T>(path: string, follow: boolean, op: (at: string) => Promise<T>): Promise<T> {
    const asked = normalizePath(path);
    if (this.how.links === undefined && this.folders.has(asked)) {
      try {
        return await op(asked);
      } catch (err) {
        if (codeOf(err) !== 'ELOOP') throw err;
      }
    }
    return op(await this.place(asked, follow));
  }

  async change(path: string, follow: boolean): Promise<string> {
    const asked = normalizePath(path);
    const at = await this.reach(asked, follow);
    if (!this.folders.has(at)) throw fsError('EACCES', path);
    return path.endsWith('/') && asked !== '/' ? `${at}/` : at;
  }

  async shownContent(at: string): Promise<string> {
    const target = await this.open.commandTarget?.(at);
    if (target !== undefined) await this.place(target, true);
    return at;
  }

  async content(path: string, follow: boolean): Promise<string> {
    return this.shownContent(await this.place(normalizePath(path), follow));
  }

  read<T>(path: string, op: (at: string) => Promise<T>): Promise<T> {
    return this.look(path, true, async (at) => op(await this.shownContent(at)));
  }

  listed<T>(path: string, names: T[], nameOf: (entry: T) => string): T[] {
    return names.filter((entry) => this.shows(joinName(path, nameOf(entry))));
  }

  ancestry(path: string, perms: ReadonlyArray<Perm | undefined>): Array<Perm | undefined> {
    const names = chain(path);
    const known = perms.findIndex(
      (perm, i) => !this.shows(names[i] as string) || perms[i - 1]?.link !== undefined
    );
    return perms.map((perm, i) => (known === -1 || i < known ? perm : undefined));
  }
}

type Looks =
  | 'readFile'
  | 'readFileBuffer'
  | 'exists'
  | 'stat'
  | 'lstat'
  | 'linkEntryStat'
  | 'refreshParentMiss'
  | 'readdir'
  | 'readdirStat'
  | 'readlink'
  | 'realpath'
  | 'ancestry'
  | 'links'
  | 'mayMatchDirectory'
  | 'commandTarget'
  | 'pread'
  | 'bindsFiles'
  | 'resolvePath';

function lookups(p: Places): Pick<View, Looks> {
  const { open } = p;
  const { ancestry, linkEntryStat, commandTarget, refreshParentMiss, realpath, pread } = open;
  const stat: KernelFs['stat'] = (path, options) =>
    p.look(path, true, (at) => open.stat(at, options));
  return {
    bindsFiles: open.bindsFiles,
    resolvePath: bound(open, 'resolvePath'),
    readFile: (path, names) => p.read(path, (at) => open.readFile(at, names)),
    readFileBuffer: (path, options) => p.read(path, (at) => open.readFileBuffer(at, options)),
    exists: (path, options) =>
      stat(path, options).then(
        () => true,
        (err: unknown) => {
          if (isOutdated(err)) throw err;
          return false;
        }
      ),
    stat,
    lstat: (path, options) => p.look(path, false, (at) => open.lstat(at, options)),
    linkEntryStat:
      linkEntryStat &&
      ((path, follow, options) =>
        p.look(path, follow, (at) => linkEntryStat.call(open, at, follow, options))),
    refreshParentMiss:
      refreshParentMiss &&
      ((parent) => p.shows(normalizePath(parent)) && refreshParentMiss.call(open, parent)),
    readdir: (path, options) =>
      p.look(path, true, async (at) =>
        p.listed(at, await open.readdir(at, options), (name) => name)
      ),
    readdirStat: (path, options) =>
      p.look(path, true, async (at) =>
        p.listed(at, await open.readdirStat(at, options), ([name]) => name)
      ),
    readlink: (path, options) => p.look(path, false, (at) => open.readlink(at, options)),
    realpath: async (path, follow) => {
      const at = await p.reach(normalizePath(path), follow);
      if (realpath) return realpath.call(open, at, false);
      await open.lstat(at);
      return at;
    },
    ancestry: ancestry && (async (path) => p.ancestry(path, await ancestry.call(open, path))),
    links: (path) => mayLink(open, path),
    mayMatchDirectory: bound(open, 'mayMatchDirectory'),
    commandTarget:
      commandTarget &&
      ((path) => p.look(path, true, (at) => commandTarget.call(open, at)).catch(absent)),
    pread: pread && ((path, ...rest) => p.read(path, (at) => pread.call(open, at, ...rest))),
  };
}

type Contents =
  | 'mayWrite'
  | 'writeFile'
  | 'append'
  | 'pwrite'
  | 'truncate'
  | 'copyFile'
  | 'createExclusive'
  | 'exclusive';

function contents(p: Places): Pick<View, Contents> {
  const { open } = p;
  const { mayWrite, append, pwrite, truncate, copyFile, createExclusive, exclusive } = open;
  return {
    mayWrite: async (path) => {
      const at = await p.change(path, true);
      await mayWrite?.call(open, at);
    },
    writeFile: async (path, ...rest) => open.writeFile(await p.change(path, true), ...rest),
    append:
      append && (async (path, ...rest) => append.call(open, await p.change(path, true), ...rest)),
    pwrite:
      pwrite && (async (path, ...rest) => pwrite.call(open, await p.change(path, true), ...rest)),
    truncate:
      truncate &&
      (async (path, ...rest) => truncate.call(open, await p.change(path, true), ...rest)),
    copyFile:
      copyFile &&
      (async (from, to, options) => {
        const source = await p.content(from, true);
        await copyFile.call(open, source, await p.change(to, !options.exclusive), options);
      }),
    createExclusive:
      createExclusive &&
      (async (path, owner, into) => {
        const at = await p.change(path, false);
        const parent = into?.parent ?? (await open.stat(parentOf(at)))[directoryRef];
        await createExclusive.call(open, at, owner, parent ? { ...into, parent } : into);
      }),
    exclusive:
      exclusive &&
      (async <T>(path: string, run: (held: HeldEntry) => Promise<T>, follow?: boolean) => {
        const asked = normalizePath(path);
        const at = await p.reach(asked, follow !== false);
        const placed = (held: HeldEntry) =>
          run({
            writeFile: async (name, ...rest) => held.writeFile(await p.change(name, true), ...rest),
            direct: held.direct && at === asked,
          });
        return exclusive.call(open, at, placed, false) as Promise<T>;
      }),
  };
}

function names(p: Places): Omit<View, Looks | Contents> {
  const { open, folders } = p;
  const { checkedRename, mayChange, chown, chmodDirectory, chmodIdentified } = open;
  const { bindsDirectory, chmodsByPath, statDirectory } = open;
  return {
    mayChange: async (path, follow, whole) => {
      const at = await p.change(path, follow);
      await mayChange?.call(open, at, follow, whole);
    },
    mkdir: async (path, options) =>
      open.mkdir(await p.change(path, options?.recursive === true), options),
    rm: async (path, options) => {
      const at = await (options?.force
        ? p.change(path, false).catch(absent)
        : p.change(path, false));
      if (at !== undefined) await open.rm(at, options);
    },
    rename: async (from, to, options) =>
      open.rename(await p.change(from, false), await p.change(to, false), options),
    checkedRename:
      checkedRename &&
      (async (from, to, check, options) => {
        const source = await p.change(from, false);
        const target = await p.change(to, false);
        const shown = (fs: KernelFs) => check(shownFs(fs, folders));
        await checkedRename.call(open, source, target, shown, options);
      }),
    link: async (from, to, follow, expected) => {
      const source = await p.shownContent(await p.change(from, follow === true));
      await open.link(source, await p.change(to, false), false, expected);
    },
    symlink: async (target, path, owner) =>
      open.symlink(target, await p.change(path, false), owner),
    chown:
      chown &&
      (async (path, change) =>
        chown.call(open, await p.change(path, change.follow !== false), change)),
    chmod: async (path, mode, exact, options) =>
      open.chmod(await p.change(path, true), mode, exact, options),
    chmodDirectory:
      chmodDirectory &&
      ((ref, mode, named) =>
        chmodDirectory.call(
          open,
          ref,
          (st, at) => {
            if (!folders.has(at)) throw folders.shows(at) ? fsError('EACCES', at) : missing(at);
            return mode(st, at);
          },
          named
        )),
    chmodsByPath: chmodsByPath && ((path) => chmodsByPath.call(open, path)),
    statDirectory: statDirectory && ((ref) => statDirectory.call(open, ref)),
    bindsDirectory: bindsDirectory && ((path) => bindsDirectory.call(open, path)),
    chmodIdentified:
      chmodIdentified &&
      (async (path, mode, expected) =>
        chmodIdentified.call(open, await p.change(path, true), mode, expected)),
    utimes: async (path, atime, mtime, options) =>
      open.utimes(await p.change(path, true), atime, mtime, options),
    lutimes: async (path, atime, mtime, options) =>
      lutimesOf(open, await p.change(path, false), atime, mtime, options),
  };
}

export function confined(folders: Folders, open: KernelFs, how: ViewOptions = {}): Confined {
  const p = new Places(folders, open, how);
  const view: View = { ...lookups(p), ...contents(p), ...names(p) };
  const kept = Object.entries(view).filter(([, method]) => method !== undefined);
  return {
    folders,
    open,
    fs: Object.fromEntries(kept) as unknown as KernelFs,
    place: (path, follow) => p.reach(normalizePath(path), follow),
    content: (path, follow) => p.content(path, follow),
  };
}

export function shownFs(fs: KernelFs, folders: Folders | undefined): KernelFs {
  return folders ? confined(folders, fs, { links: 'followed' }).fs : fs;
}
