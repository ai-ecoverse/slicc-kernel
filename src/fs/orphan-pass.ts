type Tree = { from: string; to: string };

export function crossesReplay(path: string, tree: Tree): boolean {
  return (
    path === tree.from ||
    path.startsWith(tree.from + '/') ||
    path === tree.to ||
    path.startsWith(tree.to + '/')
  );
}

export class OrphanPass {
  private current?: Tree;
  private changed = Promise.withResolvers<{ error: unknown } | undefined>();

  dispatch(tree: Tree): void {
    this.current = tree;
    const before = this.changed;
    this.changed = Promise.withResolvers<{ error: unknown } | undefined>();
    before.resolve(undefined);
  }

  end(failed?: { error: unknown }): void {
    this.changed.resolve(failed);
  }

  blocked(paths: string[]): Promise<void> | undefined {
    const tree = this.current;
    if (tree && !paths.some((p) => crossesReplay(p, tree))) return undefined;
    return this.changed.promise.then((failed) => {
      if (failed) throw failed.error;
    });
  }
}
