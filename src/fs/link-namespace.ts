import { fsError } from './types.ts';

interface Pin {
  parent: string;
  done: Promise<void>;
}

function covers(paths: readonly string[], parent: string) {
  return paths.some((p) => p === '/' || parent === p || parent.startsWith(p + '/'));
}

export class LinkNamespace {
  private readonly changes = new Set<readonly string[]>();
  private readonly pins = new Set<Pin>();

  pin(parent: string): (() => void) | undefined {
    for (const paths of this.changes) if (covers(paths, parent)) return undefined;
    const { promise, resolve } = Promise.withResolvers<void>();
    const pin = { parent, done: promise };
    this.pins.add(pin);
    return () => {
      this.pins.delete(pin);
      resolve();
    };
  }

  async publish<T>(parent: string, checked: boolean, run: () => Promise<T>): Promise<T> {
    if (parent === '/') return run();
    const release = this.pin(parent);
    if (!release) throw fsError(checked ? 'ESTALE' : 'ENOENT', parent);
    try {
      return await run();
    } finally {
      release();
    }
  }

  async change<T>(paths: readonly string[], run: () => Promise<T>): Promise<T> {
    this.changes.add(paths);
    try {
      if (this.pins.size) {
        const waiting = [...this.pins].filter((p) => covers(paths, p.parent));
        if (waiting.length) await Promise.all(waiting.map((p) => p.done));
      }
      return await run();
    } finally {
      this.changes.delete(paths);
    }
  }
}

const groups = new WeakMap<object, LinkNamespace>();
export function namespaceFor(store: object) {
  let ns = groups.get(store);
  if (!ns) groups.set(store, (ns = new LinkNamespace()));
  return ns;
}
