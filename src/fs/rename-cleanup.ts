import { fsError } from './types.ts';

export const MANIFEST_BATCH = 64;

export interface CleanupEntry {
  path: string;
  kind: 'file' | 'directory';
  id?: string;
  size?: number;
  mtime?: number;
  version?: number;
}

type Handle = FileSystemFileHandle | FileSystemDirectoryHandle;

export function cleanupId(handle: Handle): Promise<string> | undefined {
  return (handle as Handle & { getUniqueId?(): Promise<string> }).getUniqueId?.();
}

const active = new Map<string, AbortController>();

export async function localCleanup(
  intent: string,
  signal: AbortSignal | undefined,
  remove: () => Promise<void>
): Promise<void> {
  for (;;) {
    if (signal?.aborted) return;
    const owner = active.get(intent);
    if (!owner) break;
    const released = signal ? AbortSignal.any([signal, owner.signal]) : owner.signal;
    await new Promise<void>((resolve) =>
      released.addEventListener('abort', () => resolve(), { once: true })
    );
  }
  const owner = new AbortController();
  active.set(intent, owner);
  try {
    await remove();
  } finally {
    active.delete(intent);
    owner.abort();
  }
}

async function sameEntry(
  checked: Handle,
  current: Handle,
  id: string | undefined
): Promise<boolean> {
  if (id !== undefined) return (await cleanupId(current)) === id;
  return current === checked || (!!checked.isSameEntry && (await checked.isSameEntry(current)));
}

export type FileStamp = Pick<File, 'size' | 'lastModified'> & { sliccVersion?: number };

function matchesSnapshot(file: FileStamp, stamp: FileStamp): boolean {
  return (
    file.size === stamp.size &&
    file.lastModified === stamp.lastModified &&
    (stamp.sliccVersion === undefined || file.sliccVersion === stamp.sliccVersion)
  );
}

async function removeChecked(
  parent: FileSystemDirectoryHandle,
  name: string,
  checked: Handle,
  id: string | undefined,
  owns: () => Promise<boolean>,
  signal?: AbortSignal,
  stamp?: FileStamp
): Promise<void> {
  signal?.throwIfAborted();
  if (!(await owns())) throw fsError('EBUSY', name);
  const current =
    checked.kind === 'file'
      ? await parent.getFileHandle(name)
      : await parent.getDirectoryHandle(name);
  if (!(await sameEntry(checked, current, id))) throw fsError('EBUSY', name);
  if (stamp && current.kind === 'file') {
    const file = await current.getFile();
    if (!matchesSnapshot(file, stamp)) throw fsError('EBUSY', name);
  }
  signal?.throwIfAborted();
  const bound = (checked as Handle & { remove?(opts: { recursive: boolean }): Promise<void> })
    .remove;
  if (typeof FileSystemHandle !== 'undefined' && checked instanceof FileSystemHandle && bound)
    return bound.call(checked, { recursive: false });
  const options = {
    recursive: false,
    sliccExpectedHandle: checked,
    ...(stamp && {
      sliccExpectedFile: {
        size: stamp.size,
        lastModified: stamp.lastModified,
        ...(stamp.sliccVersion !== undefined && { sliccVersion: stamp.sliccVersion }),
      },
    }),
  };
  await parent.removeEntry(name, options);
}

export async function removeLegacyEntry(
  parent: FileSystemDirectoryHandle,
  name: string,
  expected: string | undefined,
  owns: () => Promise<boolean>,
  signal?: AbortSignal
): Promise<void> {
  let checked: FileSystemDirectoryHandle;
  try {
    checked = await parent.getDirectoryHandle(name);
  } catch (err) {
    if (
      expected === undefined ||
      (err as { name?: string }).name !== 'TypeMismatchError' ||
      (await cleanupId(await parent.getFileHandle(name))) === expected
    )
      throw err;
    return;
  }
  const id = await cleanupId(checked);
  if (expected !== undefined && id !== expected) return;
  await removeChecked(parent, name, checked, id, owns, signal);
}

export async function copiedEntry(
  handle: Handle,
  path: string,
  file?: File
): Promise<CleanupEntry> {
  const id = await cleanupId(handle),
    version = (file as FileStamp | undefined)?.sliccVersion;
  return {
    path,
    kind: handle.kind,
    ...(version !== undefined && { version }),
    ...(id !== undefined && { id }),
    ...(file && { size: file.size, mtime: file.lastModified }),
  };
}

function absent(err: unknown): boolean {
  return (err as { name?: string }).name === 'NotFoundError';
}

async function removeOne(
  parent: FileSystemDirectoryHandle,
  name: string,
  entry: CleanupEntry | undefined,
  children: (dir: FileSystemDirectoryHandle, path: string) => Promise<void>,
  owns: () => Promise<boolean>,
  signal?: AbortSignal
): Promise<void> {
  signal?.throwIfAborted();
  if (!entry) return;
  try {
    const handle =
      entry.kind === 'file'
        ? await parent.getFileHandle(name)
        : await parent.getDirectoryHandle(name);
    const id = await cleanupId(handle);
    if (entry.id !== undefined && id !== entry.id) return;
    let stamp: FileStamp | undefined;
    if (handle.kind === 'file') {
      stamp = await handle.getFile();
      if (
        stamp.lastModified !== entry.mtime ||
        stamp.size !== entry.size ||
        (entry.version !== undefined && entry.version !== stamp.sliccVersion)
      )
        return;
    } else await children(handle, entry.path);
    await removeChecked(parent, name, handle, id, owns, signal, stamp);
  } catch (err) {
    if (!absent(err) && (err as { name?: string }).name !== 'TypeMismatchError') throw err;
  }
}

export function removeCopied(
  parent: FileSystemDirectoryHandle,
  name: string,
  manifest: CleanupEntry[],
  owns: () => Promise<boolean>,
  signal?: AbortSignal,
  overflow?: (paths: readonly string[]) => Promise<Map<string, CleanupEntry>>
): Promise<void> {
  const entries = new Map(manifest.map((entry) => [entry.path, entry]));
  async function batch(dir: FileSystemDirectoryHandle, names: string[], parentPath?: string) {
    signal?.throwIfAborted();
    const paths = names.map((child) => (parentPath === undefined ? '' : parentPath + '/' + child));
    let extra: Map<string, CleanupEntry> | undefined;
    if (overflow) {
      const missing = paths.filter((path) => !entries.has(path));
      if (missing.length) extra = await overflow(missing);
    }
    for (const [i, path] of paths.entries())
      await removeOne(
        dir,
        names[i] as string,
        entries.get(path) ?? extra?.get(path),
        children,
        owns,
        signal
      );
  }
  async function children(dir: FileSystemDirectoryHandle, path: string) {
    const names: string[] = [];
    for await (const child of dir.keys()) {
      signal?.throwIfAborted();
      names.push(child);
      if (names.length === MANIFEST_BATCH) {
        await batch(dir, names, path);
        names.length = 0;
      }
    }
    if (names.length) await batch(dir, names, path);
  }
  return batch(parent, [name]);
}
