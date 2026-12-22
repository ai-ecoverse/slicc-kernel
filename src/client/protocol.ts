import type { UsersMode } from '../fs/types.ts';
import type { WatchChange } from '../fs/watch.ts';
import type { TransportCall, TransportReply } from '../kernel/net/remote-transport.ts';
import type { RealmTransportTraits } from '../kernel/net/transport.ts';
import type { TraceEvent } from '../kernel/trace.ts';
import type { MountSpec } from '../mount/mount-fs.ts';

export const PROTOCOL: readonly [number, number] = [1, 18];

export interface ClientHello {
  protocol: readonly [number, number];
  lock?: string;
  requests?: Record<string, { group?: string; users?: Array<string | number> }>;
  devices?: true;
  capabilities?: true;
}

export interface KernelHello {
  protocol: readonly [number, number];
  lock?: string;
  traits?: RealmTransportTraits;
  users?: UsersMode;
  capabilities?: readonly string[];
  error?: string;
}

export interface SpawnRequestOptions {
  cwd?: string;
  cwdMissing?: 'create' | 'error';
  user?: string | number;
  env?: Record<string, string>;
  stdin?: Uint8Array;
  pgid?: number;
  tag?: string | readonly string[];
}

export interface TerminalRequestOptions {
  cwd?: string;
  cwdMissing?: 'create' | 'error';
  user?: string | number;
  env?: Record<string, string>;
  cols?: number;
  rows?: number;
  tag?: string | readonly string[];
}

export interface SudoRunRequestOptions {
  stdout?: string;
  stderr?: string;
  tag?: string | readonly string[];
}

export type TerminalAction =
  | { action: 'write'; bytes: Uint8Array }
  | { action: 'resize'; cols: number; rows: number }
  | { action: 'signal'; signal: string }
  | { action: 'close' };

export const FS_METHODS = [
  'readFile',
  'writeFile',
  'stat',
  'lstat',
  'readdir',
  'mkdir',
  'rm',
  'rename',
  'realpath',
  'symlink',
  'readlink',
  'exists',
] as const;

export type FsMethod = (typeof FS_METHODS)[number];

export type ClientCall =
  | { op: 'spawn'; argv: string[]; options: SpawnRequestOptions }
  | { op: 'open-terminal'; argv: string[]; options: TerminalRequestOptions }
  | ({ op: 'terminal'; terminal: number } & TerminalAction)
  | { op: 'kill'; pid: number; signal: string }
  | { op: 'ps' }
  | { op: 'fs'; method: FsMethod; args: unknown[] }
  | { op: 'watch'; paths: string[]; recursive: boolean }
  | { op: 'unwatch'; watch: number }
  | { op: 'mount'; spec: MountSpec }
  | { op: 'umount'; target: string }
  | { op: 'mounts' }
  | { op: 'dial'; port: number; host?: string }
  | { op: 'serve-cdp'; runtime?: string }
  | { op: 'unserve-cdp'; registration: number }
  | { op: 'serve-facade'; name: string }
  | { op: 'unserve-facade'; registration: number }
  | { op: 'trace'; tag: string; limit?: number }
  | { op: 'untrace'; trace: number }
  | { op: 'sudo-run'; replay: unknown; options: SudoRunRequestOptions }
  | { op: 'detach'; kill?: boolean };

export type ClientRequest = ClientCall & { id: number };

export interface ClientReply {
  id: number;
  result?: unknown;
  error?: string;
  code?: string;
  fd?: 1 | 2;
  bytes?: Uint8Array;
  started?: number;
  signal?: string;
}

export interface TraceAck {
  traceAck: number;
}

export type ClientMessage = { hello: ClientHello } | ClientRequest | TransportCall | TraceAck;

export interface WatchEvent {
  watch: number;
  change: WatchChange;
}

export interface TraceMessage {
  trace: number;
  events: TraceEvent[];
  dropped?: number;
}

export type KernelMessage =
  { hello: KernelHello } | ClientReply | WatchEvent | TraceMessage | TransportReply;

export interface ProcessEntry {
  pid: number;
  ppid: number;
  pgid: number;
  sid: number;
  argv: string[];
  tty: string | null;
  started: number;
  state: 'S' | 'T' | 'Z';
  memory: number;
  rss?: number;
  utime?: number;
  stime?: number;
  uid?: number;
  gid?: number;
  tag?: string;
  tags?: string[];
}

export interface MessagePortLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: 'message' | 'close', handler: (event: MessageEvent) => void): void;
  start?(): void;
  close?(): void;
}

export interface LockManagerLike {
  request(name: string, callback: () => Promise<unknown> | unknown): Promise<unknown>;
}

export function locksOf(scope: object = globalThis): LockManagerLike | undefined {
  const locks = (scope as { navigator?: { locks?: LockManagerLike } }).navigator?.locks;
  return typeof locks?.request === 'function' ? locks : undefined;
}

export function versionError(theirs: unknown): string | undefined {
  const major = Array.isArray(theirs) ? theirs[0] : undefined;
  if (major === PROTOCOL[0]) return undefined;
  const named = typeof major === 'number' ? `${major}.x` : 'without a version';
  return `slicc-kernel client protocol ${named} is not supported: this side speaks ${PROTOCOL.join('.')}`;
}
