import { PathMap } from '../fs/path-map.ts';

export class HeldIndex<T> {
  private readonly byPath = new PathMap<Set<T>>();

  add(path: string, value: T): void {
    const set = this.byPath.get(path);
    if (set) set.add(value);
    else this.byPath.set(path, new Set([value]));
  }

  delete(path: string, value: T): void {
    const set = this.byPath.get(path);
    if (set?.delete(value) && !set.size) this.byPath.delete(path);
  }

  under(path: string): T[] {
    return this.byPath.subtree(path).flatMap((p) => [...this.byPath.get(p)!]);
  }

  paths(): string[] {
    return [...this.byPath.keys()];
  }
}
