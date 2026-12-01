import { permits, W_OK } from '../fs/access.ts';
import { deny, type Guard } from '../fs/dac.ts';
import type { Perm } from '../fs/types.ts';

export interface TimesUpdate {
  atimeMs?: number | null;
  mtimeMs?: number | null;
  now?: boolean;
}

export class InodeTimes {
  atimeMs: number;
  mtimeMs: number;
  ctimeMs: number;

  constructor(now = Date.now()) {
    this.atimeMs = this.mtimeMs = this.ctimeMs = now;
  }

  update(change: TimesUpdate, owner: Perm, path: string, guard?: Guard): void {
    if (change.atimeMs == null && change.mtimeMs == null) return;
    if (guard && guard.cred.euid !== 0 && guard.cred.euid !== owner.uid) {
      if (!change.now) deny(guard, 'futimens', path, 'EPERM');
      else if (!permits(guard.cred, owner, W_OK, false)) deny(guard, 'futimens', path);
    }
    const now = Date.now();
    if (change.atimeMs != null) this.atimeMs = change.now ? now : change.atimeMs;
    if (change.mtimeMs != null) this.mtimeMs = change.now ? now : change.mtimeMs;
    this.ctimeMs = now;
  }
}
