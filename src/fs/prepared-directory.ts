import { bindDirectory, canPrepareDirectory, directoryAt } from './legacy-copy.ts';
import type { MetaStore } from './meta.ts';
import { cleanupId } from './rename-cleanup.ts';
import { type RenameManifest, targetDirectoryRoot } from './rename-manifest.ts';
import { fsError } from './types.ts';

export class DirectoryPreparationError extends Error {
  readonly code: string;
  constructor(at: string, cause: unknown) {
    super('Directory preparation failed: ' + at, { cause });
    const err = cause as { code?: unknown; name?: string; domName?: string };
    this.code =
      err?.name === 'AbortError' || err?.domName === 'AbortError'
        ? 'ECANCELED'
        : typeof err?.code === 'string'
          ? err.code
          : err?.name === 'QuotaExceededError'
            ? 'ENOSPC'
            : 'EIO';
  }
}

export function pendingPreparation(err: DirectoryPreparationError, paths: string, aborted = false) {
  const detail = aborted
    ? 'rename cancelled; destination cleanup pending'
    : 'rename outcome pending';
  return Object.assign(
    fsError('EINPROGRESS', paths + ' (' + detail + ' after ENOSPC; reconcile before retrying)'),
    { cause: err }
  );
}

export async function discardPreparedDirectories(
  root: FileSystemDirectoryHandle,
  meta: MetaStore,
  intent: string,
  to: string,
  original?: string
) {
  const prefix = targetDirectoryRoot(intent),
    rows = await meta.under(prefix);
  for (const row of rows.sort((a, b) => b.path.length - a.path.length)) {
    const rest = row.path.slice(prefix.length),
      at = to + rest;
    if (!rest && original) continue;
    const above = at.slice(0, at.lastIndexOf('/')) || '/',
      parent = await directoryAt(root, above);
    if (
      !parent ||
      !row.replayDirectory ||
      !row.replayParent ||
      (await cleanupId(parent)) !== row.replayParent
    )
      continue;
    const name = at.slice(at.lastIndexOf('/') + 1),
      dir = await directoryAt(parent, name);
    if (!dir || (await cleanupId(dir)) !== row.replayDirectory) continue;
    const where = await location(root, parent, at),
      discard = (
        parent as FileSystemDirectoryHandle & {
          discardEmptyClaim?(
            n: string,
            d: FileSystemDirectoryHandle,
            located: () => boolean
          ): Promise<void>;
        }
      ).discardEmptyClaim;
    if (!discard) throw fsError('EBUSY', at);
    await discard.call(parent, name, dir, () => where.matches(row.replayDirectory!));
  }
}

async function location(
  root: FileSystemDirectoryHandle,
  parent: FileSystemDirectoryHandle,
  at: string
) {
  const lookup = (
    root as FileSystemDirectoryHandle & { directoryIdAt?(path: string): string | undefined }
  ).directoryIdAt;
  const above = at.slice(0, at.lastIndexOf('/')) || '/',
    parentId = await cleanupId(parent);
  if (!lookup || parentId === undefined || !canPrepareDirectory(parent)) throw fsError('EBUSY', at);
  const present = () => lookup.call(root, above) === parentId;
  if (!present()) throw fsError('ESTALE', at);
  return { parentId, present, matches: (id: string) => present() && lookup.call(root, at) === id };
}

export async function preparedDirectory(
  root: FileSystemDirectoryHandle,
  parent: FileSystemDirectoryHandle,
  name: string,
  at: string,
  log: RenameManifest,
  rest: string,
  replay: boolean
) {
  try {
    const where = await location(root, parent, at),
      receipt = await log.directoryReceipt(rest);
    if (receipt && receipt.replayParent !== where.parentId) throw fsError('ESTALE', at);
    let dir = await directoryAt(parent, name),
      id = receipt?.replayDirectory;
    if (dir) {
      if (!replay) throw fsError('EEXIST', at);
      if (!id || !where.matches(id)) throw fsError('EBUSY', at);
      if (!receipt?.directoryPreparing) return dir;
    } else {
      if (receipt && !receipt.directoryPreparing) throw fsError('EBUSY', at);
      dir = await bindDirectory(
        parent,
        name,
        async (planned) => {
          if (
            !(await log.transitionDirectory(
              rest,
              receipt,
              planned,
              true,
              where.present,
              where.parentId
            ))
          )
            return false;
          id = planned;
          return true;
        },
        where.present
      );
      if (!dir) throw fsError(replay ? 'EBUSY' : 'EEXIST', at);
    }
    if (!id || (await cleanupId(dir)) !== id) throw fsError('EBUSY', at);
    const published = id,
      expected = { replayDirectory: id, directoryPreparing: true as const },
      current = () => where.matches(published);
    if (
      !(await log.transitionDirectory(rest, expected, id, false, current, where.parentId)) ||
      !current()
    )
      throw fsError('ESTALE', at);
    return dir;
  } catch (err) {
    throw new DirectoryPreparationError(at, err);
  }
}
