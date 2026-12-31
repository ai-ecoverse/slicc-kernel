import { unchanged } from '../../fs/changes.ts';
import { encodeName, nameSize } from '../../fs/name-bytes.ts';
import type { Cred } from '../../kernel/cred.ts';
import {
  type BinfmtLine,
  directoryIdentity,
  fileIdentity,
  type MountLine,
  mayTrace,
  PROC_FD_DIR_MODE,
  type ProcessInfo,
  type ProcessListing,
  procOwner,
  traceCredentials,
} from '../../kernel/proc-info.ts';
import {
  type ChownArgs,
  type SyncFsBridgeStat,
  type SyncFsFileIo,
  type SyncFsPosixBridge,
  syncError,
} from '../../realm/sync-fs-wire.ts';
import { mountTable } from '../process-fds.ts';
import {
  MESSAGES_PATH,
  type MemorySource,
  memorySource,
  PID_FILES,
  PRIVATE_FILE_MODE,
  pidFile,
  SYSTEM_FILES,
  sysEntry,
  sysMode,
  sysNames,
  sysText,
  systemFile,
  taskIds,
  taskStat,
} from '../procfs.ts';
import { normalize, X_OK } from './wasi-files.ts';

export interface ProcSource {
  plannerCred?: Readonly<Cred>;
  fdList?(): number[];
  procList(messages?: true): ProcessListing;
  mountList(): MountLine[];
  binfmtList?(): BinfmtLine[];
}

type Node =
  | { kind: 'dir'; mode?: number; names: () => string[] }
  | {
      kind: 'link';
      target: string;
      denied?: boolean;
      version?: number;
      id?: string;
      dead?: true;
      stat?: SyncFsBridgeStat;
    }
  | { kind: 'file'; mode?: number; content: () => string };

const DIR_MODE = 0o40555;
const FILE_MODE = 0o100444;
const LINK_MODE = 0o120777;

const PID_NAMES: readonly string[] = PID_FILES;
const SYSTEM_NAMES: readonly string[] = SYSTEM_FILES;

export function inProc(path: string): boolean {
  return path === '/proc' || path.startsWith('/proc/');
}

export function inBinfmtMisc(path: string): boolean {
  return path === '/proc/sys/fs/binfmt_misc' || path.startsWith('/proc/sys/fs/binfmt_misc/');
}

export class ProcTree {
  private readonly source: ProcSource;
  private readonly pid: number;
  private readonly memory: MemorySource;

  constructor(source: ProcSource, pid: number, memory: MemorySource = memorySource()) {
    this.source = source;
    this.pid = pid;
    this.memory = memory;
  }

  private listing(messages?: true): ProcessListing {
    return this.source.procList(messages);
  }

  private alive(pid: number): boolean {
    return this.listing().processes.some((p) => p.pid === pid);
  }

  private node(parts: string[]): Node | undefined {
    const [top, leaf, ...rest] = parts;
    if (top === undefined) {
      return {
        kind: 'dir',
        names: () => [
          ...SYSTEM_NAMES,
          'mounts',
          'sys',
          'self',
          ...this.listing().processes.map((p) => String(p.pid)),
        ],
      };
    }
    if (top === 'sys') {
      const entry = sysEntry(parts.slice(1), this.source);
      if (typeof entry === 'string' || typeof entry === 'function') {
        return {
          kind: 'file',
          mode: sysMode(entry),
          content: () =>
            sysText(
              entry,
              (messages) => this.listing(messages),
              () => syncError('EACCES', MESSAGES_PATH)
            ),
        };
      }
      return entry && { kind: 'dir', names: () => sysNames(entry, this.source) };
    }
    if (top === 'self') {
      return leaf === undefined ? { kind: 'link', target: String(this.pid) } : undefined;
    }
    if (leaf === undefined && top === 'mounts') {
      return { kind: 'file', content: () => mountTable(this.source.mountList()) };
    }
    if (leaf === undefined && SYSTEM_NAMES.includes(top)) {
      return {
        kind: 'file',
        content: () =>
          systemFile(top as (typeof SYSTEM_FILES)[number], this.listing(), Date.now(), this.memory),
      };
    }
    if (!/^[1-9]\d*$/.test(top) || !this.alive(Number(top))) return undefined;
    if (leaf === 'task') return this.task(Number(top), rest);
    if (rest.length > 0) return undefined;
    const ownFds = Number(top) === this.pid && this.source.fdList;
    if (leaf === 'fd' && ownFds)
      return { kind: 'dir', mode: PROC_FD_DIR_MODE, names: () => ownFds().map(String) };
    if (leaf === undefined)
      return { kind: 'dir', names: () => this.pidNames(Number(top), Boolean(ownFds)) };
    if (leaf === 'exe') return this.exe(Number(top));
    if (leaf === 'cwd') return this.cwd(Number(top));
    if (leaf === 'root') return this.root(Number(top));
    if (!PID_NAMES.includes(leaf)) return undefined;
    return {
      kind: 'file',
      content: () => {
        const listing = this.listing();
        const info = listing.processes.find((p) => p.pid === Number(top));
        if (!info) throw syncError('ENOENT', `/proc/${top}/${leaf}`);
        return pidFile(leaf as (typeof PID_FILES)[number], info, listing.boot);
      },
    };
  }

  private pidNames(pid: number, fd: boolean): string[] {
    const info = this.info(pid);
    return [
      ...PID_NAMES,
      ...(info?.exe === undefined && !info?.exeDenied ? [] : ['exe']),
      ...(info?.cwd ? ['cwd'] : []),
      ...(info?.root ? ['root'] : []),
      ...(fd ? ['fd'] : []),
      'task',
    ];
  }

  private root(pid: number): Node | undefined {
    const info = this.info(pid);
    if (!info?.root) return undefined;
    return 'denied' in info.root || !this.traceable(info)
      ? { kind: 'link', target: '/', denied: true }
      : { kind: 'link', target: '/', ...info.root };
  }

  private cwd(pid: number): Node | undefined {
    const info = this.info(pid);
    const cwd = info?.cwd;
    if (!cwd) return undefined;
    if ('denied' in cwd || !this.traceable(info))
      return { kind: 'link', target: '/', denied: true };
    return {
      kind: 'link',
      target: cwd.path,
      ...(cwd.id && { id: cwd.id }),
      ...(cwd.dead && { dead: true }),
      ...(cwd.stat && { stat: cwd.stat }),
    };
  }

  retired(path: string): SyncFsBridgeStat | undefined {
    if (!path.endsWith('/cwd')) return undefined;
    const node = this.node(this.parts(path, true));
    return node?.kind === 'link' && node.dead ? node.stat : undefined;
  }

  private exe(pid: number): Node | undefined {
    const info = this.info(pid);
    if (info?.exeDenied) return { kind: 'link', target: '/', denied: true };
    if (info?.exe === undefined) return undefined;
    const denied = !this.traceable(info);
    const id = info.exeId === undefined ? {} : { id: info.exeId };
    return { kind: 'link', target: info.exe, ...(denied ? { denied } : {}), ...id };
  }

  private traceable(target: ProcessInfo): boolean {
    const cred = this.source.plannerCred;
    if (cred)
      return this.pid === target.pid || traceCredentials(cred, target.cred, target.dumpable);
    const viewer = this.ownInfo();
    return viewer !== undefined && mayTrace(viewer, target);
  }

  private ownInfo(): ProcessInfo | undefined {
    const processes = this.listing().processes;
    return processes.find((p) => p.tid === this.pid) ?? processes.find((p) => p.pid === this.pid);
  }

  private info(pid: number): ProcessInfo | undefined {
    return this.listing().processes.find((p) => p.pid === pid);
  }

  private task(pid: number, rest: string[]): Node | undefined {
    const [tid, leaf, ...more] = rest;
    const tids = () => taskIds(this.info(pid) as ProcessInfo);
    if (tid === undefined) return { kind: 'dir', names: () => tids().map(String) };
    if (!/^[1-9]\d*$/.test(tid) || more.length > 0 || !tids().includes(Number(tid)))
      return undefined;
    if (leaf === undefined) return { kind: 'dir', names: () => ['stat'] };
    if (leaf !== 'stat') return undefined;
    return {
      kind: 'file',
      content: () => {
        const listing = this.listing();
        const info = listing.processes.find((p) => p.pid === pid);
        const line = info && taskStat(info, Number(tid), listing.boot);
        if (line === undefined) throw syncError('ENOENT', `/proc/${pid}/task/${tid}/stat`);
        return line;
      },
    };
  }

  private parts(path: string, follow: boolean): string[] {
    const parts = path
      .split('/')
      .filter((p) => p !== '')
      .slice(1);
    if (parts[0] === 'self' && (follow || parts.length > 1)) parts[0] = String(this.pid);
    return parts;
  }

  private find(path: string, follow: boolean): Node {
    const node = this.node(this.parts(path, follow));
    if (!node) throw syncError('ENOENT', path);
    if (follow && node.kind === 'link' && node.denied) throw syncError('EACCES', path);
    return node;
  }

  directoryLink(path: string): string | undefined {
    const node = this.find(path, false);
    if (node.kind === 'dir') return undefined;
    if (node.kind === 'link') {
      if (node.denied) throw syncError('EACCES', path);
      if (node.dead) throw syncError('ENOENT', path);
      if (node.id?.startsWith('dir:') || !node.target.startsWith('/')) return node.target;
    }
    throw syncError('ENOTDIR', path);
  }

  stat(path: string, follow = true): SyncFsBridgeStat {
    const node = this.find(path, follow);
    const pid = Number(this.parts(path, follow)[0]);
    const mode =
      node.kind === 'link'
        ? LINK_MODE
        : (node.mode ?? (node.kind === 'dir' ? DIR_MODE : FILE_MODE));
    const base = {
      mode,
      ...(pid > 0 && procOwner(this.info(pid), mode)),
      isFile: false,
      isDirectory: false,
      size: 0,
      mtimeMs: Date.now(),
      readonly: true,
    };
    if (node.kind === 'dir') return { ...base, isDirectory: true };
    if (node.kind === 'link') return { ...base, isSymbolicLink: true, size: nameSize(node.target) };
    if (mode === PRIVATE_FILE_MODE) return { ...base, isFile: true, uid: 0, gid: 0 };
    return { ...base, isFile: true, size: this.bytes(node).length };
  }

  private bytes(node: Node): Uint8Array {
    return encodeName(node.kind === 'file' ? node.content() : '');
  }

  read(path: string): Uint8Array {
    const node = this.find(path, true);
    if (node.kind !== 'file') throw syncError('EISDIR', path);
    return this.bytes(node);
  }

  readdir(path: string): string[] {
    const node = this.find(path, true);
    if (node.kind !== 'dir') throw syncError('ENOTDIR', path);
    return node.names();
  }

  escape(path: string): string | undefined {
    return this.escapeTo(path)?.target;
  }

  escapeTo(path: string): { target: string; id?: string; version?: number } | undefined {
    const node = this.node(this.parts(path, true));
    if (node?.kind !== 'link' || !node.target.startsWith('/')) return undefined;
    if (node.denied) throw syncError('EACCES', path);
    if (node.dead) throw syncError('ENOENT', path);
    return node.id === undefined
      ? { target: node.target }
      : {
          target: node.target,
          id: node.id,
          ...(node.version !== undefined && { version: node.version }),
        };
  }

  linkTo(path: string): { target: string; id: string } | undefined {
    const node = this.node(this.parts(path, false));
    if (node?.kind !== 'link' || node.id === undefined || node.denied || node.dead)
      return undefined;
    return { target: node.target, id: node.id };
  }

  readlink(path: string): string {
    const node = this.find(path, false);
    if (node.kind !== 'link') throw syncError('EINVAL', path);
    if (node.denied) throw syncError('EACCES', path);
    return node.dead ? `${node.target} (deleted)` : node.target;
  }

  exists(path: string): boolean {
    try {
      this.find(path, true);
      return true;
    } catch {
      return false;
    }
  }
}

const FOLLOWING = ['writeFile', 'chmod', 'utimes', 'pwrite', 'truncate'] as const;
const NOT_FOLLOWING = ['mkdir', 'rm', 'unlink', 'rmdir', 'lutimes', 'create', 'mkfifo'] as const;
const META: ReadonlySet<string> = new Set(['chmod', 'utimes', 'lutimes']);
const MAX_HOPS = 40;

type ProcRefusal = { refused: string };
type ProcWalk = Generator<
  { at: string; check: boolean; leave?: true },
  string | undefined | ProcRefusal,
  string | boolean | ProcRefusal
>;

function* procWalk(path: string, follow: boolean, leaving = false): ProcWalk {
  let done: string[] = [];
  let todo = path.split('/').filter((part) => part !== '');
  let hops = 0;
  let broken: ProcRefusal | undefined;
  while (todo.length > 0) {
    const part = todo.shift() as string;
    if (part === '.') continue;
    if (part === '..') {
      if (leaving && done.length > 0) yield { at: `/${done.join('/')}`, check: false, leave: true };
      done.pop();
      continue;
    }
    const at = `/${[...done, part].join('/')}`;
    const whole = normalize(`/${[...done, part, ...todo].join('/')}`);
    if (inProc(at) && inProc(whole)) return broken ?? whole;
    if (!follow && todo.length === 0) return undefined;
    const target = yield { at, check: todo.find((next) => next !== '.') === '..' };
    if (typeof target === 'string') {
      if (++hops > MAX_HOPS) return undefined;
      [done, todo] = throughLink(target, done, todo);
    } else {
      broken ??= refusalOf(target);
      done.push(part);
    }
  }
  return undefined;
}

function failed(err: unknown): ProcRefusal {
  const code = (err as { code?: unknown } | null)?.code;
  return { refused: typeof code === 'string' ? code : 'ENOENT' };
}

function missing(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === 'ENOENT';
}

function refusalOf(found: boolean | ProcRefusal): ProcRefusal | undefined {
  if (found === true) return undefined;
  return found === false ? { refused: 'ENOTDIR' } : found;
}

function throughLink(target: string, done: string[], todo: string[]): [string[], string[]] {
  const parts = target.split('/').filter((part) => part !== '');
  return [target.startsWith('/') ? [] : done, [...parts, ...todo]];
}

type WalkFs = Pick<SyncFsPosixBridge, 'lstat' | 'readlink' | 'access' | 'links' | 'owners'>;

function lookup(fs: WalkFs, at: string, check: boolean): string | boolean | ProcRefusal {
  let st: SyncFsBridgeStat;
  try {
    st = fs.lstat(at);
  } catch (err) {
    return failed(err);
  }
  if (!st.isSymbolicLink) return !check || st.isDirectory;
  if (fs.links) fs.access?.(at, 0, 'follow', true);
  try {
    return fs.readlink(at);
  } catch (err) {
    return failed(err);
  }
}

function procPath(fs: WalkFs, path: string, follow: boolean): string | undefined {
  const walk = procWalk(path, follow, fs.owners === true);
  let step = walk.next();
  while (!step.done) {
    const { at, check, leave } = step.value;
    if (leave) fs.access?.(at, X_OK, 'eaccess');
    step = walk.next(leave || lookup(fs, at, check));
  }
  const result = step.value;
  if (typeof result === 'object') throw syncError(result.refused, path);
  return result;
}

export async function procAlias(
  fs: { readlink?(path: string): Promise<string>; lstat?(path: string): Promise<unknown> },
  path: string,
  follow: boolean
): Promise<string | undefined | ProcRefusal> {
  const { readlink, lstat } = fs;
  if (!readlink || !lstat) return undefined;
  const physical = await lstat.call(fs, '/proc').then(
    () => true,
    () => false
  );
  if (!physical) return undefined;
  const walk = procWalk(path, follow);
  let step = walk.next();
  while (!step.done) {
    const { at, check } = step.value;
    const link = await readlink.call(fs, at).catch(() => undefined);
    const isDir = (st: unknown) => (st as { isDirectory?: boolean }).isDirectory === true;
    const target = link ?? (check ? await lstat.call(fs, at).then(isDir, failed) : true);
    step = walk.next(target);
  }
  return step.value;
}

function frozen(bytes: Uint8Array): SyncFsFileIo {
  const refuse = (): never => {
    throw syncError('EROFS', '/proc');
  };
  return {
    readFile: () => bytes,
    pread: (_p: string, at: number, n: number) => bytes.subarray(at, at + n),
    writeFile: refuse,
    pwrite: refuse,
    truncate: refuse,
  };
}

export type Top = 'proc' | 'sys';

export function physicalTops(
  fs: Pick<SyncFsPosixBridge, 'stat' | 'tops' | 'changes'>,
  now: () => number = () => performance.now()
): (top: Top) => boolean {
  const view = fs.changes;
  let seen: { gen: number; names: ReadonlySet<string>; at: number } | undefined;
  const fresh = (): ReadonlySet<string> | undefined => {
    const last = seen;
    if (!last || !view || !unchanged(view, last, TOP_PATHS, now())) return undefined;
    return last.names;
  };
  return (top) => {
    const known = fresh();
    if (known) return known.has(top);
    const gen = view?.now();
    const at = now();
    const found = topsOf(fs);
    const names = new Set(TOPS.filter((_, i) => found[i] === 'ok'));
    const settled = found.every((code) => code === 'ok' || ABSENT.has(code));
    seen = gen === undefined || !settled ? undefined : { gen, names, at };
    return names.has(top);
  };
}

const TOPS: readonly Top[] = ['proc', 'sys'];
const TOP_PATHS = TOPS.map((top) => `/${top}`);
const ABSENT: ReadonlySet<string> = new Set(['ENOENT', 'ENOTDIR']);

function topsOf(fs: Pick<SyncFsPosixBridge, 'stat' | 'tops'>): string[] {
  if (fs.tops) {
    let found: string[] | undefined;
    try {
      found = fs.tops();
    } catch (err) {
      return TOPS.map(() => codeOf(err));
    }
    if (found) return found;
  }
  const found: string[] = [];
  for (const top of TOPS) {
    try {
      fs.stat(`/${top}`);
      found.push('ok');
    } catch (err) {
      found.push(codeOf(err));
    }
  }
  return found;
}

function codeOf(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'EIO';
}

export function physicalTop(
  fs: Pick<SyncFsPosixBridge, 'stat' | 'tops' | 'changes'>,
  top: Top
): () => boolean {
  const tops = physicalTops(fs);
  return () => tops(top);
}

export function directMiss(err: unknown, path: string): boolean {
  if ((err as { direct?: unknown } | null)?.direct !== true) return false;
  return !path.split('/').some((part) => part === '.' || part === '..');
}

const GONE = new Set(['ENOENT', 'ENOTDIR']);

export function sameImage(st: SyncFsBridgeStat, id: string): boolean {
  if (id.startsWith('dir:')) return id === directoryIdentity(st);
  if (id.startsWith('fid:')) return st.fid !== undefined && id.startsWith(`fid:${st.fid}:`);
  const now = fileIdentity(st.ino, st.mtimeMs);
  return now === undefined || now === id;
}

function same(fs: SyncFsPosixBridge, path: string, id: string): boolean {
  let st: ReturnType<SyncFsPosixBridge['stat']>;
  try {
    st = fs.stat(path);
  } catch (err) {
    if (GONE.has((err as { code?: string } | null)?.code ?? '')) return false;
    throw err;
  }
  return sameImage(st, id);
}

type RootWalk = import('../proc-root-walk.ts').ProcRootWalk;

function current(
  fs: SyncFsPosixBridge,
  tree: ProcTree,
  q: string,
  walk?: RootWalk
): string | undefined {
  const to = tree.escapeTo(q);
  if (!to || to.id === undefined) return to?.target;
  if (to.version !== undefined && !walk?.bind(to.version)) throw syncError('ENOENT', q);
  if (!same(fs, to.target, to.id)) throw syncError('ENOENT', q);
  return to.target;
}

function refusedBehind(
  tree: ProcTree,
  toProc: (path: string, follow: boolean) => string | undefined
) {
  return <R>(p: string, follow: boolean, run: () => R): R => {
    try {
      return run();
    } catch (err) {
      const q = missing(err) ? toProc(p, follow) : undefined;
      if (q === undefined) throw err;
      tree.stat(q, false);
      throw syncError('EROFS', p);
    }
  };
}

function guard(
  toProc: (path: string, follow: boolean) => string | undefined,
  shadowing: () => boolean
) {
  return <R>(paths: Array<[string, boolean]>, run: () => R): R => {
    const physical = shadowing();
    for (const [p, follow] of paths) {
      if (inProc(p) || (physical && toProc(p, follow) !== undefined)) throw syncError('EROFS', p);
    }
    return run();
  };
}

function shownLink(fs: SyncFsPosixBridge, tree: ProcTree, q: string): string {
  const target = tree.readlink(q);
  const to = tree.linkTo(q);
  if (!to) return target;
  try {
    return same(fs, to.target, to.id) ? target : `${target} (deleted)`;
  } catch {
    return target;
  }
}

function routing(
  fs: SyncFsPosixBridge,
  tree: ProcTree,
  toProc: (path: string, follow: boolean) => string | undefined,
  shadowing: () => boolean,
  walk?: RootWalk
) {
  return <R>(
    p: string,
    inner: (q: string) => R,
    own: () => R,
    follow = true,
    outside?: (target: string) => R,
    retired?: (st: SyncFsBridgeStat) => R
  ): R => {
    const proc = (q: string): R => {
      if (retired) {
        const st = tree.retired(q);
        if (st) return retired(st);
      }
      const target = outside ? current(fs, tree, q, walk) : undefined;
      return target === undefined ? inner(q) : (outside as (t: string) => R)(target);
    };
    if (inProc(p)) return proc(p);
    if (shadowing()) {
      const real = toProc(p, follow);
      if (real !== undefined) return proc(real);
    }
    try {
      return own();
    } catch (err) {
      if (!missing(err) || directMiss(err, p)) throw err;
      const real = toProc(p, follow);
      if (real === undefined) throw err;
      return proc(real);
    }
  };
}

function linkReaders(
  fs: SyncFsPosixBridge,
  tree: ProcTree,
  via: ReturnType<typeof routing>,
  walk?: RootWalk
) {
  const readlink = (p: string, follow = false) =>
    via(
      p,
      (q) =>
        follow && q.endsWith('/root')
          ? (current(fs, tree, q, walk) ?? tree.readlink(q))
          : shownLink(fs, tree, q),
      () => fs.readlink(p, follow),
      false
    );
  return { readlink };
}

interface HoldAsk {
  p: string;
  open?: boolean;
  want?: number;
  seen?: { gen?: number; nofollow?: boolean; ino?: number };
}

function freshHold(
  fs: SyncFsPosixBridge,
  toProc: (path: string, follow: boolean) => string | undefined,
  snapshot: (q: string) => number,
  { p, open, want, seen }: HoldAsk
): number | undefined {
  const late = (): number | undefined => {
    const q = toProc(p, true);
    return q === undefined ? undefined : snapshot(q);
  };
  if (seen?.ino === undefined) {
    const held = late();
    if (held !== undefined) return held;
  }
  return fs.hold?.(p, true, open, undefined, want, seen) ?? late();
}

function refusals(
  fs: SyncFsPosixBridge,
  over: Partial<SyncFsPosixBridge>,
  readOnly: ReturnType<typeof guard>,
  found: ReturnType<typeof refusedBehind>
): void {
  for (const [names, follow] of [
    [FOLLOWING, true],
    [NOT_FOLLOWING, false],
  ] as const) {
    for (const name of names) {
      const fn = fs[name] as ((p: string, ...rest: unknown[]) => unknown) | undefined;
      if (!fn) continue;
      (over as Record<string, unknown>)[name] = ((p: string, ...rest: unknown[]) =>
        readOnly([[p, follow]], () =>
          META.has(name) ? found(p, follow, () => fn.call(fs, p, ...rest)) : fn.call(fs, p, ...rest)
        )) as SyncFsPosixBridge[typeof name];
    }
  }
  const { chown } = fs;
  if (chown)
    over.chown = (p: string, ...rest: ChownArgs) => {
      const follow = rest[2] === true;
      return readOnly([[p, follow]], () => found(p, follow, () => chown.call(fs, p, ...rest)));
    };
}

export function procfsBridge<T extends SyncFsPosixBridge>(
  fs: T,
  tree: ProcTree,
  state = { snapshots: new Map<number, Uint8Array>(), last: 0, tops: physicalTops(fs) },
  walk?: RootWalk
): T {
  const toProc = (path: string, follow: boolean) => procPath(fs, path, follow);
  const { tops } = state;
  const shadowing = () => tops('proc');
  const via = routing(fs, tree, toProc, shadowing, walk);
  const readOnly = guard(toProc, shadowing);
  const { snapshots } = state;
  const snapshot = (q: string): number => {
    const handle = --state.last;
    snapshots.set(handle, tree.read(q));
    return handle;
  };
  const over: Partial<SyncFsPosixBridge> = {
    ...(fs.fromDirectory && {
      fromDirectory: (route, target) =>
        procfsBridge(fs.fromDirectory!(route, target), tree, state, walk),
    }),
    ...(fs.unscoped && { unscoped: () => procfsBridge(fs.unscoped!(), tree, state, walk) }),
    readFile: (p: string) =>
      via(
        p,
        (q) => tree.read(q),
        () => fs.readFile(p),
        true,
        (t) => fs.readFile(t)
      ),
    stat: (p: string) =>
      via(
        p,
        (q) => tree.stat(q),
        () => fs.stat(p),
        true,
        (t) => ({ ...fs.stat(t), escape: t }),
        (st) => st
      ),
    lstat: (p: string) =>
      via(
        p,
        (q) => tree.stat(q, false),
        () => fs.lstat(p),
        false
      ),
    readdir: (p: string) =>
      via(
        p,
        (q) => tree.readdir(q),
        () => {
          const names = fs.readdir(p);
          return p === '/' && !names.includes('proc') ? [...names, 'proc'] : names;
        },
        true,
        (t) => fs.readdir(t),
        () => []
      ),
    exists: (p: string) => {
      if (inProc(p)) return tree.exists(p);
      const probe = () => {
        try {
          return toProc(p, true);
        } catch {
          return null;
        }
      };
      const real = shadowing() ? probe() : undefined;
      if (real === null) return false;
      if (real !== undefined) return tree.exists(real);
      try {
        fs.stat(p);
        return true;
      } catch (err) {
        if (!missing(err) || directMiss(err, p)) return false;
      }
      const late = probe();
      return typeof late === 'string' && tree.exists(late);
    },
    ...linkReaders(fs, tree, via, walk),
    readdirStat: (p: string) =>
      via(
        p,
        (q) => {
          const listed: Array<[string, SyncFsBridgeStat | null]> = [];
          for (const name of tree.readdir(q)) {
            try {
              listed.push([name, tree.stat(`${q}/${name}`, false)]);
            } catch {
              listed.push([name, null]);
            }
          }
          return listed;
        },
        () => {
          const listed = fs.readdirStat(p);
          if (p !== '/' || listed.some(([name]) => name === 'proc')) return listed;
          return [...listed, ['proc', tree.stat('/proc')] as [string, SyncFsBridgeStat]];
        },
        true,
        (t) => fs.readdirStat(t),
        () => []
      ),
    rename: (from: string, to: string) =>
      readOnly(
        [
          [from, false],
          [to, false],
        ],
        () => fs.rename(from, to)
      ),
    symlink: (target: string, link: string) =>
      readOnly([[link, false]], () => fs.symlink(target, link)),
    link: (from: string, to: string, follow?: boolean) =>
      readOnly(
        [
          [from, follow === true],
          [to, false],
        ],
        () => fs.link(from, to, follow)
      ),
    hold: (
      p: string,
      held: boolean,
      open?: boolean,
      handle?: number,
      want?: number,
      seen?: { gen?: number; nofollow?: boolean; ino?: number }
    ) => {
      if (handle !== undefined && snapshots.delete(handle)) return undefined;
      if (!held) return fs.hold?.(p, held, open, handle, want);
      return via(p, snapshot, () => freshHold(fs, toProc, snapshot, { p, open, want, seen }));
    },
    ...(fs.sync && {
      sync: (p: string, handle?: number) => {
        if (handle === undefined || !snapshots.has(handle)) fs.sync?.(p, handle);
      },
    }),
    kept: (handle: number) => snapshots.has(handle) || fs.kept?.(handle) === true,
    generatedSnapshot: (handle: number) => snapshots.has(handle),
    physicalTop: tops,
    escape: (p: string) => (inProc(p) ? current(fs, tree, p, walk) : undefined),
    pinned: (handle: number) => {
      const bytes = snapshots.get(handle);
      return bytes ? frozen(bytes) : (fs.pinned?.(handle) ?? fs);
    },
    ...(fs.pread
      ? {
          pread: (p: string, at: number, n: number, version?: string) =>
            via(
              p,
              (q) => tree.read(q).subarray(at, at + n),
              () => (fs.pread as NonNullable<T['pread']>)(p, at, n, version)
            ),
        }
      : {}),
  };
  refusals(fs, over, readOnly, refusedBehind(tree, toProc));
  return new Proxy(fs, {
    get: (target, key, receiver) =>
      key in over ? over[key as keyof SyncFsPosixBridge] : Reflect.get(target, key, receiver),
  });
}
