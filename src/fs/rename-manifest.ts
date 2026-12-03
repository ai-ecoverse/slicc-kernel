import { storedSize } from './limits.ts';
import type { MetaEntry, MetaStore, MetaUpdate } from './meta.ts';
import { type CleanupEntry, cleanupId, MANIFEST_BATCH } from './rename-cleanup.ts';
import { fsError } from './types.ts';

const INLINE_BYTES = 256 * 1024;

export function manifestRoot(intent: string): string {
  return 'rename-manifest:' + intent;
}

export const targetDirectoryRoot = (intent: string) => 'rename-target:' + intent;

export async function storedStamps(
  meta: MetaStore,
  intent: string,
  paths: readonly string[]
): Promise<Map<string, CleanupEntry>> {
  const prefix = manifestRoot(intent);
  const rows = await meta.get(paths.map((path) => prefix + path));
  const found = new Map<string, CleanupEntry>();
  for (const [i, path] of paths.entries()) {
    const stamp = rows[i]?.copyStamp;
    if (stamp) found.set(path, { ...stamp, path });
  }
  return found;
}

function sidecarStamp(row: MetaEntry) {
  return JSON.stringify(
    Object.keys(row)
      .filter((k) => k !== 'replayOwner' && row[k as keyof MetaEntry] !== undefined)
      .sort()
      .map((k) => [k, row[k as keyof MetaEntry]])
  );
}

export class RenameManifest {
  private readonly meta: MetaStore;
  private readonly intent: string;
  private readonly entries: CleanupEntry[] = [];
  private readonly pending: MetaUpdate[] = [];
  private bytes = 2;
  private indexed = false;

  private readonly sharedTarget?: string;
  constructor(meta: MetaStore, intent: string, sharedTarget?: string) {
    this.meta = meta;
    this.intent = intent;
    this.sharedTarget = sharedTarget;
  }

  portablePath(rest: string): string | undefined {
    return this.sharedTarget === undefined ? undefined : this.sharedTarget + rest;
  }

  ownsDirectory(row: MetaEntry): boolean {
    const to = this.sharedTarget;
    return (
      to !== undefined &&
      (row.path === to || row.path.startsWith(to + '/')) &&
      row.replayOwner === targetDirectoryRoot(this.intent) + row.path.slice(to.length)
    );
  }

  async markedDirectory(rest: string, found: boolean): Promise<boolean> {
    if (!this.sharedTarget) return false;
    const path = this.sharedTarget + rest,
      key = targetDirectoryRoot(this.intent) + rest;
    const [receipt, row] = await (this.meta.fresh ?? this.meta.get).call(this.meta, [key, path]);
    if (!receipt?.replayPath) return false;
    if (!found || receipt.replayPath !== path || !row || !this.ownsDirectory(row))
      throw fsError('EBUSY', path);
    return true;
  }

  async bindRollRoot(to: string, original: boolean, group: string) {
    const key = targetDirectoryRoot(this.intent);
    let owns = false,
      accepted = false,
      marked = false;
    let originalSidecar: string | undefined;
    const edits: MetaUpdate[] = [
      {
        path: this.intent,
        change: (owner) => {
          owns =
            owner?.rename?.rollForward === group &&
            owner.rename.to === to &&
            owner.rename.sourceCleanup === undefined &&
            !owner.rename.targetBound;
          return owner;
        },
      },
      {
        path: to,
        change: (old) => {
          if (
            !owns ||
            (old &&
              (old.link !== undefined ||
                old.socket ||
                old.fifo ||
                old.copyCommit ||
                old.replayOwner ||
                (!original && !old.vacated)))
          )
            return old;
          accepted = true;
          if (original && old) originalSidecar = sidecarStamp(old);
          return { ...old, path: to, replayOwner: key };
        },
      },
      {
        path: key,
        change: (old) =>
          accepted
            ? { path: key, replayPath: to, ...(originalSidecar && { originalSidecar }) }
            : old,
      },
      {
        path: this.intent,
        change: (owner) => {
          if (
            !accepted ||
            owner?.rename?.rollForward !== group ||
            owner.rename.to !== to ||
            owner.rename.sourceCleanup !== undefined
          )
            return owner;
          marked = true;
          return { ...owner, rename: { ...owner.rename, targetBound: true } };
        },
      },
    ];
    if (this.meta.updateMany) await this.meta.updateMany(edits);
    else
      for (const { path, change } of edits)
        await (this.meta.updateDurably ?? this.meta.update).call(this.meta, path, change);
    if (!marked) throw fsError('EBUSY', to);
  }

  async allowsDirectory(row: MetaEntry) {
    if (!this.ownsDirectory(row) || row.link !== undefined || row.copyCommit) return false;
    if (row.vacated || Object.keys(row).every((k) => k === 'path' || k === 'replayOwner'))
      return true;
    if (row.path !== this.sharedTarget) return false;
    const [receipt] = await (this.meta.fresh ?? this.meta.get).call(this.meta, [
      targetDirectoryRoot(this.intent),
    ]);
    return receipt?.originalSidecar === sidecarStamp(row);
  }

  async clearMarks(): Promise<void> {
    const rows = (await this.meta.under(targetDirectoryRoot(this.intent))).filter(
      (r) => r.replayPath
    );
    for (let i = 0; i < rows.length; i += MANIFEST_BATCH) {
      const edits: MetaUpdate[] = rows.slice(i, i + MANIFEST_BATCH).map((row) => ({
        path: row.replayPath!,
        change: (entry) => {
          if (entry?.replayOwner !== row.path) return entry;
          const { replayOwner: _, ...other } = entry;
          return Object.keys(other).length === 1 ? undefined : other;
        },
      }));
      if (this.meta.updateMany) await this.meta.updateMany(edits);
      else for (const { path, change } of edits) await this.meta.update(path, change);
    }
  }

  async directoryReceipt(rest: string) {
    const [entry] = await (this.meta.recoveryRead ?? this.meta.fresh ?? this.meta.get).call(
      this.meta,
      [targetDirectoryRoot(this.intent) + rest]
    );
    return entry;
  }

  async transitionDirectory(
    rest: string,
    old: Pick<MetaEntry, 'replayDirectory' | 'directoryPreparing'> | undefined,
    id: string,
    preparing: boolean,
    located: () => boolean,
    parentId: string
  ) {
    const path = targetDirectoryRoot(this.intent) + rest;
    let saved = false;
    await (this.meta.updateDurably ?? this.meta.update).call(this.meta, path, (entry) => {
      if (
        entry?.replayDirectory !== old?.replayDirectory ||
        entry?.directoryPreparing !== old?.directoryPreparing ||
        (entry?.replayParent !== undefined && entry.replayParent !== parentId) ||
        !located()
      )
        return entry;
      saved = true;
      return {
        path,
        replayDirectory: id,
        replayParent: parentId,
        ...(preparing && { directoryPreparing: true }),
      };
    });
    return saved;
  }

  async directoryId(rest: string): Promise<string | undefined> {
    const [entry] = await (this.meta.fresh ?? this.meta.get).call(this.meta, [
      targetDirectoryRoot(this.intent) + rest,
    ]);
    return entry?.replayDirectory;
  }

  async bindDirectory(
    rest: string,
    dir: FileSystemDirectoryHandle,
    required = false
  ): Promise<boolean> {
    const browser = typeof FileSystemHandle !== 'undefined' && dir instanceof FileSystemHandle;
    const id = browser && this.sharedTarget ? undefined : await cleanupId(dir);
    if (id === undefined) {
      if (this.sharedTarget) {
        const path = this.sharedTarget + rest,
          owner = targetDirectoryRoot(this.intent) + rest;
        let saved = false;
        const edits: MetaUpdate[] = [
          { path: owner, change: () => ({ path: owner, replayPath: path }) },
          {
            path,
            change: (old) => {
              if (
                old &&
                (old.link !== undefined ||
                  old.copyCommit ||
                  (old.replayOwner !== undefined ? old.replayOwner !== owner : !old.vacated))
              )
                return old;
              saved = true;
              return { ...old, path, replayOwner: owner };
            },
          },
        ];
        if (this.meta.updateMany) await this.meta.updateMany(edits);
        else
          for (const { path, change } of edits)
            await (this.meta.updateDurably ?? this.meta.update).call(this.meta, path, change);
        if (!saved) throw fsError('EBUSY', path);
      } else if (required) throw fsError('EBUSY', rest);
      return true;
    }
    const path = targetDirectoryRoot(this.intent) + rest;
    let saved = false;
    await (this.meta.updateDurably ?? this.meta.update).call(this.meta, path, (old) => {
      if (old?.replayDirectory !== undefined && old.replayDirectory !== id) return old;
      saved = true;
      return { path, replayDirectory: id };
    });
    if (!saved) throw fsError('EBUSY', rest);
    return false;
  }

  async record(entry: CleanupEntry): Promise<void> {
    if (!this.indexed) {
      this.bytes += storedSize(JSON.stringify(entry)) + 1;
      if (this.bytes <= INLINE_BYTES) {
        this.entries.push(entry);
        return;
      }
      this.indexed = true;
    }
    const { path: relative, ...copyStamp } = entry;
    const path = manifestRoot(this.intent) + relative;
    this.pending.push({ path, change: () => ({ path, copyStamp }) });
    if (this.pending.length === MANIFEST_BATCH) await this.flush();
  }

  async flush(): Promise<void> {
    if (!this.pending.length) return;
    if (this.meta.updateMany) await this.meta.updateMany(this.pending);
    else for (const { path, change } of this.pending) await this.meta.update(path, change);
    this.pending.length = 0;
  }

  async marker(to: string): Promise<MetaEntry['copyCommit']> {
    await this.flush();
    if (!this.entries.length && !this.indexed) return undefined;
    return {
      intent: this.intent,
      to,
      entries: this.entries,
      ...(this.indexed && { indexed: true }),
    };
  }
}
