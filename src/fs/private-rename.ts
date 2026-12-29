import { fsError, normalizePath, resolvePath } from './types.ts';

const DRAIN_MS = 500;
const ADMISSION_MS = 5000;

const within = (at: string, root: string) =>
  at === root || root === '/' || at.startsWith(root + '/');

export class PrivatePaths {
  readonly names: Set<string>;
  private bound = false;
  private shifted = false;
  private readonly listing: boolean;
  private readonly removing: boolean;
  constructor(paths: string[], listing: boolean, removing: boolean) {
    this.listing = listing;
    this.removing = removing;
    this.names = new Set(paths.map(normalizePath));
  }

  touches(roots: Set<string>, names = this.names): boolean {
    for (const at of names)
      for (const root of roots) {
        if (within(at, root) || (this.removing && within(root, at))) return true;
        if (this.listing && at === (root.slice(0, root.lastIndexOf('/')) || '/')) return true;
      }
    return false;
  }

  get openSession(): boolean {
    return this.bound;
  }

  bind(path: string): void {
    if (this.shifted) return;
    this.names.clear();
    this.names.add(path);
    this.bound = true;
  }

  moved(from: string, to: string): void {
    const names = this.redirected(from, to);
    if (!names.size) return;
    this.shifted = true;
    if (this.bound) this.names.clear();
    for (const name of names) this.names.add(name);
  }

  redirected(from: string, to: string): Set<string> {
    const names = new Set<string>();
    for (const path of this.names)
      if (within(path, from)) {
        const next = resolvePath(to, path.slice(from.length).replace(/^\//, ''));
        if (!this.names.has(next)) names.add(next);
      }
    return names;
  }
}

export class PrivateRename {
  private readonly active = new Set<PrivatePaths>();
  private readonly barriers = new Map<PrivatePaths, Set<PrivatePaths>>();
  private readonly waiters = new Set<() => void>();
  private readonly admissionMs: number;

  constructor(admissionMs = ADMISSION_MS) {
    this.admissionMs = admissionMs;
  }

  private wait(take: () => boolean, ms: number): Promise<void> {
    if (take()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const wake = () => {
        if (!take()) return;
        this.waiters.delete(wake);
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        this.waiters.delete(wake);
        reject(fsError('EBUSY', 'private rename'));
      }, ms);
      this.waiters.add(wake);
    });
  }

  private wake(): void {
    for (const waiter of this.waiters) waiter();
  }

  private blocked(op: PrivatePaths, names = op.names): boolean {
    for (const [barrier, draining] of this.barriers) {
      if (!draining.has(op) && op.touches(barrier.names, names)) return true;
    }
    return false;
  }

  enter(op: PrivatePaths): Promise<void> {
    return this.wait(() => {
      if (this.blocked(op)) return false;
      this.active.add(op);
      return true;
    }, this.admissionMs);
  }

  leave(op: PrivatePaths): void {
    this.active.delete(op);
    for (const draining of this.barriers.values()) draining.delete(op);
    this.wake();
  }

  redirect(op: PrivatePaths, from: string, to: string): Promise<void> {
    const names = op.redirected(from, to);
    if (this.barriers.has(op) && names.size) throw fsError('EBUSY', from);
    return this.wait(() => {
      if (this.blocked(op, names)) return false;
      for (const name of names) op.names.add(name);
      return true;
    }, this.admissionMs);
  }

  moved(from: string, to: string): void {
    for (const op of this.active) op.moved(from, to);
  }

  async drain(op: PrivatePaths, native: boolean): Promise<void> {
    const draining = this.barriers.get(op) as Set<PrivatePaths>;
    await this.wait(
      () =>
        ![...draining].some((active) => this.active.has(active) && !(native && active.openSession)),
      DRAIN_MS
    );
  }

  async exclusive<T>(op: PrivatePaths, run: () => Promise<T>, native = false): Promise<T> {
    const draining = new Set<PrivatePaths>();
    await this.wait(() => {
      if (this.blocked(op)) return false;
      for (const active of this.active) if (active.touches(op.names)) draining.add(active);
      this.barriers.set(op, draining);
      return true;
    }, this.admissionMs);
    try {
      await this.drain(op, native);
      return await run();
    } finally {
      this.barriers.delete(op);
      this.wake();
    }
  }
}
