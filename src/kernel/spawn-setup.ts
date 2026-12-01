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

export type SpawnStep = WasmSyscall | Omit<SyncFsRequest, 'token'> | SpawnSetupCall;
export type SpawnSetupCall =
  | { op: 'spawn-enter'; attrs: SpawnAttributes }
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
  child: WasmProcess;
  launch(req: Extract<WasmSyscall, { op: 'proc-spawn' }>): Promise<number>;
}

type Lookup = (req: Omit<SyncFsRequest, 'token'>, cred: Cred) => Promise<SyncFsResult>;

export class SpawnLane {
  private frame: SpawnFrame | undefined;
  private launched = false;
  private pending: Promise<SyncFsResult> | undefined;
  private readonly enter: (attrs: SpawnAttributes) => SpawnFrame;
  private readonly lookup: Lookup;

  constructor(enter: (attrs: SpawnAttributes) => SpawnFrame, lookup: Lookup) {
    this.enter = enter;
    this.lookup = lookup;
  }

  async close(): Promise<void> {
    const frame = this.frame;
    this.frame = undefined;
    await this.pending?.catch(() => undefined);
    await frame?.child.fds.closeAll();
  }

  async serve(req: SpawnSetupCall, signal?: AbortSignal): Promise<SyncFsResult> {
    try {
      if (req.op === 'spawn-enter') {
        if (this.frame || this.pending !== undefined) throw new KernelError('EBUSY');
        this.frame = this.enter(req.attrs);
        this.launched = false;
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
      case 'proc-spawn':
        if (this.launched || req.exec || req.deathSignal !== undefined)
          throw new KernelError('EINVAL');
        this.launched = true;
        return { ok: true, kind: 'json', json: await frame.launch(req) };
      case 'fd-close':
        await child.fds.close(req.fd);
        return { ok: true, kind: 'void' };
      case 'fd-open-vfs': {
        const { path, flags, position, create, exclusive, directory, truncate } = req;
        return child.syscall(
          {
            op: req.op,
            path,
            flags,
            position,
            ...(create ? { create } : {}),
            ...(exclusive ? { exclusive } : {}),
            ...(directory ? { directory } : {}),
            ...(truncate ? { truncate } : {}),
          },
          signal
        );
      }
      case 'fd-info':
      case 'fd-list':
      case 'fd-vfs-stat':
      case 'fd-search-dir':
      case 'fd-hold-dir':
      case 'fd-dev-nodes':
      case 'fd-tty-names':
      case 'fd-tty-owner':
      case 'pty-list':
      case 'proc-cred':
      case 'proc-list':
      case 'mount-list':
      case 'binfmt-list':
        return child.syscall(req, signal);
      case 'stat':
      case 'lstat':
      case 'access':
      case 'readlink':
      case 'exists':
        return this.lookup(req, child.cred);
      default:
        throw new KernelError('ENOTSUP');
    }
  }
}
