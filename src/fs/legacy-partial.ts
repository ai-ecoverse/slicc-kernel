import type { MetaEntry } from './meta.ts';
import { type CleanupEntry, copiedEntry } from './rename-cleanup.ts';
import { snapshotPart } from './snapshot-part.ts';

export type Migration = NonNullable<NonNullable<MetaEntry['rename']>['migration']>;
export const sameMigration = (a: Migration, b: Migration): boolean =>
  a.generation === b.generation &&
  a.source === b.source &&
  a.parent === b.parent &&
  a.target === b.target;
export const samePhase = (a: Migration | undefined, b: Migration | undefined): boolean =>
  a && b ? sameMigration(a, b) && a.preparing === b.preparing : a === b;
const PART = 64 * 1024;
type Handle = FileSystemDirectoryHandle | FileSystemFileHandle;

export async function bytesMatch(a: File, b: File): Promise<boolean> {
  if (a.size !== b.size) return false;
  for (let at = 0; at < a.size; at += PART) {
    const first = await snapshotPart(a, at, PART),
      second = await snapshotPart(b, at, PART);
    if (!first.every((v, i) => v === second[i])) return false;
  }
  return true;
}

async function child(dir: FileSystemDirectoryHandle, entry: Handle): Promise<Handle | undefined> {
  try {
    return entry.kind === 'file'
      ? await dir.getFileHandle(entry.name)
      : await dir.getDirectoryHandle(entry.name);
  } catch (err) {
    const n = (err as { name?: string }).name;
    if (n === 'NotFoundError' || n === 'TypeMismatchError') return undefined;
    throw err;
  }
}

export async function matchingChildren(
  source: FileSystemDirectoryHandle,
  target: FileSystemDirectoryHandle,
  complete: boolean
): Promise<number | undefined> {
  let count = 0;
  for await (const entry of target.values()) {
    const original = await child(source, entry);
    if (!original || original.kind !== entry.kind) return undefined;
    if (original.kind === 'file' && entry.kind === 'file') {
      if (!(await bytesMatch(await original.getFile(), await entry.getFile()))) return undefined;
    } else if (
      original.kind === 'directory' &&
      entry.kind === 'directory' &&
      (await matchingChildren(original, entry, complete)) === undefined
    )
      return undefined;
    count++;
  }
  if (complete) {
    let total = 0;
    for await (const _ of source.keys()) total++;
    if (total !== count) return undefined;
  }
  return count;
}

interface CopySteps {
  directory(
    parent: FileSystemDirectoryHandle,
    name: string,
    rest: string
  ): Promise<FileSystemDirectoryHandle | undefined>;
  file(
    parent: FileSystemDirectoryHandle,
    name: string,
    rest: string,
    file: File
  ): Promise<FileSystemFileHandle | undefined>;
  record(entry: CleanupEntry): Promise<void>;
  stamp(rest: string, before: number, made: FileSystemFileHandle): void;
}

export function publishFile(
  dir: FileSystemDirectoryHandle,
  name: string,
  file: File
): Promise<FileSystemFileHandle | undefined> | undefined {
  return (
    dir as FileSystemDirectoryHandle & {
      copyFileExclusive?(name: string, file: File): Promise<FileSystemFileHandle | undefined>;
    }
  ).copyFileExclusive?.(name, file);
}

export async function fillMissing(
  source: FileSystemDirectoryHandle,
  target: FileSystemDirectoryHandle,
  steps: CopySteps,
  existing: boolean,
  rest = ''
): Promise<boolean> {
  await steps.record(await copiedEntry(source, rest));
  for await (const entry of source.values()) {
    const path = rest + '/' + entry.name,
      previous = existing ? await child(target, entry) : undefined;
    if (entry.kind === 'directory') {
      const dir =
        previous?.kind === 'directory' ? previous : await steps.directory(target, entry.name, path);
      if (!dir || !(await fillMissing(entry, dir, steps, !!previous, path))) return false;
    } else {
      const file = await entry.getFile();
      if (previous?.kind === 'file' && !(await bytesMatch(file, await previous.getFile())))
        return false;
      const made =
        previous?.kind === 'file' ? previous : await steps.file(target, entry.name, path, file);
      if (!made) return false;
      await steps.record(await copiedEntry(entry, path, file));
      steps.stamp(path, file.lastModified, made);
    }
  }
  return true;
}
