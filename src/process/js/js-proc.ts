import type { DeviceNodeInfo } from '../../kernel/devices.ts';
import {
  type BinfmtLine,
  directoryIdentity,
  type MountLine,
  type ProcessListing,
} from '../../kernel/proc-info.ts';
import { inSys, SysTree } from '../../kernel/sysfs.ts';
import { parseSyncFsStat, type SyncFsBridgeStat } from '../../realm/sync-fs-wire.ts';
import type { SyncSabRequestBody } from '../../realm/sync-sab-wire.ts';
import { descriptorPath } from '../fd-path.ts';
import { MESSAGES_PATH, memorySource } from '../procfs.ts';
import { normalize } from '../wasi/wasi-files.ts';
import { inBinfmtMisc, inProc, ProcTree, sameImage } from '../wasi/wasi-procfs.ts';
import {
  type DevStep,
  devAsync,
  devExists,
  devReaddir,
  devReadlink,
  devStat,
  devSync,
  inDev,
} from './js-dev.ts';
import { index, readingInto } from './js-io.ts';
import { devOf, JsCallError } from './js-kernel.ts';

export { inProc };

type ReadTree = Pick<ProcTree, 'stat' | 'exists' | 'readdir' | 'readlink' | 'read'>;

function callError(err: unknown, abs: string): JsCallError {
  return new JsCallError((err as { code?: string }).code ?? 'EIO', abs);
}

const UNLISTED = new Error('the device list is needed');

export function* sysStep<T>(abs: string, run: (tree: ReadTree) => T): DevStep<T> {
  try {
    return run(
      new SysTree(() => {
        throw UNLISTED;
      })
    );
  } catch (err) {
    if (err !== UNLISTED) throw callError(err, abs);
  }
  const nodes = (yield { op: 'fd-dev-nodes' }) as DeviceNodeInfo[];
  try {
    return run(new SysTree(() => nodes));
  } catch (err) {
    throw callError(err, abs);
  }
}

function* processTree(abs: string, pid: number): DevStep<ProcTree> {
  const listing = (yield {
    op: 'proc-list',
    ...(abs === MESSAGES_PATH && { messages: true as const }),
  }) as ProcessListing;
  const mounts = abs === '/proc/mounts' ? ((yield { op: 'mount-list' }) as MountLine[]) : [];
  const binfmts = inBinfmtMisc(abs) ? ((yield { op: 'binfmt-list' }) as BinfmtLine[]) : [];
  return new ProcTree(
    { procList: () => listing, mountList: () => mounts, binfmtList: () => binfmts },
    pid,
    memorySource()
  );
}

export function* procStep<T>(abs: string, pid: number, run: (tree: ProcTree) => T): DevStep<T> {
  const tree = yield* processTree(abs, pid);
  try {
    return run(tree);
  } catch (err) {
    throw callError(err, abs);
  }
}

const OWN = /^\/proc\/(self|[1-9]\d*)(?:\/fd(?:\/(0|[1-9]\d*))?)?$/;

function devFd(abs: string, pid: number): string | undefined {
  const [, who, fd] = OWN.exec(abs) ?? [];
  if (who === undefined || (who !== 'self' && Number(who) !== pid)) return undefined;
  if (fd !== undefined) return `/dev/fd/${fd}`;
  return abs.endsWith('/fd') ? '/dev/fd' : undefined;
}

const FD_READS: Readonly<Record<string, (dev: string) => DevStep<unknown>>> = {
  stat: (dev) => devStat(dev, true),
  lstat: (dev) => devStat(dev, dev === '/dev/fd'),
  exists: devExists,
  readdir: devReaddir,
  readlink: devReadlink,
};

function* fdStep(name: string, dev: string, abs: string): DevStep<unknown> {
  if (name === 'readlink' && dev === '/dev/fd') throw new JsCallError('EINVAL', abs);
  try {
    if (name === 'readdir' && dev !== '/dev/fd') yield* devStat(dev, true);
    return yield* (FD_READS[name] as (dev: string) => DevStep<unknown>)(dev);
  } catch (err) {
    throw err instanceof JsCallError ? callError(err, abs) : err;
  }
}

function* treeExists(abs: string, pid: number): DevStep<boolean> {
  if (inSys(abs)) return yield* sysStep(abs, (tree) => tree.exists(abs));
  const dev = devFd(abs, pid);
  return dev === undefined
    ? yield* procStep(abs, pid, (tree) => tree.exists(abs))
    : yield* devExists(dev);
}

function* procNames(abs: string, pid: number): DevStep<string[]> {
  const names = yield* procStep(abs, pid, (tree) => tree.readdir(abs));
  const [, who] = OWN.exec(abs) ?? [];
  return who === 'self' || Number(who) === pid ? [...names, 'fd'].sort() : names;
}

const MAGIC_DIRS = /^\/proc\/(?:self|[1-9]\d*)\/(?:cwd|root|exe)$/;

function* procStat(abs: string, pid: number): DevStep<SyncFsBridgeStat> {
  const tree = yield* processTree(abs, pid);
  let to: ReturnType<ProcTree['escapeTo']>;
  try {
    const retired = MAGIC_DIRS.test(abs) ? tree.retired(abs) : undefined;
    if (retired) return retired;
    to = MAGIC_DIRS.test(abs) ? tree.escapeTo(abs) : undefined;
    if (!to) return tree.stat(abs, true);
  } catch (err) {
    throw callError(err, abs);
  }
  const { target, id, version } = to;
  const st = parseSyncFsStat(
    yield { op: 'stat', path: target, ...(version !== undefined && { rootVersion: version }) }
  );
  if (!st || (id !== undefined && !sameImage(st, id))) throw new JsCallError('ENOENT', abs);
  return st;
}

function* shownRoot(abs: string, pid: number): DevStep<string> {
  const tree = yield* processTree(abs, pid);
  const shown = tree.readlink(abs);
  const root = tree.escapeTo(abs);
  if (root?.version === undefined) return shown;
  try {
    const st = (yield { op: 'stat', path: '/', rootVersion: root.version }) as Parameters<
      typeof directoryIdentity
    >[0];
    if (directoryIdentity(st) === root.id) return shown;
  } catch (err) {
    if ((err as { code?: string }).code !== 'ENOENT') throw err;
  }
  return '/ (deleted)';
}

export function readOnly(path: string): never {
  throw new JsCallError('EROFS', path);
}

export interface ProcOpenOptions {
  write?: boolean;
  append?: boolean;
  create?: boolean;
  truncate?: boolean;
  exclusive?: boolean;
}

export function procWrites(options: ProcOpenOptions | undefined): boolean {
  return !!(
    options?.write ||
    options?.append ||
    options?.create ||
    options?.truncate ||
    options?.exclusive
  );
}

function snapshotFile(path: string, bytes: Uint8Array) {
  let closed = false;
  const live = () => {
    if (closed) throw new JsCallError('EBADF', path);
  };
  const read = (position: number, length: number) => {
    live();
    index(position, 'read');
    index(length, 'read');
    return bytes.slice(position, position + length);
  };
  return {
    fd: -1,
    path,
    size: () => {
      live();
      return bytes.length;
    },
    read,
    readInto: readingInto(read),
    write: (): number => {
      throw new JsCallError('EBADF', path);
    },
    truncate: (): void => {
      throw new JsCallError('EBADF', path);
    },
    sync: () => live(),
    close: () => {
      live();
      closed = true;
    },
  };
}

function promised<T extends object>(file: T): T {
  const out: Record<string, unknown> = { ...(file as Record<string, unknown>) };
  for (const [name, value] of Object.entries(file)) {
    if (typeof value === 'function') {
      out[name] = (...args: unknown[]) => new Promise((resolve) => resolve(value(...args)));
    }
  }
  return out as T;
}

type ProcRun = <T>(step: DevStep<T>) => T | Promise<T>;

const MAX_LINKS = 40;
const X_OK = 1;

function isMiss(err: unknown): boolean {
  return err instanceof JsCallError && err.code === 'ENOENT';
}

function treeHint(err: unknown): boolean {
  return isMiss(err) && (err as JsCallError).tree === true;
}

function* probed(abs: string, follow: boolean): DevStep<boolean> {
  try {
    yield { op: follow ? 'stat' : 'lstat', path: abs, trees: true };
  } catch (err) {
    return treeHint(err);
  }
  return false;
}

const ENTERED = new WeakSet<object>();

function entered(err: JsCallError): JsCallError {
  ENTERED.add(err);
  return err;
}

interface Walk {
  done: string[];
  todo: string[];
  hops: number;
  tree?: SysTree;
}

function splice(walk: Walk, target: string): void {
  if (target.startsWith('/')) walk.done = [];
  walk.todo = [...target.split('/').filter((p) => p !== '' && p !== '.'), ...walk.todo];
}

function* leave(walk: Walk): DevStep<void> {
  const left = `/${walk.done.join('/')}`;
  if (!inSys(left)) yield { op: 'access', path: left, mode: X_OK, arg2: 'eaccess' };
  walk.done.pop();
}

function* sysPart(walk: Walk, at: string, part: string, abs: string): DevStep<void> {
  if (!walk.tree) {
    const nodes = (yield { op: 'fd-dev-nodes' }) as DeviceNodeInfo[];
    walk.tree = new SysTree(() => nodes);
  }
  const { tree } = walk;
  let st: ReturnType<SysTree['stat']>;
  try {
    st = tree.stat(at, false);
  } catch (err) {
    throw entered(callError(err, abs));
  }
  if (st.isSymbolicLink) {
    if (++walk.hops > MAX_LINKS) throw entered(new JsCallError('ELOOP', abs));
    splice(walk, tree.readlink(at));
  } else if (walk.todo.length > 0 && !st.isDirectory) {
    throw entered(new JsCallError('ENOTDIR', abs));
  } else {
    walk.done.push(part);
  }
}

function* outerPart(walk: Walk, at: string, part: string): DevStep<boolean> {
  const st = parseSyncFsStat(yield { op: 'lstat', path: at });
  if (st?.isSymbolicLink) {
    if (++walk.hops > MAX_LINKS) return false;
    yield { op: 'access', path: at, mode: 0, arg2: 'follow', nofollow: true };
    splice(walk, String(yield { op: 'readlink', path: at }));
    return true;
  }
  if (walk.todo.length > 0 && !st?.isDirectory) return false;
  walk.done.push(part);
  return true;
}

function* walked(abs: string, follow: boolean): DevStep<string | undefined> {
  const walk: Walk = {
    done: [],
    todo: abs.split('/').filter((part) => part !== '' && part !== '.'),
    hops: 0,
  };
  while (walk.todo.length > 0) {
    const part = walk.todo.shift() as string;
    if (part === '..') {
      yield* leave(walk);
      continue;
    }
    const at = `/${[...walk.done, part].join('/')}`;
    if (inProc(at)) {
      const whole = normalize(`/${[...walk.done, part, ...walk.todo].join('/')}`);
      return inProc(whole) ? whole : undefined;
    }
    const last = walk.todo.length === 0 && !follow;
    if (last && inSys(at)) walk.done.push(part);
    else if (inSys(at)) yield* sysPart(walk, at, part, abs);
    else if (last || !(yield* outerPart(walk, at, part))) return undefined;
  }
  const target = `/${walk.done.join('/')}`;
  return inSys(target) ? target : undefined;
}

function* linkedTo(abs: string, follow: boolean, err: unknown, probe: boolean): DevStep<string> {
  const hint = treeHint(err) || (probe && isMiss(err) && (yield* probed(abs, follow)));
  if (!hint) throw err;
  let target: string | undefined;
  try {
    target = yield* walked(abs, follow);
  } catch (walk) {
    if (walk instanceof Error && ENTERED.has(walk)) throw walk;
    target = undefined;
  }
  if (target === undefined) throw err;
  return target;
}

function then<T, R>(value: T | Promise<T>, next: (value: T) => R | Promise<R>): R | Promise<R> {
  return value instanceof Promise ? value.then(next) : next(value);
}

function recovering<T>(attempt: () => T, recover: (err: unknown) => T): T {
  let out: T;
  try {
    out = attempt();
  } catch (err) {
    return recover(err);
  }
  return (out instanceof Promise ? out.catch(recover) : out) as T;
}

interface ProcPaths {
  resolve: (path: string) => string;
  pid: number;
}

const WRITES = ['mkdir', 'rm', 'unlink', 'chmod', 'chown', 'utimes', 'writeFile'] as const;
const NAMED_WRITES: ReadonlySet<string> = new Set(['mkdir', 'rm', 'unlink']);
const TWO = ['rename', 'link'] as const;

function procOps(paths: ProcPaths, run: ProcRun) {
  const at = (path: string) => {
    const abs = paths.resolve(path);
    return inProc(abs) || inSys(abs) ? abs : undefined;
  };
  const step = <T>(abs: string, op: (tree: ReadTree) => T) =>
    run(inSys(abs) ? sysStep(abs, op) : procStep(abs, paths.pid, op));
  const linked = <T>(
    path: string,
    follow: boolean,
    attempt: () => T,
    found: (target: string, err: unknown) => T,
    probe = false
  ): T => {
    const abs = paths.resolve(path);
    if (inDev(abs)) return attempt();
    return recovering(attempt, (err) =>
      then(run(linkedTo(abs, follow, err, probe)), (target) => found(target, err))
    ) as T;
  };
  return { at, step, linked };
}

function* existsVia(abs: string, pid: number): DevStep<boolean> {
  const found = yield { op: 'exists', path: abs, devs: true, trees: true };
  if (found === true) return true;
  const dev = devOf(found);
  if (dev !== undefined) return yield* devExists(dev);
  if ((found as { tree?: unknown } | null)?.tree !== true) return false;
  const missing = new JsCallError('ENOENT', abs);
  missing.tree = true;
  let target: string;
  try {
    target = yield* linkedTo(abs, true, missing, false);
  } catch {
    return false;
  }
  return yield* treeExists(target, pid);
}

function* refusedThere(target: string, pid: number, err: unknown): DevStep<never> {
  if (yield* treeExists(target, pid)) readOnly(target);
  throw err;
}

function recursive(options: unknown): boolean {
  return (options as { recursive?: unknown } | undefined)?.recursive !== false;
}

function* madeIn(abs: string, pid: number): DevStep<void> {
  let st: ReturnType<ReadTree['stat']>;
  try {
    st = inSys(abs)
      ? yield* sysStep(abs, (tree) => tree.stat(abs, true))
      : yield* procStat(abs, pid);
  } catch (err) {
    if (isMiss(err)) readOnly(abs);
    throw err;
  }
  if (!st.isDirectory) throw new JsCallError('EEXIST', abs);
}

function* madeVia(abs: string, pid: number, err: unknown): DevStep<void> {
  let target: string;
  try {
    target = yield* linkedTo(abs, true, err, false);
  } catch (walk) {
    if (walk !== err && isMiss(walk)) readOnly(abs);
    throw walk;
  }
  yield* madeIn(target, pid);
}

function* refusedIn(target: string, pid: number, err: unknown): DevStep<never> {
  const parent = target.slice(0, target.lastIndexOf('/')) || '/';
  if (!inSys(parent) && !inProc(parent)) readOnly(target);
  return yield* refusedThere(parent, pid, err);
}

function* refusedEither(both: string[], pid: number, err: unknown): DevStep<never> {
  for (const abs of both) {
    if (inDev(abs)) continue;
    let target: string;
    try {
      target = yield* linkedTo(abs, false, err, false);
    } catch (thrown) {
      if (thrown !== err) throw thrown;
      continue;
    }
    yield* refusedIn(target, pid, err);
  }
  throw err;
}

export function withProc<F extends Record<string, unknown>>(
  fs: F,
  paths: ProcPaths,
  run: ProcRun
): F {
  const { at, step, linked } = procOps(paths, run);
  const out: Record<string, unknown> = { ...fs };
  const pass = fs as Record<string, (...args: unknown[]) => unknown>;
  const reads: Record<string, (tree: ReadTree, abs: string) => unknown> = {
    stat: (tree, abs) => tree.stat(abs, true),
    lstat: (tree, abs) => tree.stat(abs, false),
    exists: (tree, abs) => tree.exists(abs),
    readdir: (tree, abs) => tree.readdir(abs),
    readlink: (tree, abs) => tree.readlink(abs),
    readFile: (tree, abs) => tree.read(abs),
  };
  for (const [name, read] of Object.entries(reads)) {
    const answer = (abs: string) => {
      const dev = devFd(abs, paths.pid);
      if (dev !== undefined)
        return name === 'readFile' ? pass.readFile?.(dev) : run(fdStep(name, dev, abs));
      return name === 'readdir' && inProc(abs) ? run(procNames(abs, paths.pid)) : plain(abs);
    };
    const plain = (abs: string) =>
      name === 'readlink' && /^\/proc\/(?:self|[1-9]\d*)\/root$/.test(abs)
        ? run(shownRoot(abs, paths.pid))
        : name === 'stat' && MAGIC_DIRS.test(abs)
          ? run(procStat(abs, paths.pid))
          : step(abs, (tree) => read(tree, abs));
    const follow = name !== 'lstat' && name !== 'readlink';
    out[name] = (path: string, ...rest: unknown[]) => {
      const abs = at(path);
      if (abs) return answer(abs);
      const attempt = () => pass[name]?.(path, ...rest);
      if (name !== 'exists') return linked(path, follow, attempt, answer);
      const whole = paths.resolve(path);
      return inDev(whole) ? attempt() : run(existsVia(whole, paths.pid));
    };
  }
  const readdir = out.readdir as (path: string) => unknown;
  out.readdir = (path: string) => {
    if (paths.resolve(path) !== '/') return readdir(path);
    const listed = readdir(path);
    const add = (names: string[]) => (names.includes('sys') ? names : [...names, 'sys']);
    return listed instanceof Promise ? listed.then(add) : add(listed as string[]);
  };
  for (const name of WRITES) {
    const alias = (abs: string | undefined) =>
      name === 'writeFile' && abs !== undefined ? devFd(abs, paths.pid) : undefined;
    out[name] = (path: string, ...rest: unknown[]) => {
      const abs = at(path);
      const dev = alias(abs);
      if (dev !== undefined) return pass[name]?.(dev, ...rest);
      const attempt = () => pass[name]?.(path, ...rest);
      if (name === 'mkdir' && recursive(rest[0])) {
        if (abs) return run(madeIn(abs, paths.pid));
        const whole = paths.resolve(path);
        if (inDev(whole)) return attempt();
        return recovering(attempt, (err) => run(madeVia(whole, paths.pid, err)));
      }
      if (abs) return run(refuse(abs));
      const named = NAMED_WRITES.has(name);
      return linked(
        path,
        !named,
        attempt,
        (target, err) => {
          const to = alias(target);
          if (to !== undefined) return pass[name]?.(to, ...rest);
          const refused = named ? refusedIn : refusedThere;
          return run(refused(target, paths.pid, err));
        },
        name === 'writeFile'
      );
    };
  }
  for (const name of TWO) {
    out[name] = (from: string, to: string) => {
      const abs = at(from) ?? at(to);
      if (abs) return run(refuse(abs));
      const both = [paths.resolve(from), paths.resolve(to)];
      return recovering(
        () => pass[name]?.(from, to),
        (err) => run(refusedEither(both, paths.pid, err))
      );
    };
  }
  out.symlink = (target: string, path: string) => {
    const abs = at(path);
    if (abs) return run(refuse(abs));
    return linked(
      path,
      false,
      () => pass.symlink?.(target, path),
      (to, err) => run(refusedIn(to, paths.pid, err))
    );
  };
  return out as F;
}

function* refuse(abs: string): DevStep<never> {
  yield* [];
  return readOnly(abs);
}

export function procOpen<O, R>(
  open: (path: string, options?: O) => R,
  paths: ProcPaths,
  run: ProcRun,
  async = false
): (path: string, options?: O) => R {
  const { at, step, linked } = procOps(paths, run);
  const opened = (path: string, options?: O): R => {
    const abs = at(path);
    if (!abs)
      return linked(
        path,
        true,
        () => open(path, options),
        (target, err) =>
          procWrites(options as ProcOpenOptions | undefined) &&
          !descriptorPath(target, '/', paths.pid)
            ? (run(refusedThere(target, paths.pid, err)) as R)
            : opened(target, options),
        true
      );
    const alias = descriptorPath(abs, '/', paths.pid);
    if (alias && !alias.tail) return open('/dev/fd/' + alias.fd, options);
    if (procWrites(options as ProcOpenOptions | undefined)) return run(refuse(abs)) as R;
    return step(abs, (tree) => {
      const file = snapshotFile(abs, tree.read(abs));
      return async ? promised(file) : file;
    }) as R;
  };
  return opened;
}

type Lane = { json(req: SyncSabRequestBody): unknown };
type AsyncLane = { json(req: SyncSabRequestBody): Promise<unknown> };

export function procFsAsync<F extends object>(fs: F, kernel: AsyncLane, paths: ProcPaths): F {
  return withProc(fs as Record<string, unknown>, paths, (step) => devAsync(kernel, step)) as F;
}

export function procFsSync<F extends object>(fs: F, kernel: Lane, paths: ProcPaths): F {
  return withProc(fs as Record<string, unknown>, paths, (step) => devSync(kernel, step)) as F;
}

export function procOpenAsync<O, R>(
  open: (path: string, options?: O) => R,
  kernel: AsyncLane,
  paths: ProcPaths
) {
  return procOpen(open, paths, (step) => devAsync(kernel, step), true);
}

export function procOpenSync<O, R>(
  open: (path: string, options?: O) => R,
  kernel: Lane,
  paths: ProcPaths
) {
  return procOpen(open, paths, (step) => devSync(kernel, step));
}
