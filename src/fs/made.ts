import { type FsStat, HIDDEN_BITS } from './types.ts';

const MAX_MADE = 1024;

const idOf = ({ dev, ino }: FsStat): string => `${dev}:${ino}`;

export class Made {
  private readonly ids = new Set<string>();

  add(st: FsStat): void {
    for (const oldest of this.ids) {
      if (this.ids.size < MAX_MADE) break;
      this.ids.delete(oldest);
    }
    this.ids.add(idOf(st));
  }

  has(st: FsStat): boolean {
    return st[HIDDEN_BITS] !== undefined && this.ids.has(idOf(st));
  }
}
