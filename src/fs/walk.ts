import { MAX_LINKS } from './limits.ts';
import { fsError } from './types.ts';

export interface LinkReader {
  readlink?(path: string): Promise<string>;
  lstat?(path: string): Promise<unknown>;
}

export function parentOf(path: string): string {
  return path.slice(0, path.lastIndexOf('/')) || '/';
}

async function mustBeDir(fs: LinkReader, path: string): Promise<void> {
  if (!fs.lstat) return;
  const st = await fs.lstat(path);
  if ((st as { isDirectory?: boolean }).isDirectory !== true) throw fsError('ENOTDIR', path);
}

async function linkOf(fs: LinkReader, path: string): Promise<string | undefined> {
  return fs.readlink?.(path).catch(() => undefined);
}

interface Budget {
  hops: number;
}

export function realDir(
  fs: LinkReader,
  dir: string,
  budget: Budget = { hops: 0 }
): Promise<string> {
  return walkDir(
    dir,
    async (next, beforeParent) => {
      const link = await linkOf(fs, next);
      if (link === undefined && beforeParent) await mustBeDir(fs, next);
      return link;
    },
    budget
  );
}

export async function walkDir(
  dir: string,
  visit: (path: string, beforeParent: boolean) => Promise<string | undefined>,
  budget: Budget = { hops: 0 }
): Promise<string> {
  const queue = dir.split('/').filter(Boolean);
  let at = '/';
  while (queue.length > 0) {
    const part = queue.shift() as string;
    if (part === '.') continue;
    if (part === '..') {
      at = parentOf(at);
      continue;
    }
    const next = at === '/' ? `/${part}` : `${at}/${part}`;
    const link = await visit(next, queue.find((p) => p !== '.') === '..');
    if (link === undefined) {
      at = next;
      continue;
    }
    if (budget.hops >= MAX_LINKS) throw fsError('ELOOP', dir);
    budget.hops++;
    queue.unshift(...link.split('/').filter(Boolean));
    if (link.startsWith('/')) at = '/';
  }
  return at;
}

export function askedPath(cwd: string, file: string): string {
  const path = file.startsWith('/') ? file : joinName(cwd, file);
  return `/${path
    .split('/')
    .filter((part) => part !== '' && part !== '.')
    .join('/')}`;
}

export function joinName(dir: string, name: string): string {
  return dir === '/' ? `/${name}` : `${dir}/${name}`;
}

export async function realTarget(fs: LinkReader, path: string): Promise<string> {
  const budget: Budget = { hops: 0 };
  let dir = await realDir(fs, parentOf(path), budget);
  let name = path.slice(path.lastIndexOf('/') + 1);
  for (;;) {
    const link = await linkOf(fs, joinName(dir, name));
    if (link === undefined) break;
    if (budget.hops >= MAX_LINKS) throw fsError('ELOOP', path);
    budget.hops++;
    const target = link.startsWith('/') ? link : joinName(dir, link);
    dir = await realDir(fs, parentOf(target), budget);
    name = target.slice(target.lastIndexOf('/') + 1);
  }
  return joinName(dir, name);
}
