import type { HeldCwd, HeldCwdReply } from '../kernel/held-cwd.ts';

export const DELETED = ' (deleted)';

export const relativeHere = (path: string): boolean =>
  !path.startsWith('/') && path.split('/')[0] !== '..';

export function cwdFor(cwd: string, held: HeldCwd | undefined, path: string): string {
  if (!held || path.startsWith('/')) return cwd;
  if (!held.alive()) return relativeHere(path) ? `${cwd}${DELETED}` : cwd;
  return held.path ?? cwd;
}

export interface HeldCwdFs {
  chdir?(path: string): void;
  cwd?(): string;
  sliccHeldCwd?(): string;
  sliccCwdGone?(): boolean;
}

export function holdingCwd(
  Fs: HeldCwdFs,
  held: HeldCwd,
  chdirred: (path: string) => HeldCwdReply
): void {
  const { chdir, cwd } = Fs;
  if (!chdir || !cwd) return;
  const current = (): string => {
    const path = cwd.call(Fs);
    const renamed = held.path;
    if (renamed === undefined || renamed === path) return path;
    try {
      chdir.call(Fs, renamed);
    } catch {
      return path;
    }
    return cwd.call(Fs);
  };
  Fs.sliccHeldCwd = () => (held.alive() ? current() : cwd.call(Fs));
  Fs.sliccCwdGone = () => !held.alive();
  Fs.cwd = () => (held.alive() ? current() : `${cwd.call(Fs)}${DELETED}`);
  Fs.chdir = (path: string) => {
    chdir.call(Fs, path);
    held.moved(chdirred(cwd.call(Fs)));
  };
}
