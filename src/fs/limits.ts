import { nameSize } from './name-bytes.ts';

export const PATH_MAX = 4096;
export const MAX_LINKS = 40;
export const NAME_MAX = 255;

export const storedSize = nameSize;

function over(text: string, max: number): boolean {
  return text.length > 2 * max || (text.length > max / 3 && storedSize(text) > max);
}

export function overPath(path: string): boolean {
  return over(path, PATH_MAX - 1);
}

export function overName(part: string): boolean {
  return over(part, NAME_MAX);
}

export function longParent(path: string): string | undefined {
  if (path.length <= NAME_MAX / 3) return undefined;
  let start = 0;
  for (const part of path.split('/')) {
    if (overName(part)) {
      return path.slice(0, start);
    }
    start += part.length + 1;
  }
  return undefined;
}
