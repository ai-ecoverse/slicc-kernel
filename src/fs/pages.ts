export const PAGE = 64 * 1024;
export const READAHEAD = 1024 * 1024;
export const CLEAN_LIMIT = 4 * 1024 * 1024;
export const WRITEBACK = 8 * 1024 * 1024;
export const RUN = 1024 * 1024;
export const SPANS = 4;

type Extents = number[] | Uint8Array;

export interface Run {
  offset: number;
  bytes: Uint8Array;
}

export interface FlushPlan {
  shrink?: number;
  runs: Iterable<Run>;
  extend?: number;
  taken: Array<[number, Extents]>;
}

export class Pages {
  length: number;
  private stored: number;
  private shrink: number | undefined;
  private readonly pages = new Map<number, Uint8Array>();
  private readonly dirty = new Map<number, Extents>();
  private readonly free: Uint8Array[] = [];
  private pinned = false;

  constructor(size: number) {
    this.length = size;
    this.stored = size;
  }

  get dirtyBytes(): number {
    return this.dirty.size * PAGE;
  }

  get changed(): boolean {
    return this.dirty.size > 0 || this.shrink !== undefined || this.length !== this.stored;
  }

  missing(at: number, length: number): Array<[number, number]> {
    this.evict();
    const end = Math.min(this.stored, at + length, this.length);
    const runs: Array<[number, number]> = [];
    for (let page = Math.floor(at / PAGE); page * PAGE < end; page++) {
      if (this.pages.has(page)) continue;
      const last = runs[runs.length - 1];
      if (last && last[0] + last[1] === page * PAGE) last[1] += PAGE;
      else runs.push([page * PAGE, PAGE]);
    }
    const last = runs[runs.length - 1];
    if (last) last[1] = Math.max(last[1], Math.min(READAHEAD, this.stored - last[0]));
    return runs.map(([start, n]) => [start, Math.min(n, this.stored - start)]);
  }

  partial(at: number, length: number): Array<[number, number]> {
    if (length === 0) return [];
    this.evict();
    const edges = new Set([Math.floor(at / PAGE), Math.floor((at + length - 1) / PAGE)]);
    const runs: Array<[number, number]> = [];
    for (const page of edges) {
      const start = page * PAGE;
      const covered = at <= start && at + length >= start + PAGE;
      if (covered || this.pages.has(page) || start >= this.stored) continue;
      runs.push([start, Math.min(PAGE, this.stored - start)]);
    }
    return runs;
  }

  fill(start: number, bytes: Uint8Array): void {
    for (let at = 0; at < bytes.length; at += PAGE) {
      const page = (start + at) / PAGE;
      if (this.pages.has(page)) continue;
      const part = bytes.subarray(at, Math.min(at + PAGE, bytes.length));
      const fresh = this.take(part.length);
      fresh.set(part);
      this.pages.set(page, fresh);
    }
  }

  read(at: number, length: number): Uint8Array {
    const out = new Uint8Array(Math.max(0, Math.min(this.length, at + length) - at));
    this.readInto(at, out);
    return out;
  }

  readInto(at: number, out: Uint8Array): number {
    const end = Math.min(this.length, at + out.length);
    for (let pos = at; pos < end; ) {
      const page = Math.floor(pos / PAGE);
      const from = pos - page * PAGE;
      const n = Math.min(PAGE - from, end - pos);
      const bytes = this.pages.get(page);
      if (bytes) out.set(bytes.subarray(from, from + n), pos - at);
      else out.fill(0, pos - at, pos - at + n);
      pos += n;
    }
    return Math.max(0, end - at);
  }

  write(at: number, bytes: Uint8Array): void {
    for (let done = 0; done < bytes.length; ) {
      const pos = at + done;
      const page = Math.floor(pos / PAGE);
      const from = pos - page * PAGE;
      const n = Math.min(PAGE - from, bytes.length - done);
      let target = this.pages.get(page);
      if (!target) {
        target = this.take(0);
        this.pages.set(page, target);
      }
      target.set(bytes.subarray(done, done + n), from);
      this.mark(page, from, from + n);
      done += n;
    }
    this.length = Math.max(this.length, at + bytes.length);
  }

  truncate(size: number): void {
    if (size < this.stored) {
      this.stored = size;
      this.shrink = Math.min(this.shrink ?? size, size);
    }
    if (size < this.length) {
      const edge = Math.floor(size / PAGE);
      for (const page of [...this.pages.keys()]) {
        if (page > edge || (page === edge && size === edge * PAGE)) this.drop(page);
      }
      this.pages.get(edge)?.fill(0, size - edge * PAGE);
      this.clip(edge, size - edge * PAGE);
    }
    this.length = size;
  }

  private mark(page: number, from: number, to: number): void {
    const extents = this.dirty.get(page) ?? [];
    if (extents instanceof Uint8Array) {
      setBits(extents, from, to);
      return;
    }
    let i = 0;
    while (i < extents.length && (extents[i + 1] as number) < from) i += 2;
    let j = i;
    while (j < extents.length && (extents[j] as number) <= to) j += 2;
    const lo = j > i ? Math.min(from, extents[i] as number) : from;
    const hi = j > i ? Math.max(to, extents[j - 1] as number) : to;
    extents.splice(i, j - i, lo, hi);
    if (extents.length <= 2 * SPANS) {
      this.dirty.set(page, extents);
      return;
    }
    const bits = new Uint8Array(PAGE / 8);
    for (let k = 0; k < extents.length; k += 2)
      setBits(bits, extents[k] as number, extents[k + 1] as number);
    this.dirty.set(page, bits);
  }

  private clip(page: number, cut: number): void {
    const extents = this.dirty.get(page);
    if (extents instanceof Uint8Array) {
      clearBits(extents, cut);
      if (extents.every((b) => b === 0)) this.dirty.set(page, []);
      return;
    }
    if (!extents) return;
    let keep = 0;
    while (keep < extents.length && (extents[keep] as number) < cut) keep += 2;
    extents.length = keep;
    if (keep > 0) extents[keep - 1] = Math.min(extents[keep - 1] as number, cut);
  }

  plan(): FlushPlan {
    const taken: Array<[number, Extents]> = [];
    for (const page of [...this.dirty.keys()].sort((a, b) => a - b)) {
      const extents = this.dirty.get(page) as Extents;
      if (extents.length > 0) taken.push([page, extents]);
      this.dirty.set(page, []);
    }
    const last = taken[taken.length - 1];
    const written = Math.max(this.stored, last ? last[0] * PAGE + lastEnd(last[1]) : 0);
    return {
      ...(this.shrink !== undefined ? { shrink: this.shrink } : {}),
      runs: this.runs(taken),
      ...(this.length > written ? { extend: this.length } : {}),
      taken,
    };
  }

  private *runs(taken: Array<[number, Extents]>): Generator<Run> {
    let start = 0;
    let end = 0;
    for (const [page, extents] of taken) {
      for (const [from, to] of extentsOf(extents)) {
        const at = page * PAGE + from;
        if (at !== end || at % RUN === 0) {
          yield* this.copy(start, end);
          start = at;
        }
        end = page * PAGE + to;
      }
    }
    yield* this.copy(start, end);
  }

  private *copy(start: number, end: number): Generator<Run> {
    const n = Math.min(end, this.length) - start;
    if (n <= 0) return;
    const bytes = new Uint8Array(n);
    this.readInto(start, bytes);
    yield { offset: start, bytes };
  }

  restore(plan: FlushPlan, from: number): void {
    for (const [page, extents] of plan.taken) {
      const base = page * PAGE;
      if (base + PAGE <= from || !this.dirty.has(page)) continue;
      for (const [lo, hi] of extentsOf(extents)) {
        const a = Math.max(lo, from - base);
        const b = Math.min(hi, this.length - base);
        if (a < b) this.mark(page, a, b);
      }
    }
  }

  shrunk(size: number): void {
    if (this.shrink === size) this.shrink = undefined;
  }

  flushed(): void {
    for (const [page, extents] of this.dirty) if (extents.length === 0) this.dirty.delete(page);
    this.shrink = undefined;
    this.stored = this.length;
    this.evict();
  }

  pin(): void {
    this.pinned = true;
  }

  landed(at: number, length: number): void {
    const end = at + length;
    for (let page = Math.floor(at / PAGE); page * PAGE < end; page++) {
      if (this.pages.has(page) && !this.dirty.has(page)) this.drop(page);
    }
    this.length = Math.max(this.length, end);
    this.stored = Math.max(this.stored, end);
  }

  reset(size: number): void {
    if (this.pinned) return;
    for (const page of [...this.pages.keys()]) if (!this.dirty.has(page)) this.drop(page);
    if (this.changed) return;
    this.length = size;
    this.stored = size;
  }

  refresh(size: number): void {
    if (this.pinned) return;
    for (const page of [...this.pages.keys()]) if (!this.dirty.has(page)) this.drop(page);
    const resized = this.length !== this.stored || this.shrink !== undefined;
    if (this.shrink === undefined) this.stored = size;
    this.length = resized ? Math.max(this.length, this.stored) : size;
  }

  private evict(): void {
    if (this.pinned) return;
    let clean = (this.pages.size - this.dirty.size) * PAGE;
    for (const page of this.pages.keys()) {
      if (clean <= CLEAN_LIMIT) return;
      if (this.dirty.has(page)) continue;
      this.drop(page);
      clean -= PAGE;
    }
  }

  private take(used: number): Uint8Array {
    const page = this.free.pop();
    if (!page) return new Uint8Array(PAGE);
    page.fill(0, used);
    return page;
  }

  private drop(page: number): void {
    const bytes = this.pages.get(page) as Uint8Array;
    this.pages.delete(page);
    this.dirty.delete(page);
    if (this.free.length < CLEAN_LIMIT / PAGE) this.free.push(bytes);
  }
}

function setBits(bits: Uint8Array, from: number, to: number): void {
  for (let i = from; i < to; ) {
    if ((i & 7) === 0 && i + 8 <= to) {
      const full = to >> 3;
      bits.fill(0xff, i >> 3, full);
      i = full << 3;
      continue;
    }
    bits[i >> 3] = (bits[i >> 3] as number) | (1 << (i & 7));
    i++;
  }
}

function clearBits(bits: Uint8Array, cut: number): void {
  for (let i = cut; (i & 7) !== 0; i++) bits[i >> 3] = (bits[i >> 3] as number) & ~(1 << (i & 7));
  bits.fill(0, (cut + 7) >> 3);
}

function lastEnd(extents: Extents): number {
  if (!(extents instanceof Uint8Array)) return extents[extents.length - 1] as number;
  let i = extents.length - 1;
  while (extents[i] === 0) i--;
  return i * 8 + 32 - Math.clz32(extents[i] as number);
}

function* extentsOf(extents: Extents): Generator<[number, number]> {
  if (!(extents instanceof Uint8Array)) {
    for (let k = 0; k < extents.length; k += 2)
      yield [extents[k] as number, extents[k + 1] as number];
    return;
  }
  for (let i = 0; i < PAGE; ) {
    if ((i & 7) === 0 && extents[i >> 3] === 0) {
      i += 8;
      continue;
    }
    if (!((extents[i >> 3] as number) & (1 << (i & 7)))) {
      i++;
      continue;
    }
    let j = i + 1;
    while (j < PAGE && (extents[j >> 3] as number) & (1 << (j & 7)))
      j += (j & 7) === 0 && extents[j >> 3] === 0xff ? 8 : 1;
    yield [i, j];
    i = j;
  }
}
