import { openAccess } from './open-access.ts';
import type { QuotaLocks } from './quota.ts';

const SLOTS = 64;
const WORDS = 4;
const SLOT_BYTES = WORDS * 4;
const TABLE_BYTES = SLOTS * SLOT_BYTES;
const TIMED_LOOKS = 32;
const SLOW_LOOK_MS = 0.05;

const NUMBER = 0;
const CHANGING = 1;
const CHECK = 2;

interface Access {
  getSize(): number;
  read(into: Uint8Array, options: { at: number }): number;
  write(bytes: Uint8Array, options: { at: number }): number;
  close(): void;
}

type InPlace = FileSystemFileHandle & {
  createSyncAccessHandle(options?: { mode: string }): Promise<Access>;
};

export type Look = Uint32Array;

export interface Left {
  slot: number;
  number: number;
}

export interface ChangeTableOptions {
  file: FileSystemFileHandle;
  name: string;
  locks: QuotaLocks;
  now?: () => number;
}

const bytesOf = (words: Uint32Array) => new Uint8Array(words.buffer);

export class ChangeTable {
  private readonly access: Access;
  private readonly locks: QuotaLocks;
  private readonly name: string;
  private readonly slot: number;
  private readonly free: () => void;
  private readonly mine: Uint32Array;

  private constructor(
    access: Access,
    { locks, name }: ChangeTableOptions,
    slot: number,
    free: () => void,
    mine: Uint32Array
  ) {
    this.access = access;
    this.locks = locks;
    this.name = name;
    this.slot = slot;
    this.free = free;
    this.mine = mine;
  }

  static async open(options: ChangeTableOptions): Promise<ChangeTable | undefined> {
    const { file, locks, name, now = () => performance.now() } = options;
    let access: Access | undefined;
    let free: (() => void) | undefined;
    try {
      access = await openAccess(file as InPlace, { mode: 'readwrite-unsafe' });
      if (access.getSize() < TABLE_BYTES) access.write(new Uint8Array(1), { at: TABLE_BYTES - 1 });
      if (!slow(access, now))
        for (let slot = 0; slot < SLOTS; slot++) {
          free = await held(locks, lockOf(name, slot));
          if (!free) continue;
          const mine = entryAt(access, slot);
          if (quiet(mine)) return new ChangeTable(access, options, slot, free, mine);
          free();
        }
    } catch {
      free?.();
    }
    access?.close();
    return undefined;
  }

  begin(): void {
    this.put(1);
  }

  end(): void {
    this.put(-1);
  }

  look(): Look | undefined {
    const seen = this.read();
    if (!seen) return undefined;
    for (let at = 0; at < seen.length; at += WORDS)
      if (seen[at + CHANGING] !== 0 || !whole(seen, at)) return undefined;
    return seen;
  }

  same(first: Look): boolean {
    const now = this.read();
    return now?.every((word, i) => word === first[i]) ?? false;
  }

  async left(): Promise<Left[]> {
    const left: Left[] = [];
    await this.unowned((slot, entry) => left.push({ slot, number: entry[NUMBER] as number }));
    return left;
  }

  async clear(left: readonly Left[]): Promise<void> {
    await this.unowned((slot, entry) => {
      if (!left.some((one) => one.slot === slot && one.number === entry[NUMBER])) return;
      entry[NUMBER] = (entry[NUMBER] as number) + 1;
      entry[CHANGING] = 0;
      write(this.access, slot, entry);
    });
  }

  close(): void {
    this.access.close();
    this.free();
  }

  private put(change: 1 | -1): void {
    const next = this.mine.slice();
    if (change < 0) next[NUMBER] = (next[NUMBER] as number) + 1;
    next[CHANGING] = (next[CHANGING] as number) + change;
    write(this.access, this.slot, next);
    this.mine.set(next);
  }

  private read(): Uint32Array | undefined {
    const words = new Uint32Array(SLOTS * WORDS);
    try {
      return this.access.read(bytesOf(words), { at: 0 }) === TABLE_BYTES ? words : undefined;
    } catch {
      return undefined;
    }
  }

  private async unowned(use: (slot: number, entry: Uint32Array) => void): Promise<void> {
    for (let slot = 0; slot < SLOTS; slot++) {
      if (slot === this.slot || quiet(entryAt(this.access, slot))) continue;
      const free = await held(this.locks, lockOf(this.name, slot));
      if (!free) continue;
      try {
        const entry = entryAt(this.access, slot);
        if (entry && !quiet(entry)) use(slot, entry);
      } finally {
        free();
      }
    }
  }
}

const lockOf = (name: string, slot: number) => `${name}:changes:${slot}`;

function held(locks: QuotaLocks, name: string): Promise<(() => void) | undefined> {
  return new Promise((resolve, reject) => {
    const until = async (lock: unknown) => {
      if (!lock) return resolve(undefined);
      await new Promise<void>((free) => resolve(free));
    };
    locks.request(name, { ifAvailable: true }, until).catch(reject);
  });
}

const checkOf = (words: Uint32Array, at: number) =>
  Math.imul(words[at + NUMBER] as number, 0x10001) + (words[at + CHANGING] as number);

const whole = (words: Uint32Array, at: number) => words[at + CHECK] === checkOf(words, at) >>> 0;

const quiet = (entry: Uint32Array | undefined): entry is Uint32Array =>
  entry !== undefined && entry[CHANGING] === 0 && whole(entry, 0);

function entryAt(access: Access, slot: number): Uint32Array | undefined {
  const entry = new Uint32Array(WORDS);
  return access.read(bytesOf(entry), { at: slot * SLOT_BYTES }) === SLOT_BYTES ? entry : undefined;
}

function write(access: Access, slot: number, entry: Uint32Array): void {
  entry[CHECK] = checkOf(entry, 0);
  if (access.write(bytesOf(entry), { at: slot * SLOT_BYTES }) !== SLOT_BYTES)
    throw Object.assign(new Error('the table of changes took no entry'), { code: 'EIO' });
}

function slow(access: Access, now: () => number): boolean {
  const all = new Uint8Array(TABLE_BYTES);
  const began = now();
  for (let i = 0; i < TIMED_LOOKS; i++) access.read(all, { at: 0 });
  return (now() - began) / TIMED_LOOKS > SLOW_LOOK_MS;
}
