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

export class RenameManifest {
  private readonly meta: MetaStore;
  private readonly intent: string;
  private readonly entries: CleanupEntry[] = [];
  private readonly pending: MetaUpdate[] = [];
  private bytes = 2;
  private indexed = false;

  constructor(meta: MetaStore, intent: string) {
    this.meta = meta;
    this.intent = intent;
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
  ): Promise<void> {
    const id = await cleanupId(dir);
    if (id === undefined) {
      if (required) throw fsError('EBUSY', rest);
      return;
    }
    const path = targetDirectoryRoot(this.intent) + rest;
    let saved = false;
    await (this.meta.updateDurably ?? this.meta.update).call(this.meta, path, (old) => {
      if (old?.replayDirectory !== undefined && old.replayDirectory !== id) return old;
      saved = true;
      return { path, replayDirectory: id };
    });
    if (!saved) throw fsError('EBUSY', rest);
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
