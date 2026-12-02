import { storedSize } from './limits.ts';
import type { MetaEntry, MetaStore, MetaUpdate } from './meta.ts';
import type { CleanupEntry } from './rename-cleanup.ts';

const INLINE_BYTES = 256 * 1024;
const BATCH = 64;

export function manifestRoot(intent: string): string {
  return 'rename-manifest:' + intent;
}

export async function storedStamp(
  meta: MetaStore,
  intent: string,
  path: string
): Promise<CleanupEntry | undefined> {
  const [row] = await meta.get([manifestRoot(intent) + path]);
  return row?.copyStamp && { path, ...row.copyStamp };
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
    if (this.pending.length === BATCH) await this.flush();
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
