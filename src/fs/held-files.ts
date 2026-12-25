export interface HeldAccess {
  write(bytes: Uint8Array, options: { at: number }): number;
  truncate(size: number): void;
  flush(): void;
  close(): void;
  getSize?(): number;
}

export interface HeldFile {
  readonly path: string;
  release(): void;
}

export type Resume = (moved?: (path: string) => string | undefined) => void;

interface Entry {
  path: string;
  refs: number;
  access: HeldAccess | undefined;
  queue: Promise<unknown>;
  dropped: boolean;
}

const within = (path: string, tree: string) =>
  path === tree || tree === '/' || path.startsWith(`${tree}/`);

function closed(access: HeldAccess | undefined): void {
  try {
    access?.close();
  } catch {}
}

export class HeldFiles {
  private readonly entries = new Map<string, Entry>();

  private readonly opener: (path: string) => Promise<HeldAccess | undefined>;

  private enabled = true;

  constructor(opener: (path: string) => Promise<HeldAccess | undefined>) {
    this.opener = opener;
  }

  get size(): number {
    return this.entries.size;
  }

  holding(path: string): boolean {
    return this.entries.has(path);
  }

  paths(): string[] {
    return [...this.entries.keys()];
  }

  within(tree: string): string[] {
    return this.paths().filter((path) => within(path, tree));
  }

  get holds(): boolean {
    return this.enabled;
  }

  enable(): void {
    this.enabled = true;
  }

  async drop(): Promise<void> {
    this.enabled = false;
    const all = [...this.entries.values()];
    this.entries.clear();
    await Promise.all(
      all.map((entry) => {
        entry.dropped = true;
        return this.step(entry, async () => {
          closed(entry.access);
          entry.access = undefined;
        });
      })
    );
  }

  hold(path: string): HeldFile {
    if (!this.enabled) return { path, release: () => undefined };
    let entry = this.entries.get(path);
    if (!entry) {
      const made: Entry = {
        path,
        refs: 0,
        access: undefined,
        queue: Promise.resolve(),
        dropped: false,
      };
      this.entries.set(path, made);
      void this.step(made, async () => {
        if (made.refs > 0 && !made.dropped)
          made.access = await this.opener(made.path).catch(() => undefined);
      });
      entry = made;
    } else if (!entry.access) {
      const retried = entry;
      void this.step(retried, async () => {
        if (!retried.access && retried.refs > 0 && !retried.dropped)
          retried.access = await this.opener(retried.path).catch(() => undefined);
      });
    }
    const mine = entry;
    mine.refs++;
    let released = false;
    return {
      get path() {
        return mine.path;
      },
      release: () => {
        if (released) return;
        released = true;
        this.unref(mine);
      },
    };
  }

  use(path: string, op: (access: HeldAccess) => Promise<void>): Promise<boolean> {
    const entry = this.entries.get(path);
    if (!entry) return Promise.resolve(false);
    return this.step(entry, async () => {
      if (!entry.access) return false;
      await op(entry.access);
      return true;
    });
  }

  async pause(tree: string): Promise<Resume> {
    const hit = [...this.entries.values()].filter((entry) => within(entry.path, tree));
    const held = hit.map((entry) => {
      const closing = Promise.withResolvers<void>();
      const resumed = Promise.withResolvers<string | undefined>();
      void this.step(entry, async () => {
        closed(entry.access);
        entry.access = undefined;
        closing.resolve();
        const to = await resumed.promise;
        if (entry.dropped) return;
        if (to === undefined) {
          this.forget(entry);
          return;
        }
        if (to !== entry.path) this.rekey(entry, to);
        if (entry.refs > 0) entry.access = await this.opener(entry.path).catch(() => undefined);
      });
      return { entry, closing, resumed };
    });
    await Promise.all(held.map(({ closing }) => closing.promise));
    let done = false;
    return (moved) => {
      if (done) return;
      done = true;
      for (const { entry, resumed } of held)
        resumed.resolve(moved ? moved(entry.path) : entry.path);
    };
  }

  async freed<T>(
    tree: string,
    op: () => Promise<T>,
    moved?: (path: string) => string | undefined
  ): Promise<T> {
    if (!this.entries.size) return op();
    const resume = await this.pause(tree);
    let ok = false;
    try {
      const result = await op();
      ok = true;
      return result;
    } finally {
      resume(ok ? moved : undefined);
    }
  }

  private rekey(entry: Entry, to: string): void {
    this.forget(entry);
    entry.path = to;
    const there = this.entries.get(to);
    if (there && there !== entry) {
      closed(there.access);
      there.access = undefined;
    }
    this.entries.set(to, entry);
  }

  private unref(entry: Entry): void {
    entry.refs--;
    if (entry.refs > 0) return;
    this.forget(entry);
    void this.step(entry, async () => {
      if (entry.refs > 0) return;
      closed(entry.access);
      entry.access = undefined;
    });
  }

  private forget(entry: Entry): void {
    if (this.entries.get(entry.path) === entry) this.entries.delete(entry.path);
  }

  private step<T>(entry: Entry, op: () => Promise<T>): Promise<T> {
    const run = entry.queue.then(op);
    entry.queue = run.catch(() => undefined);
    return run;
  }
}
