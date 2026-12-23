import type { HeldCwd } from '../kernel/held-cwd.ts';

export interface StartupCwdFs {
  filesystems: object;
  mkdir?(path: string, mode?: number): unknown;
  rmdir?(path: string): void;
  mount(type: never, opts: object, mountpoint: string): unknown;
  unmount?(path: string): void;
  chdir(path: string): void;
  sliccCwdGone?(): boolean;
}

export function enterStartupCwd(
  Fs: StartupCwdFs,
  path: string,
  held: Pick<HeldCwd, 'alive' | 'path'> | undefined
): () => void {
  if (held) Fs.sliccCwdGone = () => !held.alive();
  if (held && !held.alive()) return () => {};
  const memfs = (Fs.filesystems as { MEMFS?: never }).MEMFS;
  if (!memfs || !Fs.mkdir || !Fs.rmdir || !Fs.unmount) return () => {};
  let made: string | undefined;
  let mounted = false;
  let at = '';
  try {
    for (const name of (held?.path ?? path).split('/').filter(Boolean)) {
      at += `/${name}`;
      if (!made && exists(Fs, at)) continue;
      Fs.mkdir(at);
      if (made) continue;
      made = at;
      Fs.mount(memfs, {}, at);
      mounted = true;
    }
    Fs.chdir(at || '/');
  } catch {
    Fs.chdir('/');
  }
  return () => {
    Fs.chdir('/');
    if (!made) return;
    if (mounted) Fs.unmount!(made);
    Fs.rmdir!(made);
  };
}

function exists(Fs: StartupCwdFs, path: string): boolean {
  try {
    Fs.chdir(path);
    return true;
  } catch {
    return false;
  }
}
