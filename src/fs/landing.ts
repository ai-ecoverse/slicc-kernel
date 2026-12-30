export interface Spot {
  dir: FileSystemDirectoryHandle;
  name: string;
}

export interface FileStamp {
  size: number;
  lastModified: number;
}

type Movable = FileSystemFileHandle & {
  move(parent: FileSystemDirectoryHandle, name: string): Promise<void>;
};

const isNamed = (err: unknown, name: string) => (err as { name?: unknown } | null)?.name === name;

export async function fileAt({ dir, name }: Spot): Promise<Movable | 'folder' | undefined> {
  try {
    return (await dir.getFileHandle(name)) as Movable;
  } catch (err) {
    if (isNamed(err, 'TypeMismatchError')) return 'folder';
    if (isNamed(err, 'NotFoundError')) return undefined;
    throw err;
  }
}

async function ours(spot: Spot, stamp: FileStamp | undefined): Promise<Movable | undefined> {
  const file = await fileAt(spot);
  if (file === undefined || file === 'folder') return undefined;
  if (stamp === undefined) return file;
  const { size, lastModified } = await file.getFile();
  return size === stamp.size && lastModified === stamp.lastModified ? file : undefined;
}

export async function checkLanding(from: Spot, to: Spot, stamp?: FileStamp): Promise<void> {
  if ((await fileAt(to)) !== 'folder') return;
  const folder = await to.dir.getDirectoryHandle(to.name);
  const inside = await ours({ dir: folder, name: from.name }, stamp);
  if (!inside) {
    if (!(await ours(from, stamp))) return;
  } else if ((await fileAt(from)) === undefined) {
    await inside.move(from.dir, from.name);
    await fileAt(from);
  } else console.warn(`slicc-kernel: a file moved to ${to.name} is at ${to.name}/${from.name}`);
  throw new DOMException(`${to.name} is a folder`, 'InvalidModificationError');
}
