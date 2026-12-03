import { type KernelFs, wrapRename } from '../fs/types.ts';
import { parentOf } from '../fs/walk.ts';

export const SWAP_GAP_MS = 2000;

const STAGES = ['_tmp_', '_pacquet-stage_'];

function staged(source: string, target: string): boolean {
  if (parentOf(source) !== parentOf(target)) return false;
  const name = target.slice(target.lastIndexOf('/') + 1);
  const from = source.slice(source.lastIndexOf('/') + 1);
  return from.startsWith(`.${name}-`) || STAGES.some((stage) => from.startsWith(`${name}${stage}`));
}

function inSwap(path: string, root: string, aside: string): boolean {
  const end = path.indexOf('/', root.lastIndexOf('/') + 1);
  const sibling = end === -1 ? path : path.slice(0, end);
  return sibling === root || sibling === aside || staged(sibling, root);
}

interface Gap {
  ready: Promise<void>;
  aside: string;
  release: () => void;
  done: () => void;
  settled: Promise<void>;
  timer: ReturnType<typeof setTimeout> | undefined;
  landing: number;
  opened?: number;
}

export interface SwapCounts {
  swaps: number;
  longestMs: number;
  waits: number;
  waitedMs: number;
}

export class PackageSwaps {
  private readonly gaps = new Map<string, Gap>();
  private generation = 0;
  private readonly finalScans = new Set<Promise<void>>();
  private readonly isRoot: (path: string) => boolean;
  private readonly hold: (root: string) => Promise<() => void>;
  private readonly closed: (root: string) => void;
  private readonly gapMs: number;
  private readonly tally: SwapCounts = { swaps: 0, longestMs: 0, waits: 0, waitedMs: 0 };

  constructor(
    isRoot: (path: string) => boolean,
    hold: (root: string) => Promise<() => void>,
    closed: (root: string) => void,
    gapMs = SWAP_GAP_MS
  ) {
    this.isRoot = isRoot;
    this.hold = hold;
    this.closed = closed;
    this.gapMs = gapMs;
  }

  counts(): SwapCounts {
    return { ...this.tally };
  }

  get active(): boolean {
    return this.gaps.size !== 0;
  }

  containsChanges(paths: string[]): boolean {
    const moves = new Set<string>();
    for (const [root, gap] of this.gaps) {
      moves.add(root);
      moves.add(gap.aside);
    }
    return paths.every((path) => moves.has(path));
  }

  private wait(gaps: Gap[]): Promise<void> {
    const started = performance.now();
    this.tally.waits++;
    return Promise.all(gaps.map((gap) => gap.settled)).then(() => {
      this.tally.waitedMs += performance.now() - started;
    });
  }

  settled(): Promise<void> {
    return this.active ? this.wait([...this.gaps.values()]) : Promise.resolve();
  }

  async scan<T>(read: () => Promise<T>): Promise<T> {
    if (this.active) await this.settled();
    if (!this.active) {
      const version = this.generation;
      try {
        const result = await read();
        if (version === this.generation) return result;
      } catch (err) {
        if (version === this.generation) throw err;
      }
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    this.finalScans.add(promise);
    try {
      await this.settled();
      return await read();
    } finally {
      this.finalScans.delete(promise);
      resolve();
    }
  }

  waitFor(...paths: string[]): Promise<void> | undefined {
    return this.matching(this.gaps, paths);
  }

  private matching(pending: ReadonlyMap<string, Gap>, paths: string[]): Promise<void> | undefined {
    if (!pending.size) return;
    const gaps = [];
    for (const [root, gap] of pending) {
      if (paths.some((path) => inSwap(path, root, gap.aside))) gaps.push(gap);
    }
    return gaps.length ? this.wait(gaps) : undefined;
  }

  atLaunch(fs: KernelFs): KernelFs {
    if (!this.active) return fs;
    const pending = new Map(this.gaps);
    for (const [root, gap] of pending) void gap.settled.then(() => pending.delete(root));
    const wrap =
      <A extends unknown[], T>(read: (path: string, ...args: A) => Promise<T>) =>
      (path: string, ...args: A) => {
        const waiting = this.matching(pending, [path]);
        const run = () => read.call(fs, path, ...args);
        return waiting === undefined ? run() : waiting.then(run);
      };
    return {
      ...fs,
      stat: wrap(fs.stat),
      lstat: wrap(fs.lstat),
      exists: wrap(fs.exists),
      readlink: wrap(fs.readlink),
      readFile: wrap(fs.readFile),
      readFileBuffer: wrap(fs.readFileBuffer),
      readdir: wrap(fs.readdir),
      readdirStat: wrap(fs.readdirStat),
      ...(fs.realpath && { realpath: wrap(fs.realpath) }),
      ...(fs.ancestry && { ancestry: wrap(fs.ancestry) }),
      ...(fs.pread && { pread: wrap(fs.pread) }),
      ...(fs.readVersioned && { readVersioned: wrap(fs.readVersioned) }),
    };
  }

  wrap(fs: KernelFs): KernelFs {
    return { ...fs, ...wrapRename(fs, (from, to, move) => this.rename(fs, from, to, move)) };
  }

  private async rename(
    fs: KernelFs,
    from: string,
    to: string,
    move: () => Promise<void>
  ): Promise<void> {
    const source = fs.resolvePath('/', from);
    const target = fs.resolvePath('/', to);
    const gap = this.gaps.get(target);
    if (gap) {
      await gap.ready;
      if (this.gaps.get(target) === gap) return this.land(gap, target, move);
      return this.rename(fs, from, to, move);
    }
    if (
      source === target ||
      this.gaps.has(source) ||
      staged(source, target) ||
      !this.isRoot(source)
    ) {
      return move();
    }
    if (parentOf(source) === parentOf(target)) return this.startAside(fs, source, target, move);
    const release = await this.hold(source);
    try {
      await move();
    } finally {
      release();
    }
  }

  private async startAside(
    fs: KernelFs,
    root: string,
    aside: string,
    move: () => Promise<void>
  ): Promise<void> {
    for (;;) {
      while (this.finalScans.size) await Promise.all(this.finalScans);
      const release = await this.hold(root);
      if (!this.finalScans.size) return this.aside(fs, root, aside, release, move);
      release();
    }
  }

  private async aside(
    fs: KernelFs,
    root: string,
    aside: string,
    release: () => void,
    move: () => Promise<void>
  ): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    const gap: Gap = {
      ready: ready.promise,
      aside,
      release,
      done: () => resolve(),
      settled: promise,
      timer: undefined,
      landing: 0,
    };
    this.gaps.set(root, gap);
    this.generation++;
    try {
      await move();
      const present = await fs.stat(`${aside}/package.json`).then(
        (st) => st.isFile,
        () => false
      );
      if (!present) {
        this.close(root, gap);
        return;
      }
      gap.opened = performance.now();
      this.tally.swaps++;
      this.arm(root, gap);
    } catch (err) {
      this.close(root, gap);
      throw err;
    } finally {
      ready.resolve();
    }
  }

  private arm(root: string, gap: Gap): void {
    const timer = setTimeout(() => this.close(root, gap), this.gapMs);
    (timer as { unref?: () => void }).unref?.();
    gap.timer = timer;
  }

  private close(root: string, gap: Gap): void {
    if (this.gaps.get(root) !== gap) return;
    clearTimeout(gap.timer);
    this.gaps.delete(root);
    if (gap.opened !== undefined)
      this.tally.longestMs = Math.max(this.tally.longestMs, performance.now() - gap.opened);
    this.closed(root);
    gap.done();
    gap.release();
  }

  private async land(gap: Gap, root: string, run: () => Promise<void>): Promise<void> {
    gap.landing++;
    clearTimeout(gap.timer);
    try {
      await run();
    } catch (err) {
      gap.landing--;
      if (gap.landing === 0 && this.gaps.get(root) === gap) this.arm(root, gap);
      throw err;
    }
    this.close(root, gap);
  }
}
