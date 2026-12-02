import { fsError } from '../fs/types.ts';
import type { HeldCwd, HeldCwdReply } from '../kernel/held-cwd.ts';

const relativeHere = (path: string): boolean =>
  !path.startsWith('/') && path.split('/')[0] !== '..';

export function cwdFor(cwd: string, held: HeldCwd | undefined, path: string): string {
  if (!held || path.startsWith('/')) return cwd;
  if (!held.alive()) {
    if (relativeHere(path)) throw fsError('ENOENT', path);
    return cwd;
  }
  return held.path ?? cwd;
}

export interface HeldCwdFs {
  ErrnoError: new (errno: number) => Error;
  sliccCwdOperand?(path: string): string;
  chdir?(path: string): void;
  cwd?(): string;
  sliccHeldCwd?(): string;
  sliccCwdGone?(): boolean;
  sliccCwdParent?(): { root: string; id: string };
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
    chdir.call(Fs, renamed);
    return cwd.call(Fs);
  };
  Fs.sliccHeldCwd = () => (held.alive() ? current() : cwd.call(Fs));
  Fs.sliccCwdGone = () => !held.alive();
  Fs.sliccCwdOperand = (path) => {
    if (path.startsWith('/') || held.alive()) return path;
    if (relativeHere(path)) throw new Fs.ErrnoError(44);
    const parent = Fs.sliccCwdParent?.();
    if (!parent) throw new Fs.ErrnoError(44);
    return parent.root.replace(/\/$/, '') + path.slice(2) || '/';
  };
  Fs.cwd = () => {
    if (!held.alive()) throw new Fs.ErrnoError(44);
    return current();
  };
  Fs.chdir = (path: string) => {
    chdir.call(Fs, path);
    held.moved(chdirred(cwd.call(Fs)));
  };
}
