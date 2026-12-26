import type { MetaStore } from './meta.ts';
import { fsError } from './types.ts';

export const NPROC_KEY = 'nproc:';

export interface NprocCeiling {
  limit: number;
  since: number;
}

export interface NprocRecord {
  gen: number;
  users: Record<string, NprocCeiling>;
}

export interface NprocUsage {
  limit: number;
  used: number;
}

export interface NprocStore {
  read(): Promise<NprocRecord>;
  change(change: (record: NprocRecord) => NprocRecord): Promise<void>;
}

const NONE: NprocRecord = { gen: 0, users: {} };

export function nprocLimit(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0)
    throw fsError('EINVAL', `not a number of programs: ${String(value)}`);
  return value as number;
}

export function nprocStore(meta: MetaStore, failed: (err: unknown) => never): NprocStore {
  return {
    async read() {
      const read = meta.fresh ?? meta.get;
      const [entry] = await read.call(meta, [NPROC_KEY]).catch(failed);
      return entry?.nproc ?? NONE;
    },
    async change(change) {
      const update = meta.quietly ?? meta.update;
      await update
        .call(meta, NPROC_KEY, (entry) => {
          const record = entry?.nproc ?? NONE;
          const nproc = change(record);
          if (nproc === record) return entry;
          return { path: NPROC_KEY, copyStamp: { kind: 'file' }, nproc };
        })
        .catch(failed);
    },
  };
}
