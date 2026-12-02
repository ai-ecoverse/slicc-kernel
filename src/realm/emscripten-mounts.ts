import type { SyncFsPosixBridge } from './sync-fs-wire.ts';

const FIXED_DIRS = ['/tmp', '/home', '/usr', '/bin', '/dev/shm'];

export function emscriptenMountDirs(fs: Pick<SyncFsPosixBridge, 'stat'>): string[] {
  const dirs: string[] = [];
  for (const dir of FIXED_DIRS) {
    try {
      if (fs.stat(dir).isDirectory) dirs.push(dir);
    } catch {}
  }
  return dirs;
}
