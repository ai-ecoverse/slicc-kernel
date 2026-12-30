import { fsError } from './types.ts';

const OUTCOME_WAIT_MS = 500;
const REMEMBERED = 4096;
const OUTDATED = '-1:';
const UNSURE = '?';

interface Stamped {
  count: number;
  content: string;
}

export const isUnsure = (stamp: string | undefined): boolean => stamp?.endsWith(UNSURE) === true;

export const certain = (stamp: string): string =>
  isUnsure(stamp) ? stamp.slice(0, -UNSURE.length) : stamp;

const partsOf = (stamp: string): Stamped => {
  const cut = stamp.indexOf(':');
  return { count: Number(stamp.slice(0, cut)), content: certain(stamp).slice(cut + 1) };
};

const contentOf = ({ lastModified, size }: { lastModified: number; size: number }) =>
  `${lastModified}:${size}`;

export const stampOf = (count: number, file: { lastModified: number; size: number }): string =>
  `${count}:${contentOf(file)}`;

export const sameContent = (stamp: string, other: string): boolean =>
  partsOf(stamp).content === partsOf(other).content;

export const isContentOf = (
  stamp: string | undefined,
  file: { lastModified: number; size: number }
): boolean => stamp === undefined || partsOf(stamp).content === contentOf(file);

export const isGlanceOf = (
  stamp: string | undefined,
  file: { lastModified: number; size: number }
): boolean => isContentOf(stamp, file) && !isUnsure(stamp);

export const replacedSince = (stamp: string | undefined, now: string | undefined): boolean =>
  stamp !== undefined &&
  now !== undefined &&
  partsOf(now).count > partsOf(stamp).count &&
  (isUnsure(stamp) || !sameContent(stamp, now));

export function nextStamp(
  stamp: string | undefined,
  now: string | undefined,
  begun: boolean
): string | undefined {
  if (stamp === undefined || now === undefined || !begun) return now;
  const known = isUnsure(now) || replacedSince(stamp, now);
  if (known || (!isUnsure(stamp) && sameContent(stamp, now))) return now;
  return now + UNSURE;
}

export const isStale = (err: unknown): boolean =>
  (err as { code?: unknown } | null)?.code === 'ESTALE';

export class Replacements {
  private readonly counts = new Map<string, number>();
  private readonly pending = new Map<string, PromiseWithResolvers<void>>();
  private last = 0;

  countOf(path: string): number {
    return this.counts.get(path) ?? 0;
  }

  risen(path: string, stamp: string): boolean {
    return this.countOf(path) > partsOf(stamp).count;
  }

  begins(path: string): void {
    if (!this.pending.has(path)) this.pending.set(path, Promise.withResolvers<void>());
  }

  ends(path: string, replaced: boolean): void {
    if (replaced) {
      this.counts.delete(path);
      this.counts.set(path, ++this.last);
      if (this.counts.size > REMEMBERED)
        this.counts.delete(this.counts.keys().next().value as string);
    }
    this.pending.get(path)?.resolve();
    this.pending.delete(path);
  }

  async outcome(path: string): Promise<void> {
    const waiting = this.pending.get(path);
    if (!waiting) return;
    const timer = setTimeout(() => this.ends(path, false), OUTCOME_WAIT_MS);
    await waiting.promise;
    clearTimeout(timer);
  }
}

export class ReadRun {
  private began: number | undefined;

  constructor(began?: number) {
    this.began = began;
  }

  read(at: number, replaced: number, path: string): void {
    if (at === 0 || this.began === undefined) this.began = replaced;
    else if (this.began !== replaced) throw fsError('ESTALE', path);
  }

  get started(): number | undefined {
    return this.began;
  }
}

export function begunOn(
  run: ReadRun | undefined,
  file: { replaced: number; opened: string | undefined } | undefined
): { begun?: string } {
  if (run?.started === undefined || file?.opened === undefined) return {};
  return { begun: run.started === file.replaced ? file.opened : OUTDATED };
}
