export const MANIFEST_BATCH = 64;

export interface CleanupEntry {
  path: string;
  kind: 'file' | 'directory';
  id?: string;
  size?: number;
  mtime?: number;
}

type Handle = FileSystemFileHandle | FileSystemDirectoryHandle;

export function cleanupId(handle: Handle): Promise<string> | undefined {
  return (handle as Handle & { getUniqueId?(): Promise<string> }).getUniqueId?.();
}

export async function copiedEntry(
  handle: Handle,
  path: string,
  file?: File
): Promise<CleanupEntry> {
  const id = await cleanupId(handle);
  return {
    path,
    kind: handle.kind,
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
  signal?: AbortSignal
): Promise<void> {
  signal?.throwIfAborted();
  if (!entry) return;
  try {
    const handle =
      entry.kind === 'file'
        ? await parent.getFileHandle(name)
        : await parent.getDirectoryHandle(name);
    if (entry.id !== undefined && (await cleanupId(handle)) !== entry.id) return;
    if (handle.kind === 'file') {
      const file = await handle.getFile();
      if (file.lastModified !== entry.mtime || file.size !== entry.size) return;
    } else await children(handle, entry.path);
    signal?.throwIfAborted();
    await parent.removeEntry(name);
  } catch (err) {
    if (!absent(err) && (err as { name?: string }).name !== 'TypeMismatchError') throw err;
  }
}

export function removeCopied(
  parent: FileSystemDirectoryHandle,
  name: string,
  manifest: CleanupEntry[],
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
