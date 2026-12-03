import { overPath } from '../fs/limits.ts';
import { fsError } from '../fs/types.ts';
import type { OpenFile } from './fd-table.ts';
import type { OpenDirectory } from './open-directory.ts';
import type { SpawnOperand, SpawnPurpose } from './spawn-setup.ts';

export interface SpawnHold {
  file: OpenFile;
  dir: OpenDirectory;
}
export interface SpawnLookup extends SpawnHold {
  base: string;
  tail: string;
  raw: string;
  purpose: SpawnPurpose;
}

export class SpawnCwd {
  private cwd: string;
  held: SpawnHold | undefined;
  moved = false;
  private pending: SpawnLookup | undefined;
  private readonly parent: (dir: OpenDirectory, signal?: AbortSignal) => Promise<SpawnHold>;
  private readonly search: (dir: OpenDirectory) => Promise<void>;
  constructor(cwd: string, parent: SpawnCwd['parent'], search: SpawnCwd['search']) {
    this.cwd = cwd;
    this.parent = parent;
    this.search = search;
  }
  get path() {
    return this.held?.dir.meta.dir ?? this.cwd;
  }
  async change(path: string, held?: SpawnHold) {
    const previous = this.held;
    this.held = held;
    this.cwd = path;
    this.moved = true;
    await previous?.file.release();
  }
  async operand(raw: string, purpose: SpawnPurpose, signal?: AbortSignal): Promise<SpawnOperand> {
    await this.clear();
    if (!raw || raw.startsWith('/') || raw.includes('\0')) throw fsError('EINVAL', raw);
    if (overPath(raw)) throw fsError('ENAMETOOLONG', raw);
    if (!this.held) return { base: this.path, tail: raw };
    let hold = { ...this.held, file: this.held.file.retain() };
    let tail = raw.replace(/^(?:\.\/+)+/, '');
    try {
      await this.search(hold.dir);
      while (hold.dir.meta.detached && /^(?:\.\.)($|\/)/.test(tail)) {
        const up = await this.parent(hold.dir, signal);
        await hold.file.release();
        hold = up;
        tail = tail
          .slice(2)
          .replace(/^\/+/, '')
          .replace(/^(?:\.\/+)*/, '');
      }
      if (tail === '.') tail = '';
      if (purpose === 'exec' && tail && raw.includes('/') && !tail.includes('/'))
        tail = `./${tail}`;
      const base = tail ? await hold.dir.current() : hold.dir.meta.dir;
      this.pending = { ...hold, base, tail, raw, purpose };
      return { base, tail, held: true };
    } catch (err) {
      await hold.file.release();
      throw err;
    }
  }
  lookup(purpose: SpawnPurpose, raw?: string) {
    const found = this.pending;
    if (!found || found.purpose !== purpose || (raw !== undefined && raw !== found.raw))
      throw fsError('EINVAL', 'spawn operand');
    return found;
  }
  executable(file: string): OpenDirectory | undefined {
    const p = this.pending;
    if (p?.purpose !== 'exec' || p.dir === this.held?.dir) return;
    if (!file.startsWith('/') && file !== p.tail) throw fsError('EINVAL', file);
    return p.dir;
  }
  async select() {
    const p = this.lookup('chdir');
    if (p.tail) throw fsError('EINVAL', p.tail);
    await this.change(p.base, { file: p.file.retain(), dir: p.dir });
    await this.clear();
  }
  private async clear() {
    const p = this.pending;
    this.pending = undefined;
    await p?.file.release();
  }
  async close() {
    await this.clear();
    await this.held?.file.release();
    this.held = undefined;
  }
}
