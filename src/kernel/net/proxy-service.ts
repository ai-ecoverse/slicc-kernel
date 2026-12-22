import {
  acceptKey,
  closeFrame,
  frame,
  isUpgrade,
  OP_BINARY,
  OP_TEXT,
  pongFrame,
  sendableCode,
  switchingHead,
  WsError,
  WsReader,
} from '../../cdp/websocket.ts';
import { KernelError } from '../fd-table.ts';
import type { KernelSocket, LoopbackNet } from '../socket.ts';
import {
  type ByteSource,
  chunk,
  fieldTokens,
  fieldValues,
  HttpError,
  Incoming,
  LAST_CHUNK,
  latin1Bytes,
  parseRequestHead,
  REASON,
  type RequestHead,
  readBody,
  requestFraming,
  responseHead,
  streamBody,
} from './http1.ts';
import { toHostLoopback } from './loopback-names.ts';
import { PlaceholderRefused } from './placeholder-floor.ts';
import type {
  HeaderList,
  NetworkCaller,
  RealmTransport,
  RealmTransportResponse,
  RealmWebSocket,
} from './transport.ts';
import { MESSAGE_LIMIT } from './ws-queue.ts';

const SEND_BUFFER = 1024 * 1024;
const TLS_HANDSHAKE = 0x16;
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
export const NO_WEBSOCKET =
  'WebSocket not supported by this transport (fetchTransport needs { webSocket: true })';

export const REALM_PROXY_PORT = 3128;
const REQUEST_LINE_MAX = 8192;
const REQUEST_LINE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+ \S+ HTTP\/1\.[01]\r?\n$/;
const NOT_HTTP = 'not HTTP/1.1: TLS through the transport carries only HTTP/1.1 and WebSocket';
export interface ProxyLimits {
  maxConnections: number;
  maxHead: number;
  idleMs: number;
  bodyBudget: number;
  closeWaitMs: number;
}
const DEFAULT_LIMITS: ProxyLimits = {
  maxConnections: 64,
  maxHead: 64 * 1024,
  idleMs: 120000,
  bodyBudget: 128 * 1024 * 1024,
  closeWaitMs: 5000,
};
export interface TunnelTarget {
  host: string;
  port: number;
}
export interface HttpSink {
  write(bytes: Uint8Array, signal?: AbortSignal): Promise<unknown>;
}
export type ServeHttp = (source: ByteSource, sink: HttpSink, origin: string) => Promise<void>;
export type TunnelHandler = (
  conn: KernelSocket,
  incoming: Incoming,
  target: TunnelTarget,
  signal: AbortSignal,
  serveHttp: ServeHttp
) => Promise<void>;
export interface RealmProxyOptions {
  net: LoopbackNet;
  transport: RealmTransport;
  host?: string;
  port?: number;
  tunnel?: TunnelHandler;
  tunnelReady?: () => Promise<void>;
  limits?: Partial<ProxyLimits>;
}
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);
const REQUEST_OWN = new Set(['host', 'content-length', 'expect']);
class Budget {
  private free: number;
  private waiters: Array<() => void> = [];
  constructor(free: number) {
    this.free = free;
  }
  async acquire(n: number, signal: AbortSignal): Promise<void> {
    while (this.free < n) {
      signal.throwIfAborted();
      await new Promise<void>((resolve) => {
        const done = (): void => {
          signal.removeEventListener('abort', done);
          resolve();
        };
        this.waiters.push(done);
        signal.addEventListener('abort', done, { once: true });
      });
    }
    this.free -= n;
  }
  release(n: number): void {
    this.free += n;
    const waiters = this.waiters;
    this.waiters = [];
    for (const wake of waiters) wake();
  }
}
export function canonicalHost(host: string): string | undefined {
  const bare = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  try {
    return new URL(`http://${bare}/`).hostname;
  } catch {
    return undefined;
  }
}
function localV4(a: number, b: number): boolean {
  return a === 127 || a === 0 || (a === 169 && b === 254);
}
function hextets(address: string): number[] | undefined {
  const [head, tail, extra] = address.split('::');
  if (extra !== undefined) return undefined;
  const part = (text: string | undefined) =>
    text ? text.split(':').map((h) => Number.parseInt(h, 16)) : [];
  const front = part(head);
  const back = part(tail);
  const groups =
    tail === undefined
      ? front
      : [...front, ...new Array(8 - front.length - back.length).fill(0), ...back];
  return groups.length === 8 && groups.every((g) => g >= 0 && g <= 0xffff) ? groups : undefined;
}
function localV6(address: string): boolean {
  const g = hextets(address);
  if (!g) return true;
  if ((g[0] & 0xffc0) === 0xfe80) return true;
  const zeroPrefix = g.slice(0, 5).every((x) => x === 0);
  if (!zeroPrefix) return false;
  if (g[5] === 0xffff || (g[5] === 0 && g[6] !== 0)) return localV4(g[6] >> 8, g[6] & 0xff);
  return g[5] === 0 && g[6] === 0;
}
export function isLoopbackHost(hostname: string): boolean {
  const canonical = canonicalHost(hostname);
  if (canonical === undefined) return false;
  const host = canonical.replace(/\.+$/, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.startsWith('[')) return localV6(host.slice(1, -1));
  const v4 = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host);
  return v4 ? localV4(Number(v4[1]), Number(v4[2])) : false;
}
function dropped(headers: HeaderList): Set<string> {
  return new Set([...HOP_BY_HOP, ...fieldTokens(headers, 'connection')]);
}
export function forwardRequestHeaders(headers: HeaderList): HeaderList {
  const drop = dropped(headers);
  return headers.filter(([name]) => {
    const lower = name.toLowerCase();
    return !drop.has(lower) && !REQUEST_OWN.has(lower);
  });
}
export function forwardResponseHeaders(
  headers: HeaderList,
  opts: {
    encodedBodies: boolean;
    bodiless: boolean;
  }
): Array<readonly [string, string]> {
  const drop = dropped(headers);
  if (!opts.encodedBodies) drop.add('content-encoding');
  if (!(opts.encodedBodies && opts.bodiless)) drop.add('content-length');
  return headers.filter(([name]) => !drop.has(name.toLowerCase()));
}
function keepsAlive(req: RequestHead): boolean {
  const tokens = fieldTokens(req.headers, 'connection');
  if (tokens.includes('close')) return false;
  return req.minor >= 1 || tokens.includes('keep-alive');
}
export function tunnelRequestUrl(req: RequestHead, origin: string): string {
  const base = new URL(origin);
  let url: URL;
  try {
    url = new URL(req.target, req.target.startsWith('/') ? base : undefined);
  } catch {
    throw new HttpError(400, 'malformed request target');
  }
  const hosts = fieldValues(req.headers, 'host');
  const hostOk = hosts.every(
    (h) => URL.canParse(`https://${h}`) && new URL(`https://${h}`).host === base.host
  );
  if (url.origin !== base.origin || !hostOk) {
    throw new HttpError(421, `this tunnel is for ${base.host}`);
  }
  return url.href;
}
export function requestUrl(req: RequestHead): string {
  if (req.target.startsWith('/')) {
    throw new HttpError(400, 'this is a proxy: send the absolute URL (GET http://host/path)');
  }
  let url: URL;
  try {
    url = new URL(req.target);
  } catch {
    throw new HttpError(400, 'malformed request target');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new HttpError(400, `unsupported scheme ${url.protocol}`);
  }
  if (isLoopbackHost(url.hostname)) {
    throw new HttpError(
      403,
      `${url.hostname} is the realm's own loopback, which the proxy does not reach: list it in no_proxy`
    );
  }
  return url.href;
}
export function tunnelTarget(req: RequestHead): TunnelTarget {
  const match = /^([A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\]):(\d{1,5})$/.exec(req.target);
  const port = Number(match?.[2]);
  if (!match || port < 1 || port > 65535) {
    throw new HttpError(400, 'CONNECT needs host:port');
  }
  const host = canonicalHost(match[1]);
  if (host === undefined) throw new HttpError(400, 'CONNECT needs host:port');
  if (isLoopbackHost(host)) {
    throw new HttpError(
      403,
      `${host} is the realm's own loopback, which the proxy does not reach: list it in no_proxy`
    );
  }
  return { host, port };
}
export async function watchHangup(
  conn: KernelSocket,
  abort: AbortController,
  until: AbortSignal
): Promise<void> {
  while (!until.aborted && !abort.signal.aborted) {
    if (conn.poll().hangup) {
      abort.abort(new KernelError('EPIPE'));
      return;
    }
    try {
      await conn.changed(until);
    } catch {
      return;
    }
  }
}
const BODILESS_METHODS = new Set(['GET', 'HEAD']);
async function* drain(
  body: AsyncGenerator<Uint8Array>,
  done: () => void
): AsyncGenerator<Uint8Array> {
  yield* body;
  done();
}
function untilAborted(
  response: Promise<RealmTransportResponse>,
  signal: AbortSignal
): Promise<RealmTransportResponse> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason ?? new KernelError('EINTR'));
      response.then((late) => late.cancel()).catch(() => undefined);
    };
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    response.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}
interface Idle {
  ms: number;
}
interface Exchange {
  sink: HttpSink;
  incoming: Incoming;
  origin?: string;
  conn?: KernelSocket;
  socket: KernelSocket;
  idle: Idle;
}
function plainResponse(status: number, message: string): RealmTransportResponse {
  const body = latin1Bytes(`slicc realm proxy: ${message}\n`);
  return {
    status,
    statusText: REASON[status] ?? '',
    headers: [['Content-Type', 'text/plain; charset=utf-8']],
    body: (async function* () {
      yield body;
    })(),
    cancel: async () => undefined,
  };
}
function timedSource(conn: KernelSocket, idle: Idle, stop: AbortSignal): ByteSource {
  return {
    read: (max, signal) => {
      const own = signal ? [stop, signal] : [stop];
      if (Number.isFinite(idle.ms)) own.push(AbortSignal.timeout(idle.ms));
      return conn.read(max, AbortSignal.any(own));
    },
  };
}
function connectorOf({ peerCred }: KernelSocket): NetworkCaller | undefined {
  if (!peerCred) return undefined;
  if (!peerCred.caller) throw new KernelError('ESRCH', 'the connecting process is gone');
  return { ...peerCred.caller, via: 'proxy' };
}

export function webSocketTarget(req: RequestHead): RequestHead {
  return { ...req, target: req.target.replace(/^ws(s?):/i, (_, s) => `http${s.toLowerCase()}:`) };
}
function wireCode(code: number): number {
  if (code === 1005) return 1000;
  return sendableCode(code) ? code : 1011;
}
function quietly(ms: number): Promise<void> {
  return new Promise((resolve) => {
    AbortSignal.timeout(ms).addEventListener('abort', () => resolve(), { once: true });
  });
}
export class RealmProxy {
  private readonly options: RealmProxyOptions;
  private readonly listener: KernelSocket;
  private readonly stop = new AbortController();
  private readonly limits: ProxyLimits;
  private readonly slots: Budget;
  private readonly bodies: Budget;
  private readonly connections = new Set<KernelSocket>();
  private warnedWebSocket = false;
  readonly closed: Promise<void>;
  readonly port: number;
  constructor(options: RealmProxyOptions) {
    this.options = options;
    this.limits = { ...DEFAULT_LIMITS, ...options.limits };
    this.slots = new Budget(this.limits.maxConnections);
    this.bodies = new Budget(this.limits.bodyBudget);
    this.listener = options.net.listen({
      family: 'inet',
      host: options.host ?? '127.0.0.1',
      port: options.port ?? REALM_PROXY_PORT,
    });
    this.port = this.listener.local?.family === 'inet' ? this.listener.local.port : 0;
    this.closed = this.acceptLoop();
  }
  get stopped(): boolean {
    return this.stop.signal.aborted;
  }
  close(): void {
    if (this.stop.signal.aborted) return;
    this.stop.abort();
    this.listener.close();
    for (const conn of this.connections) conn.close();
  }
  private async acceptLoop(): Promise<void> {
    const served = new Set<Promise<void>>();
    try {
      for (;;) {
        await this.slots.acquire(1, this.stop.signal);
        let conn: KernelSocket;
        try {
          conn = await this.listener.accept(this.stop.signal);
        } catch {
          this.slots.release(1);
          break;
        }
        const done = this.serve(conn).finally(() => {
          this.slots.release(1);
          served.delete(done);
        });
        served.add(done);
      }
    } catch {}
    await Promise.allSettled([...served]);
  }
  private async serve(conn: KernelSocket): Promise<void> {
    this.connections.add(conn);
    const idle = { ms: this.limits.idleMs };
    const incoming = new Incoming(timedSource(conn, idle, this.stop.signal));
    try {
      await this.requests({ sink: conn, incoming, conn, socket: conn, idle });
    } finally {
      this.connections.delete(conn);
      conn.close();
    }
  }
  async serveOrigin(conn: KernelSocket, origin: string): Promise<void> {
    if (this.stop.signal.aborted) {
      conn.close();
      return;
    }
    this.connections.add(conn);
    const idle = { ms: this.limits.idleMs };
    const incoming = new Incoming(timedSource(conn, idle, this.stop.signal));
    try {
      const line = await incoming.firstLine(REQUEST_LINE_MAX).catch(() => '');
      if (line !== '' && !REQUEST_LINE.test(line)) {
        await this.refuse(conn, new HttpError(400, NOT_HTTP));
        return;
      }
      await this.requests({ sink: conn, incoming, origin, socket: conn, idle });
    } finally {
      this.connections.delete(conn);
      conn.close();
    }
  }
  private async requests(ctx: Exchange): Promise<void> {
    try {
      for (;;) {
        const head = await ctx.incoming.head(this.limits.maxHead);
        if (!head || !(await this.exchange(ctx, head))) break;
      }
    } catch (e) {
      if (e instanceof HttpError) await this.refuse(ctx.sink, e);
    }
  }
  private async refuse(sink: HttpSink, error: HttpError): Promise<void> {
    try {
      await this.relay(sink, 'GET', 1, plainResponse(error.status, error.message), false);
    } catch {}
  }
  private async exchange(ctx: Exchange, head: Uint8Array): Promise<boolean> {
    const { sink: conn, incoming } = ctx;
    const req = parseRequestHead(head);
    if (req.method === 'CONNECT') {
      if (!ctx.conn) throw new HttpError(400, 'CONNECT inside a tunnel');
      await this.connect(ctx.conn, incoming, req, ctx.idle);
      return false;
    }
    if (req.method === 'GET' && isUpgrade(req.headers)) {
      await this.websocket(ctx, req);
      return false;
    }
    const url = ctx.origin ? tunnelRequestUrl(req, ctx.origin) : requestUrl(req);
    const keep = keepsAlive(req);
    const framing = requestFraming(req.headers);
    const streaming =
      this.options.transport.traits.streamingBodies === true &&
      framing.kind !== 'none' &&
      !BODILESS_METHODS.has(req.method);
    const reserve = streaming
      ? 0
      : framing.kind === 'length'
        ? framing.length
        : framing.kind === 'chunked'
          ? this.cap()
          : 0;
    if (reserve > this.cap()) throw new HttpError(413, `request body over ${this.cap()} bytes`);
    await this.expectContinue(conn, req, framing.kind !== 'none');
    await this.bodies.acquire(reserve, this.stop.signal);
    let response: RealmTransportResponse;
    const abort = new AbortController();
    const stopExchange = () => abort.abort();
    this.stop.signal.addEventListener('abort', stopExchange, { once: true });
    let drained = !streaming;
    try {
      try {
        const body = streaming
          ? drain(streamBody(incoming, framing, abort.signal), () => {
              drained = true;
            })
          : await readBody(incoming, framing, this.cap());
        const waiting = new AbortController();
        void watchHangup(ctx.socket, abort, waiting.signal);
        try {
          response = await this.upstream(req, url, body, abort.signal, ctx.socket);
        } finally {
          waiting.abort();
        }
      } finally {
        this.bodies.release(reserve);
      }
      const kept = await this.relay(conn, req.method, req.minor, response, keep && drained);
      return kept && drained;
    } finally {
      this.stop.signal.removeEventListener('abort', stopExchange);
      abort.abort();
    }
  }
  private cap(): number {
    return Math.min(this.options.transport.traits.maxRequestBody, this.limits.bodyBudget);
  }
  private async expectContinue(conn: HttpSink, req: RequestHead, hasBody: boolean): Promise<void> {
    const expect = fieldTokens(req.headers, 'expect');
    if (expect.length === 0) return;
    if (expect.length !== 1 || expect[0] !== '100-continue') {
      throw new HttpError(417, `unsupported expectation: ${expect.join(', ')}`);
    }
    if (hasBody && req.minor >= 1) {
      await conn.write(latin1Bytes('HTTP/1.1 100 Continue\r\n\r\n'), this.stop.signal);
    }
  }
  private async upstream(
    req: RequestHead,
    url: string,
    body: Uint8Array | AsyncIterable<Uint8Array> | undefined,
    signal: AbortSignal,
    socket: KernelSocket
  ): Promise<RealmTransportResponse> {
    const sent = BODILESS_METHODS.has(req.method) ? undefined : body;
    try {
      const caller = connectorOf(socket);
      const fetching = this.options.transport.fetch(
        {
          url: toHostLoopback(url),
          method: req.method.toUpperCase(),
          headers: forwardRequestHeaders(req.headers),
          ...(sent instanceof Uint8Array ? { body: sent } : sent ? { bodyStream: sent } : {}),
          signal,
        },
        socket.peerCred?.pid,
        socket.peerStamp,
        ...(caller ? [caller] : [])
      );
      return await untilAborted(fetching, signal);
    } catch (e) {
      if (signal.aborted) throw e;
      const message = e instanceof Error ? e.message : String(e);
      const status = (
        e as {
          status?: unknown;
        } | null
      )?.status;
      const own = typeof status === 'number' && status >= 400 && status <= 599 ? status : 502;
      return plainResponse(own, message || 'upstream request failed');
    }
  }
  private async relay(
    conn: HttpSink,
    method: string,
    minor: number,
    response: RealmTransportResponse,
    keepAlive: boolean
  ): Promise<boolean> {
    const status = response.status;
    const bodiless = method === 'HEAD' || status === 204 || status === 304 || status < 200;
    const headers = forwardResponseHeaders(response.headers, {
      encodedBodies: this.options.transport.traits.encodedBodies,
      bodiless,
    });
    const chunked = !bodiless && minor >= 1;
    const keep = keepAlive && (bodiless || chunked);
    headers.push(['Connection', keep ? 'keep-alive' : 'close']);
    if (chunked) headers.push(['Transfer-Encoding', 'chunked']);
    const signal = this.stop.signal;
    await conn.write(
      responseHead(status, response.statusText || REASON[status] || '', headers),
      signal
    );
    if (bodiless) {
      await response.cancel();
      return keep;
    }
    try {
      for await (const piece of response.body) {
        if (piece.length > 0) await conn.write(chunked ? chunk(piece) : piece, signal);
      }
    } catch {
      await response.cancel().catch(() => undefined);
      return false;
    }
    if (chunked) await conn.write(LAST_CHUNK, signal);
    return keep;
  }
  private async connect(
    conn: KernelSocket,
    incoming: Incoming,
    req: RequestHead,
    idle: Idle
  ): Promise<void> {
    const target = tunnelTarget(req);
    const refused = target.port === 443 ? await this.tunnelReady(target) : undefined;
    if (refused) throw refused;
    await conn.write(latin1Bytes('HTTP/1.1 200 Connection Established\r\n\r\n'), this.stop.signal);
    try {
      const first = await incoming.peek(this.stop.signal);
      if (first === undefined) return;
      if (first !== TLS_HANDSHAKE) {
        const origin = `http://${target.port === 80 ? target.host : `${target.host}:${target.port}`}`;
        await this.requests({ sink: conn, incoming, origin, socket: conn, idle });
        return;
      }
      const tunnel = this.options.tunnel;
      if (!tunnel || (target.port !== 443 && (await this.tunnelReady(target)))) return;
      await tunnel(conn, incoming, target, this.stop.signal, (source, sink, origin) =>
        this.requests({ sink, incoming: new Incoming(source), origin, socket: conn, idle })
      );
    } catch {}
  }
  private async tunnelReady(target: TunnelTarget): Promise<HttpError | undefined> {
    const name = `CONNECT ${target.host}:${target.port}`;
    if (!this.options.tunnel) return new HttpError(501, `${name}: no tunnels through this proxy`);
    try {
      await this.options.tunnelReady?.();
      return undefined;
    } catch (e) {
      return new HttpError(501, `${name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  private async websocket(ctx: Exchange, req: RequestHead): Promise<void> {
    const href = ctx.origin ? tunnelRequestUrl(req, ctx.origin) : requestUrl(webSocketTarget(req));
    const { transport } = this.options;
    if (!transport.traits.websocket || !transport.websocket) {
      if (!this.warnedWebSocket) {
        this.warnedWebSocket = true;
        console.warn(`slicc-kernel: a program asked for a WebSocket: ${NO_WEBSOCKET}`);
      }
      throw new HttpError(501, NO_WEBSOCKET);
    }
    const accept = await acceptKey(req.headers);
    const protocols = fieldValues(req.headers, 'sec-websocket-protocol')
      .flatMap((v) => v.split(','))
      .map((t) => t.trim())
      .filter((t) => t !== '');
    const hangup = new AbortController();
    const waiting = new AbortController();
    void watchHangup(ctx.socket, hangup, waiting.signal);
    let socket: RealmWebSocket;
    try {
      const request = {
        url: toHostLoopback(href).replace(/^http/, 'ws'),
        protocols,
        headers: forwardRequestHeaders(req.headers),
        signal: AbortSignal.any([this.stop.signal, hangup.signal]),
      };
      const caller = connectorOf(ctx.socket);
      socket = await transport.websocket(request, ctx.socket.peerCred?.pid, caller);
    } catch (e) {
      waiting.abort();
      const status = e instanceof PlaceholderRefused ? e.status : 502;
      throw new HttpError(status, e instanceof Error ? e.message : String(e));
    }
    ctx.idle.ms = Number.POSITIVE_INFINITY;
    try {
      if (hangup.signal.aborted) throw hangup.signal.reason;
      if (
        socket.protocol &&
        !(protocols.includes(socket.protocol) && TOKEN.test(socket.protocol))
      ) {
        throw new HttpError(502, 'the far end chose a subprotocol the client did not offer');
      }
      await ctx.sink.write(switchingHead(accept, socket.protocol), this.stop.signal);
      await this.bridge(ctx, socket, hangup.signal);
    } catch (e) {
      socket.close(1001, 'the client went away');
      throw e;
    } finally {
      waiting.abort();
    }
  }
  private async bridge(ctx: Exchange, socket: RealmWebSocket, hangup: AbortSignal): Promise<void> {
    const stop = this.stop.signal;
    let chain: Promise<unknown> = Promise.resolve();
    const toGuest = (bytes: Uint8Array): Promise<unknown> => {
      chain = chain.then(() => ctx.sink.write(bytes, stop));
      return chain;
    };
    const done = new AbortController();
    const reading = AbortSignal.any([stop, done.signal, hangup]);
    const stopping = () => socket.close(1001, 'the proxy is stopping');
    stop.addEventListener('abort', stopping, { once: true });
    let guestDone = false;
    let guestClosed = false;
    let closeSent = false;
    const outbound = (async () => {
      for await (const data of socket.messages) {
        if (guestDone) continue;
        const text = typeof data === 'string';
        await toGuest(
          frame(text ? OP_TEXT : OP_BINARY, text ? new TextEncoder().encode(data) : data)
        );
      }
      const closed = await socket.closed;
      if (guestDone) return;
      closeSent = true;
      await toGuest(closeFrame(wireCode(closed.code), closed.reason));
      if (guestClosed) return;
      AbortSignal.timeout(this.limits.closeWaitMs).addEventListener('abort', () => done.abort(), {
        once: true,
      });
    })().catch(() => done.abort());
    const reader = new WsReader(ctx.incoming, MESSAGE_LIMIT, true);
    try {
      for (;;) {
        const event = await reader.next(reading);
        if (!event) break;
        if (event.kind === 'ping') {
          await toGuest(pongFrame(event.payload));
          continue;
        }
        if (event.kind === 'close') {
          if (closeSent) break;
          guestClosed = true;
          const code = wireCode(event.code);
          socket.close(code, event.reason);
          await Promise.race([outbound, quietly(this.limits.closeWaitMs)]);
          guestDone = true;
          if (!closeSent) await toGuest(closeFrame(code, event.reason));
          break;
        }
        while (socket.buffered > SEND_BUFFER && !reading.aborted) await quietly(10);
        socket.send(event.kind === 'text' ? event.text : event.bytes);
      }
    } catch (e) {
      if (e instanceof WsError) {
        guestDone = true;
        socket.close(e.code, e.message);
        await toGuest(closeFrame(e.code, e.message)).catch(() => undefined);
      }
    } finally {
      guestDone = true;
      socket.close(1000, 'the client went away');
      stop.removeEventListener('abort', stopping);
      await Promise.race([outbound, quietly(this.limits.closeWaitMs)]);
    }
  }
}
