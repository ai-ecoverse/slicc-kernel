import { type MetaChange, type MetaEntry, type MetaStore, vacatedAt } from './meta.ts';

export type Rights = Pick<MetaEntry, 'uid' | 'gid' | 'mode' | 'heir'>;

interface Row {
  rights: Rights;
  stored: string | undefined;
  gone?: { left: MetaEntry | undefined };
  owed?: true;
}

const storedOf = (entry: MetaEntry | undefined) =>
  JSON.stringify([entry?.uid, entry?.gid, entry?.mode, entry?.heir, entry?.vacated]);

const recordOf = (entry: MetaEntry | undefined) =>
  entry && JSON.stringify({ ...entry, path: '', dir: entry.dir && '' });

const within = (path: string, tree: string) =>
  tree === '/' || path === tree || path.startsWith(`${tree}/`);

export class KeptRights {
  private readonly rows = new Map<string, Row>();
  private readonly owing = new Set<string>();
  private store: MetaStore | undefined;
  private sweeping: Promise<void> | undefined;

  has(path: string, right?: keyof Rights): boolean {
    const row = this.rows.get(path);
    return row !== undefined && (right === undefined || right in row.rights);
  }

  drop(path: string, seen: MetaEntry | undefined, left: MetaEntry | undefined): void {
    this.rows.set(path, { rights: {}, stored: recordOf(seen), gone: { left } });
  }

  async removed(tree: string, left: MetaEntry | undefined): Promise<void> {
    const stored = (await this.store?.under(tree).catch(() => undefined)) ?? [];
    const marks = new Map(left && [[tree, left]]);
    for (const { path, taken } of this.list(stored, tree))
      if (taken) marks.set(path, { ...(marks.get(path) ?? vacatedAt(path)), taken });
    for (const path of this.paths(tree)) this.rows.delete(path);
    for (const [path, mark] of marks) this.drop(path, undefined, mark);
    for (const entry of stored) this.drop(entry.path, entry, marks.get(entry.path));
  }

  private sweep(): Promise<void> {
    this.sweeping ??= this.sweepRows().finally(() => {
      this.sweeping = undefined;
    });
    return this.sweeping;
  }

  private async sweepRows(): Promise<void> {
    try {
      for (const [path, row] of this.rows) {
        const { gone, stored } = row;
        if (!gone || this.rows.get(path) !== row) continue;
        await this.store?.update(path, (now) => (recordOf(now) === stored ? gone.left : now));
        if (this.rows.get(path) === row) this.rows.delete(path);
      }
    } catch {}
  }

  private written(...paths: string[]): void {
    if (this.rows.size === 0) return;
    for (const path of paths) this.rows.delete(path);
    void this.sweep();
  }

  keep(path: string, rights: Rights, seen: MetaEntry | undefined, owed = false): void {
    const row = this.rows.get(path);
    if (row && !row.gone) Object.assign(row.rights, rights);
    else this.rows.set(path, { rights: { ...rights }, stored: storedOf(seen) });
    if (owed) this.owes(path);
  }

  private owes(path: string): void {
    (this.rows.get(path) as Row).owed = true;
    this.owing.add(path);
  }

  forget(path: string): void {
    this.rows.delete(path);
  }

  heldUnder(tree: string): string[] {
    return this.paths(tree).filter((path) => !this.rows.get(path)?.gone);
  }

  owed(): string[] {
    for (const path of this.owing) if (!this.rows.get(path)?.owed) this.owing.delete(path);
    return [...this.owing];
  }

  private merged(path: string, entry: MetaEntry | undefined): MetaEntry | undefined {
    const row = this.rows.get(path);
    if (!row) return entry;
    if (row.gone && recordOf(entry) === row.stored) return row.gone.left;
    if (!row.gone && storedOf(entry) === row.stored) {
      const { vacated: _, ...rest } = entry ?? { path };
      return { ...rest, ...row.rights };
    }
    this.rows.delete(path);
    return entry;
  }

  private paths(tree: string): string[] {
    return [...this.rows.keys()].filter((path) => within(path, tree));
  }

  private read(op: (paths: readonly string[]) => Promise<Array<MetaEntry | undefined>>) {
    return async (paths: readonly string[]) => {
      const entries = await op(paths);
      if (this.rows.size === 0) return entries;
      return entries.map((entry, i) => this.merged(paths[i] as string, entry));
    };
  }

  private list(entries: MetaEntry[], tree?: string): MetaEntry[] {
    if (this.rows.size === 0) return entries;
    const listed = new Set(entries.map(({ path }) => path));
    const more = tree === undefined ? [] : this.paths(tree).filter((path) => !listed.has(path));
    return [
      ...entries.flatMap((entry) => this.merged(entry.path, entry) ?? []),
      ...more.flatMap((path) => this.merged(path, undefined) ?? []),
    ];
  }

  private change(path: string, change: MetaChange): MetaChange {
    return this.rows.has(path) ? (entry) => change(this.merged(path, entry)) : change;
  }

  private write(op: (path: string, change: MetaChange) => Promise<void>) {
    return async (path: string, change: MetaChange) => {
      await op(path, this.change(path, change));
      this.written(path);
    };
  }

  private moved(from: string, to: string): void {
    if (this.rows.size === 0) return;
    for (const path of this.paths(to)) this.rows.delete(path);
    for (const path of this.paths(from)) {
      const row = this.rows.get(path) as Row;
      this.rows.delete(path);
      if (path === from) continue;
      const at = to + path.slice(from.length);
      const left = row.gone?.left && { ...row.gone.left, path: at };
      this.rows.set(at, row.gone ? { ...row, gone: { left } } : row);
      if (row.owed) this.owes(at);
    }
  }

  over(store: MetaStore): MetaStore {
    const { fresh, recoveryRead, updateDurably, quietly, updateMany } = store;
    const { moveIfVacant, removeFile, absent } = store;
    this.store = store;
    return {
      ...store,
      get: this.read(store.get),
      ...(fresh && { fresh: this.read(fresh) }),
      ...(recoveryRead && { recoveryRead: this.read(recoveryRead) }),
      update: this.write(store.update),
      ...(updateDurably && { updateDurably: this.write(updateDurably) }),
      ...(quietly && { quietly: this.write(quietly) }),
      ...(updateMany && {
        updateMany: async (changes) => {
          await updateMany(changes.map((c) => ({ ...c, change: this.change(c.path, c.change) })));
          this.written(...changes.map(({ path }) => path));
        },
      }),
      move: async (from, to, root, left) => {
        if (this.rows.size > 0) await this.sweep();
        await store.move(from, to, (entry) => root(this.merged(from, entry)), left);
        this.moved(from, to);
      },
      ...(moveIfVacant && {
        moveIfVacant: async (from, to, root, left, guard) => {
          if (this.rows.size > 0) await this.sweep();
          const accepts = (rows: readonly (MetaEntry | undefined)[]) =>
            guard.accepts(rows.map((row, i) => this.merged(guard.paths[i] as string, row)));
          const carry = (entry: MetaEntry | undefined) => root(this.merged(from, entry));
          const done = await moveIfVacant(from, to, carry, left, { ...guard, accepts });
          if (done) this.moved(from, to);
          return done;
        },
      }),
      remove: async (paths, left) => {
        if (this.rows.size > 0) await this.sweep();
        await store.remove(paths, left);
        this.written(...paths.flatMap((tree) => this.paths(tree)));
      },
      ...(removeFile && {
        removeFile: async (path) => {
          if (this.rows.size > 0) await this.sweep();
          await removeFile(path);
          this.written(path);
        },
      }),
      ...(absent && { absent: (path) => !this.rows.has(path) && absent(path) }),
      links: async (dir) => this.list(await store.links(dir)),
      under: async (path) => this.list(await store.under(path), path),
      all: async () => this.list(await store.all(), '/'),
    };
  }
}
