import { permits, permOf, trustedLink, W_OK, X_OK } from './access.ts';
import { deny, type Guard, need, realIds } from './dac.ts';
import { NAME_MAX, storedSize } from './limits.ts';
import { fsError } from './types.ts';
import { joinName, parentOf } from './walk.ts';

const VIRTUAL_ROOTS = new Set(['/dev', '/proc', '/sys']);

async function child(g: Guard, dir: string, name: string): Promise<string> {
  const st = await g.fs.stat(dir);
  if (!st.isDirectory) throw fsError('ENOTDIR', dir);
  if (!name) return dir;
  if (!permits(g.cred, permOf(st), X_OK, true)) deny(g, 'access', dir);
  if (name === '.') return dir;
  if (name === '..') return parentOf(dir);
  if (storedSize(name) > NAME_MAX) throw fsError('ENAMETOOLONG', name);
  return joinName(dir, name);
}

function components(path: string): string[] {
  const out = path.split('/').filter(Boolean);
  if (path.endsWith('/')) out.push('');
  return out;
}

function accessStart(path: string, held?: string): string {
  return held && (path === held || path.startsWith(held + '/')) ? held : '/';
}

export async function checkPathAccess(
  given: Guard,
  dir: string,
  raw: string,
  mode: number,
  effective: boolean,
  nofollow: boolean
): Promise<true | string> {
  if (!raw) throw fsError('ENOENT', raw);
  if (mode & ~7) throw fsError('EINVAL', raw);
  const g = effective ? given : { ...given, cred: realIds(given.cred) };
  const path = raw.startsWith('/') ? raw : joinName(dir, raw);
  const start = accessStart(path, g.start);
  const todo = components(path.slice(start === '/' ? 0 : start.length));
  let at = start;
  let links = 0;
  while (todo.length) {
    const name = todo.shift() as string;
    const next = await child(g, at, name);
    if (VIRTUAL_ROOTS.has(next)) return [next, ...todo].join('/');
    const st = await g.fs.lstat(next);
    if (st.isSymbolicLink && (todo.length || !nofollow)) {
      if (!trustedLink(permOf(st), g.links)) deny(g, 'follow', next);
      if (++links > 40) throw fsError('ELOOP', raw);
      const target = await g.fs.readlink(next);
      if (target.startsWith('/')) at = '/';
      todo.unshift(...components(target));
    } else at = next;
  }
  const st = await (nofollow ? g.fs.lstat(at) : g.fs.stat(at));
  if (mode & W_OK && st.readonly) throw fsError('EROFS', at);
  await need(g, 'access', at, mode, { follow: !nofollow });
  return true;
}
