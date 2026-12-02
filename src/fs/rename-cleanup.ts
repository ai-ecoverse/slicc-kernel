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
  rest: string,
  entries: Map<string, CleanupEntry>,
  signal?: AbortSignal
): Promise<void> {
  signal?.throwIfAborted();
  const entry = entries.get(rest);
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
    } else {
      for await (const child of handle.keys())
        await removeOne(handle, child, rest + '/' + child, entries, signal);
    }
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
  signal?: AbortSignal
): Promise<void> {
  return removeOne(parent, name, '', new Map(manifest.map((entry) => [entry.path, entry])), signal);
}
