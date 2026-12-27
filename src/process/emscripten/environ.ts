import type { EmContext } from './context.ts';

export class Environ {
  private at: number | undefined;
  private stackBase = 0;
  private readonly ctx: EmContext;

  constructor(ctx: EmContext) {
    this.ctx = ctx;
  }

  private stackTop(): number {
    return this.ctx.exports().emscripten_stack_get_current?.() ?? 0;
  }

  starting(): void {
    this.stackBase = this.stackTop();
  }

  filled(envp: number): void {
    const words = new Int32Array(this.ctx.exports().memory.buffer, 0, envp >>> 2);
    const top = this.stackTop();
    const found: number[] = [];
    for (let i = words.indexOf(envp | 0); i >= 0; i = words.indexOf(envp | 0, i + 1)) {
      const at = i * 4;
      if (at < top || at >= this.stackBase) found.push(at);
    }
    this.at = found.length === 1 ? found[0] : undefined;
  }

  current(): number | undefined {
    return this.at === undefined ? undefined : this.ctx.mem.view().getUint32(this.at, true);
  }
}
