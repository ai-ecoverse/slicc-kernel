import type { Cred } from '../kernel/cred.ts';
import type { OpenAccess } from '../kernel/fd-table.ts';
import {
  type AccessOptions,
  access,
  ancestryOf,
  permits,
  permOf,
  present,
  R_OK,
  refused,
  sticky,
  trustedLink,
  W_OK,
  type Walked,
  X_OK,
} from './access.ts';
import { acting, type Claims } from './acting.ts';
import { generatedDev } from './dev-removal.ts';
import type { Folders } from './folders.ts';
import { chain, inGroup } from './owners.ts';
import {
  type CreateTarget,
  directoryRef,
  type FsStat,
  fsError,
  type KernelFs,
  type MkdirGuard,
  type NewOwner,
  normalizePath,
  type Perm,
  type Reach,
  reach,
} from './types.ts';
import { joinName, parentOf, realDir, realTarget } from './walk.ts';

export interface Denial {
  pid: number;
  uid: number;
  op: string;
  path: string;
  errno: string;
  tag?: string;
  kind?: string;
  expected?: string;
  actual?: string;
}

export type DenialHook = (denial: Denial) => void;

export const MAX_DENIAL_KEYS = 10_000;

const S_ISUID = 0o4000;
const S_ISGID = 0o2000;
const S_IXGRP = 0o010;
const DIR = { directory: true } as const;

export class Dac {
  readonly mode: 'report' | 'enforce';
  private readonly hook: DenialHook | undefined;
  private readonly log: (line: string) => void;
  private readonly seen = new Set<string>();
  private suppressed = false;
  otherGroups?: (uid: number) => Promise<ReadonlySet<number>>;
  tagOf: (pid: number) => string | undefined = () => undefined;
  fenced: (pid: number, path: string) => boolean = () => false;
  settled: (path: string) => Promise<void> | undefined = () => undefined;

  constructor(
    mode: 'report' | 'enforce',
    hook?: DenialHook,
    log: (line: string) => void = (line) => console.warn(line)
  ) {
    this.mode = mode;
    this.hook = hook;
    this.log = log;
  }

  get enforcing(): boolean {
    return this.mode === 'enforce';
  }

  fence(denial: Denial): never {
    try {
      this.hook?.({ ...denial });
    } catch {}
    throw refused(denial.path, denial.errno);
  }

  denied(given: Denial): void {
    const tag = given.tag ?? (given.pid ? this.tagOf(given.pid) : undefined);
    const denial = tag === undefined ? given : { ...given, tag };
    try {
      this.hook?.({ ...denial });
    } catch {}
    if (this.mode === 'report') this.note(denial);
    else throw refused(denial.path, denial.errno);
  }

  private note(d: Denial): void {
    const key = `${d.uid}\0${d.op}\0${d.errno}\0${d.path}`;
    if (this.seen.has(key)) return;
    if (this.seen.size >= MAX_DENIAL_KEYS) {
      if (!this.suppressed) this.log('slicc-kernel users report: more denials suppressed');
      this.suppressed = true;
      return;
    }
    this.seen.add(key);
    this.log(
      `slicc-kernel users report: ${d.errno} ${d.op} ${d.path} (uid ${d.uid}, pid ${d.pid}${d.tag === undefined ? '' : `, tag ${d.tag}`})`
    );
  }
}

const MAX_CREATED = 1024;

export class Created {
  private readonly paths = new Map<string, { at: string; gen: number }>();
  private readonly claims: Pick<Claims, 'generation' | 'moved'> | undefined;

  constructor(claims?: Pick<Claims, 'generation' | 'moved'>) {
    this.claims = claims;
  }

  add(path: string, at = path): void {
    if (this.paths.size >= MAX_CREATED) this.paths.clear();
    this.paths.set(normalizePath(path), { at, gen: this.claims?.generation() ?? 0 });
  }

  take(path: string): string | undefined {
    const asked = normalizePath(path);
    const made = this.paths.get(asked);
    this.paths.delete(asked);
    return made && !this.claims?.moved(made.at, made.gen) ? made.at : undefined;
  }
}

export interface Guard {
  fs: KernelFs;
  cred: Readonly<Cred>;
  pid: number;
  dac: Dac;
  start?: string | undefined;
  tag?: string | undefined;
  links?: number | undefined;
  folders?: Folders | undefined;
  claims?: Claims | undefined;
  refuse?: ((path: string) => void) | undefined;
  reported?: Set<string>;
  changing?: (op: string, path: string) => void;
}

export function operationGuard(g: Guard | undefined): Guard | undefined {
  return g && !g.dac.enforcing ? { ...g, reported: new Set() } : g;
}

function linked(g: Guard, options: AccessOptions): AccessOptions {
  return g.links === undefined && g.start === undefined
    ? options
    : { ...options, links: g.links, start: g.start };
}

export function deny(g: Guard, op: string, path: string, errno = 'EACCES'): void {
  if (g.reported) {
    const key = JSON.stringify([op, path, errno]);
    if (g.reported.has(key)) return;
    g.reported.add(key);
  }
  const tag = g.tag === undefined ? {} : { tag: g.tag };
  g.dac.denied({ pid: g.pid, uid: g.cred.euid, op, path, errno, ...tag });
}

type Needs = (cred: Readonly<Cred>, perms: readonly Perm[], path: string) => boolean;

function reaching(g: Guard | undefined, needs: Needs): Reach | undefined {
  if (!g?.dac.enforcing || g.cred.euid === 0) return undefined;
  const { cred, start = '/' } = g;
  return (perms, path) => {
    const held = path === start || path.startsWith(`${start}/`) ? chain(start).length - 1 : 0;
    const open = (perm: Perm, i: number) =>
      perm.link === undefined && (i < held || permits(cred, perm, X_OK));
    return perms.slice(0, -1).every(open) && needs(cred, perms, path);
  };
}

const lastOf = (perms: readonly Perm[]) => perms.at(-1) as Perm;

const changesIn = (cred: Readonly<Cred>, perms: readonly Perm[]) =>
  permits(cred, perms.at(-2) ?? lastOf(perms), W_OK | X_OK);

const mine = (cred: Readonly<Cred>, perms: readonly Perm[]) =>
  sticky(cred, perms.at(-2) ?? lastOf(perms), lastOf(perms));

export const reachContent = (g: Guard | undefined, want: number): Reach | undefined =>
  reaching(
    g,
    (cred, perms) => lastOf(perms).link === undefined && permits(cred, lastOf(perms), want, false)
  );

export const reachProgram = (g: Guard | undefined): Reach | undefined =>
  reaching(
    g,
    (cred, perms) =>
      lastOf(perms).link === undefined &&
      (permits(cred, lastOf(perms), X_OK, false) || permits(cred, lastOf(perms), R_OK, false))
  );

export const reachListing = (g: Guard | undefined, stats = false): Reach | undefined =>
  reaching(
    g,
    (cred, perms) =>
      lastOf(perms).link === undefined &&
      permits(cred, lastOf(perms), stats ? R_OK | X_OK : R_OK, true)
  );

export const reachLook = (g: Guard | undefined): Reach | undefined => reaching(g, () => true);

export const reachSame =
  (ino: number): Reach =>
  (perms) =>
    lastOf(perms).ino === ino || lastOf(perms).was === ino;

export const reachNew = (g: Guard | undefined): Reach | undefined => reaching(g, changesIn);

const owned = (cred: Readonly<Cred>, perms: readonly Perm[]) => lastOf(perms).uid === cred.euid;

const writes = (cred: Readonly<Cred>, perms: readonly Perm[]) =>
  lastOf(perms).link === undefined && permits(cred, lastOf(perms), W_OK, false);

export const reachMine = (g: Guard | undefined): Reach | undefined => reaching(g, owned);

export const reachWritten = (g: Guard | undefined): Reach | undefined =>
  reaching(g, (cred, perms) => owned(cred, perms) || writes(cred, perms));

export const reachTimes = (g: Guard | undefined, now: boolean): Reach | undefined =>
  reaching(g, (cred, perms) => owned(cred, perms) || (now && writes(cred, perms)));

export const reachGone = (g: Guard | undefined): Reach | undefined =>
  reaching(g, (cred, perms) => changesIn(cred, perms) && mine(cred, perms));

export const reachMoved = (g: Guard | undefined, from: string): Reach | undefined =>
  reaching(
    g,
    (cred, perms, path) =>
      changesIn(cred, perms) && ((path !== from && !lastOf(perms).there) || mine(cred, perms))
  );

const FENCE_HOPS = 40;

async function entryAt(g: Guard, path: string): Promise<string> {
  const parent = parentOf(path);
  const real = await g.fs.realpath?.(parent, true).catch(() => undefined);
  return real ? joinName(real, path.slice(path.lastIndexOf('/') + 1)) : path;
}

async function fencedNames(g: Guard, path: string, follow: boolean): Promise<string[]> {
  const names = [normalizePath(path)];
  let at = await entryAt(g, names[0] as string);
  for (let hop = 0; hop < FENCE_HOPS; hop++) {
    names.push(at);
    if (!follow) break;
    const link = await g.fs.readlink(at).catch(() => undefined);
    if (link === undefined) break;
    at = await entryAt(g, normalizePath(g.fs.resolvePath(parentOf(at), link)));
  }
  return names;
}

async function fence(g: Guard, op: string, path: string, follow = true): Promise<void> {
  g.changing?.(op, normalizePath(path));
  if (!g.pid || !g.dac.fenced(g.pid, '/')) return;
  const names = await fencedNames(g, path, follow);
  if (!names.some((name) => g.dac.fenced(g.pid, name))) return;
  const tag = g.tag === undefined ? {} : { tag: g.tag };
  g.dac.fence({ pid: g.pid, uid: g.cred.euid, op, path, errno: 'EACCES', ...tag });
}

export function refuseFenced(g: Guard, op: string, path: string): void {
  if (!g.pid || !g.dac.fenced(g.pid, path)) return;
  const tag = g.tag === undefined ? {} : { tag: g.tag };
  g.dac.fence({ pid: g.pid, uid: g.cred.euid, op, path, errno: 'EACCES', ...tag });
}

export const TTY_MODE = 0o620;

export function ttyOpenable(
  g: Guard | undefined,
  tty: { name?: string; owner?: Perm },
  access: OpenAccess = 'both'
): void {
  const want = access === 'read' ? R_OK : access === 'write' ? W_OK : R_OK | W_OK;
  if (!g || !tty.owner || permits(g.cred, tty.owner, want, false)) return;
  deny(g, 'open', tty.name ?? '/dev/tty');
}

export async function execDirLink(
  fs: KernelFs,
  path: string,
  g?: Guard
): Promise<string | undefined> {
  const st = await fs.lstat(path);
  if (st.isSymbolicLink) {
    if (g && !trustedLink(permOf(st), g.links)) deny(g, 'exec', path);
    return fs.readlink(path);
  }
  if (!st.isDirectory) throw refused(path, 'ENOTDIR');
  if (g && !permits(g.cred, permOf(st), X_OK)) deny(g, 'exec', path);
  return undefined;
}

export async function need(
  g: Guard,
  op: string,
  path: string,
  want: number,
  options: AccessOptions = {},
  shown = path
): Promise<Walked> {
  if (want & W_OK && shown === path) await fence(g, op, path);
  let walked = await access(g.fs, g.cred, path, want, linked(g, options));
  const settles = walked.denied === undefined ? undefined : g.dac.settled(walked.denied);
  if (settles !== undefined) {
    await settles;
    walked = await access(g.fs, g.cred, path, want, linked(g, options));
  }
  if (want & W_OK) g.changing?.(op, walked.path);
  if (walked.denied !== undefined) deny(g, op, walked.link ? walked.denied : shown);
  else if (want & R_OK && g.fs.commandTarget) {
    const content = await readsAs(g, op, walked.path, shown);
    if (content !== undefined) return { ...walked, content };
  }
  return walked;
}

async function readsAs(
  g: Guard,
  op: string,
  path: string,
  shown: string
): Promise<string | undefined> {
  const target = await g.fs.commandTarget?.(path);
  if (target === undefined) return undefined;
  const { path: content, missing } = await need(g, op, target, R_OK, { directory: false }, shown);
  if (missing) throw fsError('ENOENT', shown);
  return content;
}

export async function reopenable(g: Guard, path: string, want: number): Promise<void> {
  if (want & W_OK) await fence(g, 'open', path);
  if (want & R_OK) await readsAs(g, 'open', path, path);
}

function entryIn(dir: Walked, path: string): string {
  return joinName(dir.path, path.slice(path.lastIndexOf('/') + 1));
}

async function stickyEntry(g: Guard, op: string, path: string, dir: Walked): Promise<void> {
  const perm = dir.perm;
  if (!perm || sticky(g.cred, perm, perm)) return;
  const entry = entryIn(dir, path);
  if (sticky(g.cred, perm, (await ancestryOf(g.fs, entry)).at(-1))) return;
  if (await present(g.fs, entry, false)) deny(g, op, path, 'EPERM');
}

async function lookupEntry(fs: KernelFs, path: string, exact = false): Promise<FsStat | undefined> {
  try {
    return await (exact ? linkStat(fs, path, false) : fs.lstat(path));
  } catch (err) {
    if ((err as { code?: string }).code !== 'ENOENT') throw err;
    return undefined;
  }
}

async function unwritable(
  g: Guard,
  op: string,
  path: string,
  dir: Walked
): Promise<FsStat | undefined> {
  if (dir.denied === undefined) return;
  if (dir.link) {
    deny(g, op, dir.denied);
    return;
  }
  const perm = dir.denied === dir.path ? dir.perm : undefined;
  if (perm) {
    const st = await lookupEntry(g.fs, dir.path, true);
    if (!st) throw fsError('ENOENT', dir.path);
    if (!st.isDirectory) throw fsError('ENOTDIR', dir.path);
    if (permits(g.cred, perm, X_OK)) return st;
  }
  deny(g, op, path);
}

function refuseWrite(g: Guard, op: string, path: string, parent: FsStat): void {
  if (parent.readonly) throw fsError('EROFS', path);
  deny(g, op, path);
}

async function refuseExisting(g: Guard, path: string, dir: Walked): Promise<void> {
  if (await lookupEntry(g.fs, entryIn(dir, path))) throw fsError('EEXIST', path);
}

async function readonlyParent(fs: KernelFs, path: string): Promise<boolean> {
  const st = (await lookupEntry(fs, path)) ?? (await fs.linkEntryStat?.(path, false));
  return st?.readonly === true;
}

async function destinationIn(
  g: Guard,
  op: string,
  path: string,
  dir: Walked,
  kind: false | 'replaced' | 'exclusive'
) {
  const denied = await unwritable(g, op, path, dir);
  if (denied || (dir.denied === undefined && dir.perm && (await readonlyParent(g.fs, dir.path)))) {
    if (kind === 'exclusive') await refuseExisting(g, path, dir);
    if (denied) return refuseWrite(g, op, path, denied);
    throw fsError('EROFS', path);
  }
  if (kind === 'replaced' && dir.denied === undefined) await stickyEntry(g, op, path, dir);
}

async function parentAccess(
  g: Guard,
  parent: string,
  refreshed = false,
  want = W_OK | X_OK
): Promise<Walked> {
  const options = linked(g, DIR);
  if (!refreshed && !g.fs.refreshParentMiss?.(parent)) {
    const walked = await access(g.fs, g.cred, parent, want, options);
    if (!walked.missing && (walked.path === parent || !g.fs.refreshParentMiss?.(walked.path)))
      return walked;
  }
  const exact = {
    lstat: (path: string) => linkStat(g.fs, path, false),
    stat: (path: string) => linkStat(g.fs, path, true),
    readlink: (path: string) => g.fs.readlink(path),
  };
  const check = () => access(exact, g.cred, parent, want, options);
  const walked = await check();
  if (walked.denied !== undefined) return walked;
  if (!(await exact.stat(parent)).isDirectory) throw fsError('ENOTDIR', parent);
  if (!walked.missing) return walked;
  const current = await check();
  if (current.missing) throw fsError('ENOENT', parent);
  return current;
}

export async function inParent(
  g: Guard,
  op: string,
  path: string,
  old: boolean | 'replaced' | 'exclusive' = false
): Promise<string> {
  await fence(g, op, path, false);
  const dir = await parentAccess(g, parentOf(path));
  g.changing?.(op, entryIn(dir, path));
  if (old === true) await removedFrom(g, op, path, dir);
  else await destinationIn(g, op, path, dir, old);
  return entryIn(dir, path);
}

async function removedFrom(g: Guard, op: string, path: string, dir: Walked): Promise<void> {
  if (dir.denied === undefined) {
    if (dir.perm && (await readonlyParent(g.fs, dir.path))) throw fsError('EROFS', path);
    return stickyEntry(g, op, path, dir);
  }
  if (dir.link) return deny(g, op, dir.denied);
  const lookup = dir.denied === dir.path && dir.perm && permits(g.cred, dir.perm, X_OK);
  if (!lookup) return deny(g, op, path);
  const parent = await g.fs.lstat(dir.path);
  if (parent.readonly) throw fsError('EROFS', path);
  if (await lookupEntry(g.fs, entryIn(dir, path))) deny(g, op, path);
}

async function directoryExists(g: Guard, path: string, leaf: boolean): Promise<boolean> {
  const refreshed = g.fs.refreshParentMiss?.(path) === true;
  const entry = await need(g, 'mkdir', path, 0, { follow: false });
  let st = await lookupEntry(g.fs, entry.path, refreshed);
  if (!st) return false;
  if (st.isSymbolicLink) {
    const target = await need(g, 'mkdir', path, 0, { follow: true });
    st = await g.fs.stat(target.path);
  }
  if (!st.isDirectory) throw fsError(leaf ? 'EEXIST' : 'ENOTDIR', path);
  return true;
}

function mkdirGuard({ dac, cred }: Guard): MkdirGuard | 'report' {
  if (!dac.enforcing) return 'report';
  let others: Promise<ReadonlySet<number>> | undefined;
  return {
    cred,
    privateGroup: async (gid) => {
      if (!dac.otherGroups) return false;
      others ??= dac.otherGroups(cred.euid);
      return !(await others).has(gid);
    },
  };
}

async function creationTarget(
  g: Guard,
  fs: KernelFs,
  path: string,
  dir: Walked,
  checkedAs: MkdirGuard | 'report',
  exclusiveOp?: 'mkdir' | 'open' | 'create' | 'mkfifo'
): Promise<CreateTarget> {
  const parent = await g.fs.stat(dir.path);
  if (!parent.isDirectory) throw fsError('ENOTDIR', dir.path);
  const perm = permOf(parent);
  const writable = permits(g.cred, perm, W_OK | X_OK);
  if (exclusiveOp !== undefined) {
    if (!permits(g.cred, perm, X_OK)) deny(g, exclusiveOp, path);
    const precedence =
      exclusiveOp === 'mkdir' ||
      !writable ||
      parent.readonly ||
      !parent[directoryRef] ||
      fs.mayChange !== undefined;
    if (precedence && (await lookupEntry(g.fs, entryIn(dir, path), writable && !parent.readonly)))
      throw fsError('EEXIST', path);
  }
  if (parent.readonly) throw fsError('EROFS', path);
  g.refuse?.(entryIn(dir, path));
  await fs.mayChange?.(path, false);
  if (!writable) deny(g, exclusiveOp ?? 'mkdir', path);
  const ref = parent[directoryRef];
  if (!ref) throw fsError(ref === null ? 'ENOENT' : 'ENOTSUP', path);
  const createIn = { parent: ref, checkedAs, [reach]: reachNew(g) };
  return { path: entryIn(dir, path), createIn };
}

export async function exclusiveEntryTarget(
  g: Guard,
  op: 'mkdir' | 'open' | 'create' | 'mkfifo',
  path: string
): Promise<CreateTarget> {
  await fence(g, op, path);
  const dir = await parentAccess(g, parentOf(path), false, 0);
  if (dir.denied !== undefined) deny(g, op, dir.link ? dir.denied : path);
  return creationTarget(g, g.fs, path, dir, mkdirGuard(g), op);
}

export async function followedCreationTarget(g: Guard, path: string): Promise<CreateTarget> {
  await fence(g, 'create', path);
  const leaf = await need(g, 'create', path, 0, { follow: true });
  if (generatedDev(leaf.path)) throw fsError('ENOENT', path);
  const target = leaf.denied === undefined ? leaf.path : await realTarget(g.fs, path);
  return exclusiveEntryTarget(g, 'create', target);
}

async function makeDirectory(
  g: Guard,
  fs: KernelFs,
  path: string,
  leaf: boolean,
  checkedAs: MkdirGuard | 'report',
  owner?: NewOwner
): Promise<void> {
  const place = async () => {
    const dir = await need(g, 'mkdir', parentOf(path), X_OK, DIR);
    await fence(g, 'mkdir', path);
    const target = await creationTarget(g, fs, path, dir, checkedAs);
    return { ...target, names: [target.path] };
  };
  const mode = owner && !leaf ? { ...owner, mode: owner.parents } : owner;
  const make = ({ path: at, createIn }: CreateTarget) =>
    fs.mkdir(at, { ...createIn, ...(mode && { owner: mode }) });
  await (g.claims ? acting(g.claims, [path], place, make) : place().then(make));
}

export async function mkdirParents(
  g: Guard,
  path: string,
  fs: KernelFs,
  owner?: NewOwner
): Promise<void> {
  if (await directoryExists(g, path, true)) return;
  const checkedAs = mkdirGuard(g);
  const start = g.start && (path === g.start || path.startsWith(g.start + '/')) ? g.start : '/';
  for (const at of chain(path)) {
    if (at === start || (start !== '/' && !at.startsWith(start + '/'))) continue;
    const leaf = at === path;
    if (!leaf && (await directoryExists(g, at, false))) continue;
    try {
      await makeDirectory(g, fs, at, leaf, checkedAs, owner);
    } catch (err) {
      if ((err as { code?: string }).code !== 'EEXIST') throw err;
      if (!(await directoryExists(g, at, leaf))) throw fsError('ENOENT', at);
    }
  }
}

export async function treeRemovable(g: Guard, op: string, path: string): Promise<void> {
  if (g.cred.euid === 0) return;
  const st = await g.fs.lstat(path).catch(() => undefined);
  if (!st?.isDirectory) return;
  if (st.readonly) throw fsError('EROFS', path);
  await tree(g, op, path, permOf(st));
}

async function tree(g: Guard, op: string, dir: string, perm: Perm): Promise<void> {
  if (!permits(g.cred, perm, R_OK | W_OK | X_OK)) return deny(g, op, dir);
  for (const [name, st] of await g.fs.readdirStat(dir)) {
    if (!st) continue;
    const child = joinName(dir, name);
    if (!sticky(g.cred, perm, permOf(st))) deny(g, op, child, 'EPERM');
    if (st.isDirectory) {
      if (st.readonly) throw fsError('EROFS', child);
      await tree(g, op, child, permOf(st));
    }
  }
}

export async function removable(g: Guard, op: string, path: string): Promise<void> {
  await inParent(g, op, path, true);
  await treeRemovable(g, op, path);
}

export async function movable(g: Guard, path: string): Promise<void> {
  await fence(g, 'rename', path, false);
}

export async function renamable(
  g: Guard,
  from: string,
  to: string,
  target: Guard = g
): Promise<[string, string]> {
  if (from === to) {
    const { path } = await need(g, 'rename', from, 0, { follow: false });
    if (target === g) return [path, path];
    return [path, (await need(target, 'rename', to, 0, { follow: false })).path];
  }
  const source = await inParent(g, 'rename', from, true);
  const dest = await inParent(target, 'rename', to, 'replaced');
  if (g.cred.euid === 0 || parentOf(source) === parentOf(dest)) return [source, dest];
  const st = await g.fs.lstat(source).catch(() => undefined);
  if (st?.isDirectory && !permits(g.cred, permOf(st), W_OK)) deny(g, 'rename', from);
  return [source, dest];
}

async function linkPath(g: Guard, path: string, follow: boolean): Promise<string> {
  const walked = await need(g, 'link', path, 0, { follow });
  if (!walked.denied && walked.perm) return walked.path;
  if (follow) return realTarget(g.fs, path);
  return joinName(await realDir(g.fs, parentOf(path)), path.slice(path.lastIndexOf('/') + 1));
}

function linkStat(fs: KernelFs, path: string, follow: boolean): Promise<FsStat> {
  if (fs.linkEntryStat) return fs.linkEntryStat(path, follow);
  return follow ? fs.stat(path) : fs.lstat(path);
}

async function linkDestination(g: Guard, to: string) {
  await fence(g, 'link', to, false);
  const dir = await linkPath(g, parentOf(to), true);
  const parent = await linkStat(g.fs, dir, true);
  if (!parent.isDirectory) throw fsError('ENOTDIR', to);
  const perm = permOf(parent);
  if (!permits(g.cred, perm, X_OK)) deny(g, 'link', to);
  const dest = joinName(dir, to.slice(to.lastIndexOf('/') + 1));
  const exists = await linkStat(g.fs, dest, false).then(
    () => true,
    (err: unknown) => {
      if ((err as { code?: string }).code !== 'ENOENT') throw err;
      return false;
    }
  );
  if (exists) throw fsError('EEXIST', to);
  if (parent.readonly) throw fsError('EROFS', to);
  return { dest, parent, perm };
}

export async function linkable(
  g: Guard,
  from: string,
  to: string,
  follow: boolean,
  target: Guard = g
) {
  await fence(g, 'link', from);
  const path = await linkPath(g, from, follow);
  const st = await g.fs.lstat(path);
  const { dest, parent, perm: dir } = await linkDestination(target, to);
  if ((parent.dev ?? 0) !== (st.dev ?? 0)) throw fsError('EXDEV', to);
  const perm = permOf(st);
  if (g.cred.euid !== 0 && perm.uid !== g.cred.euid) {
    const privileged = st.mode & S_ISUID || (st.mode & S_ISGID && st.mode & S_IXGRP);
    if (!st.isFile || privileged || !permits(g.cred, perm, R_OK | W_OK, false))
      deny(g, 'link', from, 'EPERM');
  }
  if (!permits(target.cred, dir, W_OK)) deny(target, 'link', to);
  return { path, arg2: dest, expected: st };
}

export async function chmodMode(g: Guard, path: string, mode: number): Promise<number> {
  const walked = await need(g, 'chmod', path, 0, { follow: true });
  const perm = walked.perm;
  const st = await g.fs.stat(walked.path).catch(() => undefined);
  if (!st?.fat && perm && g.cred.euid !== 0 && perm.uid !== g.cred.euid) {
    if (await present(g.fs, walked.path, false)) deny(g, 'chmod', path, 'EPERM');
  }
  if (!g.dac.enforcing || !perm || g.cred.euid === 0 || st?.fat || inGroup(g.cred, perm.gid)) {
    return mode;
  }
  return mode & ~S_ISGID;
}

export function heldChmodMode(
  g: Guard,
  path: string,
  st: Pick<FsStat, 'uid' | 'gid' | 'fat'>,
  mode: number
): number {
  const perm = { uid: st.uid ?? 0, gid: st.gid ?? 0 };
  if (!st.fat && g.cred.euid !== 0 && perm.uid !== g.cred.euid) deny(g, 'fchmod', path, 'EPERM');
  if (!g.dac.enforcing || g.cred.euid === 0 || st.fat || inGroup(g.cred, perm.gid)) return mode;
  return mode & ~S_ISGID;
}

export function heldRetimable(g: Guard, path: string, st: FsStat, now: boolean): void {
  const perm = permOf(st);
  if (g.cred.euid === 0 || perm.uid === g.cred.euid) return;
  if (now || st.fat) {
    if (!permits(g.cred, perm, W_OK, false)) deny(g, 'futimens', path);
    return;
  }
  deny(g, 'futimens', path, 'EPERM');
}

export async function retimable(g: Guard, op: string, path: string, now = false) {
  const follow = op !== 'lutimes';
  const walked = await need(g, op, path, 0, { follow });
  const perm = walked.perm;
  if (!perm || g.cred.euid === 0 || perm.uid === g.cred.euid) return walked.path;
  const look = follow ? g.fs.stat : g.fs.lstat;
  const st = await look.call(g.fs, walked.path).catch(() => undefined);
  if (now || st?.fat) {
    if (!permits(g.cred, perm, W_OK, false) && (await present(g.fs, walked.path, false))) {
      deny(g, op, path);
    }
    return walked.path;
  }
  if (await present(g.fs, walked.path, false)) deny(g, op, path, 'EPERM');
  return walked.path;
}

export function fileWritable(g: Guard, op: string, path: string): Promise<Walked> {
  return need(g, op, path, W_OK, { directory: false });
}

export function realIds(cred: Readonly<Cred>): Cred {
  return { ...cred, groups: [...cred.groups], euid: cred.ruid, egid: cred.rgid };
}

export function listable(g: Guard, op: string, path: string): Promise<Walked> {
  return need(g, op, path, R_OK, { directory: true });
}

export function seesStats(g: Guard, { perm }: Walked): boolean {
  return !g.dac.enforcing || !perm || permits(g.cred, perm, X_OK);
}

export function searchable(g: Guard, op: string, path: string, follow: boolean): Promise<Walked> {
  return need(g, op, path, 0, { follow });
}

export function readable(g: Guard, op: string, path: string): Promise<Walked> {
  return need(g, op, path, R_OK, { directory: false });
}

export function writable(g: Guard, op: string, path: string): Promise<Openable> {
  return openable(g, op, path, W_OK, true);
}

export interface Openable {
  path: string;
  absent?: true;
}

export async function creatable(
  g: Guard,
  op: string,
  path: string,
  refreshed = false
): Promise<Openable> {
  await fence(g, op, path);
  const target = await need(g, op, path, 0);
  g.changing?.(op, target.path);
  if (generatedDev(target.path)) throw fsError('ENOENT', path);
  if (target.denied !== undefined) return target;
  const parent = await parentAccess(g, parentOf(target.path), refreshed);
  const denied = await unwritable(g, op, path, parent);
  if (denied) refuseWrite(g, op, path, denied);
  return { path: entryIn(parent, target.path), absent: true };
}

export async function openable(
  g: Guard,
  op: string,
  path: string,
  want: number,
  create: boolean,
  follow = true
): Promise<Openable> {
  const refreshed = create && g.fs.refreshParentMiss?.(parentOf(path)) === true;
  const st = create
    ? await (refreshed ? linkStat(g.fs, path, true) : g.fs.stat(path)).catch((err: unknown) => {
        if (refreshed && (err as { code?: string }).code !== 'ENOENT') throw err;
        return undefined;
      })
    : undefined;
  if (create && !st) return creatable(g, op, path, refreshed);
  return need(g, op, path, want, { directory: st?.isDirectory ?? false, follow });
}
