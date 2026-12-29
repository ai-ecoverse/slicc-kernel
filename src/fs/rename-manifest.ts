import type { MetaEntry, MetaStore, MetaUpdate } from './meta.ts';
import { type CleanupEntry, MANIFEST_BATCH } from './rename-cleanup.ts';

const INLINE_BYTES = 256 * 1024;

export interface CopyStep {
  from: string;
  to: string;
  kind: 'file' | 'directory';
  onto: boolean;
}

export interface CopyRecord {
  entry(entry: CleanupEntry): void;
  copied(): Promise<void>;
  undone(): Promise<void>;
  moved(): Promise<boolean>;
  release(): void;
}

export type RecordCopy = (step: CopyStep) => Promise<CopyRecord | undefined>;

export function manifestRoot(intent: string): string {
  return 'rename-manifest:' + intent;
}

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

const encoder = new TextEncoder();

export class RenameManifest {
  private readonly meta: MetaStore;
  private readonly intent: string;
  private readonly kept: CopyRecord | undefined;
  private readonly entries: CleanupEntry[] = [];
  private readonly pending: MetaUpdate[] = [];
  private bytes = 2;
  private indexed = false;

  constructor(meta: MetaStore, intent: string, kept?: CopyRecord) {
    this.meta = meta;
    this.intent = intent;
    this.kept = kept;
  }

  async record(entry: CleanupEntry): Promise<void> {
    this.kept?.entry(entry);
    if (!this.indexed) {
      this.bytes += encoder.encode(JSON.stringify(entry)).length + 1;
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
