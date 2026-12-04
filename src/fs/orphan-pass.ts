import type { MetaEntry } from './meta.ts';

type Tree = { from: string; to: string };

export function crossesReplay(path: string, tree: Tree): boolean {
  return (
    path === tree.from ||
    path.startsWith(tree.from + '/') ||
    path === tree.to ||
    path.startsWith(tree.to + '/')
  );
}

export class OrphanPass {
  private trees?: Map<string, Tree>;
  private changed = Promise.withResolvers<{ error: unknown } | undefined>();
  private readAhead?: () => Promise<MetaEntry[]>;
  private scanning = false;
  private failed?: { error: unknown };

  constructor(readAhead?: () => Promise<MetaEntry[]>) {
    this.readAhead = readAhead;
  }

  private wake(failure?: { error: unknown }) {
    const before = this.changed;
    this.changed = Promise.withResolvers<{ error: unknown } | undefined>();
    before.resolve(failure);
  }

  private wait() {
    return this.changed.promise.then((failed) => {
      if (failed) throw failed.error;
    });
  }

  fail(error: unknown) {
    this.failed = { error };
    this.wake(this.failed);
  }

  start(): void {
    this.scanning = true;
    this.readAhead = undefined;
    this.failed = undefined;
    this.trees = undefined;
    this.wake();
  }

  index(entries: MetaEntry[]): void {
    this.trees = new Map(
      entries.flatMap(({ path, rename }) =>
        rename?.lock !== undefined ? [[path, { from: rename.from, to: rename.to }] as const] : []
      )
    );
    this.failed = undefined;
    this.wake();
  }

  finished(intent: string): void {
    if (this.trees?.delete(intent)) this.wake();
  }

  blocked(paths: string[]): Promise<void> | undefined {
    if (this.failed) throw this.failed.error;
    if (!this.trees) {
      const read = this.readAhead;
      if (read) {
        this.readAhead = undefined;
        void read().then(
          (entries) => {
            if (!this.scanning && !this.trees) this.index(entries);
          },
          (error) => {
            if (!this.scanning && !this.trees) this.fail(error);
          }
        );
      }
      return this.wait();
    }
    for (const tree of this.trees.values())
      if (paths.some((p) => crossesReplay(p, tree))) return this.wait();
    return undefined;
  }
}
