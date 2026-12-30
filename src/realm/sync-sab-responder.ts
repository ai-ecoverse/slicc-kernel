import { headerNotified } from '../async/header-hook.ts';
import { type WakingLimit, WakingLimits } from '../waking-limit.ts';
import type { SyncFsResult } from './sync-fs-wire.ts';
import type { SyncSabRequestBody } from './sync-sab-wire.ts';
import {
  encodeSabResult,
  SAB_I_CHUNK,
  SAB_I_OFFSET,
  SAB_I_OFFSET_HI,
  SAB_I_PUB,
  SAB_I_REQ,
  SAB_I_SEQ,
  SAB_I_STATE,
  SAB_I_STATUS,
  SAB_I_TOTAL,
  SAB_I_TOTAL_HI,
  SAB_STATE_READY,
  type SabViews,
  SYNC_SAB_NEXT_MSG,
  SYNC_SAB_REQ_MSG,
  type SyncSabNextMsg,
  type SyncSabReqMsg,
  sabViews,
  storeU53,
} from './sync-sab-wire.ts';

export interface SabPortLike {
  addEventListener(type: 'message', handler: (event: MessageEvent) => void): void;
  removeEventListener(type: 'message', handler: (event: MessageEvent) => void): void;
}

export interface SyncSabResponderHandle {
  dispose(): void;
}

interface Reply {
  id: number;
  status: number;
  payload: Uint8Array;
}

export type SyncSabDispatchRequest = SyncSabRequestBody & { token: string };

export interface SyncSabResponderOptions {
  dispatch: (req: SyncSabDispatchRequest) => Promise<SyncFsResult>;
}

export function attachSyncSabResponder(
  port: SabPortLike,
  sab: SharedArrayBuffer,
  token: string,
  opts: SyncSabResponderOptions
): SyncSabResponderHandle {
  const views: SabViews = sabViews(sab);
  const { header, window } = views;
  let kept: Reply | undefined;
  const limits = new WakingLimits();
  let last: WakingLimit | undefined;
  let disposed = false;

  const { dispatch } = opts;

  const asked = (id: number): boolean => Atomics.load(header, SAB_I_REQ) === id;

  function publish(reply: Reply, offset: number): void {
    const { id, status, payload } = reply;
    const chunk = Math.min(window.byteLength, payload.byteLength - offset);
    if (chunk > 0) window.set(payload.subarray(offset, offset + chunk));
    Atomics.store(header, SAB_I_STATUS, status);
    storeU53(header, SAB_I_TOTAL, SAB_I_TOTAL_HI, payload.byteLength);
    Atomics.store(header, SAB_I_CHUNK, chunk);
    storeU53(header, SAB_I_OFFSET, SAB_I_OFFSET_HI, offset);
    Atomics.store(header, SAB_I_SEQ, id);
    Atomics.store(header, SAB_I_STATE, SAB_STATE_READY);
    Atomics.add(header, SAB_I_PUB, 1);
    Atomics.notify(header, SAB_I_PUB);
    headerNotified(header, SAB_I_PUB);
    kept = offset + chunk < payload.byteLength ? reply : undefined;
  }

  function settle(id: number, result: SyncFsResult): void {
    if (disposed || !asked(id)) return;
    publish({ id, ...encodeSabResult(result) }, 0);
  }

  const handler = (event: MessageEvent): void => {
    const data = event.data as
      | { type?: unknown; id?: unknown; req?: unknown; offset?: unknown; limit?: unknown }
      | undefined;
    if (!data || typeof data.id !== 'number') return;
    if (data.type === SYNC_SAB_NEXT_MSG) {
      const reply = kept;
      const offset = (data as Partial<SyncSabNextMsg>).offset;
      if (
        reply?.id !== data.id ||
        typeof offset !== 'number' ||
        !Number.isInteger(offset) ||
        offset < 0 ||
        offset > reply.payload.byteLength
      ) {
        settle(data.id, { ok: false, errno: 'EIO', message: 'sync-sab: bad continuation' });
        return;
      }
      publish(reply, offset);
      return;
    }
    if (data.type !== SYNC_SAB_REQ_MSG || !data.req || typeof data.req !== 'object') return;
    const { id, limit } = data;
    const body = (data as SyncSabReqMsg).req;
    const req = { ...body, token } as SyncSabDispatchRequest;
    let waits = true;
    const answer = (result: SyncFsResult): void => {
      if (!waits) return;
      waits = false;
      within?.stop();
      settle(id, result);
    };
    const failed = (message: string) => answer({ ok: false, errno: 'EIO', message });
    const within =
      typeof limit === 'number'
        ? limits.limited(limit, () => failed(`no answer within ${limit} ms`))
        : undefined;
    last = within;
    let dispatched: Promise<SyncFsResult>;
    try {
      dispatched = dispatch(req);
    } catch (err) {
      failed(err instanceof Error ? err.message : String(err));
      return;
    }
    void dispatched.then(answer, (err) => failed(err instanceof Error ? err.message : String(err)));
  };

  port.addEventListener('message', handler);
  return {
    dispose: () => {
      if (disposed) return;
      disposed = true;
      port.removeEventListener('message', handler);
      last?.stop();
      kept = undefined;
    },
  };
}
