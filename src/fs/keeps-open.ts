import { leavesCopies } from './leaves-copies.ts';
import { openAccess } from './open-access.ts';
import { TRIAL_PREFIX } from './room.ts';

interface Opened {
  write(): Promise<void>;
  close(): Promise<void>;
}

type Movable = FileSystemFileHandle & {
  move?(parent: FileSystemDirectoryHandle, name: string): Promise<void>;
};

type InPlace = FileSystemFileHandle & {
  createSyncAccessHandle(options?: { mode: string }): Promise<{
    write(bytes: Uint8Array, options: { at: number }): number;
    close(): void;
  }>;
};

const LOCKED = new Set(['NoModificationAllowedError', 'InvalidModificationError']);
const BYTE = new Uint8Array(1);

async function streamed(file: Movable): Promise<Opened> {
  const stream = await file.createWritable();
  return { write: () => stream.write(BYTE), close: () => stream.close() };
}

async function accessed(file: Movable): Promise<Opened> {
  const access = await openAccess(file as InPlace, { mode: 'readwrite-unsafe' });
  return {
    write: async () => void access.write(BYTE, { at: 0 }),
    close: async () => access.close(),
  };
}

async function keeps(
  root: FileSystemDirectoryHandle,
  open: (file: Movable) => Promise<Opened>
): Promise<boolean> {
  const [name, beside] = [0, 1].map(() => `${TRIAL_PREFIX}${crypto.randomUUID()}`) as [
    string,
    string,
  ];
  const make = (at: string) => root.getFileHandle(at, { create: true }) as Promise<Movable>;
  const move = async (file: Movable) => {
    if (!file.move) throw new Error('no move');
    await file.move(root, name);
  };
  try {
    const opened = await open(await make(name));
    const other = await make(beside);
    const refused = await move(other).then(
      () => false,
      (err: unknown) => LOCKED.has((err as { name?: string }).name ?? '')
    );
    if (!refused) await opened.write().catch(() => undefined);
    await opened.close().catch(() => undefined);
    if (refused) await move(other);
    return (await (await root.getFileHandle(name)).getFile()).size === 0;
  } catch {
    return false;
  } finally {
    for (const at of [name, beside]) await root.removeEntry(at).catch(() => undefined);
  }
}

export async function keepsOpenFiles(root: FileSystemDirectoryHandle): Promise<boolean> {
  if (leavesCopies() || !(await keeps(root, streamed))) return false;
  const file = globalThis.FileSystemFileHandle?.prototype;
  return !file || !('createSyncAccessHandle' in file) || keeps(root, accessed);
}
