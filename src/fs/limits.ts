export const PATH_MAX = 4096;
const NAME_MAX = 255;
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
const encoder = new TextEncoder();

export function overLimits(bytes: Uint8Array): boolean {
  if (bytes.length >= PATH_MAX) return true;
  let size = 0;
  for (const b of bytes) {
    size = b === 47 ? 0 : size + 1;
    if (size > NAME_MAX) return true;
  }
  return false;
}

export function pathText(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}

export function fitsPath(path: string): boolean {
  return !overLimits(encoder.encode(path));
}

export interface SearchPath {
  directories: string[];
  tooLong: boolean;
}

export function searchPath(bytes: Uint8Array, nameSize: number): SearchPath {
  const directories: string[] = [];
  let start = 0;
  while (start <= bytes.length) {
    const colon = bytes.indexOf(58, start);
    const dir = bytes.subarray(start, colon < 0 ? bytes.length : colon);
    if (overLimits(dir) || dir.length + Number(dir.length !== 0) + nameSize >= PATH_MAX) {
      return { directories, tooLong: true };
    }
    directories.push(pathText(dir));
    if (colon < 0) break;
    start = colon + 1;
  }
  return { directories, tooLong: false };
}
