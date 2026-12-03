import { overPath } from '../fs/limits.ts';
import { fsError } from '../fs/types.ts';
import type { HeldCwd, HeldCwdReply } from '../kernel/held-cwd.ts';
import { DEPARTED_PARENT } from './sync-fs-wire.ts';

export function parentStep(path: string): boolean {
  return path.startsWith('.') && !overPath(path) && /^(?:\.\/+)*\.\.(?:\/+\.)*\/*$/.test(path);
}

export function departedPath(path: string, parent: () => string | undefined): string | undefined {
  const head = /^(?:\.\/+)*\.\.(?=\/|$)/.exec(path);
  if (!head) return undefined;
  const root = parent();
  return root === undefined
    ? undefined
    : root.replace(/\/$/, '') + path.slice(head[0].length) || '/';
}

export function cwdOperand(
  cwd: string,
  held: HeldCwd | undefined,
  path: string,
  parent: () => string
): string {
  if (path.startsWith('/')) return path;
  if (held && !held.alive()) {
    const name = departedPath(path, parent);
    if (name === undefined) throw fsError('ENOENT', path);
    return name;
  }
  return (held?.path ?? cwd).replace(/\/$/, '') + '/' + path;
}

export interface HeldCwdFs {
  ErrnoError: new (errno: number) => Error;
  sliccCwdOperand?(path: string): string;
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
  let adopted = false;
  const current = (): string => {
    const path = cwd.call(Fs);
    const renamed = held.path;
    if (renamed === undefined || renamed === path) return path;
    if (Fs.currentPath !== undefined) Fs.currentPath = renamed;
    else if (!adopted) chdir.call(Fs, renamed);
    if (adopted) return renamed;
    return cwd.call(Fs);
  };
  Fs.sliccHeldCwd = () => (held.alive() ? current() : (held.path ?? cwd.call(Fs)));
  Fs.sliccCwdGone = () => !held.alive();
  Fs.sliccCwdOperand = (path) => {
    if (path.startsWith('/') || held.alive()) return path;
    const name = departedPath(path, () => Fs.sliccCwdParent?.().root);
    if (name === undefined) throw new Fs.ErrnoError(44);
    return name;
  };
  Fs.cwd = () => {
    if (!held.alive()) throw new Fs.ErrnoError(44);
    return current();
  };
  Fs.sliccFchdir = (fd) => {
    const reply = chdirred('', fd);
    if (reply.path === undefined) throw new Error('missing held cwd');
    Fs.currentPath = reply.path;
    adopted = held.moved(reply, reply.path);
  };
  Fs.chdir = (path: string) => {
    if (parentStep(path) && !held.alive()) {
      const reply = chdirred('..', DEPARTED_PARENT);
      if (reply.path === undefined || !held.moved(reply, reply.path)) throw new Fs.ErrnoError(44);
      adopted = true;
      if (held.alive()) current();
      return;
    }
    chdir.call(Fs, path);
    held.moved(chdirred(cwd.call(Fs)));
    adopted = false;
  };
}
