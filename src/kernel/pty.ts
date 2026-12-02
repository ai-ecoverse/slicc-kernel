import { type Guard, TTY_MODE, ttyOpenable } from '../fs/dac.ts';
import type { Perm } from '../fs/types.ts';
import type { SyncFsResult } from '../realm/sync-fs-wire.ts';
import { type FdTable, KernelError, OpenFile, openAccess, type PollState } from './fd-table.ts';
import type { JobTable } from './jobs.ts';
import { KernelTty } from './tty.ts';

export type PtySignal = (tty: KernelTty, sig: number) => void;

export class PtyPair {
  readonly slave: KernelTty;

  locked = true;

  packet = false;
  private queue: Uint8Array[] = [];
  private waiters: Array<() => void> = [];
  private masterOpen = true;
  private slaveRefs = 0;
  private slaveSeen = false;

  readonly index: number;

  private readonly onFree: (pair: PtyPair) => void;

  constructor(
    index: number,

    signal: PtySignal,

    onFree: (pair: PtyPair) => void,

    onRead?: (tty: KernelTty) => void
  ) {
    this.index = index;

    this.onFree = onFree;
    this.slave = new KernelTty({ write: (bytes) => this.fromSlave(bytes) }, (sig) =>
      signal(this.slave, sig)
    );
    if (onRead) this.slave.onRead = () => onRead(this.slave);
    this.slave.name = `/dev/pts/${index}`;
  }

  master(): OpenFile {
    return new OpenFile({
      read: (max, signal) => this.readMaster(max, signal),
      write: async (bytes) => {
        this.slave.receive(bytes);
        return bytes.length;
      },
      poll: (): PollState => ({
        readable: this.queue.length > 0 || this.slaveGone,
        writable: true,
        hangup: this.slaveGone,
        nread: this.queue.reduce((n, chunk) => n + chunk.length, 0),
      }),
      changed: (signal) => this.changed(signal),
      close: () => this.closeMaster(),
      pty: this,
    });
  }

  openSlave(): OpenFile {
    if (!this.masterOpen || this.locked) throw new KernelError('EIO');
    const file = this.slave.file().file;
    this.slaveRefs += 1;
    this.slaveSeen = true;
    return new OpenFile({ ...file, close: () => this.closeSlave() });
  }

  private get slaveGone(): boolean {
    return this.slaveSeen && this.slaveRefs === 0;
  }

  private fromSlave(bytes: Uint8Array): void {
    if (!this.masterOpen) return;
    this.queue.push(bytes.slice());
    this.wake();
  }

  private async readMaster(max: number, signal?: AbortSignal): Promise<Uint8Array> {
    while (this.queue.length === 0) {
      if (this.slaveGone) throw new KernelError('EIO');
      await this.changed(signal);
    }

    const status = this.packet ? 1 : 0;
    const chunks: Uint8Array[] = [];
    let n = 0;
    while (this.queue.length > 0 && n < max - status) {
      const next = this.queue[0] as Uint8Array;
      const take = next.subarray(0, max - status - n);
      chunks.push(take);
      n += take.length;
      if (take.length < next.length) this.queue[0] = next.subarray(take.length);
      else this.queue.shift();
    }
    const out = new Uint8Array(status + n);
    let at = status;
    for (const chunk of chunks) {
      out.set(chunk, at);
      at += chunk.length;
    }
    return out;
  }

  private closeMaster(): void {
    this.masterOpen = false;
    this.queue = [];

    this.slave.hangup();
    this.slave.signalHangup();
    this.freeIfUnused();
  }

  private closeSlave(): void {
    this.slaveRefs -= 1;
    this.wake();
    this.freeIfUnused();
  }

  private freeIfUnused(): void {
    if (!this.masterOpen && this.slaveRefs === 0) this.onFree(this);
  }

  private changed(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(new KernelError('EINTR'));
    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        reject(new KernelError('EINTR'));
      };
      const waiter = (): void => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      this.waiters.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private wake(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const resolve of waiters) resolve();
  }
}

export class PtyTable {
  private readonly pairs = new Map<number, PtyPair>();

  private readonly signal: PtySignal;

  private readonly onRead: ((tty: KernelTty) => void) | undefined;

  constructor(signal: PtySignal, onRead?: (tty: KernelTty) => void) {
    this.signal = signal;
    this.onRead = onRead;
  }

  open(owner?: Perm): { pair: PtyPair; master: OpenFile } {
    let index = 0;
    while (this.pairs.has(index)) index += 1;
    const pair = new PtyPair(index, this.signal, (p) => this.pairs.delete(p.index), this.onRead);
    if (owner) pair.slave.owner = { uid: owner.uid, gid: owner.gid, mode: TTY_MODE };
    this.pairs.set(index, pair);
    return { pair, master: pair.master() };
  }

  get(index: number): PtyPair {
    const pair = this.pairs.get(index);
    if (!pair) throw new KernelError('ENOENT');
    return pair;
  }

  numbers(): number[] {
    return [...this.pairs.keys()].sort((a, b) => a - b);
  }
}

export function ptsNumber(path: string): number | undefined {
  const m = /^\/dev\/pts\/(\d+)$/.exec(path);
  return m ? Number(m[1]) : undefined;
}

export type PtySyscall =
  | { op: 'pty-open'; flags?: number }
  | { op: 'pty-slave-open'; n: number; noctty: boolean; flags?: number }
  | { op: 'pty-number'; fd: number }
  | { op: 'pty-lock'; fd: number; lock: boolean }
  | { op: 'pty-ctty'; fd: number }
  | { op: 'pty-packet'; fd: number; on: boolean }
  | { op: 'pty-list' }
  | { op: 'pty-winsz-set'; fd: number; rows: number; cols: number };

export const PTY_OPS: readonly PtySyscall['op'][] = [
  'pty-open',
  'pty-slave-open',
  'pty-number',
  'pty-lock',
  'pty-ctty',
  'pty-packet',
  'pty-list',
  'pty-winsz-set',
];

export interface PtyContext {
  pid: number;
  euid: number;
  fds: FdTable;
  ptys?: PtyTable;
  jobs?: JobTable;
  acquireTerminal: (tty: KernelTty) => void;
  guard?: Guard;
  owner?: Perm;
  outputFilter?: (file: OpenFile) => OpenFile;
  sizesRead?: WeakMap<KernelTty, string>;
}

function masterOf(ctx: PtyContext, fd: number): PtyPair {
  const pair = ctx.fds.get(fd).file.pty;
  if (!pair) throw new KernelError('ENOTTY');
  return pair;
}

function terminalOf(ctx: PtyContext, fd: number): KernelTty {
  const file = ctx.fds.get(fd).file;
  const tty = file.tty ?? file.pty?.slave;
  if (!tty) throw new KernelError('ENOTTY');
  return tty;
}

const json = (value: unknown): SyncFsResult => ({ ok: true, kind: 'json', json: value });
const done: SyncFsResult = { ok: true, kind: 'void' };

export function sizeKey(rows: number, cols: number): string {
  return `${rows}x${cols}`;
}

export function ptySyscall(req: PtySyscall, ctx: PtyContext): SyncFsResult {
  switch (req.op) {
    case 'pty-open': {
      if (!ctx.ptys) throw new KernelError('ENOENT');
      return json(ctx.fds.installOpened(ctx.ptys.open(ctx.owner).master, req.flags ?? 2));
    }
    case 'pty-slave-open': {
      if (!ctx.ptys) throw new KernelError('ENOENT');
      const pair = ctx.ptys.get(req.n);
      const flags = req.flags ?? 2;
      ttyOpenable(ctx.guard, pair.slave, openAccess(flags));
      const slave = pair.openSlave();
      const fd = ctx.fds.installOpened(ctx.outputFilter?.(slave) ?? slave, flags);

      if (!req.noctty && ctx.fds.get(fd).file.read) ctx.acquireTerminal(pair.slave);
      return json(fd);
    }
    case 'pty-number':
      return json(masterOf(ctx, req.fd).index);
    case 'pty-lock':
      masterOf(ctx, req.fd).locked = req.lock;
      return done;
    case 'pty-ctty': {
      const tty = terminalOf(ctx, req.fd);
      const { file } = ctx.fds.get(req.fd);
      if (file.device || (!file.read && ctx.euid !== 0)) throw new KernelError('EPERM');

      const leader = ctx.jobs?.getsid(ctx.pid, 0) === ctx.pid;
      if (leader && ctx.jobs?.controllingTerminal(ctx.pid) === tty) return done;
      if (!ctx.jobs?.acquireTerminal(ctx.pid, tty)) throw new KernelError('EPERM');
      return done;
    }
    case 'pty-list':
      return json(ctx.ptys?.numbers() ?? []);
    case 'pty-packet':
      masterOf(ctx, req.fd).packet = req.on;
      return done;
    case 'pty-winsz-set': {
      const tty = terminalOf(ctx, req.fd);
      if (ctx.sizesRead?.get(tty) !== sizeKey(req.rows, req.cols)) tty.resize(req.cols, req.rows);
      return done;
    }
  }
}
