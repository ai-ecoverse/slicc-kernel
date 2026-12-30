import type { Cred } from '../kernel/cred.ts';
import { access, R_OK } from './access.ts';
import { decodeText } from './name-bytes.ts';
import { type AsyncLinkReader, physicalPathAsync } from './physical-path.ts';
import {
  crossedLink,
  directoryRef,
  type FsStat,
  fsError,
  inodeOf,
  isOutdated,
  type KernelFs,
  lutimesOf,
  mayLink,
  type NewOwner,
  type Reaching,
  rangedOps,
} from './types.ts';

const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;
const COMMAND = /^\/(?:usr\/)?bin\/([^/]+)$/;
const GENERATED: ReadonlySet<string> = new Set(['/usr', '/bin', '/usr/bin']);
export const BIN_ENTRY = /\/bin\/[^/]+$/;

function missing(err: unknown): boolean {
  return (err as { code?: unknown })?.code === 'ENOENT';
}

function synthetic(directory: boolean, path: string): FsStat {
  const epoch = new Date(0);
  return {
    ...(directory && { [directoryRef]: null }),
    isFile: !directory,
    isDirectory: directory,
    isSymbolicLink: false,
    size: 0,
    mode: (directory ? S_IFDIR : S_IFREG) | 0o755,
    mtime: epoch,
    atime: epoch,
    ctime: epoch,
    ino: inodeOf(path),
  };
}

function withGenerated(fs: KernelFs): AsyncLinkReader {
  return {
    readlink: (path) => fs.readlink(path),
    lstat: (path) =>
      fs.lstat(path).catch((err) => {
        if (missing(err) && GENERATED.has(path)) return { isDirectory: true };
        throw err;
      }),
  };
}

export interface FolderLinks {
  mayBe(name: string): Promise<boolean>;
  accepts(real: string): Promise<boolean>;
}

const ANY_MISSING: FolderLinks = { mayBe: async () => false, accepts: async () => true };

export async function followLinks(
  fs: KernelFs,
  path: string,
  parentHops = 0,
  { mayBe, accepts } = ANY_MISSING
): Promise<string> {
  let linked = false;
  const st = await fs.lstat(path).catch((err: unknown) => {
    linked = crossedLink(err);
  });
  if (st?.isSymbolicLink) return physicalPathAsync(withGenerated(fs), path, true, parentHops);
  if (st && (await mayBe(path.slice(path.lastIndexOf('/') + 1))))
    linked = (await fs.realpath?.(path, true).catch(() => path)) !== path;
  if (!linked) return path;
  const real = await physicalPathAsync(withGenerated(fs), path, true).catch(() => path);
  return (await accepts(real)) ? real : path;
}

export type UserCommandDir = (dir: string) => Promise<ReadonlySet<string> | undefined>;

export interface EntryTarget {
  path: string;
  owner?: Cred;
}

export type CommandTarget = (path: string) => Promise<EntryTarget | undefined>;

const NOBODY = { ruid: -1, euid: -1, suid: -1, rgid: -1, egid: -1, sgid: -1, groups: [] };

const EMPTY = new Uint8Array(0);

function quiet<T>(promise: Promise<T>): Promise<T | undefined> {
  return promise.catch(() => undefined);
}

async function exists(
  fs: KernelFs,
  path: string,
  linked: (at: string) => Promise<FsStat | undefined>,
  options?: Reaching
): Promise<boolean> {
  try {
    return (await fs.exists(path, options)) || (await linked(path)) !== undefined;
  } catch (err) {
    if (isOutdated(err)) throw err;
    return false;
  }
}

async function readsAs(fs: KernelFs, cred: Readonly<Cred>, target: string): Promise<boolean> {
  const walked = await quiet(access(fs, cred, target, R_OK, { directory: false }));
  return walked !== undefined && walked.denied === undefined && !walked.missing;
}

async function shownTarget(fs: KernelFs, target: string): Promise<FsStat | undefined> {
  const st = await quiet(fs.stat(target));
  return st?.isFile && (await readsAs(fs, NOBODY, target)) ? st : undefined;
}

async function madeFor(
  owner: NewOwner | undefined,
  virtual: () => Promise<unknown>
): Promise<NewOwner | undefined> {
  if (!owner?.existing || (await virtual()) === undefined) return owner;
  const { existing: _, ...made } = owner;
  return made;
}

function exclusiveEntries(
  fs: KernelFs,
  virtual: (p: string) => Promise<FsStat | undefined>
): Pick<KernelFs, 'createExclusive'> {
  const create = fs.createExclusive?.bind(fs);
  if (!create) return {};
  return {
    async createExclusive(path, owner, into) {
      if (!owner?.plainCreate && BIN_ENTRY.test(path) && (await virtual(path))?.isFile)
        throw fsError('EEXIST', path);
      return create(path, owner, into);
    },
  };
}

function permissionLookups(fs: KernelFs) {
  return {
    ...(fs.linkEntryStat && { linkEntryStat: fs.linkEntryStat.bind(fs) }),
    ...(fs.refreshParentMiss && { refreshParentMiss: fs.refreshParentMiss.bind(fs) }),
    ...(fs.ancestry && { ancestry: fs.ancestry.bind(fs) }),
    ...(fs.refusesLinks && { refusesLinks: fs.refusesLinks.bind(fs) }),
  };
}

function directoryModes(
  fs: KernelFs
): Pick<
  KernelFs,
  'chmodDirectory' | 'chmodIdentified' | 'statDirectory' | 'bindsDirectory' | 'chmodsByPath'
> {
  return {
    ...(fs.chmodsByPath && { chmodsByPath: fs.chmodsByPath.bind(fs) }),
    ...(fs.bindsDirectory && { bindsDirectory: fs.bindsDirectory.bind(fs) }),
    ...(fs.chmodDirectory && { chmodDirectory: fs.chmodDirectory.bind(fs) }),
    ...(fs.chmodIdentified && { chmodIdentified: fs.chmodIdentified.bind(fs) }),
    ...(fs.statDirectory && { statDirectory: fs.statDirectory.bind(fs) }),
  };
}

function boundThrough(fs: KernelFs, named: KernelFs): KernelFs {
  if (!fs.bindsFiles) return named;
  const { pread } = named;
  return {
    ...named,
    bindsFiles: true,
    readFileBuffer: (path, options) =>
      options?.bound ? fs.readFileBuffer(path, options) : named.readFileBuffer(path, options),
    writeFile: (path, content, owner, options) =>
      options?.bound
        ? fs.writeFile(path, content, owner, options)
        : named.writeFile(path, content, owner, options),
    stat: (path, options) => (options?.bound ? fs.stat(path, options) : named.stat(path, options)),
    ...(pread && {
      pread: (path, offset, length, version, options) =>
        options?.bound
          ? (fs.pread as NonNullable<KernelFs['pread']>)(path, offset, length, version, options)
          : pread(path, offset, length, version, options),
    }),
  };
}

function linkReads(
  fs: KernelFs,
  linked: (at: string) => Promise<FsStat | undefined>
): Pick<KernelFs, 'readlink' | 'realpath'> {
  return {
    readlink: (path, options) =>
      fs.readlink(path, options).catch(async (err) => {
        throw missing(err) && (await linked(path)) ? fsError('EINVAL', path) : err;
      }),
    ...(fs.realpath && { realpath: fs.realpath.bind(fs) }),
  };
}

export function withCommandDirs(
  fs: KernelFs,
  names: () => Promise<ReadonlySet<string>>,
  userDir: UserCommandDir = async () => undefined,
  owners = false,
  targetOf: CommandTarget = async () => undefined
): KernelFs {
  async function nearest(path: string): Promise<Partial<FsStat>> {
    const st = await fs.stat(path).catch(() => undefined);
    if (st || path === '/') return st ?? {};
    return nearest(path.slice(0, path.lastIndexOf('/')) || '/');
  }

  async function owned(stat: FsStat, dir?: string): Promise<FsStat> {
    if (!owners) return stat;
    const { uid = 0, gid = 0 } = dir === undefined ? {} : await nearest(dir);
    return { ...stat, uid, gid };
  }

  async function children(path: string): Promise<string[] | undefined> {
    if (path === '/') return ['bin', 'usr'];
    if (path === '/usr') return ['bin'];
    if (path === '/bin' || path === '/usr/bin') return [...(await names())];
    const own = await userDir(path);
    return own?.size ? [...own] : undefined;
  }

  async function virtual(path: string): Promise<FsStat | undefined> {
    if (GENERATED.has(path)) return owned(synthetic(true, path));
    const name = COMMAND.exec(path)?.[1];
    if (name !== undefined) {
      return (await names()).has(name) ? owned(synthetic(false, path)) : undefined;
    }
    if ((await userDir(path))?.size) return owned(synthetic(true, path), path);
    const slash = path.lastIndexOf('/');
    const dir = path.slice(0, slash);
    const own = await userDir(dir);
    return own?.has(path.slice(slash + 1)) ? owned(synthetic(false, path), dir) : undefined;
  }

  let generation: unknown;
  const targets = new Map<string, Promise<FsStat | undefined>>();
  async function targetStat(target: string): Promise<FsStat | undefined> {
    const now = await names();
    if (now !== generation) {
      generation = now;
      targets.clear();
    }
    let found = targets.get(target);
    if (!found) {
      found = shownTarget(fs, target);
      targets.set(target, found);
    }
    return found;
  }

  async function shown(path: string): Promise<FsStat | undefined> {
    const st = await virtual(path);
    if (!st?.isFile) return st;
    const target = await targetOf(path);
    const real = target === undefined ? undefined : await targetStat(target.path);
    return real
      ? { ...st, size: real.size, mtime: real.mtime, ctime: real.mtime, atime: real.mtime }
      : st;
  }

  async function linked(path: string): Promise<FsStat | undefined> {
    return (await shown(path)) ?? shown(await followLinks(fs, path));
  }

  async function entryTarget(path: string): Promise<EntryTarget | undefined> {
    if (!BIN_ENTRY.test(path) || !(await virtual(path))?.isFile) return undefined;
    if (!(await fs.lstat(path).then(() => false, missing))) return undefined;
    const target = await targetOf(path);
    return target?.path === path ? undefined : target;
  }

  async function redirected(path: string): Promise<string | undefined> {
    const target = (await entryTarget(path)) ?? (await entryTarget(await followLinks(fs, path)));
    if (owners && target?.owner && !(await readsAs(fs, target.owner, target.path))) {
      throw fsError('EACCES', path);
    }
    return target?.path;
  }

  const absent = (err: unknown): Uint8Array => {
    if (missing(err)) return EMPTY;
    throw err;
  };

  async function content(path: string, err: unknown): Promise<Uint8Array> {
    if (!missing(err) || !(await linked(path))?.isFile) throw err;
    const target = await redirected(path);
    return target === undefined ? EMPTY : fs.readFileBuffer(target).catch(absent);
  }

  const ranged = rangedOps(fs);

  async function stat(path: string, real: (path: string) => Promise<FsStat>): Promise<FsStat> {
    try {
      return await real(path);
    } catch (err) {
      const found = missing(err) ? await linked(path) : undefined;
      if (found) return found;
      throw err;
    }
  }

  return boundThrough(fs, {
    resolvePath: (base, path) => fs.resolvePath(base, path),
    readFile: (path, names) =>
      fs.readFile(path, names).catch(async (err) => {
        if (!BIN_ENTRY.test(await followLinks(fs, path))) throw err;
        return decodeText(await content(path, err), names);
      }),
    readFileBuffer: (path, options) =>
      fs.readFileBuffer(path, options).catch((err) => content(path, err)),
    commandTarget: async (path) => (await entryTarget(path))?.path,
    writeFile: async (path, content, owner, options) =>
      fs.writeFile(path, content, await madeFor(owner, () => entryTarget(path)), options),
    link: (...args) => fs.link(...args),
    links: (path) => mayLink(fs, path),
    ...permissionLookups(fs),
    exists: (path, options) => exists(fs, path, linked, options),
    stat: (path, options) => stat(path, (p) => fs.stat(p, options)),
    lstat: (path, options) => stat(path, (p) => fs.lstat(p, options)),
    async readdir(path, options) {
      const extra = await children(path);
      if (!extra) return fs.readdir(path, options);
      const real = await fs.readdir(path, options).catch((err) => {
        if (missing(err)) return [];
        throw err;
      });
      return [...new Set([...real, ...extra])].sort();
    },
    async readdirStat(path, options) {
      const extra = await children(path);
      if (!extra) return fs.readdirStat(path, options);
      const real = await fs.readdirStat(path, options).catch((err) => {
        if (missing(err)) return [];
        throw err;
      });
      const seen = new Set(real.map(([name]) => name));
      const base = path === '/' ? '' : path;
      const added = extra.filter((name) => !seen.has(name));
      const virtuals = await Promise.all(
        added.map(
          async (name): Promise<[string, FsStat | null]> => [
            name,
            (await shown(`${base}/${name}`)) as FsStat,
          ]
        )
      );
      return [...real, ...virtuals].sort(([a], [b]) => (a < b ? -1 : 1));
    },
    mkdir: (path, options) => fs.mkdir(path, options),
    rm: (path, options) => fs.rm(path, options),
    rename: (from, to, options) => fs.rename(from, to, options),
    ...(fs.mayMatchDirectory ? { mayMatchDirectory: fs.mayMatchDirectory.bind(fs) } : {}),
    symlink: (target, path, owner) => fs.symlink(target, path, owner),
    ...linkReads(fs, linked),
    ...(fs.chown ? { chown: fs.chown.bind(fs) } : {}),
    ...exclusiveEntries(fs, virtual),
    ...(fs.copyFile ? { copyFile: fs.copyFile.bind(fs) } : {}),
    ...(fs.append ? { append: fs.append.bind(fs) } : {}),
    ...(fs.hasOwner ? { hasOwner: fs.hasOwner.bind(fs) } : {}),
    chmod: (path, mode, exact, options) => fs.chmod(path, mode, exact, options),
    ...directoryModes(fs),
    utimes: (path, atime, mtime, options) => fs.utimes(path, atime, mtime, options),
    lutimes: (path, atime, mtime, options) => lutimesOf(fs, path, atime, mtime, options),
    ...(ranged
      ? {
          ...ranged,
          pread: (path, offset, length, version, options) =>
            ranged.pread(path, offset, length, version, options).catch(async (err) => {
              const target = missing(err) ? await redirected(path) : undefined;
              if (target === undefined) throw err;
              return ranged.pread(target, offset, length).catch(absent);
            }),
        }
      : {}),
  });
}
