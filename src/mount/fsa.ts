import { MemoryMeta } from '../fs/meta.ts';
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

export type SessionFs = KernelFs & Pick<OpfsFs, 'writeSession' | 'pread' | 'dropSpellings'>;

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

async function onePath(fs: SessionFs, a: string, b: string): Promise<boolean> {
  const [names, others] = [a, b].map((path) => path.split('/').slice(1)) as [string[], string[]];
  let at = '/';
  for (const [i, name] of names.entries()) {
    const other = others[i] as string;
    if (name !== other) {
      const there = await fs.readdir(at);
      if (there.includes(name) && there.includes(other)) return false;
    }
    at = joinName(at, name);
  }
  return fs.lstat(b).then(
    () => true,
    () => false
  );
}

async function respelled(fs: SessionFs, from: string, to: string): Promise<void> {
  const [source, target] = [normalizePath(from), normalizePath(to)];
  const [old, next] = [anySpelling(source), anySpelling(target)];
  const above = target.split('/').slice(0, source.split('/').length).join('/');
  if (above === source || (next !== old && !next.startsWith(`${old}/`))) return fs.rename(from, to);
  if (!(await onePath(fs, source, above))) return fs.rename(from, to);
  if (target !== above) throw fsError('EINVAL', to);
  if (!(await fs.lstat(source)).isDirectory) return fs.rename(from, to);
  if (baseOf(source) === baseOf(target)) return;
  const aside = joinName(parentOf(source), `.${baseOf(target)}.${crypto.randomUUID()}`);
  await fs.rename(source, aside);
  try {
    await fs.rename(aside, target);
  } catch (err) {
    await fs.rename(aside, source).catch((stuck: unknown) => {
      console.error(`slicc-kernel: ${source} is left as ${aside}: ${String(stuck)}`);
    });
    throw err;
  }
}

function inTurn(handlers: Handlers): Handlers {
  let renaming: Promise<unknown> | undefined;
  const waiting = Object.entries(handlers).map(([name, op]) => [
    name,
    async (...args: unknown[]) => {
      while (renaming !== undefined) await renaming;
      return (op as (...given: unknown[]) => Promise<unknown>)(...args);
    },
  ]);
  const held: Handlers = Object.fromEntries(waiting);
  return {
    ...held,
    async rename(from, to) {
      if (anySpelling(normalizePath(from)) !== anySpelling(normalizePath(to)))
        return held.rename(from, to);
      while (renaming !== undefined) await renaming;
      const done = handlers.rename(from, to).finally(() => {
        renaming = undefined;
      });
      renaming = done.catch(() => undefined);
      return done;
    },
  };
}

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
  return inTurn({
    async getattr(path) {
      const st = await fs.lstat(path);
      const attr = attrOf(st),
        ref = st[directoryRef];
      if (!ref) return attr;
      const key = keys.get(ref) ?? crypto.randomUUID();
      keys.set(ref, key);
      parents.delete(key);
      if (parents.size >= 4096) parents.delete(parents.keys().next().value!);
      parents.set(key, { path, ref });
      return { ...attr, directoryKey: key };
    },
    readdir: async (path) =>
      (await fs.readdirStat(path)).flatMap(([name, st]): DriverEntry[] => {
        if (!st) return [];
        const attr = attrOf(st);
        return [{ name, kind: attr.kind, attr }];
      }),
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
    async write(fh, offset, bytes) {
      const h = handle(fh);
      h.session ??= fs.writeSession(h.path, false);
      await (await h.session).write(offset, bytes);
    },
    async release(fh) {
      const h = handle(fh);
      handles.delete(fh);
      if (h.session !== undefined) await (await h.session).close();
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
      await fs.dropSpellings(path);
    },
    async unlink(path) {
      if ((await fs.lstat(path)).isDirectory) throw fsError('EISDIR', path);
      await fs.rm(path);
      await fs.dropSpellings(path);
    },
    async rename(from, to) {
      await respelled(fs, from, to);
      await fs.dropSpellings(normalizePath(from));
    },
    symlink: (target, path) => fs.symlink(target, path),
    readlink: (path) => fs.readlink(path),
    async setattr(path, change) {
      if (change.size !== undefined) {
        const open = [...handles.values()].find(
          (h) => h.path === path && h.session !== undefined
        )?.session;
        if (open !== undefined) await (await open).truncate(change.size);
        else await fs.truncate?.(path, change.size);
      }
      if (change.mode !== undefined) await fs.chmod(path, change.mode);
      if (change.mtime !== undefined) {
        await fs.utimes(path, new Date(change.mtime), new Date(change.mtime));
      }
    },
  });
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
