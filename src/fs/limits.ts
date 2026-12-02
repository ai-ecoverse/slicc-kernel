export const PATH_MAX = 4096;
export const MAX_LINKS = 40;
export const NAME_MAX = 255;
const encoder = new TextEncoder();

export function storedSize(text: string): number {
  return encoder.encode(text).length;
}

export function overPath(path: string): boolean {
  return (
    path.length >= PATH_MAX || (path.length > (PATH_MAX - 1) / 3 && storedSize(path) >= PATH_MAX)
  );
}

export function overName(part: string): boolean {
  return part.length > NAME_MAX || (part.length > NAME_MAX / 3 && storedSize(part) > NAME_MAX);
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
