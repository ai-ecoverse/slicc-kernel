import type { SyncFsRequest, SyncFsResult } from '../realm/sync-fs-wire.ts';
import type { BlockedMask } from '../realm/sync-sab-wire.ts';
import type { Cred } from './cred.ts';
import { KernelError } from './fd-table.ts';
import type { JobTable } from './jobs.ts';
import type { WasmProcess, WasmSyscall } from './process.ts';

export interface SpawnAttributes {
  resetIds?: true;
  pgid?: number;
  session?: true;
  blocked?: BlockedMask;
}

export interface SpawnDirectory {
  path: string;
  fd?: number;
}

export type SpawnPurpose = 'chdir' | 'open' | 'exec';
export interface SpawnOperand {
  base: string;
  tail: string;
  held?: true;
}

export type SpawnStep =
  | WasmSyscall
  | Omit<SyncFsRequest, 'token'>
  | SpawnSetupCall
  | { op: 'spawn-directory'; next?: SpawnDirectory; live?: true }
  | { op: 'spawn-operand'; path: string; purpose: SpawnPurpose }
  | { op: 'spawn-select' };
export type SpawnSetupCall =
  | { op: 'spawn-enter'; attrs: SpawnAttributes; cwd: string }
  | { op: 'spawn-step'; step: SpawnStep }
  | { op: 'spawn-leave' };

export function childGroup(
  jobs: Pick<JobTable, 'sessionOf' | 'sidOf'> | undefined,
  ppid: number,
  req: { pgid?: unknown; session?: unknown; exec?: boolean }
): { pgid?: number; group?: 'lead' | 'session' } | 'EINVAL' | 'ESRCH' | 'EPERM' {
  const { pgid, session } = req;
  if (pgid === undefined && session === undefined) return {};
  const valid = pgid === undefined || (Number.isInteger(pgid) && (pgid as number) >= 0);
  if (req.exec || !valid || (session !== undefined && session !== true)) return 'EINVAL';
  if (session) return pgid === undefined ? { group: 'session' } : 'EINVAL';
  if (pgid === 0) return { group: 'lead' };
  const sid = jobs?.sessionOf(pgid as number);
  if (sid === undefined) return 'ESRCH';
  return sid === jobs?.sidOf(ppid) ? { pgid: pgid as number } : 'EPERM';
}

export interface SpawnFrame {
  pid: number;
  child: WasmProcess;
  directory(next?: SpawnDirectory, live?: boolean): Promise<string>;
  operand(path: string, purpose: SpawnPurpose, signal?: AbortSignal): Promise<SpawnOperand>;
  selectOperand(): Promise<void>;
  openOperand(
    req: Extract<WasmSyscall, { op: 'fd-open-vfs' }>,
    raw: string,
    signal?: AbortSignal
  ): Promise<SyncFsResult>;
  close(): Promise<void>;
  launch(
    req: Extract<WasmSyscall, { op: 'proc-spawn' }>,
    signal?: AbortSignal
  ): Promise<SyncFsResult>;
}

type Lookup = (
  req: Omit<SyncFsRequest, 'token'>,
  cred: Cred,
  cancelled?: AbortSignal
) => Promise<SyncFsResult>;

export class SpawnLane {
  private frame: SpawnFrame | undefined;
  private launched = false;
  private pending: Promise<SyncFsResult> | undefined;
  private readonly enter: (attrs: SpawnAttributes, cwd: string) => SpawnFrame;
  private readonly lookup: Lookup;

  constructor(enter: (attrs: SpawnAttributes, cwd: string) => SpawnFrame, lookup: Lookup) {
    this.enter = enter;
    this.lookup = lookup;
  }

  async close(): Promise<void> {
    const frame = this.frame;
    this.frame = undefined;
    if (this.pending !== undefined) frame?.child.die();
    await this.pending?.catch(() => undefined);
    await frame?.close();
  }

  async serve(req: SpawnSetupCall, signal?: AbortSignal): Promise<SyncFsResult> {
    try {
      if (req.op === 'spawn-enter') {
        if (this.frame || this.pending !== undefined) throw new KernelError('EBUSY');
        this.frame = this.enter(req.attrs, req.cwd);
        this.launched = false;
        return { ok: true, kind: 'json', json: this.frame.pid };
      } else if (req.op === 'spawn-step') {
        if (!this.frame) throw new KernelError('EINVAL');
        if (this.pending !== undefined) throw new KernelError('EBUSY');
        this.pending = this.step(this.frame, req.step, signal);
        try {
          return await this.pending;
        } finally {
          this.pending = undefined;
        }
      } else await this.close();
      return { ok: true, kind: 'void' };
    } catch (e) {
      return { ok: false, errno: (e as KernelError).code ?? 'EIO', message: 'spawn setup' };
    }
  }

  private async step(
    frame: SpawnFrame,
    req: SpawnStep,
    signal?: AbortSignal
  ): Promise<SyncFsResult> {
    const { child } = frame;
    switch (req.op) {
      case 'spawn-operand':
        return { ok: true, kind: 'json', json: await frame.operand(req.path, req.purpose, signal) };
      case 'spawn-select':
        await frame.selectOperand();
        return { ok: true, kind: 'void' };
      case 'spawn-directory':
        return { ok: true, kind: 'json', json: await frame.directory(req.next, req.live) };
      case 'proc-spawn': {
        if (this.launched || req.exec || req.deathSignal !== undefined)
          throw new KernelError('EINVAL');
        const result = await frame.launch(req, signal);
        this.launched = result.ok || result.errno !== 'EINTR';
        return result;
      }
      case 'fd-close':
        await child.fds.close(req.fd);
        return { ok: true, kind: 'void' };
      case 'fd-open-vfs': {
        const { path, flags, position, create, exclusive, directory, truncate } = req;
        const open = {
          op: req.op,
          fifo: true,
          path,
          flags,
          position,
          ...(req.rootVersion !== undefined && { rootVersion: req.rootVersion }),
          ...(create ? { create } : {}),
          ...(exclusive ? { exclusive } : {}),
          ...(directory ? { directory } : {}),
          ...(truncate ? { truncate } : {}),
        };
        return req.spawnOperand === undefined
          ? child.syscall(open, signal)
          : frame.openOperand(open, req.spawnOperand, signal);
      }
      case 'fd-reopen': {
        if (req.flags & 0o1000) {
          const file = child.fds.get(req.fd).file;
          if (!file.stat || !file.write || ((req.flags & 3) !== 1 && !file.read))
            throw new KernelError('EACCES');
        }
        return child.syscall(req, signal);
      }
      case 'fd-open-tty':
      case 'fd-open-dev':
      case 'fd-open-sealed':
      case 'fd-open-clipboard':
      case 'fd-open-embedder':
      case 'pty-open':
      case 'pty-slave-open':
      case 'fd-renumber':
      case 'fd-info':
      case 'fd-list':
      case 'fd-vfs-stat':
      case 'fd-directory-state':
      case 'fd-directory-stat':
      case 'fd-search-dir':
      case 'fd-hold-dir':
      case 'fd-dev-nodes':
      case 'fd-dev-times':
      case 'fd-tty-names':
      case 'fd-tty-owner':
      case 'pty-list':
      case 'proc-cred':
      case 'root-check':
      case 'proc-list':
      case 'mount-list':
      case 'binfmt-list':
        return child.syscall(req, signal);
      case 'stat':
      case 'lstat':
      case 'access':
      case 'readlink':
      case 'exists':
        return this.lookup(req, child.cred, signal);
      default:
        throw new KernelError('ENOTSUP');
    }
  }
}
