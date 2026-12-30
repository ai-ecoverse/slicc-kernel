import type { Cred } from '../kernel/cred.ts';
import { chain, inGroup } from './owners.ts';
import { type FsStat, fsError, type KernelFs, type Perm, UNSETTLED } from './types.ts';

import { joinName, parentOf } from './walk.ts';

export type { Perm };

type AccessFs = Pick<KernelFs, 'ancestry' | 'lstat' | 'stat' | 'readlink'>;

export const R_OK = 4;
export const W_OK = 2;
export const X_OK = 1;

const MAX_LINKS = 40;
const S_ISVTX = 0o1000;

export interface Walked {
  path: string;
  perm: Perm | undefined;
  denied?: string;
  missing?: boolean;
  link?: true;
  content?: string;
  links?: readonly string[];
}

export const OWN_BITS = 0o7700;

export function permOf(st: FsStat, link?: string): Perm {
  return {
    uid: st.uid ?? 0,
    gid: st.gid ?? 0,
    mode: st.mode & (st[UNSETTLED] ? OWN_BITS : 0o7777),
    ...(link !== undefined ? { link } : {}),
  };
}

export function permits(cred: Readonly<Cred>, perm: Perm, want: number, directory = true): boolean {
  const mode = perm.mode ?? (directory ? 0o755 : 0o644);
  if (cred.euid === 0) return (want & X_OK) === 0 || directory || (mode & 0o111) !== 0;
  const shift = cred.euid === perm.uid ? 6 : inGroup(cred, perm.gid) ? 3 : 0;
  return ((mode >> shift) & want) === want;
}

export function sticky(cred: Readonly<Cred>, dir: Perm, entry: Perm | undefined): boolean {
  if (cred.euid === 0 || ((dir.mode ?? 0) & S_ISVTX) === 0) return true;
  return cred.euid === dir.uid || cred.euid === (entry ?? dir).uid;
}

export async function ancestryOf(fs: AccessFs, path: string): Promise<Array<Perm | undefined>> {
  if (fs.ancestry) return fs.ancestry(path);
  const out: Array<Perm | undefined> = [];
  for (const at of chain(path)) {
    const st = await fs.lstat(at).catch(() => undefined);
    if (!st) break;
    out.push(permOf(st, st.isSymbolicLink ? await fs.readlink(at) : undefined));
  }
  return out;
}

class Perms {
  private readonly known = new Map<string, Perm | undefined>();
  private readonly fs: AccessFs;

  constructor(fs: AccessFs) {
    this.fs = fs;
  }

  async learn(path: string): Promise<void> {
    const names = chain(path);
    const perms = await ancestryOf(this.fs, path);
    for (let i = 0; i < names.length; i++) {
      const perm = perms[i];
      this.known.set(names[i] as string, perm);
      if (perm === undefined || perm.link !== undefined) break;
    }
  }

  async at(path: string): Promise<Perm | undefined> {
    if (!this.known.has(path)) await this.learn(path);
    return this.known.get(path);
  }
}

function parts(path: string): string[] {
  return path.split('/').filter((part) => part !== '' && part !== '.');
}

function steps(link: string): string[] {
  const names = link.split('/').filter((part) => part !== '');
  return link.endsWith('/') ? [...names, '.'] : names;
}

export function trustedLink(perm: Perm, links: number | undefined): boolean {
  return links === undefined || perm.uid === 0 || perm.uid === links;
}

function walkStart(path: string, held?: string): string {
  if (!held || held === '/') return '/';
  return path === held || path.startsWith(`${held}/`) ? held : '/';
}

async function climbed(
  fs: AccessFs,
  at: string,
  part: string,
  entered: string | undefined,
  path: string
): Promise<string> {
  if (at === entered && !(await fs.lstat(at)).isDirectory) throw fsError('ENOTDIR', path);
  return part === '..' ? parentOf(at) : at;
}

function beyond(at: string, names: readonly string[]): string {
  const rest = names.filter((name) => name !== '.');
  return rest.length > 0 ? joinName(at, rest.join('/')) : at;
}

export async function walk(
  fs: AccessFs,
  cred: Readonly<Cred>,
  path: string,
  follow: boolean,
  links?: number,
  start?: string
): Promise<Walked> {
  const perms = new Perms(fs);
  await perms.learn(path);
  let at = walkStart(path, start);
  const queue = parts(at === '/' ? path : path.slice(at.length));
  const passed: string[] = [];
  const found = (path: string, perm: Perm | undefined): Walked => ({
    path,
    perm,
    ...(passed.length > 0 && { links: passed }),
  });
  let entered: string | undefined;
  for (let hops = 0; queue.length > 0; ) {
    const part = queue.shift() as string;
    const dir = await perms.at(at);
    if (!dir) return { path: beyond(at, [part, ...queue]), perm: undefined };
    if (!permits(cred, dir, X_OK)) return { path, perm: undefined, denied: at };
    if (part === '..' || part === '.') {
      at = await climbed(fs, at, part, entered, path);
      entered = undefined;
      continue;
    }
    const next = joinName(at, part);
    const perm = await perms.at(next);
    const last = queue.length === 0;
    if (perm?.link !== undefined && (!last || follow)) {
      if (!trustedLink(perm, links)) return { path, perm: undefined, denied: next, link: true };
      if (++hops > MAX_LINKS) throw fsError('ELOOP', path);
      passed.push(next);
      queue.unshift(...steps(perm.link));
      if (perm.link.startsWith('/')) at = '/';
      continue;
    }
    if (last) return found(next, perm);
    entered = at = next;
  }
  return found(at, await perms.at(at));
}

export async function present(fs: AccessFs, path: string, directory: boolean): Promise<boolean> {
  const st = await fs.lstat(path).catch(() => undefined);
  return st !== undefined && (!directory || st.isDirectory);
}

export interface AccessOptions {
  start?: string | undefined;
  follow?: boolean;
  directory?: boolean;
  links?: number | undefined;
}

async function finalOf(
  fs: AccessFs,
  walked: Walked,
  want: number,
  options: AccessOptions
): Promise<[Perm, boolean]> {
  const perm = walked.perm as Perm;
  if (options.follow === false && perm.link !== undefined) {
    return [{ ...perm, mode: 0o777 }, false];
  }
  if ((want & X_OK) === 0 || options.directory !== undefined) {
    return [perm, options.directory !== false];
  }
  const look = options.follow === false ? fs.lstat : fs.stat;
  const st = await look.call(fs, walked.path).catch(() => undefined);
  return st ? [permOf(st), st.isDirectory] : [perm, false];
}

export async function access(
  fs: AccessFs,
  cred: Readonly<Cred>,
  path: string,
  want: number,
  options: AccessOptions = {}
): Promise<Walked> {
  const walked = await walk(fs, cred, path, options.follow !== false, options.links, options.start);
  if (walked.denied !== undefined) {
    const st = walked.link ? undefined : await fs.lstat(walked.denied).catch(() => undefined);
    if (walked.link || st?.isDirectory) return walked;
    if (st) throw fsError('ENOTDIR', path);
    return { path, perm: undefined, missing: true };
  }
  if (!walked.perm) return { ...walked, missing: true };
  const [perm, directory] = await finalOf(fs, walked, want, options);
  if (want === 0 || permits(cred, perm, want, directory)) return walked;
  if (await present(fs, walked.path, false)) return { ...walked, denied: walked.path };
  return { ...walked, missing: true };
}

export function refused(path: string, errno = 'EACCES'): Error & { code: string } {
  return fsError(errno, path);
}
