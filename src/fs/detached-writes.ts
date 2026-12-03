import { PAGE, Pages } from './pages.ts';
import { fsError } from './types.ts';

export class DetachedWrites {
  private readonly pages: Pages;
  private readonly written = new Map<number, Array<[number, number]>>();
  private inherited: number;
  private resized = false;
  private length: number | undefined;
  private readonly path: string;

  constructor(path: string, size?: number) {
    this.path = path;
    this.length = size;
    this.inherited = size ?? Infinity;
    this.pages = new Pages(0);
  }

  size(): number {
    if (this.length === undefined) throw fsError('ESTALE', this.path);
    return this.length;
  }

  write(at: number, bytes: Uint8Array): void {
    this.pages.write(at, bytes);
    const end = at + bytes.length;
    if (this.length !== undefined) this.length = Math.max(end, this.length);
    for (let pos = at; pos < end; ) {
      const page = Math.floor(pos / PAGE);
      const stop = Math.min(end, (page + 1) * PAGE);
      const runs = this.written.get(page) ?? [];
      let start = pos,
        next = stop;
      let i = 0;
      while (i < runs.length && runs[i]![1] < start) i++;
      let j = i;
      while (j < runs.length && runs[j]![0] <= next) {
        start = Math.min(start, runs[j]![0]);
        next = Math.max(next, runs[j]![1]);
        j++;
      }
      runs.splice(i, j - i, [start, next]);
      this.written.set(page, runs);
      pos = stop;
    }
  }

  supply(data: Uint8Array): void {
    this.inherited = Math.min(this.inherited, data.length);
    if (!this.resized) this.length = Math.max(this.pages.length, data.length);
  }

  truncate(size: number): void {
    this.pages.truncate(size);
    this.resized = true;
    this.inherited = Math.min(this.inherited, size);
    this.length = size;
    for (const [page, runs] of this.written) {
      if (page * PAGE >= size) this.written.delete(page);
      else if ((page + 1) * PAGE > size)
        this.written.set(
          page,
          runs.filter(([lo]) => lo < size).map(([lo, hi]) => [lo, Math.min(hi, size)])
        );
    }
  }

  read(at: number, max: number, retained?: Pages | Uint8Array): Uint8Array {
    const n = Math.max(0, Math.min(max, (this.length ?? Infinity) - at));
    const out = new Uint8Array(n);
    for (let pos = at; pos < at + n; ) {
      const page = Math.floor(pos / PAGE);
      const stop = Math.min(at + n, (page + 1) * PAGE);
      let cursor = pos;
      const copy = (end: number) => {
        const old = Math.min(end, this.inherited);
        if (cursor >= old) return;
        if (retained instanceof Uint8Array) {
          out.set(retained.subarray(cursor, old), cursor - at);
          return;
        }
        if (!retained || retained.missing(cursor, old - cursor).length)
          throw fsError('ESTALE', this.path);
        retained.readInto(cursor, out.subarray(cursor - at, old - at));
      };
      for (const [lo, hi] of this.written.get(page) ?? []) {
        if (hi <= cursor || lo >= stop) continue;
        copy(lo);
        const from = Math.max(cursor, lo),
          end = Math.min(stop, hi);
        this.pages.readInto(from, out.subarray(from - at, end - at));
        cursor = end;
      }
      copy(stop);
      pos = stop;
    }
    return out;
  }
}
