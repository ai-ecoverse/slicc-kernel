import { freshInode, MemoryMeta } from '../fs/meta.ts';
import { OpfsFs, type WriteSession } from '../fs/opfs.ts';
import { SpelledMap } from '../fs/path-map.ts';
import { anySpelling } from '../fs/spelling.ts';
import { directoryRef, type FsStat, type KernelFs, normalizePath } from '../fs/types.ts';
import { joinName, parentOf } from '../fs/walk.ts';
import { type FilesystemHandlers, fsError, type OpenFlags } from './driver.ts';
import { mediumSlot } from './medium.ts';
import type { DriverAttr, DriverCapabilities, DriverEntry } from './protocol.ts';

export const FSA_CAPABILITIES: DriverCapabilities = {
  caseInsensitive: true,
  checkedMkdir: true,
  checkedCreate: true,
  listingStats: true,
  ranges: true,
  sessions: true,
};

export interface PermissionHandle {
  queryPermission?(descriptor: { mode: 'read' | 'readwrite' }): Promise<PermissionState>;
  requestPermission?(descriptor: { mode: 'read' | 'readwrite' }): Promise<PermissionState>;
}

export type MediumHandle = FileSystemDirectoryHandle & PermissionHandle;

type Handlers = Required<Omit<FilesystemHandlers, 'mount' | 'statfs' | 'link' | 'mkfifo'>>;

export type SessionFs = KernelFs &
  Pick<OpfsFs, 'writeSession' | 'pread' | 'dropSpellings' | 'reporting' | 'patiently'>;

interface Opened {
  path: string;
  session?: Promise<WriteSession>;
}

const codeOf = (err: unknown) => (err as { code?: unknown } | null)?.code;
const denied = (err: unknown) =>
  codeOf(err) === 'EACCES' || (err as { name?: unknown } | null)?.name === 'NotAllowedError';

function attrOf(st: FsStat): DriverAttr {
  return {
    kind: st.isDirectory ? 'directory' : st.isSymbolicLink ? 'symlink' : 'file',
    size: st.size,
    mtime: st.mtime.getTime(),
    mode: st.mode,
    ino: st.ino,
    ...(st.pathIno && { pathIno: true as const }),
  };
}

const baseOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);

interface Disk {
  names(dir: string): Promise<readonly string[]>;
  has(path: string): Promise<boolean>;
}

function askedOnce(fs: SessionFs): Disk {
  const listed = new Map<string, Promise<readonly string[]>>();
  const found = new Map<string, Promise<boolean>>();
  return {
    names(dir) {
      const names = listed.get(dir) ?? fs.readdir(dir);
      listed.set(dir, names);
      return names;
    },
    has(path) {
      const there = found.get(path) ?? fs.exists(path);
      found.set(path, there);
      return there;
    },
  };
}

async function onePath(a: string, b: string, disk: Disk): Promise<boolean> {
  const others = b.split('/').slice(1);
  let at = '/';
  for (const [i, name] of a.split('/').slice(1).entries()) {
    const other = others[i] as string;
    if (name !== other) {
      const listed = await disk.names(at);
      const unlisted = [name, other].filter((each) => !listed.includes(each));
      if (unlisted.length === 0) return false;
      for (const each of unlisted) if (!(await disk.has(joinName(at, each)))) return false;
    }
    at = joinName(at, name);
  }
  return true;
}

type Numbered = number | { own: number; shown: number };

const both = (number: Numbered) =>
  typeof number === 'number' ? { own: number, shown: number } : number;

function numbers() {
  const known = new SpelledMap<Numbered>();
  const lent = new Set<number>();
  return {
    async shown(path: string, attr: DriverAttr, disk: Disk): Promise<DriverAttr> {
      const { ino: own } = attr;
      if (own === undefined) return attr;
      const before = known.get(path);
      if (before === own) return attr;
      if (before !== undefined && both(before).own === own)
        return { ...attr, ino: both(before).shown };
      let shown = lent.has(own) ? freshInode(path) : own;
      for (const other of known.spellings(path)) {
        const number = known.get(other);
        if (number === undefined || !(await onePath(path, other, disk))) continue;
        shown = both(number).shown;
        break;
      }
      known.set(path, shown === own ? own : { own, shown });
      return { ...attr, ino: shown };
    },
    gone: (path: string) => known.forgetTree(path),
    moved(from: string, to: string): void {
      const held = known.subtree(from).map((path) => [path, known.get(path)] as const);
      for (const path of [from, to]) known.forgetTree(path);
      for (const [path, number] of held) {
        if (number === undefined) continue;
        known.set(to + path.slice(from.length), number);
        if (typeof number !== 'number') lent.add(number.shown);
      }
    },
  };
}

async function renamed(fs: SessionFs, from: string, to: string): Promise<void> {
  const [source, target] = [normalizePath(from), normalizePath(to)];
  const [old, next] = [anySpelling(source), anySpelling(target)];
  const above = target.split('/').slice(0, source.split('/').length).join('/');
  const respelled = above !== source && (next === old || next.startsWith(`${old}/`));
  if (!respelled || !(await onePath(source, above, askedOnce(fs)))) return fs.rename(from, to);
  if (target !== above) throw fsError('EINVAL', to);
  if (!(await fs.lstat(source)).isDirectory) return fs.rename(from, to);
  if (baseOf(source) !== baseOf(target)) throw fsError('ENOTSUP', to);
}

const quiet = () => undefined;

export function kernelFsHandlers(fs: SessionFs): Handlers {
  const handles = new Map<number, Opened>();
  const keys = new WeakMap<object, string>();
  const parents = new Map<string, { path: string; ref: object }>();
  let nextFh = 0;
  const handle = (fh: number): Opened => {
    const found = handles.get(fh);
    if (!found) throw fsError('EBADF', `handle ${fh}`);
    return found;
  };
  async function existing(path: string): Promise<FsStat | undefined> {
    try {
      return await fs.stat(path);
    } catch (err) {
      if (codeOf(err) === 'ENOENT') return undefined;
      throw err;
    }
  }
  async function checkedParent(path: string, key: string | number): Promise<object> {
    const at = parentOf(path);
    const kept = typeof key === 'string' && parents.get(key);
    if (kept) {
      if (kept.path !== at) throw fsError('ESTALE', path);
      return kept.ref;
    }
    const st = await fs.lstat(at).catch((err: unknown) => {
      if (codeOf(err) === 'ENOENT' || codeOf(err) === 'ENOTDIR') return undefined;
      throw err;
    });
    const ref = st?.[directoryRef];
    if (!ref || keys.get(ref) !== key) throw fsError('ESTALE', path);
    return ref;
  }
  const inodes = numbers();
  return {
    async getattr(path) {
      const st = await fs.lstat(path);
      const attr = await inodes.shown(path, attrOf(st), askedOnce(fs)),
        ref = st[directoryRef];
      if (!ref) return attr;
      const key = keys.get(ref) ?? crypto.randomUUID();
      keys.set(ref, key);
      parents.delete(key);
      if (parents.size >= 4096) parents.delete(parents.keys().next().value!);
      parents.set(key, { path, ref });
      return { ...attr, directoryKey: key };
    },
    async readdir(path) {
      const entries: DriverEntry[] = [];
      const disk = askedOnce(fs);
      for (const [name, st] of await fs.readdirStat(path)) {
        if (!st) continue;
        const attr = await inodes.shown(joinName(path, name), attrOf(st), disk);
        entries.push({ name, kind: attr.kind, attr });
      }
      return entries;
    },
    async open(path: string, flags: OpenFlags) {
      if (flags.create && flags.exclusive) {
        if (!fs.createExclusive) throw fsError('ENOTSUP', path);
        await fs.createExclusive(path);
      } else {
        const st = await existing(path);
        if (st && flags.exclusive) throw fsError('EEXIST', path);
        if (st?.isDirectory && flags.write) throw fsError('EISDIR', path);
        if (!st && !flags.create) throw fsError('ENOENT', path);
        if (!st || flags.truncate) await fs.writeFile(path, new Uint8Array(0));
      }
      handles.set(++nextFh, { path });
      return nextFh;
    },
    read: async (fh, offset, size) => fs.pread(handle(fh).path, offset, size),
    async write(fh, offset, bytes, alive = quiet) {
      const h = handle(fh);
      h.session ??= fs.reporting(alive, () => fs.writeSession(h.path, false));
      await (await h.session).write(offset, bytes);
    },
    async release(fh, alive = quiet) {
      const h = handle(fh);
      const { session } = h;
      handles.delete(fh);
      if (session !== undefined) await fs.reporting(alive, async () => (await session).close());
    },
    async createChecked(path, parentId, kind) {
      if (kind !== 'file') throw fsError('EPERM', path);
      if (!fs.createExclusive) throw fsError('ENOTSUP', path);
      await fs.createExclusive(path, undefined, { parent: await checkedParent(path, parentId) });
    },
    async mkdir(path, _owner, parentId) {
      if (parentId === undefined) return fs.mkdir(path);
      await fs.mkdir(path, { parent: await checkedParent(path, parentId) });
    },
    async rmdir(path) {
      if (!(await fs.lstat(path)).isDirectory) throw fsError('ENOTDIR', path);
      if ((await fs.readdir(path)).length > 0) throw fsError('ENOTEMPTY', path);
      await fs.rm(path);
      inodes.gone(path);
      await fs.dropSpellings(path);
    },
    async unlink(path) {
      if ((await fs.lstat(path)).isDirectory) throw fsError('EISDIR', path);
      await fs.rm(path);
      inodes.gone(path);
      await fs.dropSpellings(path);
    },
    async rename(from, to, alive = quiet) {
      await fs.reporting(alive, () => renamed(fs, from, to));
      inodes.moved(normalizePath(from), normalizePath(to));
      await fs.dropSpellings(normalizePath(from));
    },
    symlink: (target, path) => fs.symlink(target, path),
    readlink: (path) => fs.readlink(path),
    async setattr(path, change, alive = quiet) {
      if (change.size !== undefined) {
        const open = [...handles.values()].find(
          (h) => h.path === path && h.session !== undefined
        )?.session;
        if (open !== undefined) await (await open).truncate(change.size);
        else {
          const { size } = change;
          await fs.reporting(alive, () =>
            fs.patiently(
              async () => Math.max(size, (await fs.stat(path)).size),
              async () => fs.truncate?.(path, size)
            )
          );
        }
      }
      if (change.mode !== undefined) await fs.chmod(path, change.mode);
      if (change.mtime !== undefined) {
        await fs.utimes(path, new Date(change.mtime), new Date(change.mtime));
      }
    },
  };
}

export interface Medium {
  readonly handlers: FilesystemHandlers;
  present(): boolean;
  insert(handle: MediumHandle): void;
  eject(): void;
}

export function granted(handle: PermissionHandle): Promise<boolean> {
  if (!handle.queryPermission) return Promise.resolve(true);
  return handle.queryPermission({ mode: 'readwrite' }).then(
    (state) => state === 'granted',
    () => false
  );
}

export function removableMedium(
  onLost: (handle: MediumHandle) => void,
  open: (handle: MediumHandle) => SessionFs = (handle) =>
    new OpfsFs(handle, new MemoryMeta(Infinity, new SpelledMap()), undefined, { onDisk: true })
): Medium {
  const slot = mediumSlot<MediumHandle>(
    async (err, handle) => denied(err) && !(await granted(handle)),
    onLost
  );
  return {
    handlers: slot.handlers,
    present: slot.present,
    insert: (handle) => slot.insert(handle, kernelFsHandlers(open(handle))),
    eject: slot.eject,
  };
}
