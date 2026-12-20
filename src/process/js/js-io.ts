import type { DeviceMeta, KernelFdKind } from '../../kernel/fd-table.ts';
import {
  parseSyncFsUsage,
  type SyncFsBridgeStat,
  type SyncFsResult,
} from '../../realm/sync-fs-wire.ts';
import { JsCallError, modeOf } from './js-kernel.ts';

export interface JsOpenOptions {
  read?: boolean;
  write?: boolean;
  append?: boolean;
  create?: boolean;
  exclusive?: boolean;
  truncate?: boolean;
  mode?: number;
  nonblock?: boolean;
  signal?: AbortSignal;
}

export interface JsWriteOptions {
  nonblock?: boolean;
}

export type JsFdType = 'file' | 'pipe' | 'tty' | 'socket' | 'device' | 'directory';

export interface FdInfo {
  tty?: boolean;
  kind?: KernelFdKind;
  meta?: DeviceMeta | { dir: string };
  terminal?: string;
  name?: string;
  fifoStat?: SyncFsBridgeStat;
  times?: Pick<SyncFsBridgeStat, 'atimeMs' | 'mtimeMs' | 'ctimeMs'>;
  access?: 'read' | 'write';
}

export const CHUNK = 64 * 1024;
export const MAX_IO = 1024 * 1024;
export const MAX_PREAD = 16 * 1024 * 1024;

export function readingInto(
  read: (position: number, length: number) => Uint8Array
): (position: number, into: Uint8Array, offset?: number, length?: number) => number {
  return (position, into, offset = 0, length = into.length - offset) => {
    const target = intoTarget(into, offset, length) as { into: Uint8Array; at: number };
    const chunk = read(position, length);
    target.into.set(chunk, target.at);
    return chunk.length;
  };
}

export function readingIntoAsync(
  read: (position: number, length: number) => Promise<Uint8Array>
): (position: number, into: Uint8Array, offset?: number, length?: number) => Promise<number> {
  return async (position, into, offset = 0, length = into.length - offset) => {
    const target = intoTarget(into, offset, length) as { into: Uint8Array; at: number };
    const chunk = await read(position, length);
    target.into.set(chunk, target.at);
    return chunk.length;
  };
}

export function intoTarget(
  into: Uint8Array | undefined,
  offset: number,
  length: number
): { into: Uint8Array; at: number } | undefined {
  if (!into) return undefined;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset + length > into.length)
    throw Object.assign(new RangeError('read: the buffer is too small'), { code: 'EINVAL' });
  return { into, at: offset };
}
const O_WRONLY = 0o1;
const O_RDWR = 0o2;
const O_APPEND = 0o2000;

export function typeOf(info: FdInfo): JsFdType {
  if (info.meta && 'dir' in info.meta) return 'directory';
  if (info.meta && 'device' in info.meta) return 'device';
  if (info.tty || info.kind === 'tty') return 'tty';
  if (info.kind === 'socket') return 'socket';
  return info.kind === 'file' ? 'file' : 'pipe';
}

function device(info: FdInfo): DeviceMeta | undefined {
  return info.meta && 'device' in info.meta ? info.meta : undefined;
}

export function readDevice(
  info: FdInfo,
  max: number,
  random: (bytes: Uint8Array) => void
): Uint8Array | undefined {
  if (typeOf(info) === 'directory') throw new JsCallError('EISDIR', 'read');
  const dev = device(info);
  if (!dev) return undefined;
  if (dev.access === 'write') throw new JsCallError('EBADF', 'read');
  if (dev.device === 'null') return new Uint8Array(0);
  const out = new Uint8Array(Math.min(max, CHUNK));
  if (dev.device === 'urandom' || dev.device === 'random') random(out);
  return out;
}

export function writeDevice(info: FdInfo): boolean {
  if (typeOf(info) === 'directory') throw new JsCallError('EISDIR', 'write');
  const dev = device(info);
  if (!dev) return false;
  if (dev.access === 'read') throw new JsCallError('EBADF', 'write');
  if (dev.device === 'full') throw new JsCallError('ENOSPC', 'write');
  return true;
}

export function brokenPipe(err: unknown, info: FdInfo): boolean {
  return err instanceof JsCallError && err.code === 'EPIPE' && typeOf(info) !== 'socket';
}

export function written(r: SyncFsResult, fallback: number): number {
  return r.ok && r.kind === 'json' && typeof r.json === 'number' ? r.json : fallback;
}

export interface JsStatFs {
  type: number;
  bsize: number;
  blocks: number;
  bfree: number;
  bavail: number;
  files: number;
  ffree: number;
  quota: number;
  usage: number;
}

const BLOCK = 4096;

export function statFsOf(json: unknown): JsStatFs {
  const usage = parseSyncFsUsage(json);
  const blocks = usage ? Math.ceil(usage.quota / BLOCK) : 0;
  const free = usage ? Math.max(0, Math.floor((usage.quota - usage.usage) / BLOCK)) : 0;
  const bytes = { quota: usage?.quota ?? 0, usage: usage?.usage ?? 0 };
  return { type: 0, bsize: BLOCK, blocks, bfree: free, bavail: free, files: 0, ffree: 0, ...bytes };
}

export function joined(parts: Uint8Array[], length: number): Uint8Array {
  if (parts.length === 1) return parts[0] as Uint8Array;
  const out = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

export function fileWrite(fd: number, append: boolean, offset: number, body: Uint8Array) {
  return append
    ? { op: 'fd-write' as const, fd, body }
    : { op: 'fd-pwrite' as const, fd, offset, body };
}

export function isExclusive(o: JsOpenOptions): boolean {
  return o.create === true && o.exclusive === true;
}

export function absent(err: unknown): undefined {
  if (err instanceof JsCallError && err.code === 'ENOENT' && !err.tree) return undefined;
  throw err;
}

export function checkOpen(abs: string, o: JsOpenOptions, existing?: SyncFsBridgeStat): void {
  if (existing && isExclusive(o)) throw new JsCallError('EEXIST', abs);
  if (!existing && !o.create) throw new JsCallError('ENOENT', abs);
  if (existing?.isDirectory) throw new JsCallError('EISDIR', abs);
}

export function flagsOf(o: JsOpenOptions): number {
  const write = o.write || o.append || o.truncate;
  const access = write ? (o.read ? O_RDWR : O_WRONLY) : 0;
  return access | (o.append ? O_APPEND : 0) | (o.nonblock ? O_NONBLOCK_OPEN : 0);
}

const O_NONBLOCK_OPEN = 0o4000;

export function openRequest(abs: string, o: JsOpenOptions) {
  return {
    op: 'fd-open-vfs' as const,
    path: abs,
    flags: flagsOf(o),
    position: 0,
    ...(isExclusive(o) ? { exclusive: true } : o.create ? { create: true } : { existing: true }),
    ...(o.truncate ? { truncate: true } : {}),
    ...(o.create || isExclusive(o) ? { mode: o.mode === undefined ? 0o666 : modeOf(o.mode) } : {}),
  };
}

export function index(n: number, what: string): void {
  if (!Number.isSafeInteger(n) || n < 0) throw new JsCallError('EINVAL', what);
}
