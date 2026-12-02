export class PrivateRename {
  private active = 0;
  private drained?: PromiseWithResolvers<void>;
  private barrier?: PromiseWithResolvers<void>;

  async enter(): Promise<() => void> {
    while (this.barrier) await this.barrier.promise;
    this.active++;
    return () => {
      if (--this.active === 0) this.drained?.resolve();
    };
  }

  async exclusive<T>(run: () => Promise<T>): Promise<T> {
    while (this.barrier) await this.barrier.promise;
    const barrier = Promise.withResolvers<void>();
    this.barrier = barrier;
    try {
      if (this.active) {
        this.drained = Promise.withResolvers<void>();
        await this.drained.promise;
      }
      return await run();
    } finally {
      this.drained = undefined;
      this.barrier = undefined;
      barrier.resolve();
    }
  }
}
