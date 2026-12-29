import { anySpelling } from './spelling.ts';

const GEN = 0;
const RING = 1;
const RING_SIZE = 4096;
const SLOT = 2;
export const SHARED_TTL_MS = 100;
export const RENAME_WAIT_MS = 100;
export const RENAME_WAIT_SHARED_MS = 1000;

export function renameWait(view: ChangeView): number {
  return view.foreign() ? RENAME_WAIT_SHARED_MS : RENAME_WAIT_MS;
}

export interface Seen {
  gen: number;
  at: number;
}

export function unchanged(
  view: Pick<ChangeView, 'foreign' | 'changedSince'>,
  seen: Seen,
  names: readonly string[],
  now: number
): boolean {
  if (view.foreign() && now - seen.at >= SHARED_TTL_MS) return false;
  const root = view.changedSince(seen.gen, '/');
  if (root.changed || names.some((name) => view.changedSince(seen.gen, name).changed)) return false;
  seen.gen = root.now;
  return true;
}

const DIRTY = RING + RING_SIZE * SLOT;
const FOREIGN = DIRTY + 1;
const RENAMES = FOREIGN + 1;
const HELD = RENAMES + 1;
const HELD_SLOTS = 1024;

const MOVES = HELD + HELD_SLOTS;
const MOVE_COUNT = 64;
const MOVES_END = MOVES + MOVE_COUNT * 2;
const REFRESH_OFFSET = Math.ceil(MOVES_END / 2) * 8;
export const CHANGES_BYTES = REFRESH_OFFSET + BigUint64Array.BYTES_PER_ELEMENT;

function refreshCounter(sab: SharedArrayBuffer): BigUint64Array | undefined {
  return sab.byteLength >= CHANGES_BYTES ? new BigUint64Array(sab, REFRESH_OFFSET, 1) : undefined;
}

function heldSlot(path: string): number {
  return HELD + (changeHash(normal(path)) & (HELD_SLOTS - 1));
}

export function changeHash(path: string): number {
  const name = anySpelling(path);
  let h = 0x811c9dc5;
  for (let i = 0; i < name.length; i++) {
    h ^= name.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h === 0 ? 1 : h;
}

function normal(path: string): string {
  const parts: string[] = [];
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return `/${parts.join('/')}`;
}

export class FileChanges {
  readonly sab: SharedArrayBuffer;
  private readonly view: Int32Array;

  private readonly refreshes: BigUint64Array | undefined;

  constructor(sab: SharedArrayBuffer = new SharedArrayBuffer(CHANGES_BYTES)) {
    this.sab = sab;
    this.view = new Int32Array(sab);
    this.refreshes = refreshCounter(sab);
  }

  get createParentRefreshes(): number {
    return this.refreshes ? Number(Atomics.load(this.refreshes, 0)) : 0;
  }

  dirtied(delta: number): void {
    Atomics.add(this.view, DIRTY, delta);
  }

  foreign(on: boolean): void {
    Atomics.store(this.view, FOREIGN, on ? 1 : 0);
  }

  flush(): void {
    Atomics.add(this.view, GEN, RING_SIZE + 1);
  }

  peerHeld(paths: readonly string[]): void {
    const on = new Set(paths.map(heldSlot));
    for (const slot of on) Atomics.store(this.view, slot, 1);
    for (let slot = HELD; slot < HELD + HELD_SLOTS; slot++) {
      if (!on.has(slot)) Atomics.store(this.view, slot, 0);
    }
  }

  renameSequence(): number {
    return Atomics.load(this.view, RENAMES);
  }

  renamed(from?: string): number {
    const seq = (Atomics.add(this.view, RENAMES, 1) + 1) | 0;
    if (this.view.length >= MOVES_END) {
      const at = MOVES + (seq & (MOVE_COUNT - 1)) * 2;
      Atomics.store(this.view, at, 0);
      Atomics.store(this.view, at + 1, from === undefined ? 0 : changeHash(from));
      Atomics.store(this.view, at, seq);
    }
    Atomics.notify(this.view, RENAMES);
    return seq;
  }

  publish(...paths: string[]): void {
    for (const path of paths) {
      const g = (Atomics.add(this.view, GEN, 1) + 1) | 0;
      const at = RING + (g & (RING_SIZE - 1)) * SLOT;
      Atomics.store(this.view, at, 0);
      Atomics.store(this.view, at + 1, changeHash(normal(path)));
      Atomics.store(this.view, at, g);
    }
  }
}

export class ChangeView {
  private readonly view: Int32Array;

  private readonly refreshes: BigUint64Array | undefined;

  constructor(sab: SharedArrayBuffer) {
    this.view = new Int32Array(sab);
    this.refreshes = refreshCounter(sab);
  }

  recordCreateParentRefresh(): void {
    if (this.refreshes) Atomics.add(this.refreshes, 0, 1n);
  }

  now(): number {
    return Atomics.load(this.view, GEN);
  }

  clean(): boolean {
    return this.view.length > DIRTY && Atomics.load(this.view, DIRTY) === 0;
  }

  foreign(): boolean {
    return this.view.length > FOREIGN && Atomics.load(this.view, FOREIGN) === 1;
  }

  peerHeld(path: string): boolean {
    return this.view.length > HELD && Atomics.load(this.view, heldSlot(path)) === 1;
  }

  renames(): number {
    return this.view.length > RENAMES ? Atomics.load(this.view, RENAMES) : 0;
  }

  movedSince(seen: number, now: number, path: string): boolean {
    const count = (now - seen) >>> 0;
    if (count > MOVE_COUNT || this.view.length < MOVES_END) return true;
    const names = new Set<number>();
    for (let prefix = path; ; prefix = prefix.slice(0, prefix.lastIndexOf('/')) || '/') {
      names.add(changeHash(prefix));
      if (prefix === '/') break;
    }
    for (let i = 1; i <= count; i++) {
      const seq = (seen + i) | 0;
      const at = MOVES + (seq & (MOVE_COUNT - 1)) * 2;
      if (Atomics.load(this.view, at) !== seq) return true;
      const hash = Atomics.load(this.view, at + 1);
      if (!hash || names.has(hash) || Atomics.load(this.view, at) !== seq) return true;
    }
    return false;
  }

  awaitRename(seen: number, ms: number): number {
    if (this.view.length > RENAMES) Atomics.wait(this.view, RENAMES, seen, ms);
    return this.renames();
  }

  changedSince(seen: number, path: string): { now: number; changed: boolean } {
    const now = Atomics.load(this.view, GEN);
    const distance = (now - seen) >>> 0;
    if (distance === 0) return { now, changed: false };
    if (distance > RING_SIZE) return { now, changed: true };
    const hash = changeHash(normal(path));
    for (let i = 1; i <= distance; i++) {
      const g = (seen + i) | 0;
      const at = RING + (g & (RING_SIZE - 1)) * SLOT;
      if (Atomics.load(this.view, at) !== g) return { now, changed: true };
      const hit = Atomics.load(this.view, at + 1) === hash;
      if (Atomics.load(this.view, at) !== g) return { now, changed: true };
      if (hit) return { now, changed: true };
    }
    return { now, changed: false };
  }
}
