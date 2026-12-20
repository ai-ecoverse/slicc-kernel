import { MAX_LINKS } from './limits.ts';

interface Walk {
  done: string[];
  todo: string[];
  hops: number;
}

function start(path: string): Walk {
  return { done: [], todo: path.split('/').filter((p) => p !== ''), hops: 0 };
}

function next(walk: Walk): string | undefined {
  while (walk.todo.length > 0) {
    const part = walk.todo.shift() as string;
    if (part === '.') continue;
    if (part === '..') {
      walk.done.pop();
      continue;
    }
    return part;
  }
  return undefined;
}

function lexical(path: string): string {
  const walk = start(path);
  for (let part = next(walk); part !== undefined; part = next(walk)) walk.done.push(part);
  return `/${walk.done.join('/')}`;
}

function rest(walk: Walk, part: string): string {
  return lexical(`/${[...walk.done, part, ...walk.todo].join('/')}`);
}

function follow(walk: Walk, target: string): boolean {
  if (++walk.hops > MAX_LINKS) return false;
  if (target.startsWith('/')) walk.done.length = 0;
  walk.todo = [...target.split('/').filter((p) => p !== ''), ...walk.todo];
  return true;
}

export interface LinkReader {
  lstat(path: string): { isSymbolicLink?: boolean };
  readlink(path: string, follow?: boolean): string;
}

export function physicalPath(fs: LinkReader, path: string): string {
  const walk = start(path);
  for (let part = next(walk); part !== undefined; part = next(walk)) {
    const at = `/${[...walk.done, part].join('/')}`;
    let target: string | undefined;
    try {
      target = fs.lstat(at).isSymbolicLink ? fs.readlink(at, true) : undefined;
    } catch {
      return rest(walk, part);
    }
    if (target === undefined) walk.done.push(part);
    else if (!follow(walk, target)) {
      throw Object.assign(new Error('too many levels of symbolic links'), { code: 'ELOOP' });
    }
  }
  return `/${walk.done.join('/')}`;
}

export function physicalLeaf(fs: LinkReader, path: string): string | undefined {
  const walk = start(path);
  for (let part = next(walk); part !== undefined; part = next(walk)) {
    const at = `/${[...walk.done, part].join('/')}`;
    let target: string | undefined;
    try {
      target = fs.lstat(at).isSymbolicLink ? fs.readlink(at, true) : undefined;
    } catch {
      const tail = walk.todo;
      return tail.some((p) => p === '.' || p === '..') ? undefined : [at, ...tail].join('/');
    }
    if (target === undefined) walk.done.push(part);
    else if (!follow(walk, target)) return undefined;
  }
  return `/${walk.done.join('/')}`;
}

export interface AsyncLinkReader {
  lstat(path: string): Promise<{ isSymbolicLink?: boolean; isDirectory?: boolean }>;
  readlink(path: string): Promise<string>;
}

export async function physicalPathAsync(
  fs: AsyncLinkReader,
  path: string,
  strict = false,
  parentHops = 0
): Promise<string> {
  const walk = start(path);
  walk.hops = parentHops;
  for (let part = next(walk); part !== undefined; part = next(walk)) {
    const at = `/${[...walk.done, part].join('/')}`;
    let target: string | undefined;
    try {
      const st = await fs.lstat(at);
      if (st.isSymbolicLink) {
        target = await fs.readlink(at);
      } else if (strict && walk.todo.length && !st.isDirectory) {
        throw Object.assign(new Error(at), { code: 'ENOTDIR' });
      }
    } catch (err) {
      if (strict && ((err as { code?: string }).code !== 'ENOENT' || walk.todo.includes('..')))
        throw err;
      return rest(walk, part);
    }
    if (target === undefined) walk.done.push(part);
    else if (!follow(walk, target)) {
      if (strict) throw Object.assign(new Error(path), { code: 'ELOOP' });
      return lexical(path);
    }
  }
  return `/${walk.done.join('/')}`;
}

export async function enteredAsync(
  fs: AsyncLinkReader,
  path: string,
  followLast: boolean,
  inside: (path: string) => boolean
): Promise<boolean> {
  const walk = start(path);
  for (let part = next(walk); part !== undefined; part = next(walk)) {
    const at = `/${[...walk.done, part].join('/')}`;
    if (inside(at)) return inside(rest(walk, part));
    if (!followLast && walk.todo.length === 0) return false;
    const st = await fs.lstat(at).catch(() => undefined);
    if (!st) return false;
    if (!st.isSymbolicLink) walk.done.push(part);
    else {
      const target = await fs.readlink(at).catch(() => undefined);
      if (target === undefined || !follow(walk, target)) return false;
    }
  }
  return false;
}
