import type { SyncFsBridgeStat } from '../realm/sync-fs-wire.ts';
import type { Cred } from './cred.ts';

export interface ProcessInfo {
  pid: number;
  tid: number;
  ppid: number;
  pgid: number;
  sid: number;
  tpgid: number;
  argv: string[];
  exe?: string;
  root?: { id: string; version?: number } | { denied: true };
  exeDenied?: true;
  dumpable?: false;
  cwd?: { denied: true } | { path: string; id?: string; dead?: true; stat?: SyncFsBridgeStat };
  exeId?: string;
  tty: string | null;
  started: number;
  state: 'S' | 'T' | 'Z';

  threads?: Array<{ tid: number; state: 'R' | 'S' }>;
  memory: number;
  utime?: number;
  stime?: number;
  cutime?: number;
  cstime?: number;
  umask?: number;
  cred?: Cred;
  sigIgn?: number;
  sigCgt?: number;
  sigBlk?: number;
  sigBlkHi?: number;
  tag?: string;
  tags?: string[];
}

export interface MountLine {
  type: string;
  source: string;
  target: string;
  options: Record<string, string>;
  state: 'ok' | 'failed' | 'nomedium' | 'pending';
}

export interface BinfmtLine {
  name: string;
  pkg: string;
  command: string;
  preserveArgv0: boolean;
  offset?: number;
  magic?: string;
  mask?: string;
}

export interface ProcessListing {
  boot: number;
  processes: ProcessInfo[];
  load?: readonly [number, number, number];
  cpu?: { utime: number; stime: number; idle: number };
  messages?: string;
  wasm?: { live: number; ceiling: number; source?: string };
  peers?: number;
  fsCalls?: number;
  createParentRefreshes?: number;
  opfsCalls?: number;
  opfsOps?: number;
  meta?: { reads: number; writes: number } | undefined;
  cwdChecks?: number;
  staleFds?: number;
  fileIds?: number;
  holds?: { mine: number; peers: number; sent: number; held?: readonly string[] };
  swaps?: { swaps: number; longestMs: number; waits: number; waitedMs: number };
  renameAcks?: {
    acks: number;
    busy: number;
    waits: number;
    queries: number;
    ackMs: readonly number[];
  };
}

export const PROC_FD_DIR_MODE = 0o40500;
export type ProcOwner = { uid: number; gid: number };

export function procOwner(
  info: { cred?: Cred; dumpable?: boolean } | undefined,
  mode: number
): ProcOwner | undefined {
  if (info?.dumpable === false && mode !== 0o40555) return { uid: 0, gid: 0 };
  return info?.cred && { uid: info.cred.euid, gid: info.cred.egid };
}

export function mayTrace(viewer: ProcessInfo | undefined, target: ProcessInfo): boolean {
  return viewer?.pid === target.pid || traceCredentials(viewer?.cred, target.cred, target.dumpable);
}

export function traceCredentials(
  by: Readonly<Cred> | undefined,
  of: Readonly<Cred> | undefined,
  dumpable = true
): boolean {
  if (by?.euid === 0) return true;
  if (!dumpable) return false;
  if (!by || !of) return true;
  const uid = of.ruid === by.euid && of.euid === by.euid && of.suid === by.euid;
  return uid && of.rgid === by.egid && of.egid === by.egid && of.sgid === by.egid;
}

export function directoryIdentity(st: {
  isDirectory: boolean;
  ino?: number;
  dev?: number;
}): string | undefined {
  return st.isDirectory && st.ino !== undefined ? `dir:${st.dev ?? 0}:${st.ino}` : undefined;
}

export function fileIdentity(
  ino: number | undefined,
  mtimeMs: number | undefined
): string | undefined {
  if (ino === undefined || mtimeMs === undefined || !Number.isFinite(mtimeMs)) return undefined;
  return `${ino}:${Math.trunc(mtimeMs)}`;
}
