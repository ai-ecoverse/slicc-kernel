import type { SealedCaller } from '../sealed.ts';
import {
  FORBIDDEN_HEADER,
  type HeaderList,
  type NetworkCaller,
  type RealmRedirectHop,
  type RealmRedirectPolicy,
  type RealmTransport,
  type RealmTransportRequest,
  type RealmTransportResponse,
  type RealmTransportTraits,
  type RealmWebSocket,
  type RealmWebSocketMessage,
  type RealmWebSocketRequest,
} from './transport.ts';
import { MessageQueue, payloadSize } from './ws-queue.ts';

export type TransportCall =
  | {
      net: 'fetch';
      nid: number;
      url: string;
      method: string;
      headers: HeaderList;
      body?: Uint8Array;
      streamed?: true;
      redirect?: RealmRedirectPolicy;
      owner?: number;
      stamp?: SealedCaller;
      caller?: NetworkCaller;
    }
  | { net: 'body-chunk'; nid: number; bytes: Uint8Array }
  | { net: 'body-end'; nid: number }
  | { net: 'body-error'; nid: number; message: string }
  | { net: 'read'; nid: number }
  | { net: 'cancel'; nid: number }
  | {
      net: 'ws-open';
      nid: number;
      url: string;
      protocols: string[];
      headers: HeaderList;
      owner?: number;
      caller?: NetworkCaller;
    }
  | { net: 'ws-send'; nid: number; data: RealmWebSocketMessage }
  | { net: 'ws-close'; nid: number; code?: number; reason?: string }
  | { net: 'ws-consumed'; nid: number; n: number };

export type TransportReply =
  | {
      net: 'head';
      nid: number;
      status: number;
      statusText: string;
      headers: HeaderList;
      url?: string;
      redirected?: boolean;
      redirects?: readonly RealmRedirectHop[];
      opaqueRedirect?: true;
    }
  | { net: 'chunk'; nid: number; bytes: Uint8Array }
  | { net: 'body-pull'; nid: number }
  | { net: 'end'; nid: number }
  | {
      net: 'error';
      nid: number;
      message: string;
      status?: number;
      code?: string;
      detail?: 'transport' | typeof FORBIDDEN_HEADER;
    }
  | { net: 'ws-opened'; nid: number; protocol: string }
  | { net: 'ws-message'; nid: number; data: RealmWebSocketMessage }
  | { net: 'ws-acked'; nid: number; n: number }
  | { net: 'ws-closed'; nid: number; code: number; reason: string };

export interface TransportPort {
  postMessage(message: TransportCall): void;
}

export class TransportError extends Error {
  readonly status: number | undefined;
  readonly code: string | undefined;
  readonly detail: 'transport' | typeof FORBIDDEN_HEADER | undefined;

  constructor(message: string, status?: number, code?: string, detail?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.detail = detail === 'transport' || detail === FORBIDDEN_HEADER ? detail : undefined;
  }
}

export function unfollowed(redirect?: RealmRedirectPolicy): boolean {
  return redirect !== undefined && redirect !== 'follow';
}

function honors(traits: RealmTransportTraits, redirect?: RealmRedirectPolicy): boolean {
  if (traits.redirectPolicy === true) return true;
  const hops = traits.redirectHops as unknown;
  const raw = traits.manualRedirects === true && (hops === undefined || hops === false);
  return redirect === 'manual' && raw;
}

function refused(message: string): TransportError {
  return new TransportError(message, 502, undefined, 'transport');
}

interface Waiter {
  resolve(reply: TransportReply): void;
  reject(error: Error): void;
}

export class RemoteTransport implements RealmTransport {
  traits: RealmTransportTraits;

  private readonly port: TransportPort;

  private readonly waiting = new Map<number, Waiter>();

  private nextId = 0;

  private readonly sockets = new Map<number, { queue: MessageQueue; acked(n: number): void }>();

  private readonly uploads = new Map<number, AsyncIterator<Uint8Array>>();

  private failure: Error | undefined;

  private readonly attributed: boolean;

  constructor(port: TransportPort, traits: RealmTransportTraits, attributed = false) {
    this.port = port;
    this.traits = traits;
    this.attributed = attributed;
  }

  receive(reply: TransportReply): void {
    if (reply.net === 'body-pull') {
      void this.pull(reply.nid);
      return;
    }
    const socket = this.sockets.get(reply.nid);
    if (socket && this.toSocket(reply, socket)) return;
    const waiter = this.waiting.get(reply.nid);
    if (!waiter) return;
    this.waiting.delete(reply.nid);
    if (reply.net === 'error') {
      waiter.reject(new TransportError(reply.message, reply.status, reply.code, reply.detail));
    } else waiter.resolve(reply);
  }

  private toSocket(
    reply: TransportReply,
    socket: { queue: MessageQueue; acked(n: number): void }
  ): boolean {
    if (reply.net === 'ws-message') socket.queue.push(reply.data);
    else if (reply.net === 'ws-acked') socket.acked(reply.n);
    else if (reply.net === 'ws-closed') {
      this.sockets.delete(reply.nid);
      socket.queue.end({ code: reply.code, reason: reply.reason });
    } else return false;
    return true;
  }

  private async pull(nid: number): Promise<void> {
    const upload = this.uploads.get(nid);
    if (!upload) {
      this.port.postMessage({ net: 'body-error', nid, message: 'the request body is gone' });
      return;
    }
    try {
      const next = await upload.next();
      if (next.done) {
        this.uploads.delete(nid);
        this.port.postMessage({ net: 'body-end', nid });
      } else this.port.postMessage({ net: 'body-chunk', nid, bytes: next.value });
    } catch (e) {
      this.uploads.delete(nid);
      this.port.postMessage({
        net: 'body-error',
        nid,
        message: e instanceof Error ? e.message : String(e),
      });
    }
  }

  private dropUpload(nid: number): void {
    const upload = this.uploads.get(nid);
    this.uploads.delete(nid);
    void upload?.return?.().catch(() => undefined);
  }

  fail(error: Error): void {
    this.failure = error;
    for (const nid of [...this.uploads.keys()]) this.dropUpload(nid);
    for (const waiter of this.waiting.values()) waiter.reject(error);
    this.waiting.clear();
    for (const socket of this.sockets.values())
      socket.queue.end({ code: 1011, reason: error.message });
    this.sockets.clear();
  }

  private ask(call: TransportCall): Promise<TransportReply> {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      this.waiting.set(call.nid, { resolve, reject });
      this.port.postMessage(call);
    });
  }

  private cancel(nid: number): void {
    const waiter = this.waiting.get(nid);
    this.waiting.delete(nid);
    waiter?.reject(new TransportError('the request was cancelled'));
    this.port.postMessage({ net: 'cancel', nid });
  }

  async fetch(
    request: RealmTransportRequest,
    owner?: number,
    stamp?: SealedCaller,
    caller?: NetworkCaller
  ): Promise<RealmTransportResponse> {
    const nid = ++this.nextId;
    const { signal, redirect } = request;
    signal.throwIfAborted();
    if (unfollowed(redirect) && !honors(this.traits, redirect)) {
      throw refused(`this transport cannot honor redirect: ${redirect}`);
    }
    let finished = false;
    const abort = () => {
      finished = true;
      this.dropUpload(nid);
      this.cancel(nid);
    };
    signal.addEventListener('abort', abort, { once: true });
    const finish = () => {
      this.dropUpload(nid);
      if (finished) return;
      finished = true;
      signal.removeEventListener('abort', abort);
    };
    if (request.bodyStream) this.uploads.set(nid, request.bodyStream[Symbol.asyncIterator]());
    let head: TransportReply;
    try {
      head = await this.ask({
        net: 'fetch',
        nid,
        url: request.url,
        method: request.method,
        headers: request.headers,
        ...(request.bodyStream
          ? { streamed: true as const }
          : request.body
            ? { body: request.body }
            : {}),
        ...(redirect !== undefined ? { redirect } : {}),
        ...(owner !== undefined ? { owner } : {}),
        ...(stamp ? { stamp } : {}),
        ...(this.attributed && caller ? { caller } : {}),
      });
    } catch (e) {
      finish();
      throw e;
    }
    const { status, statusText, headers, url, redirected, redirects, opaqueRedirect } =
      head as Extract<TransportReply, { net: 'head' }>;
    const read = async (): Promise<Uint8Array | undefined> => {
      if (finished) return undefined;
      const reply = await this.ask({ net: 'read', nid }).catch((e: unknown) => {
        finish();
        throw e;
      });
      if (reply.net === 'chunk') return reply.bytes;
      finish();
      return undefined;
    };
    const cancel = async () => {
      if (finished) return;
      finish();
      this.cancel(nid);
    };
    if (unfollowed(redirect) && (redirected || redirects?.length)) {
      await cancel();
      throw refused(`this transport followed a redirect despite redirect: ${redirect}`);
    }
    return {
      ...(url !== undefined ? { url } : {}),
      ...(redirected !== undefined ? { redirected } : {}),
      ...(redirects ? { redirects } : {}),
      ...(opaqueRedirect ? { opaqueRedirect } : {}),
      status,
      statusText,
      headers,
      cancel,
      body: {
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            const bytes = await read();
            return bytes ? { value: bytes, done: false } : { value: undefined, done: true };
          },
          return: async () => {
            await cancel();
            return { value: undefined, done: true };
          },
        }),
      },
    };
  }

  async websocket(
    request: RealmWebSocketRequest,
    owner?: number,
    caller?: NetworkCaller
  ): Promise<RealmWebSocket> {
    const nid = ++this.nextId;
    const { signal } = request;
    signal.throwIfAborted();
    const abort = () => this.cancel(nid);
    signal.addEventListener('abort', abort, { once: true });
    let opened: TransportReply;
    try {
      opened = await this.ask({
        net: 'ws-open',
        nid,
        url: request.url,
        protocols: request.protocols,
        headers: request.headers,
        ...(this.attributed && owner !== undefined ? { owner } : {}),
        ...(this.attributed && caller ? { caller } : {}),
      });
    } finally {
      signal.removeEventListener('abort', abort);
    }
    const close = (code?: number, reason?: string) =>
      this.port.postMessage({ net: 'ws-close', nid, code, reason });
    const queue = new MessageQueue(
      () => close(1000, 'a message is too big'),
      Number.POSITIVE_INFINITY,
      (n) => this.port.postMessage({ net: 'ws-consumed', nid, n })
    );
    let unacked = 0;
    this.sockets.set(nid, { queue, acked: (n) => void (unacked -= n) });
    return {
      protocol: (opened as Extract<TransportReply, { net: 'ws-opened' }>).protocol,
      get buffered() {
        return unacked;
      },
      send: (data) => {
        unacked += payloadSize(data);
        this.port.postMessage({ net: 'ws-send', nid, data });
      },
      messages: queue,
      close,
      closed: queue.closed,
    };
  }
}
