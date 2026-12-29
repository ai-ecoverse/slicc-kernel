import { anySpelling } from './spelling.ts';

function parentOf(path: string): string | undefined {
  if (path === '/' || path === '') return undefined;
  const at = path.lastIndexOf('/');
  return at <= 0 ? '/' : path.slice(0, at);
}

export class PathMap<V> {
  private readonly values = new Map<string, V>();
  private readonly children = new Map<string, Set<string>>();

  get size(): number {
    return this.values.size;
  }

  has(path: string): boolean {
    return this.values.has(path);
  }

  get(path: string): V | undefined {
    return this.values.get(path);
  }

  keys(): IterableIterator<string> {
    return this.values.keys();
  }

  set(path: string, value: V): this {
    if (!this.values.has(path)) this.link(path);
    this.values.set(path, value);
    return this;
  }

  delete(path: string): boolean {
    if (!this.values.delete(path)) return false;
    this.prune(path);
    return true;
  }

  subtree(root: string): string[] {
    const out: string[] = [];
    const stack = [root];
    for (let path = stack.pop(); path !== undefined; path = stack.pop()) {
      if (this.values.has(path)) out.push(path);
      const below = this.children.get(path);
      if (below) for (const child of below) stack.push(child);
    }
    return out;
  }

  entries(): IterableIterator<[string, V]> {
    return this.values.entries();
  }

  deleteTree(root: string): void {
    const stack = [root];
    for (let path = stack.pop(); path !== undefined; path = stack.pop()) {
      this.values.delete(path);
      const below = this.children.get(path);
      if (below)
        for (const child of below) {
          this.left(child);
          stack.push(child);
        }
      this.children.delete(path);
    }
    this.prune(root);
  }

  forgetTree(root: string): void {
    this.deleteTree(root);
  }

  spellings(_root: string): string[] {
    return [];
  }

  clear(): void {
    this.values.clear();
    this.children.clear();
  }

  protected holds(path: string): boolean {
    return this.values.has(path) || this.children.has(path);
  }

  protected joined(_path: string): void {}

  protected left(_path: string): void {}

  private link(path: string): void {
    for (let child = path, parent = parentOf(path); parent !== undefined; ) {
      const set = this.children.get(parent);
      if (set?.has(child)) return;
      this.joined(child);
      if (set) set.add(child);
      else this.children.set(parent, new Set([child]));
      child = parent;
      parent = parentOf(parent);
    }
  }

  private prune(path: string): void {
    for (let child = path, parent = parentOf(path); parent !== undefined; ) {
      if (this.values.has(child) || this.children.has(child)) return;
      const set = this.children.get(parent);
      if (set?.delete(child)) this.left(child);
      if (set && set.size > 0) return;
      this.children.delete(parent);
      child = parent;
      parent = parentOf(parent);
    }
  }
}

export class SpelledMap<V> extends PathMap<V> {
  private readonly spelled = new Map<string, string | Set<string>>();

  override spellings(root: string): string[] {
    const plain = anySpelling(root);
    const known = this.spelled.get(plain) ?? [];
    return [plain, ...(typeof known === 'string' ? [known] : known)].filter(
      (at) => at !== root && this.holds(at)
    );
  }

  override forgetTree(root: string): void {
    for (const tree of [root, ...this.spellings(root)]) this.deleteTree(tree);
  }

  override clear(): void {
    super.clear();
    this.spelled.clear();
  }

  protected override joined(path: string): void {
    const plain = anySpelling(path);
    if (plain === path) return;
    const known = this.spelled.get(plain);
    if (known === undefined) this.spelled.set(plain, path);
    else if (typeof known === 'string') this.spelled.set(plain, new Set([known, path]));
    else known.add(path);
  }

  protected override left(path: string): void {
    const plain = anySpelling(path);
    const known = this.spelled.get(plain);
    if (known === path) this.spelled.delete(plain);
    else if (known instanceof Set && known.delete(path) && known.size === 0)
      this.spelled.delete(plain);
  }
}
