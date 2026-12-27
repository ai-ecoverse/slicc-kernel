export const SUN_PATH = 108;

export function isAbstract(path: string): boolean {
  return path.startsWith('\0');
}

export function abstractBytes(path: string): Uint8Array {
  return new TextEncoder().encode(path).subarray(0, SUN_PATH);
}
