import { cleanupId } from './rename-cleanup.ts';

type Children = { file: FileSystemFileHandle; directory: FileSystemDirectoryHandle };
type Parent = FileSystemDirectoryHandle & {
  prepareExclusiveDirectory?: (
    name: string,
    bind: (id: string) => Promise<boolean>,
    valid: () => boolean
  ) => Promise<FileSystemDirectoryHandle | undefined>;
  createExclusiveChild?: (
    name: string,
    kind: keyof Children
  ) => Promise<Children[keyof Children] | undefined>;
};

export function canPrepareDirectory(parent: FileSystemDirectoryHandle): boolean {
  return (
    canClaimChild(parent) && typeof (parent as Parent).prepareExclusiveDirectory === 'function'
  );
}

export function canClaimChild(parent: FileSystemDirectoryHandle): boolean {
  return typeof (parent as Parent).createExclusiveChild === 'function';
}

export async function claimChild<K extends keyof Children>(
  parent: FileSystemDirectoryHandle,
  name: string,
  kind: K
): Promise<Children[K] | undefined> {
  const child = await (parent as Parent).createExclusiveChild?.(name, kind);
  return child?.kind === kind ? (child as Children[K]) : undefined;
}

export async function bindDirectory(
  parent: FileSystemDirectoryHandle,
  name: string,
  bind: (id: string) => Promise<boolean>,
  valid: () => boolean
): Promise<FileSystemDirectoryHandle | undefined> {
  return (parent as Parent).prepareExclusiveDirectory?.(name, bind, valid);
}

export async function directoryAt(
  root: FileSystemDirectoryHandle,
  path: string
): Promise<FileSystemDirectoryHandle | undefined> {
  let dir = root;
  try {
    for (const name of path.split('/').filter(Boolean)) dir = await dir.getDirectoryHandle(name);
    return dir;
  } catch (err) {
    const tag = (err as { name?: string }).name;
    if (tag === 'NotFoundError' || tag === 'TypeMismatchError') return undefined;
    throw err;
  }
}

export async function stillAt(
  root: FileSystemDirectoryHandle,
  path: string,
  id: string
): Promise<boolean> {
  const handle = await directoryAt(root, path);
  return !!handle && (await cleanupId(handle)) === id;
}
