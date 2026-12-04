import { type FixedDirectory, fixedDirectoryPath } from '../fs/dev-removal.ts';
import type { BlockedMask } from '../realm/sync-sab-wire.ts';
import type { SudoFiles } from '../sudo-files.ts';
import type { Cred } from './cred.ts';
import {
  bytesSource,
  type DeviceMeta,
  deviceFile,
  FdTable,
  heldFile,
  KernelError,
  OpenFile,
  sinkFile,
} from './fd-table.ts';
import type { HeldDirectory } from './held-cwd.ts';
import type { TerminalClaim } from './jobs.ts';
import { directories } from './open-directory.ts';
import type { ForkState } from './protocol.ts';

type RootSlot = { dir: FixedDirectory; pathOnly?: true };

function rootDirectory(slot: RootSlot): OpenFile {
  if (!fixedDirectoryPath(slot.dir)) throw new KernelError('ENOTSUP');
  return heldFile({ dir: slot.dir, ...(slot.pathOnly && { pathOnly: true }) });
}

function inheritFile(source: FdTable, fd: number): OpenFile {
  const open = source.get(fd);
  const meta = open.file.heldMeta;
  if (meta && 'dir' in meta && !directories.has(open) && !fixedDirectoryPath(meta.dir))
    throw new KernelError('ENOTSUP');
  return open.retain();
}

export type ChildStdio =
  | { fd: number }
  | { input: Uint8Array }
  | { capture: true; max?: number; overflow?: () => void; control?: CaptureControl }
  | { sameAs: number }
  | { none: true }
  | { closed: true }
  | RootSlot
  | DeviceMeta;

export interface CaptureControl {
  shut: boolean;
  opened?: boolean;
  ended(): void;
}

export type InheritedSlot = { fd: number } & ({ kernel: number } | DeviceMeta | RootSlot);

export interface ChildSpawnRequest {
  childPid?: number;
  rootVersion?: number;
  file: string;

  argv: string[];
  argv0?: string;
  env: Record<string, string>;
  cwd: string;
  chdir?: true;
  directory?: HeldDirectory;
  execDirectory?: HeldDirectory;

  pgid?: number;

  session?: true;
  terminalClaim?: TerminalClaim;

  exec?: boolean;

  search?: false | string | undefined;
  blocked?: BlockedMask;
  dispositions?: { defaults: number; ignored: number };
}

export interface ChildHandle {
  pid: number;

  exited: Promise<number>;

  termsig?: () => number | undefined;

  onState?: (listener: ChildStateListener) => void;

  uid?: () => number | undefined;
}

export interface ChildEvent {
  pid: number;
  state: 'exited' | 'stopped' | 'continued';
  status: number;
  termsig?: number | undefined;
  uid?: number | undefined;
}

export type ChildStateListener = (state: 'stopped' | 'continued', sig: number) => void;

export interface WaitFlags {
  untraced?: boolean;

  continued?: boolean;

  inGroup?: (childPid: number) => boolean;
}

export class SpawnError extends Error {
  readonly code: string;
  readonly detail?: string;

  constructor(code: string, detail?: string) {
    super(code);
    this.code = code;
    if (detail !== undefined) this.detail = detail;
  }
}

export class ChangedError extends SpawnError {
  constructor() {
    super('EPERM');
  }
}

export interface SpawnGrant {
  cred: Cred;
  caller: Cred;
  files?: SudoFiles;
  asked?: string;
}

export type ChildSpawner = (
  req: ChildSpawnRequest,
  fds: FdTable,
  grant?: SpawnGrant,
  cred?: Cred
) => Promise<ChildHandle>;

export type ChildForker = (state: ForkState, fds: FdTable) => Promise<ChildHandle>;

interface Child {
  exited: Promise<number>;
  termsig?: () => number | undefined;

  code?: number;

  stopReport?: number;
  stoppedBy?: number;

  continueReport?: boolean;

  captured: Map<number, Uint8Array[]>;
}

function interrupted(signal: AbortSignal | undefined): {
  promise: Promise<never>;

  done(): void;
} {
  const { promise, reject } = Promise.withResolvers<never>();
  const fail = (): void => reject(new KernelError('EINTR'));
  if (signal?.aborted) fail();
  else signal?.addEventListener('abort', fail, { once: true });
  return { promise, done: () => signal?.removeEventListener('abort', fail) };
}

export function stoppedStatus(sig: number): number {
  return ((sig & 0xff) << 8) | 0x7f;
}

export const CONTINUED_STATUS = 0xffff;

export function waitStatus(code: number, termsig?: number): number {
  return termsig ? termsig & 0x7f : (code & 0xff) << 8;
}

function capturing(
  chunks: Uint8Array[],
  max = Number.POSITIVE_INFINITY,
  overflow?: () => void
): (bytes: Uint8Array) => void {
  let size = 0;
  let over = false;
  return (bytes) => {
    if (over) return;
    const room = max - size;
    if (bytes.length > room) {
      over = true;
      if (room > 0) chunks.push(bytes.slice(0, room));
      size = max;
      overflow?.();
      return;
    }
    chunks.push(bytes);
    size += bytes.length;
  };
}

function captureFile(onData: (bytes: Uint8Array) => void, control?: CaptureControl): OpenFile {
  if (!control) return sinkFile(onData);
  control.opened = true;
  return new OpenFile({
    write: async (bytes) => {
      if (control.shut) throw new KernelError('EPIPE');
      onData(bytes.slice());
      return bytes.length;
    },
    close: () => control.ended(),
  });
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

export class ChildTable {
  private readonly children = new Map<number, Child>();

  private readonly leftovers = new Map<number, Map<number, Uint8Array[]>>();

  onChildState?: (child?: ChildEvent) => void;

  onReap?: (pid: number) => void;

  autoReap?: () => boolean;

  private readonly kept = new Set<number>();

  private stateChanged: Array<() => void> = [];

  private readonly watchers = new Map<number, ChildStateListener>();

  private readonly parentFds: FdTable;

  private readonly spawner: ChildSpawner | undefined;

  private readonly forker?: ChildForker;

  constructor(
    parentFds: FdTable,

    spawner: ChildSpawner | undefined,

    forker?: ChildForker
  ) {
    this.parentFds = parentFds;

    this.spawner = spawner;

    this.forker = forker;
  }

  async fork(state: ForkState): Promise<number> {
    if (!this.forker) throw new SpawnError('ENOSYS');
    return this.track(state, this.parentFds.fork(), new Map(), this.forker);
  }

  async spawn(
    req: ChildSpawnRequest,
    stdio: readonly ChildStdio[],
    inherit: readonly InheritedSlot[] = [],
    grant?: SpawnGrant,
    prepared?: { fds: FdTable; cred: Cred }
  ): Promise<number> {
    const source = prepared?.fds ?? this.parentFds;
    const { spawner } = this;
    if (!spawner) throw new SpawnError('ENOSYS');
    const fds = new FdTable();
    const captured = new Map<number, Uint8Array[]>();
    try {
      for (const [n, slot] of stdio.entries()) {
        if ('closed' in slot) continue;
        fds.installAt(
          n,
          'sameAs' in slot
            ? fds.get(slot.sameAs).retain()
            : this.openSlot(slot, n, captured, source)
        );
      }

      for (const slot of inherit) {
        if (slot.fd <= 2) continue;
        if ('device' in slot) {
          fds.installAt(slot.fd, deviceFile(slot.device, slot.access));
          continue;
        }
        fds.installAt(
          slot.fd,
          'dir' in slot ? rootDirectory(slot) : inheritFile(source, slot.kernel)
        );
      }
    } catch (e) {
      await fds.closeAll();
      throw e;
    }
    return this.track(req, fds, captured, (r, f) => spawner(r, f, grant, prepared?.cred));
  }

  private async track<R>(
    req: R,
    fds: FdTable,
    captured: Map<number, Uint8Array[]>,
    start: (req: R, fds: FdTable) => Promise<ChildHandle>
  ): Promise<number> {
    let handle: ChildHandle;
    try {
      handle = await start(req, fds);
    } catch (e) {
      await fds.closeAll();
      throw e;
    }
    const child: Child = { exited: handle.exited, termsig: handle.termsig, captured };
    void handle.exited.then((code) => {
      child.code = code;
      this.watchers.delete(handle.pid);
      const termsig = handle.termsig?.();
      if (!this.kept.delete(handle.pid) && this.autoReap?.()) this.reap(handle.pid, code);
      const uid = handle.uid?.();
      this.onChildState?.({
        pid: handle.pid,
        state: 'exited',
        status: termsig ?? code,
        termsig,
        uid,
      });
    });
    handle.onState?.((state, sig) => {
      child.stopReport = state === 'stopped' ? sig : undefined;
      child.stoppedBy = child.stopReport;
      child.continueReport = state === 'continued';
      this.watchers.get(handle.pid)?.(state, sig);
      const waiters = this.stateChanged;
      this.stateChanged = [];
      for (const wake of waiters) wake();
      this.onChildState?.({ pid: handle.pid, state, status: sig, uid: handle.uid?.() });
    });
    this.children.set(handle.pid, child);
    return handle.pid;
  }

  watch(pid: number, listener: ChildStateListener): void {
    const child = this.children.get(pid);
    if (!child) return;
    this.watchers.set(pid, listener);
    if (child.stoppedBy !== undefined && child.code === undefined)
      listener('stopped', child.stoppedBy);
  }

  private openSlot(
    slot: ChildStdio,
    n: number,
    captured: Map<number, Uint8Array[]>,
    source: FdTable
  ): OpenFile {
    if ('fd' in slot) return inheritFile(source, slot.fd);
    if ('input' in slot) return bytesSource(slot.input);
    if ('device' in slot) return deviceFile(slot.device, slot.access);
    if ('dir' in slot) return rootDirectory(slot);
    if ('capture' in slot) {
      const chunks: Uint8Array[] = [];
      captured.set(n, chunks);
      return captureFile(capturing(chunks, slot.max, slot.overflow), slot.control);
    }
    return deviceFile('null');
  }

  async wait(
    pid: number,
    nohang: boolean,
    signal?: AbortSignal,
    flags: WaitFlags = {}
  ): Promise<[number, number]> {
    let interrupt: ReturnType<typeof interrupted> | undefined;
    try {
      for (;;) {
        const candidates = this.candidates(pid, flags);
        if (candidates.length === 0) throw new KernelError('ECHILD');
        const done = candidates.find(([, child]) => child.code !== undefined);
        if (done) return this.reap(done[0], done[1].code as number);
        const changed = this.stateReport(candidates, flags);
        if (changed) return changed;
        if (nohang) return [0, 0];
        interrupt ??= interrupted(signal);
        await this.nextChange(candidates, flags, interrupt.promise);
      }
    } finally {
      interrupt?.done();
    }
  }

  private candidates(pid: number, flags: WaitFlags): [number, Child][] {
    const all = [...this.children];
    if (pid > 0) return all.filter(([p]) => p === pid);
    const inGroup = flags.inGroup;
    return pid === -1 || !inGroup ? all : all.filter(([p]) => inGroup(p));
  }

  private async nextChange(
    candidates: [number, Child][],
    flags: WaitFlags,
    interrupt: Promise<never>
  ): Promise<void> {
    let wake: (() => void) | undefined;
    const stateChange = new Promise<void>((resolve) => (wake = resolve));
    const watching = flags.untraced || flags.continued;
    if (watching && wake) this.stateChanged.push(wake);
    try {
      await Promise.race([
        ...candidates.map(([, child]) => child.exited),
        ...(watching ? [stateChange] : []),
        interrupt,
      ]);
    } finally {
      this.stateChanged = this.stateChanged.filter((w) => w !== wake);
    }
  }

  private stateReport(candidates: [number, Child][], flags: WaitFlags): [number, number] | null {
    for (const [p, child] of candidates) {
      if (flags.untraced && child.stopReport !== undefined) {
        const sig = child.stopReport;
        child.stopReport = undefined;
        return [p, stoppedStatus(sig)];
      }
      if (flags.continued && child.continueReport) {
        child.continueReport = false;
        return [p, CONTINUED_STATUS];
      }
    }
    return null;
  }

  private reap(pid: number, code: number): [number, number] {
    const child = this.children.get(pid);
    this.children.delete(pid);
    this.onReap?.(pid);
    if (child && child.captured.size > 0) this.leftovers.set(pid, child.captured);
    return [pid, waitStatus(code, child?.termsig?.())];
  }

  keep(pid: number): void {
    this.kept.add(pid);
  }

  pids(): number[] {
    return [...this.children.keys()];
  }

  captured(pid: number, slot: number): Uint8Array {
    const slots = this.leftovers.get(pid);
    const chunks = slots?.get(slot);
    if (!slots || !chunks) return new Uint8Array(0);
    slots.delete(slot);
    if (slots.size === 0) this.leftovers.delete(pid);
    return concat(chunks);
  }
}
