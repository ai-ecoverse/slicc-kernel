export const SHM = '/dev/shm';

export function inShm(path: string): boolean {
  return path === SHM || path.startsWith(`${SHM}/`);
}

export function inDevTree(path: string): boolean {
  if (path.startsWith(`${SHM}/`)) return false;
  return path === '/dev' || path.startsWith('/dev/');
}

const GENERATED =
  /^\/dev\/(?:std(?:in|out|err)|fd|null|zero|full|u?random|tty(?:(?:USB|ACM)?\d+)?|ptmx|pts|sealed|clipboard|embedder|serial)(?:\/|$)/;

export function generatedDev(path: string): boolean {
  return path.startsWith('/dev/') && GENERATED.test(path);
}

export function inSys(path: string): boolean {
  return path === '/sys' || path.startsWith('/sys/');
}

export function heldDirectoryPath(path: string): boolean {
  return !inDevTree(path) && !inSys(path) && path !== '/proc' && !path.startsWith('/proc/');
}

export function devRemoval(
  path: string,
  cred: Readonly<{ euid: number }> | undefined
): 'EACCES' | 'EPERM' | 'EBUSY' | 'EROFS' | undefined {
  if (inSys(path)) return 'EROFS';
  if (!inDevTree(path)) return undefined;
  if (cred && cred.euid !== 0) return 'EACCES';
  return path === '/dev' ? 'EBUSY' : 'EPERM';
}

export function devCreation(
  path: string,
  cred: Readonly<{ euid: number }> | undefined
): 'EACCES' | 'EPERM' | 'EROFS' | undefined {
  if (path === '/proc' || path.startsWith('/proc/') || inSys(path)) return 'EROFS';
  if (path === '/dev' || !inDevTree(path)) return undefined;
  return cred && cred.euid !== 0 ? 'EACCES' : 'EPERM';
}
