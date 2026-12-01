export const PATH_MAX = 4096;
export const NAME_MAX = 255;
const encoder = new TextEncoder();

export function storedSize(text: string): number {
  return encoder.encode(text).length;
}

export function longParent(path: string): string | undefined {
  let start = 0;
  for (const part of path.split('/')) {
    if (part.length > NAME_MAX || (part.length > NAME_MAX / 3 && storedSize(part) > NAME_MAX)) {
      return path.slice(0, start);
    }
    start += part.length + 1;
  }
  return undefined;
}
