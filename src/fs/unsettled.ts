import { normalizePath } from './types.ts';

export interface Unasked {
  id: string;
  by: string;
  ended?: () => boolean;
}

interface Opens {
  opens?: number;
  open?: (path: string) => Promise<void>;
}

interface Entry extends Unasked, Opens {
  path: string;
  made?: true;
  settled: PromiseWithResolvers<void>;
}

const WAIT_MS = 100;
const within = (path: string, tree: string) => path === tree || path.startsWith(`${tree}/`);

export class Unsettled {
  private readonly entries = new Map<string, Entry>();
  private readonly at = new Map<string, Entry>();

  add(path: string, { id, by }: Unasked, opens: Opens): void {
    const settled = Promise.withResolvers<void>();
    const entry: Entry = { id, by, path: normalizePath(path), settled, ...opens };
    this.entries.set(id, entry);
    this.at.set(entry.path, entry);
  }

  has(path: string): boolean {
    return this.at.size > 0 && this.at.has(path);
  }

  opensAt(path: string): number | undefined {
    return this.at.size > 0 ? this.at.get(path)?.opens : undefined;
  }

  moved(from: string, to: string): void {
    for (const entry of [...this.at.values()]) {
      if (!within(entry.path, from)) continue;
      this.at.delete(entry.path);
      entry.path = to + entry.path.slice(from.length);
      this.at.set(entry.path, entry);
    }
  }

  async made({ id, ended }: Unasked): Promise<void> {
    const entry = this.entries.get(id);
    if (entry) entry.made = true;
    if (ended?.()) await this.settle(id, false);
  }

  asks(id: string): void {
    delete this.entries.get(id)?.open;
  }

  async settle(id: string, asked: boolean): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    try {
      if (!asked) await entry.open?.(entry.path);
    } finally {
      if (this.at.get(entry.path) === entry) this.at.delete(entry.path);
      entry.settled.resolve();
    }
  }

  async ended(by: string): Promise<void> {
    for (const entry of [...this.entries.values()])
      if (entry.by === by && entry.made) await this.settle(entry.id, false).catch(() => undefined);
  }

  settled(path: string): Promise<void> | undefined {
    if (this.at.size === 0) return undefined;
    const entry = [...this.at.values()].find((each) => within(path, each.path));
    if (!entry) return undefined;
    let timer: ReturnType<typeof setTimeout>;
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, WAIT_MS);
    });
    return Promise.race([entry.settled.promise, late]).finally(() => clearTimeout(timer));
  }
}
