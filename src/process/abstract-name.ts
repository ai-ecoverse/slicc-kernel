import { encodeName } from '../fs/name-bytes.ts';

export const SUN_PATH = 108;

export function isAbstract(path: string): boolean {
  return path.startsWith('\0');
}

export function socketBytes(path: string): Uint8Array {
  return isAbstract(path) ? abstractBytes(path) : encodeName(path).subarray(0, SUN_PATH - 1);
}

export function abstractBytes(path: string): Uint8Array {
  return encodeName(path).subarray(0, SUN_PATH);
}
