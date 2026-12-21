import type { Cred } from './cred.ts';
import { KernelError } from './fd-table.ts';

export const RLIMIT = {
  CPU: 0,
  FSIZE: 1,
  DATA: 2,
  STACK: 3,
  CORE: 4,
  RSS: 5,
  NPROC: 6,
  NOFILE: 7,
  MEMLOCK: 8,
  AS: 9,
  LOCKS: 10,
  SIGPENDING: 11,
  MSGQUEUE: 12,
  NICE: 13,
  RTPRIO: 14,
  RTTIME: 15,
} as const;

export const RLIM_NLIMITS = 16;

export const RLIM_INFINITY = -1;

export const NR_OPEN = 4096;

export const DEFAULT_STACK = 8 * 1024 * 1024;

export interface Rlimit {
  cur: number;
  max: number;
}

export interface PrlimitRequest {
  op: 'proc-prlimit';
  pid?: number;
  resource: number;
  limit?: Rlimit;
}

type Pair = [number, number];

const U64_INFINITY = 0xffff_ffff_ffff_ffffn;

function fresh(): Pair[] {
  const table = Array.from({ length: RLIM_NLIMITS }, (): Pair => [Infinity, Infinity]);
  table[RLIMIT.NOFILE] = [NR_OPEN, NR_OPEN];
  table[RLIMIT.STACK] = [DEFAULT_STACK, Infinity];
  return table;
}

export function resourceOf(resource: unknown): number {
  if (
    !Number.isInteger(resource) ||
    (resource as number) < 0 ||
    (resource as number) >= RLIM_NLIMITS
  )
    throw new KernelError('EINVAL');
  return resource as number;
}

function internal(value: unknown): number {
  if (value === RLIM_INFINITY) return Infinity;
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new KernelError('EINVAL');
  return value as number;
}

const wire = (value: number): number => (value === Infinity ? RLIM_INFINITY : value);

export function fromU64(value: bigint): number {
  return value > BigInt(Number.MAX_SAFE_INTEGER) ? RLIM_INFINITY : Number(value);
}

export function toU64(value: number): bigint {
  return value < 0 ? U64_INFINITY : BigInt(value);
}

export function u64Limit(cur: bigint, max: bigint): Rlimit {
  if (cur > max) throw new KernelError('EINVAL');
  return { cur: fromU64(cur), max: fromU64(max) };
}

export function prlimitAt(
  memory: () => DataView,
  call: (req: PrlimitRequest) => Rlimit,
  args: { pid: number; resource: number; next: number; old: number }
): void {
  const at = args.next >>> 0;
  const out = args.old >>> 0;
  const view = memory();
  const limit = at
    ? u64Limit(view.getBigUint64(at, true), view.getBigUint64(at + 8, true))
    : undefined;
  if (out) view.getBigUint64(out + 8, true);
  const { pid, resource } = args;
  const was = call({ op: 'proc-prlimit', pid, resource, ...(limit && { limit }) });
  if (!out) return;
  const written = memory();
  written.setBigUint64(out, toU64(was.cur), true);
  written.setBigUint64(out + 8, toU64(was.max), true);
}

export function mayPrlimit(caller: Readonly<Cred>, target: Readonly<Cred>): boolean {
  if (caller.euid === 0) return true;
  return (
    caller.ruid === target.ruid &&
    caller.ruid === target.euid &&
    caller.ruid === target.suid &&
    caller.rgid === target.rgid &&
    caller.rgid === target.egid &&
    caller.rgid === target.sgid
  );
}

export class Rlimits {
  private readonly table: Pair[];
  private readonly listeners = new Set<(resource: number) => void>();

  constructor(from?: Rlimits) {
    this.table = from ? from.table.map(([cur, max]): Pair => [cur, max]) : fresh();
  }

  soft(resource: number): number {
    return (this.table[resource] as Pair)[0];
  }

  hard(resource: number): number {
    return (this.table[resource] as Pair)[1];
  }

  get(resource: number): Rlimit {
    const [cur, max] = this.table[resourceOf(resource)] as Pair;
    return { cur: wire(cur), max: wire(max) };
  }

  set(resource: number, next: Rlimit | undefined, privileged: boolean): Rlimit {
    const old = this.get(resource);
    if (!next) return old;
    const cur = internal(next.cur);
    const max = internal(next.max);
    if (cur > max) throw new KernelError('EINVAL');
    if (resource === RLIMIT.NOFILE && max > NR_OPEN) throw new KernelError('EPERM');
    if (max > this.hard(resource) && !privileged) throw new KernelError('EPERM');
    this.table[resource] = [cur, max];
    for (const listener of this.listeners) listener(resource);
    return old;
  }

  raiseSoft(resource: number, by: number): void {
    const pair = this.table[resource] as Pair;
    pair[0] += by;
    for (const listener of this.listeners) listener(resource);
  }

  onChange(listener: (resource: number) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }
}
