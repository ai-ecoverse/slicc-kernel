import type { WasmSyscall } from '../kernel/process.ts';
import type { SpawnSetupCall } from '../kernel/spawn-setup.ts';
import type { SyncFsRequest, SyncFsResult } from './sync-fs-wire.ts';

const atomicLoad = Atomics.load;
const atomicStore = Atomics.store;
const atomicWaitAsync = (Atomics as unknown as { waitAsync?: unknown }).waitAsync;
const setBytes = Uint8Array.prototype.set;
const bytesPart = Uint8Array.prototype.subarray;
const decodeText = TextDecoder.prototype.decode;

export const sabLoad = (a: Int32Array, i: number): number => atomicLoad(a, i);
export const sabStore = (a: Int32Array, i: number, v: number): number => atomicStore(a, i, v);
export const sabWaitAsync = atomicWaitAsync;

export function copyWindow(out: Uint8Array, window: Uint8Array, chunk: number, at: number): void {
  setBytes.call(out, bytesPart.call(window, 0, chunk), at);
}

export const SAB_HEADER_I32 = 22;
export const SAB_CLOCK_OFFSET = Math.ceil((SAB_HEADER_I32 * 4) / 8) * 8;
export const SAB_CLOCK_I64 = 3;
export const SAB_HEADER_BYTES = SAB_CLOCK_OFFSET + SAB_CLOCK_I64 * 8;

export const SAB_I_STATE = 0;
export const SAB_I_SEQ = 1;
export const SAB_I_STATUS = 2;
export const SAB_I_TOTAL = 3;
export const SAB_I_CHUNK = 4;
export const SAB_I_OFFSET = 5;
export const SAB_I_REQ = 6;
export const SAB_I_PUB = 7;

export const SAB_I_SIGNALS = 8;

export const SAB_I_TIMERS = 9;

export const SAB_I_MEMORY = 10;

export const SAB_I_TOTAL_HI = 11;

export const SAB_I_OFFSET_HI = 12;

export const SAB_I_KILLED = 13;

export const SAB_I_ASYNC = 14;

export const SAB_I_STOP = 15;

export const SAB_I_BLOCKED = 16;

export const SAB_I_BLOCKED_HI = 17;

export const SAB_I_NOFILE = 18;

export const SAB_I_AWAITED = 19;

export const SAB_I_TAKES = 20;

export const SAB_I_FIRST = 21;

export const PENDING_WORDS = [SAB_I_FIRST, SAB_I_SIGNALS] as const;

export function threadPending(header: Int32Array): number {
  return sabLoad(header, SAB_I_FIRST) | sabLoad(header, SAB_I_SIGNALS);
}

export function storeNofile(header: Int32Array, soft: number): void {
  sabStore(header, SAB_I_NOFILE, Math.min(soft, 0x7ffffffe) + 1);
}

export function loadNofile(header: Int32Array): number {
  const stored = sabLoad(header, SAB_I_NOFILE);
  return stored > 0 ? stored - 1 : Infinity;
}

export type BlockedMask = readonly [number, number];

export function loadBlocked(header: Int32Array): BlockedMask {
  return [sabLoad(header, SAB_I_BLOCKED), sabLoad(header, SAB_I_BLOCKED_HI)];
}

export function storeBlocked(header: Int32Array, [low, high]: BlockedMask): void {
  sabStore(header, SAB_I_BLOCKED_HI, high);
  sabStore(header, SAB_I_BLOCKED, low);
}

export function sharedPending(process: Int32Array, thread: Int32Array): number {
  const pending = sabLoad(process, SAB_I_SIGNALS);
  if (pending === 0) return 0;
  const free = sabLoad(process, SAB_I_BLOCKED) & ~sabLoad(process, SAB_I_AWAITED);
  return pending & free & ~sabLoad(thread, SAB_I_BLOCKED);
}

export function takeShared(process: Int32Array, thread: Int32Array): boolean {
  const offered = sharedPending(process, thread);
  if (offered === 0) return false;
  const taken = Atomics.and(process, SAB_I_SIGNALS, ~offered) & offered;
  if (taken !== 0) Atomics.or(thread, SAB_I_SIGNALS, taken);
  return taken !== 0;
}

export const anyBlocked = (mask: BlockedMask | undefined): boolean =>
  mask !== undefined && (mask[0] !== 0 || mask[1] !== 0);

const U32 = 2 ** 32;

export function storeU53(header: Int32Array, lo: number, hi: number, value: number): void {
  sabStore(header, hi, Math.floor(value / U32));
  sabStore(header, lo, (value % U32) | 0);
}

export function loadU53(header: Int32Array, lo: number, hi: number): number {
  return (sabLoad(header, lo) >>> 0) + sabLoad(header, hi) * U32;
}

export function publishMemory(sab: SharedArrayBuffer, bytes: number): void {
  if (bytes > 0)
    sabStore(new Int32Array(sab, 0, SAB_HEADER_I32), SAB_I_MEMORY, Math.ceil(bytes / 65536));
}

export const SAB_STATE_IDLE = 0;
export const SAB_STATE_PENDING = 1;
export const SAB_STATE_READY = 2;

export const SAB_STATUS_BYTES = 1;
export const SAB_STATUS_JSON = 2;
export const SAB_STATUS_VOID = 3;
export const SAB_STATUS_ERRNO = 4;

export const SAB_DEFAULT_WINDOW_BYTES = 1024 * 1024;

export const SAB_MIN_BYTES = SAB_HEADER_BYTES + 4096;

export const SYNC_SAB_REQ_MSG = 'sync-sab-req';

export const SYNC_SAB_NEXT_MSG = 'sync-sab-next';

export type SyncSabRequestBody = (Omit<SyncFsRequest, 'token'> | WasmSyscall | SpawnSetupCall) & {
  rootVersion?: number;
};

export const CALL_ABORT: unique symbol = Symbol('slicc-call-abort');

export function callAbort(req: object): AbortSignal | undefined {
  const signal = (req as { [CALL_ABORT]?: unknown })[CALL_ABORT];
  return signal instanceof AbortSignal ? signal : undefined;
}

export interface SyncSabReqMsg {
  type: typeof SYNC_SAB_REQ_MSG;
  id: number;
  req: SyncSabRequestBody;
  limit?: number;
}

export const limitOf = (ms: number): { limit?: number } =>
  Number.isFinite(ms) ? { limit: ms } : {};

export interface SyncSabNextMsg {
  type: typeof SYNC_SAB_NEXT_MSG;
  id: number;
  offset: number;
}

export interface SabEncodedResult {
  status: number;
  payload: Uint8Array;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function encodeSabResult(result: SyncFsResult): SabEncodedResult {
  if (!result.ok) {
    return {
      status: SAB_STATUS_ERRNO,
      payload: encoder.encode(
        JSON.stringify({
          errno: result.errno,
          message: result.message,
          ...(result.direct ? { direct: true } : {}),
          ...(result.dev !== undefined ? { dev: result.dev } : {}),
          ...(result.tree ? { tree: true } : {}),
          ...(result.detail ? { detail: result.detail } : {}),
        })
      ),
    };
  }
  switch (result.kind) {
    case 'bytes':
      return { status: SAB_STATUS_BYTES, payload: result.bytes };
    case 'json':
      return { status: SAB_STATUS_JSON, payload: encoder.encode(JSON.stringify(result.json)) };
    default:
      return { status: SAB_STATUS_VOID, payload: new Uint8Array(0) };
  }
}

export function decodeSabResult(status: number, payload: Uint8Array): SyncFsResult {
  switch (status) {
    case SAB_STATUS_BYTES:
      return { ok: true, kind: 'bytes', bytes: payload };
    case SAB_STATUS_VOID:
      return { ok: true, kind: 'void' };
    case SAB_STATUS_JSON: {
      try {
        return { ok: true, kind: 'json', json: JSON.parse(decodeText.call(decoder, payload)) };
      } catch {
        return { ok: false, errno: 'EIO', message: 'sync-sab: malformed json payload' };
      }
    }
    case SAB_STATUS_ERRNO: {
      try {
        const parsed = JSON.parse(decodeText.call(decoder, payload)) as {
          errno?: unknown;
          message?: unknown;
          direct?: unknown;
          dev?: unknown;
          tree?: unknown;
          detail?: unknown;
        };
        const errno =
          typeof parsed.errno === 'string' && /^E[A-Z]+$|^EAI_[A-Z]+$/.test(parsed.errno)
            ? parsed.errno
            : 'EIO';
        const message = String(parsed.message ?? errno);
        return {
          ok: false,
          errno,
          message,
          ...(parsed.direct === true ? { direct: true as const } : {}),
          ...(typeof parsed.dev === 'string' ? { dev: parsed.dev } : {}),
          ...(parsed.tree === true ? { tree: true as const } : {}),
          ...(parsed.detail === 'transport' ||
          parsed.detail === 'placeholder' ||
          parsed.detail === 'forbidden-header'
            ? { detail: parsed.detail }
            : {}),
        };
      } catch {
        return { ok: false, errno: 'EIO', message: 'sync-sab: malformed errno payload' };
      }
    }
    default:
      return { ok: false, errno: 'EIO', message: `sync-sab: unknown status ${status}` };
  }
}

export interface SabViews {
  header: Int32Array;
  window: Uint8Array;
}

export function sabViews(sab: SharedArrayBuffer): SabViews {
  if (sab.byteLength < SAB_MIN_BYTES) {
    throw new Error(`sync-sab: buffer too small (${sab.byteLength} < ${SAB_MIN_BYTES})`);
  }
  return {
    header: new Int32Array(sab, 0, SAB_HEADER_I32),
    window: new Uint8Array(sab, SAB_HEADER_BYTES),
  };
}
