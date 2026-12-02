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
  currentPath?: string;
  sliccFchdir?(fd: number): void;
  sliccHeldCwd?(): string;
  sliccCwdGone?(): boolean;
  sliccCwdParent?(): { root: string; id: string };
}

export function holdingCwd(
  Fs: HeldCwdFs,
  held: HeldCwd,
  chdirred: (path: string, fd?: number) => HeldCwdReply
): void {
  const { chdir, cwd } = Fs;
  if (!chdir || !cwd) return;
  const current = (): string => {
    const path = cwd.call(Fs);
    const renamed = held.path;
    if (renamed === undefined || renamed === path) return path;
    if (Fs.currentPath !== undefined) Fs.currentPath = renamed;
    else chdir.call(Fs, renamed);
    return cwd.call(Fs);
  };
  Fs.sliccHeldCwd = () => (held.alive() ? current() : cwd.call(Fs));
  Fs.sliccCwdGone = () => !held.alive();
  Fs.cwd = () => (held.alive() ? current() : `${cwd.call(Fs)}${DELETED}`);
  Fs.sliccFchdir = (fd) => {
    const reply = chdirred('', fd);
    if (reply.path === undefined) throw new Error('missing held cwd');
    Fs.currentPath = reply.path;
    held.moved(reply, reply.path);
  };
  Fs.chdir = (path: string) => {
    chdir.call(Fs, path);
    held.moved(chdirred(cwd.call(Fs)));
  };
}
