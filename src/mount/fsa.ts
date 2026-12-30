import { freshInode, MemoryMeta } from '../fs/meta.ts';
import { OpfsFs, type WriteSession } from '../fs/opfs.ts';
import { SpelledMap } from '../fs/path-map.ts';
import { PrivatePaths, PrivateRename } from '../fs/private-rename.ts';
import type { LockManagerLike } from '../fs/remote.ts';
import { anySpelling } from '../fs/spelling.ts';
import { directoryRef, type FsStat, type KernelFs, normalizePath } from '../fs/types.ts';
import { joinName, parentOf } from '../fs/walk.ts';
import { type FilesystemHandlers, fsError, type OpenFlags } from './driver.ts';
import { mediumSlot } from './medium.ts';
import {
  asideOf,
  type LeftRename,
  listingOf,
  PickedRenames,
  type RenameStore,
} from './picked-rename.ts';
import type { DriverAttr, DriverCapabilities, DriverEntry } from './protocol.ts';

export const FSA_CAPABILITIES: DriverCapabilities = {
  caseInsensitive: true,
  checkedMkdir: true,
  checkedCreate: true,
  listingStats: true,
  ranges: true,
  sessions: true,
  cutsInSession: true,
};

const CHECKS_LINKS = 161;

export const fsaCapabilities = (): DriverCapabilities =>
  browserChecksLinks() ? { ...FSA_CAPABILITIES, nofollow: 'always' } : FSA_CAPABILITIES;

function browserChecksLinks(): boolean {
  const [, version] = globalThis.navigator?.userAgent?.match(/Chrome\/(\d+)\./) ?? [];
  return version !== undefined && Number(version) >= CHECKS_LINKS;
}

export interface PermissionHandle {
  queryPermission?(descriptor: { mode: 'read' | 'readwrite' }): Promise<PermissionState>;
  requestPermission?(descriptor: { mode: 'read' | 'readwrite' }): Promise<PermissionState>;
}

export type MediumHandle = FileSystemDirectoryHandle & PermissionHandle;

type Handlers = Required<
  Omit<
    FilesystemHandlers,
    'mount' | 'statfs' | 'link' | 'mkfifo' | 'nofollow' | 'keyed' | 'opened' | 'setOpened'
  >
>;

export type SessionFs = KernelFs &
  Pick<OpfsFs, 'writeSession' | 'pread' | 'dropSpellings' | 'reporting' | 'patiently'>;

interface Opened {
  path: string;
  writes: boolean;
  empties: boolean;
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

type Move = (from: string, to: string) => Promise<void>;

async function renamed(
  fs: SessionFs,
  from: string,
  to: string,
  move: Move,
  respell: Move
): Promise<void> {
  const [source, target] = [normalizePath(from), normalizePath(to)];
  const [old, next] = [anySpelling(source), anySpelling(target)];
  const above = target.split('/').slice(0, source.split('/').length).join('/');
  const respelled = above !== source && (next === old || next.startsWith(`${old}/`));
  if (!respelled || !(await onePath(source, above, askedOnce(fs)))) return move(from, to);
  if (target !== above) throw fsError('EINVAL', to);
  if (!(await fs.lstat(source)).isDirectory) return move(from, to);
  if (baseOf(source) !== baseOf(target)) return respell(source, target);
}

const quiet = () => undefined;

const HOLD_MS = 10_000;

const NAMES: Record<Exclude<keyof Handlers, 'read' | 'write' | 'release' | 'rename'>, number> = {
  getattr: 0,
  readdir: 0,
  open: 0,
  createChecked: 0,
  mkdir: 0,
  rmdir: 0,
  unlink: 0,
  symlink: 1,
  readlink: 0,
  setattr: 0,
};

function held(
  handlers: Handlers,
  pathOf: (fh: number) => string | undefined,
  renames: PickedRenames | undefined
): Handlers {
  const gate = new PrivateRename(HOLD_MS);
  let looking: Promise<void> | undefined = renames
    ?.recover(gate)
    .catch((err: unknown) => console.warn(`slicc-kernel: cut-off renames: ${String(err)}`))
    .finally(() => {
      looking = undefined;
    });
  const admitted = async <T>(paths: string[], removing: boolean, run: () => Promise<T>) => {
    if (looking !== undefined) await looking;
    const op = new PrivatePaths(paths.map(anySpelling), false, removing);
    await gate.enter(op);
    try {
      return await run();
    } finally {
      gate.leave(op);
    }
  };
  const byPath = Object.entries(NAMES).map(([name, at]) => {
    const run = handlers[name as keyof typeof NAMES] as (...args: unknown[]) => Promise<unknown>;
    return [
      name,
      (...args: unknown[]) => {
        const path = args[at] as string;
        const paths = name === 'readdir' ? [path, listingOf(path)] : [path];
        return admitted(paths, name === 'rmdir', () => run(...args));
      },
    ];
  });
  const byHandle = <A extends unknown[], T>(run: (fh: number, ...args: A) => Promise<T>) => {
    return (fh: number, ...args: A) => {
      const path = pathOf(fh);
      return admitted(path === undefined ? [] : [path], false, () => run(fh, ...args));
    };
  };
  return {
    ...(Object.fromEntries(byPath) as Pick<Handlers, keyof typeof NAMES>),
    read: byHandle(handlers.read),
    write: byHandle(handlers.write),
    release: byHandle(handlers.release),
    async rename(from, to, alive) {
      const run = () => handlers.rename(from, to, alive);
      const [source, target] = [normalizePath(from), normalizePath(to)];
      if (source === target || anySpelling(source) !== anySpelling(target))
        return admitted([source, target], true, run);
      if (looking !== undefined) await looking;
      const names = [source, listingOf(parentOf(source))].map(anySpelling);
      return gate.exclusive(new PrivatePaths(names, false, true), run);
    },
  };
}

export function kernelFsHandlers(
  fs: SessionFs,
  renames?: PickedRenames
): Handlers & Pick<Medium, 'keepOnly'> {
  const handles = new Map<number, Opened>();
  const keys = new WeakMap<object, string>();
  const parents = new Map<string, { path: string; ref: object }>();
  let nextFh = 0;
  const handle = (fh: number): Opened => {
    const found = handles.get(fh);
    if (!found) throw fsError('EBADF', `handle ${fh}`);
    return found;
  };
  const sessionOf = (h: Opened, alive: () => void): Promise<WriteSession> => {
    h.session ??= fs.reporting(alive, () => fs.writeSession(h.path, h.empties));
    return h.session;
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
  const move = async (from: string, to: string) => {
    await fs.rename(from, to);
    inodes.moved(normalizePath(from), normalizePath(to));
    await fs.dropSpellings(normalizePath(from));
  };
  const respell = async (source: string, target: string) => {
    if (!renames) throw fsError('ENOTSUP', target);
    const at = (await fs.realpath?.(parentOf(source), true)) ?? parentOf(source);
    const [from, to] = [source, target].map((path) => joinName(at, baseOf(path)));
    await renames.respell(from as string, to as string, asideOf(from as string, target), move);
  };
  const handlers: Handlers = {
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
      let empties = false;
      if (flags.create && flags.exclusive) {
        if (!fs.createExclusive) throw fsError('ENOTSUP', path);
        await fs.createExclusive(path);
      } else {
        const st = await existing(path);
        if (st && flags.exclusive) throw fsError('EEXIST', path);
        if (st?.isDirectory && flags.write) throw fsError('EISDIR', path);
        if (!st && !flags.create) throw fsError('ENOENT', path);
        if (!st) await fs.writeFile(path, new Uint8Array(0));
        empties = st !== undefined && flags.truncate;
      }
      handles.set(++nextFh, { path, writes: flags.write, empties });
      return nextFh;
    },
    read: async (fh, offset, size) => fs.pread(handle(fh).path, offset, size),
    async write(fh, offset, bytes, alive = quiet) {
      const h = handle(fh);
      await (await sessionOf(h, alive)).write(offset, bytes);
    },
    async release(fh, alive = quiet) {
      const h = handle(fh);
      const session = h.empties ? sessionOf(h, alive) : h.session;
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
      await fs.reporting(alive, () => renamed(fs, from, to, move, respell));
    },
    symlink: (target, path) => fs.symlink(target, path),
    readlink: (path) => fs.readlink(path),
    async setattr(path, change, alive = quiet) {
      if (change.size !== undefined) {
        const open = [...handles.values()].find((h) => h.path === path && h.writes);
        if (open !== undefined) {
          open.empties ||= open.session === undefined && change.size === 0;
          await (await sessionOf(open, alive)).truncate(change.size);
        } else {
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
  return {
    ...held(handlers, (fh) => handles.get(fh)?.path, renames),
    keepOnly(kept) {
      for (const [fh, { session }] of handles) {
        if (kept.has(fh)) continue;
        handles.delete(fh);
        session?.then((it) => it.abort()).catch(quiet);
      }
    },
  };
}

export interface Medium {
  readonly handlers: FilesystemHandlers;
  present(): boolean;
  insert(handle: MediumHandle): void;
  eject(): void;
  keepOnly(handles: ReadonlySet<number>): void;
  leftRenames(): readonly LeftRename[];
}

export interface MediumOptions {
  renames?: RenameStore | undefined;
  locks?: LockManagerLike | undefined;
  changed?: (() => void) | undefined;
}

export function granted(handle: PermissionHandle): Promise<boolean> {
  if (!handle.queryPermission) return Promise.resolve(true);
  return handle.queryPermission({ mode: 'readwrite' }).then(
    (state) => state === 'granted',
    () => false
  );
}

export async function overlap(
  a: FileSystemDirectoryHandle,
  b: FileSystemDirectoryHandle
): Promise<boolean> {
  return (await a.resolve(b)) !== null || (await b.resolve(a)) !== null;
}

export function removableMedium(
  onLost: (handle: MediumHandle) => void,
  { renames: store, locks, changed }: MediumOptions = {}
): Medium {
  let current: PickedRenames | undefined;
  let drive: Pick<Medium, 'keepOnly'> | undefined;
  const slot = mediumSlot<MediumHandle>(
    async (err, handle) => denied(err) && !(await granted(handle)),
    onLost
  );
  return {
    handlers: slot.handlers,
    present: slot.present,
    insert(handle) {
      const renames = new PickedRenames(handle, { store, locks, changed });
      current = renames;
      const meta = new MemoryMeta(Infinity, new SpelledMap());
      const fs = new OpfsFs(handle, meta, undefined, {
        onDisk: true,
        recordCopy: renames.recordCopy,
      });
      const handlers = kernelFsHandlers(fs, renames);
      drive = handlers;
      slot.insert(handle, handlers);
    },
    leftRenames: () => current?.left ?? [],
    eject: slot.eject,
    keepOnly: (handles) => drive?.keepOnly(handles),
  };
}
