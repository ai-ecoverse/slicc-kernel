import { X_OK } from '../fs/access.ts';
import { type Guard, need } from '../fs/dac.ts';
import type { KernelFs } from '../fs/types.ts';
import { joinName, parentOf, realDir } from '../fs/walk.ts';
import { deviceFile, type FdTable, KernelError } from './fd-table.ts';

export interface SpawnFdOp {
  cmd: 'close' | 'dup2' | 'open' | 'chdir' | 'fchdir';
  fd: number;
  srcFd: number;
  path: string;
  oflags: number;
  rightsWrite: boolean;
  rightsRead: boolean;
  append: boolean;
}

export interface SpawnActions {
  ops: readonly SpawnFdOp[];
  keep: readonly number[];
  path: string;
}

interface ActionHost {
  fs: KernelFs;
  guard: Guard | undefined;
  fds: FdTable;
  open(path: string, op: SpawnFdOp): Promise<number>;
}

function from(cwd: string, path: string): string {
  if (!path) throw new KernelError('ENOENT');
  return path.startsWith('/') ? path : joinName(cwd, path);
}

async function directory(host: ActionHost, path: string): Promise<string> {
  const real = host.guard
    ? (await need(host.guard, 'chdir', path, X_OK, { directory: true })).path
    : await realDir(host.fs, path);
  if (!(await host.fs.stat(real)).isDirectory) throw new KernelError('ENOTDIR');
  return real;
}

async function openPath(host: ActionHost, path: string) {
  const leaf = path.slice(path.lastIndexOf('/') + 1);
  if (!leaf || leaf === '.' || leaf === '..') return directory(host, path);
  return joinName(await directory(host, parentOf(path)), leaf);
}

async function dirOfFd(fds: FdTable, fd: number) {
  const file = fds.get(fd).file;
  const meta = file.heldMeta;
  const path = meta && 'dir' in meta ? meta.dir : (await file.stat?.())?.path;
  if (!path) throw new KernelError('ENOTDIR');
  return path;
}

async function openAt(host: ActionHost, cwd: string, op: SpawnFdOp) {
  const { fds } = host;
  if (fds.has(op.fd)) await fds.close(op.fd);
  const path = await openPath(host, from(cwd, op.path));
  const fd = await host.open(path, op);
  if (fd !== op.fd) {
    fds.dup2(fd, op.fd);
    await fds.close(fd);
  }
}

export async function spawnActions(host: ActionHost, cwd: string, actions: SpawnActions) {
  const keep = new Set(actions.keep);
  const { fds } = host;
  let moved = false;
  for (const op of actions.ops) {
    if (op.cmd === 'chdir' || op.cmd === 'fchdir') {
      const path = op.cmd === 'fchdir' ? await dirOfFd(fds, op.fd) : from(cwd, op.path);
      cwd = await directory(host, path);
      moved = true;
    } else if (op.cmd === 'close') {
      if (fds.has(op.fd)) await fds.close(op.fd);
      keep.delete(op.fd);
    } else if (op.cmd === 'dup2') {
      fds.dup2(op.srcFd, op.fd);
      keep.add(op.fd);
    } else if (op.cmd === 'open') {
      await openAt(host, cwd, op);
      keep.add(op.fd);
    } else throw new KernelError('EINVAL');
  }
  for (const fd of fds.numbers()) if (!keep.has(fd)) await fds.close(fd);
  for (const fd of [0, 1, 2]) if (!fds.has(fd)) fds.installAt(fd, deviceFile('null'));
  return { cwd, ...(moved ? { chdir: true as const } : {}) };
}
