import type { MetaEntry, MetaUpdate } from './meta.ts';

export function directoryOrder(entry: MetaEntry | undefined, field: 'mtimeAt' | 'ctimeAt'): number {
  const recorded = entry?.[field];
  const wall = entry?.timesAt ?? -1;
  const basis = entry?.clockBasis;
  const legacy =
    wall * 1000 + (basis && basis[1] === entry?.ctimeAt ? basis[1] - basis[0] * 1000 : 0);
  if (entry?.ctimeAt !== undefined && legacy <= entry.ctimeAt) return recorded ?? -1;
  return Math.max(recorded ?? -1, legacy);
}

export class DirectoryClock {
  floor = -1;

  see(entry: MetaEntry | undefined): void {
    this.floor = Math.max(
      this.floor,
      directoryOrder(entry, 'mtimeAt'),
      directoryOrder(entry, 'ctimeAt'),
      entry?.directoryClock ?? -1
    );
  }

  next(ms: number): number {
    return (this.floor = Math.max(this.floor + 1, ms * 1000));
  }
}

export function committedUpdates(
  changes: readonly MetaUpdate[],
  joined?: Promise<void>
): Promise<readonly MetaUpdate[]> | undefined {
  const required = new Set<Promise<void>>();
  for (const { orderedBy } of changes)
    if (orderedBy && orderedBy !== joined) required.add(orderedBy);
  if (!required.size) return undefined;
  const failed = new Set<Promise<void>>();
  return Promise.all([...required].map((done) => done.catch(() => failed.add(done)))).then(() =>
    failed.size ? changes.filter((c) => !c.orderedBy || !failed.has(c.orderedBy)) : changes
  );
}

export interface MetaTransaction {
  store: IDBObjectStore;
  done: Promise<void>;
}

export interface DirectoryStage {
  committed: Promise<void>;
  aborted?: true;
  flush(save: () => Promise<void>): Promise<void>;
}

export type DirectoryCapture = (order: number, stage: DirectoryStage) => void | Promise<void>;

interface Capture {
  ms: number;
  apply: DirectoryCapture;
  ready: PromiseWithResolvers<void>;
}

export class DirectoryBatch {
  private readonly asks: Capture[] = [];
  private readonly paths = new Set<string>();
  private readonly saves: Array<() => void> = [];
  private phase: 'collecting' | 'reading' | 'granted' | 'sealed' = 'collecting';
  private readonly clock: DirectoryClock;
  private readonly stage: DirectoryStage;

  constructor(write: MetaTransaction, clock: DirectoryClock, publish: (run: () => void) => void) {
    this.clock = clock;
    this.stage = { committed: write.done, flush: (save) => this.schedule(save) };
    const { store, done } = write;
    const root = store.get('/');
    root.onsuccess = () => {
      clock.see(root.result);
      this.reading(store, () => {
        this.phase = 'granted';
        for (const ask of this.asks.splice(0)) this.admit(ask);
        store.getKey('/').onsuccess = () => {
          this.phase = 'sealed';
          this.paths.clear();
          store.put({ ...root.result, path: '/', directoryClock: clock.floor });
          publish(() => {
            for (const save of this.saves.splice(0)) save();
          });
        };
      });
    };
    void done.catch((error) => {
      this.stage.aborted = true;
      this.phase = 'sealed';
      this.paths.clear();
      for (const ask of this.asks.splice(0)) ask.ready.reject(error);
    });
  }

  private reading(store: IDBObjectStore, grant: () => void): void {
    this.phase = 'reading';
    const rows = [...this.paths].filter((path) => path !== '/').map((path) => store.get(path));
    const last = rows.at(-1);
    if (last) {
      last.onsuccess = () => {
        for (const row of rows) this.clock.see(row.result);
        grant();
      };
    } else grant();
  }

  accepts(paths: readonly string[]): boolean {
    return (
      this.phase === 'collecting' ||
      (this.phase !== 'sealed' && paths.every((path) => this.paths.has(path)))
    );
  }

  capture(ms: number, paths: readonly string[], apply: DirectoryCapture): Promise<void> {
    for (const path of paths) this.paths.add(path);
    const ask = { ms, apply, ready: Promise.withResolvers<void>() };
    if (this.phase === 'granted') this.admit(ask);
    else this.asks.push(ask);
    return ask.ready.promise;
  }

  private schedule(save: () => Promise<void>): Promise<void> {
    if (this.phase === 'sealed') return save();
    const receipt = Promise.withResolvers<void>();
    this.saves.push(() => {
      try {
        receipt.resolve(save());
      } catch (error) {
        receipt.reject(error);
      }
    });
    return Promise.all([this.stage.committed, receipt.promise]).then(() => undefined);
  }

  private admit(ask: Capture): void {
    try {
      ask.ready.resolve(ask.apply(this.clock.next(ask.ms), this.stage));
    } catch (error) {
      ask.ready.reject(error);
    }
  }
}
