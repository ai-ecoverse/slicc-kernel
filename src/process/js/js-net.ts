import { E } from '../wasi/wasi-abi.ts';
import { JsCallError, type JsKernel } from './js-kernel.ts';
import { SocketReference } from './js-socket-stream.ts';
import type { JsSyncKernel } from './js-sync.ts';

export interface JsAddress {
  host: string;
  port: number;
}

export interface JsTlsSession {
  readonly path: 'transport' | 'kernel';
  readonly substitutes: boolean;
  readonly verified?: boolean;
  readonly verifiedBy?: 'bundled' | 'none';
  readonly protocol: 'transport' | 'TLSv1.2' | 'TLSv1.3';
  readonly alpnProtocol: string | false;
  readonly authorized: boolean;
  readonly authorizationError?: string;
  readonly servername: string;
  readonly peerCertificates?: readonly Uint8Array[];
  readonly cipher?: JsTlsCipher;
  readonly clientCertificate?: boolean;
  readonly sni?: boolean;
  readonly hostnameChecked?: boolean;
  readonly hostnameMatches?: boolean;
  readonly chainError?: string;
  readonly keylog?: readonly string[];
}

export interface JsTlsCipher {
  readonly name: string;
  readonly standardName: string;
  readonly version: 'TLSv1.0' | 'TLSv1.2' | 'TLSv1.3';
}

export interface JsTlsOptions {
  servername?: string;
  alpn?: string[];
  rejectUnauthorized?: boolean;
  ca?: unknown;
  path?: 'kernel' | 'transport';
  cert?: unknown;
  key?: unknown;
  passphrase?: string;
  pfx?: unknown;
  sni?: boolean;
  checkHostname?: boolean;
  server?: boolean;
  requestCert?: boolean;
  handshakeTimeout?: number;
  keylog?: boolean;
  select?: JsTlsSelect;
}

export interface JsTlsOffer {
  servername: string;
  protocols: string[];
}

export interface JsTlsChoice {
  context?: JsTlsContext | number;
  alpn?: string;
  refuse?: string | number;
}

export type JsTlsSelect = (
  offer: JsTlsOffer
) => JsTlsChoice | undefined | Promise<JsTlsChoice | undefined>;

export interface JsTlsContext {
  readonly fd: number;
  close(): Promise<void>;
}

export interface JsTlsContextOptions {
  cert: unknown;
  key: unknown;
  passphrase?: string;
  ca?: unknown;
  requestCert?: boolean;
  rejectUnauthorized?: boolean;
}

export interface JsTlsServerSession {
  readonly path: 'kernel';
  readonly protocol: 'TLSv1.2' | 'TLSv1.3';
  readonly alpnProtocol: string | false;
  readonly servername: string;
  readonly authorized: boolean;
  readonly authorizationError?: string;
  readonly peerCertificates: readonly Uint8Array[];
  readonly cipher: JsTlsCipher;
  readonly keylog?: readonly string[];
}

export interface JsConnection {
  readonly fd: number;
  readonly tls?: JsTlsSession;
  readonly local: JsAddress;
  readonly remote: JsAddress;
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  close(): Promise<void>;
  reset(): Promise<void>;
}

export interface JsListener extends AsyncIterable<JsConnection> {
  readonly fd: number;
  readonly host: string;
  readonly port: number;
  accept(options?: { signal?: AbortSignal }): Promise<JsConnection>;
  close(): Promise<void>;
}

export interface JsListenOptions {
  port?: number;
  host?: string;
  backlog?: number;
  tls?: JsTlsOptions;
}

export interface JsConnectOptions {
  host?: string;
  port?: number;
  signal?: AbortSignal;
  tls?: JsTlsOptions;
  socket?: JsConnection;
}

export interface JsResolveOptions {
  family?: 0 | 4 | 6;
  signal?: AbortSignal;
}

export interface JsNet {
  listen(options?: JsListenOptions): Promise<JsListener>;
  connect(options: JsConnectOptions): Promise<JsConnection>;
  secure(conn: JsConnection, tls: JsTlsOptions): Promise<JsConnection>;
  tlsContext(options: JsTlsContextOptions): Promise<JsTlsContext>;
  resolve(name: string, options?: JsResolveOptions): Promise<string[]>;
  adopt(fd: number): Promise<JsConnection | JsListener>;
}

interface WireSession {
  path?: 'transport' | 'kernel';
  substitutes?: boolean;
  verified?: boolean;
  verifiedBy?: 'bundled' | 'none';
  protocol?: 'TLSv1.2' | 'TLSv1.3';
  alpnProtocol: string | false;
  authorized?: boolean;
  authorizationError?: string;
  servername: string;
  peerCertificates?: string[];
  cipher?: JsTlsCipher;
  clientCertificate?: boolean;
  sni?: boolean;
  hostnameChecked?: boolean;
  hostnameMatches?: boolean;
  chainError?: string;
  keylog?: string[];
}

function fromBase64(text: string): Uint8Array {
  const bin = atob(text);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function toBase64(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

const PEM = /-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/g;

function caList(ca: unknown): string[] {
  const items = Array.isArray(ca) ? ca : [ca];
  const out: string[] = [];
  for (const item of items) {
    if (item instanceof Uint8Array && item[0] === 0x30) out.push(toBase64(item));
    else {
      const text = item instanceof Uint8Array ? new TextDecoder().decode(item) : String(item);
      out.push(...[...text.matchAll(PEM)].map((m) => (m[1] as string).replace(/\s+/g, '')));
    }
  }
  return out;
}

function keyText(key: unknown, what: string): string {
  if (key instanceof Uint8Array) return toBase64(key);
  if (typeof key === 'string') return toBase64(new TextEncoder().encode(key));
  throw new JsCallError('EINVAL', what, 'ERR_INVALID_ARG_TYPE: key must be a string or bytes');
}

function serveRequest(tls: JsTlsOptions) {
  const own = clientCert(tls, 'listen').clientCert;
  if (tls.select !== undefined && typeof tls.select !== 'function')
    throw new JsCallError('EINVAL', 'listen', 'ERR_INVALID_ARG_TYPE: select must be a function');
  if (!own && !tls.select)
    throw new JsCallError('EINVAL', 'listen', 'ERR_INVALID_ARG_VALUE: a server needs cert and key');
  return {
    ...(own ? { cert: own } : {}),
    ...(tls.select ? { select: true } : {}),
    ...(tls.ca ? { ca: caList(tls.ca) } : {}),
    ...(tls.requestCert ? { requestCert: true } : {}),
    ...(tls.rejectUnauthorized === false ? { rejectUnauthorized: false } : {}),
    ...(tls.alpn ? { alpn: [...tls.alpn] } : {}),
    ...(tls.handshakeTimeout !== undefined ? { handshakeTimeout: tls.handshakeTimeout } : {}),
    ...(tls.keylog === true ? { keylog: true } : {}),
  };
}

interface ServedWire {
  protocol: 'TLSv1.2' | 'TLSv1.3';
  alpnProtocol: string | false;
  servername: string;
  authorized: boolean;
  authorizationError?: string;
  peerCertificates: string[];
  cipher: JsTlsCipher;
  keylog?: string[];
}

function servedOf(r: ServedWire): JsTlsServerSession {
  const { authorizationError, ...rest } = r;
  return Object.freeze({
    ...rest,
    path: 'kernel',
    ...(authorizationError ? { authorizationError } : {}),
    peerCertificates: Object.freeze(r.peerCertificates.map(fromBase64)),
    cipher: Object.freeze({ ...r.cipher }),
    ...keylogOf(r.keylog),
  });
}

function keylogOf(lines: string[] | undefined): { keylog?: readonly string[] } {
  return lines ? { keylog: Object.freeze([...lines]) } : {};
}

function clientCert(tls: JsTlsOptions, what = 'connect') {
  if (tls.pfx !== undefined) {
    throw new JsCallError('ENOTSUP', what, 'pfx is not supported: pass cert and key');
  }
  if (tls.cert === undefined && tls.key === undefined) return {};
  const chain = tls.cert === undefined ? [] : caList(tls.cert);
  if (chain.length === 0 || tls.key === undefined) {
    throw new JsCallError('EINVAL', what, 'ERR_INVALID_ARG_VALUE: cert and key go together');
  }
  const passphrase = tls.passphrase === undefined ? {} : { passphrase: String(tls.passphrase) };
  return { clientCert: { chain, key: keyText(tls.key, what), ...passphrase } };
}

function tlsRequest(tls: JsTlsOptions) {
  return {
    ...(tls.servername ? { servername: tls.servername } : {}),
    ...(tls.alpn ? { alpn: [...tls.alpn] } : {}),
    ...(tls.ca !== undefined ? { ca: caList(tls.ca) } : {}),
    ...(tls.rejectUnauthorized === false ? { insecure: true } : {}),
    ...(tls.sni === false ? { sni: false as const } : {}),
    ...(tls.checkHostname === false ? { checkHostname: false as const } : {}),
    ...(tls.keylog === true ? { keylog: true } : {}),
    ...clientCert(tls),
  };
}

function controlsOf(r: WireSession) {
  if (!r.cipher) return {};
  return {
    cipher: Object.freeze({ ...r.cipher }),
    clientCertificate: r.clientCertificate === true,
    sni: r.sni !== false,
    hostnameChecked: r.hostnameChecked === true,
    ...(r.hostnameMatches === undefined ? {} : { hostnameMatches: r.hostnameMatches }),
    ...(r.chainError ? { chainError: r.chainError } : {}),
  };
}

function sessionOf(r: WireSession): JsTlsSession {
  if (r.path !== 'kernel') {
    return Object.freeze({
      path: 'transport',
      substitutes: true,
      protocol: 'transport',
      alpnProtocol: r.alpnProtocol,
      authorized: true,
      servername: r.servername,
    });
  }
  return Object.freeze({
    path: 'kernel',
    substitutes: r.substitutes === true,
    verified: r.verified === true,
    verifiedBy: r.verifiedBy === 'bundled' ? 'bundled' : 'none',
    protocol: r.protocol ?? 'TLSv1.2',
    alpnProtocol: r.alpnProtocol,
    authorized: r.authorized === true,
    ...(r.authorizationError ? { authorizationError: r.authorizationError } : {}),
    servername: r.servername,
    peerCertificates: Object.freeze((r.peerCertificates ?? []).map(fromBase64)),
    ...controlsOf(r),
    ...keylogOf(r.keylog),
  });
}

const TLS_CODE = /^([A-Z][A-Z0-9_]+): /;

const ALERT = / \(alert (\d+)\)$/;

function withAlert(err: JsCallError): JsCallError {
  const alert = ALERT.exec(err.detail ?? '')?.[1];
  return alert === undefined ? err : Object.assign(err, { alert: Number(alert) });
}

async function secureCall<T>(call: () => Promise<T>, what = 'connect'): Promise<T> {
  try {
    return await call();
  } catch (err) {
    const e = err as JsCallError;
    const code = e.code === 'EPROTO' && e.detail ? TLS_CODE.exec(e.detail)?.[1] : undefined;
    if (code) throw withAlert(new JsCallError(code, what, e.detail));
    throw err;
  }
}

const references = new WeakMap<JsConnection, SocketReference>();

function guardOf(conn: JsConnection) {
  const ref = references.get(conn);
  return ref ? { socketId: ref.socketId } : {};
}

function withSession<T>(conn: JsConnection, tls: T) {
  const secured = Object.assign(Object.create(conn), { tls });
  const ref = references.get(conn);
  if (ref) references.set(secured, ref);
  return secured;
}

export interface NetIo {
  forget?(fd: number): void;
  read(fd: number, max: number | undefined, signal: AbortSignal): Promise<Uint8Array>;
  send(fd: number, data: Uint8Array, signal: AbortSignal): Promise<void>;
  close(fd: number): Promise<void>;
}

interface InetAddr {
  family: 'inet';
  host: string;
  port: number;
}

const SHUT_RD = 0;
const SHUT_WR = 1;
const LOOPBACK = /^(localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3})$/;
const IPV4 = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const NEVER = new AbortController().signal;
const SOL_SOCKET = 1;
const SO_ERROR = 4;
const SO_ACCEPTCONN = 30;

function errnoName(errno: number): string {
  const found = Object.entries(E).find(([, n]) => n === errno);
  return found ? `E${found[0]}` : 'EIO';
}

function addressOf(addr: unknown): JsAddress {
  const inet = addr as InetAddr;
  return { host: inet.host, port: inet.port };
}

function port(n: number): number {
  if (!Number.isInteger(n) || n < 0 || n > 65535) throw new JsCallError('EINVAL', `port ${n}`);
  return n;
}

export interface JsSyncNet {
  listen(options?: JsListenOptions): JsListener;
}

const ALERTS: Record<string, number> = {
  unrecognized_name: 112,
  no_application_protocol: 120,
  handshake_failure: 40,
  access_denied: 49,
  internal_error: 80,
};

function choiceWire(choice: JsTlsChoice | undefined) {
  if (!choice) return {};
  const { context, alpn, refuse } = choice;
  return {
    ...(context === undefined
      ? {}
      : { context: typeof context === 'number' ? context : context.fd }),
    ...(alpn === undefined ? {} : { alpn: String(alpn) }),
    ...(refuse === undefined ? {} : { refuse: ALERTS[String(refuse)] ?? Number(refuse) }),
  };
}

type Selected = { wire: object; thrown?: unknown };

const HANDSHAKE_TIMEOUT_MS = 120_000;

function expiry(ms: number): { late: Promise<never>; clear(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(new JsCallError('ERR_TLS_HANDSHAKE_TIMEOUT', 'accept', 'ERR_TLS_HANDSHAKE_TIMEOUT')),
      ms
    );
  });
  late.catch(() => undefined);
  return { late, clear: () => clearTimeout(timer) };
}

async function selected(
  pick: JsTlsSelect | undefined,
  offer: JsTlsOffer,
  ms: number
): Promise<Selected> {
  const limit = expiry(ms);
  try {
    if (!pick) return { wire: {} };
    const choice = await Promise.race([pick(Object.freeze({ ...offer })), limit.late]);
    return { wire: choiceWire(choice) };
  } catch (thrown) {
    return { wire: { refuse: ALERTS.handshake_failure }, thrown };
  } finally {
    limit.clear();
  }
}

async function serveOn(
  kernel: JsKernel,
  conn: JsConnection,
  req: object & { selector?: string | undefined },
  signal: AbortSignal = NEVER,
  pick?: JsTlsSelect,
  ms = HANDSHAKE_TIMEOUT_MS
): Promise<JsConnection> {
  const call = (body: object) =>
    secureCall(async () => {
      const r = await kernel.blocking(body as Parameters<JsKernel['blocking']>[0], signal);
      return (r.ok && r.kind === 'json' ? r.json : {}) as ServedWire & { select?: JsTlsOffer };
    }, 'accept');
  const guard = guardOf(conn);
  let wire = await call({ op: 'sock-tls-serve', fd: conn.fd, ...req, ...guard });
  while (wire.select) {
    const { wire: choice, thrown } = await selected(pick, wire.select, ms);
    wire = await call({
      op: 'sock-tls-select',
      fd: conn.fd,
      selector: req.selector,
      ...choice,
      ...guard,
    }).catch((err) => {
      throw thrown ?? err;
    });
  }
  return withSession(conn, servedOf(wire));
}

export const HANDSHAKES_MAX = 64;

function changeOf(waiters: Set<() => void>, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const done = () => {
      waiters.delete(done);
      signal.removeEventListener('abort', done);
      resolve();
    };
    waiters.add(done);
    signal.addEventListener('abort', done, { once: true });
  });
}

export interface HandshakeRoom {
  held: number;
  waiters: Set<() => void>;
}

export function securedAccepts(
  plain: (signal: AbortSignal) => Promise<JsConnection>,
  serve: (conn: JsConnection, signal: AbortSignal) => Promise<JsConnection>,
  stop: AbortSignal,
  cap: number,
  room: HandshakeRoom = { held: 0, waiters: new Set() }
): (signal: AbortSignal) => Promise<JsConnection> {
  const ready: JsConnection[] = [];
  const waiters = new Set<() => void>();
  let failure: unknown;
  let pumping = false;
  const wake = () => {
    for (const w of [...waiters]) w();
  };
  const release = () => {
    room.held--;
    for (const w of [...room.waiters]) w();
  };
  const drop = () => {
    for (const left of ready.splice(0)) {
      void left.close();
      release();
    }
  };
  stop.addEventListener('abort', drop, { once: true });
  const handshake = (conn: JsConnection) => {
    room.held++;
    serve(conn, stop).then(
      (secured) => {
        if (stop.aborted) {
          void secured.close();
          release();
        } else ready.push(secured);
        wake();
      },
      () => {
        void conn.close();
        release();
        wake();
      }
    );
  };
  const pump = async () => {
    for (;;) {
      try {
        while (room.held >= cap) {
          stop.throwIfAborted();
          await changeOf(room.waiters, stop);
        }
        handshake(await plain(stop));
      } catch (err) {
        failure = err;
        drop();
        wake();
        return;
      }
    }
  };
  return async (signal) => {
    if (!pumping) {
      pumping = true;
      void pump();
    }
    for (;;) {
      if (stop.aborted) throw stop.reason;
      const next = ready.shift();
      if (next) {
        release();
        return next;
      }
      if (failure !== undefined) throw failure;
      signal.throwIfAborted();
      await changeOf(waiters, signal);
    }
  };
}

interface ListenerOps {
  kernel: JsKernel;
  io: NetIo;
  connection(fd: number, id?: number): Promise<JsConnection>;
  serve(
    conn: JsConnection,
    req: object,
    signal?: AbortSignal,
    pick?: JsTlsSelect,
    ms?: number
  ): Promise<JsConnection>;
}

interface ListenerTls {
  selector: string | undefined;
  cap: number;
  room: HandshakeRoom;
  select: JsTlsSelect | undefined;
  handshakeTimeout: number;
  release(): void;
}

function listenerOf(
  ops: ListenerOps,
  fd: number,
  at: JsAddress,
  id: number,
  tls?: ListenerTls
): JsListener {
  const { kernel, io, connection, serve } = ops;
  const stop = new AbortController();
  const secures = { tls: !!tls, listenerId: id };
  const acceptPlain = async (signal: AbortSignal): Promise<JsConnection> => {
    for (;;) {
      signal.throwIfAborted();
      const r = await kernel.raw({ op: 'sock-accept', fd, nonblock: true, ...secures });
      if (r.ok) {
        const socket = (r.kind === 'json' ? r.json : {}) as { fd: number; id: number };
        if (!Number.isSafeInteger(socket.id)) throw new JsCallError('EPROTO', 'accept');
        return connection(socket.fd, tls ? socket.id : undefined);
      }
      if (r.errno !== 'EAGAIN') throw new JsCallError(r.errno, 'accept');
      await kernel.blocking({ op: 'fd-select', read: [fd], write: [], timeoutMs: -1 }, signal);
    }
  };
  const next = tls
    ? securedAccepts(
        acceptPlain,
        (c, s) =>
          serve(c, { from: fd, selector: tls.selector }, s, tls.select, tls.handshakeTimeout),
        stop.signal,
        tls.cap,
        tls.room
      )
    : acceptPlain;
  const accept = async (options: { signal?: AbortSignal } = {}): Promise<JsConnection> => {
    const conn = await next(AbortSignal.any([options.signal ?? NEVER, stop.signal]));
    const ref = references.get(conn);
    if (ref) {
      try {
        if (!(await ref.live()))
          throw new JsCallError('EBADF', 'accept', 'the accepted socket is no longer open');
      } catch (err) {
        await conn.close();
        throw err;
      }
    }
    return conn;
  };
  return {
    fd,
    ...at,
    accept,
    async close() {
      if (stop.signal.aborted) return;
      tls?.release();
      stop.abort(new JsCallError('EBADF', 'listener closed'));
      await new SocketReference(kernel, fd, id).close();
      io.forget?.(fd);
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        try {
          yield await accept();
        } catch (err) {
          if (stop.signal.aborted) return;
          throw err;
        }
      }
    },
  };
}

async function contextOf(
  kernel: JsKernel,
  io: NetIo,
  options: JsTlsContextOptions
): Promise<JsTlsContext> {
  const own = clientCert(options ?? {}, 'tlsContext').clientCert;
  if (!own)
    throw new JsCallError(
      'EINVAL',
      'tlsContext',
      'ERR_INVALID_ARG_VALUE: a context needs cert and key'
    );
  const fd = (await secureCall(
    () =>
      kernel.json({
        op: 'sock-tls-context',
        cert: own,
        ...(options.ca ? { ca: caList(options.ca) } : {}),
        ...(options.requestCert !== undefined ? { requestCert: options.requestCert === true } : {}),
        ...(options.rejectUnauthorized !== undefined
          ? { rejectUnauthorized: options.rejectUnauthorized !== false }
          : {}),
      }),
    'tlsContext'
  )) as number;
  let closed: Promise<void> | undefined;
  return Object.freeze({
    fd,
    close: () => {
      closed ??= io.close(fd);
      return closed;
    },
  });
}

function backlogOf(options: JsListenOptions): number {
  const backlog = options.backlog;
  return typeof backlog === 'number' && backlog >= 0 ? backlog : 128;
}

function listenRequest(fd: number, backlog = 128, tls?: ReturnType<typeof serveRequest>) {
  return tls
    ? { op: 'sock-tls-listen' as const, fd, backlog, ...tls }
    : { op: 'sock-listen' as const, fd, backlog };
}

function resetOf(
  kernel: JsKernel,
  fd: number,
  closed: () => boolean,
  close: () => Promise<void>,
  guard: { socketId?: number }
): () => Promise<void> {
  return async () => {
    if (!closed()) await kernel.call({ op: 'sock-reset', fd, ...guard });
    await close();
  };
}

const inetAt = (options: JsListenOptions): InetAddr => ({
  family: 'inet',
  host: options.host ?? '127.0.0.1',
  port: port(options.port ?? 0),
});

type TlsListening =
  | { tls: false; id: number }
  | { tls: true; id: number; select: boolean; backlog: number; timeoutMs: number };

type Secured = Extract<TlsListening, { tls: true }> & { selector?: string };

interface ListenerRoom extends HandshakeRoom {
  selector: string | undefined;
  users: number;
  select: JsTlsSelect | undefined;
}

function tlsOf(
  rooms: Map<number, ListenerRoom>,
  secured: Secured,
  select: JsTlsSelect | undefined
): ListenerTls {
  const room = rooms.get(secured.id) ?? {
    held: 0,
    waiters: new Set(),
    users: 0,
    select,
    selector: secured.selector,
  };
  rooms.set(secured.id, room);
  room.users++;
  return {
    selector: room.selector,
    cap: Math.max(1, Math.min(secured.backlog, HANDSHAKES_MAX)),
    room,
    select: secured.select ? room.select : undefined,
    handshakeTimeout: secured.timeoutMs,
    release: () => {
      room.users--;
      if (room.users === 0) rooms.delete(secured.id);
    },
  };
}

function adoptOf(
  kernel: JsKernel,
  connection: (fd: number) => Promise<JsConnection>,
  listening: (fd: number, at: JsAddress, mode: TlsListening) => JsListener,
  name: (fd: number, peer: boolean) => Promise<JsAddress>,
  rooms: Map<number, ListenerRoom>
): (fd: number) => Promise<JsConnection | JsListener> {
  return async (fd) => {
    const req = { op: 'sock-getopt' as const, fd, level: SOL_SOCKET, name: SO_ACCEPTCONN };
    if ((await kernel.json(req)) !== 1) return connection(fd);
    const secured = (await kernel.json({ op: 'sock-tls-listening', fd })) as TlsListening;
    if (secured.tls && secured.select && !rooms.get(secured.id)?.select)
      throw new JsCallError(
        'EINVAL',
        'adopt',
        'ERR_INVALID_ARG_VALUE: a tls listener that chooses per connection is adopted only by the process that listened'
      );
    const at = await name(fd, false);
    return listening(fd, at, secured);
  };
}

async function connectionOf(
  kernel: JsKernel,
  io: NetIo,
  name: (fd: number, peer: boolean, id?: number) => Promise<JsAddress>,
  fd: number,
  id?: number
): Promise<JsConnection> {
  const ref = id === undefined ? undefined : new SocketReference(kernel, fd, id);
  const guard = id === undefined ? {} : { socketId: id };
  const [local, remote] = [await name(fd, false, id), await name(fd, true, id)];
  const stop = new AbortController();
  let closed: Promise<void> | undefined;
  const close = (): Promise<void> => {
    stop.abort(new JsCallError('EBADF', 'socket closed'));
    closed ??= ref ? ref.close() : io.close(fd);
    if (ref) io.forget?.(fd);
    return closed;
  };
  const shut = (how: number): Promise<unknown> =>
    kernel.raw({ op: 'sock-shutdown', fd, how, ...guard });
  const readable = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const chunk = await secureCall(
          () => (ref ? ref.read(stop.signal) : io.read(fd, undefined, stop.signal)),
          'read'
        );
        if (chunk.length > 0) controller.enqueue(chunk);
        else controller.close();
      },
      cancel: async () => void (await shut(SHUT_RD)),
    },
    { highWaterMark: 0 }
  );
  const writable = new WritableStream<Uint8Array>({
    write: (chunk, controller) => {
      const signal = AbortSignal.any([controller.signal, stop.signal]);
      return secureCall(
        () => (ref ? ref.send(chunk, signal) : io.send(fd, chunk, signal)),
        'write'
      );
    },
    close: async () => void (await shut(SHUT_WR)),
    abort: () => close(),
  });
  const reset = resetOf(kernel, fd, () => closed !== undefined, close, guard);
  const conn = { fd, local, remote, readable, writable, close, reset };
  if (ref) references.set(conn, ref);
  return conn;
}

export function netOps(
  kernel: JsKernel,
  io: NetIo,
  sync?: JsSyncKernel
): JsNet & { sync: JsSyncNet } {
  const name = async (fd: number, peer: boolean, id?: number): Promise<JsAddress> =>
    addressOf(
      await kernel.json({
        op: 'sock-name',
        fd,
        peer,
        ...(id === undefined ? {} : { socketId: id }),
      })
    );

  const connection = (fd: number, id?: number) => connectionOf(kernel, io, name, fd, id);

  const resolve = async (host: string, signal: AbortSignal): Promise<string> => {
    if (IPV4.test(host)) return host;
    const r = await kernel.blocking({ op: 'sock-resolve', name: host, family: 4 }, signal);
    return ((r.ok && r.kind === 'json' ? r.json : []) as string[])[0] as string;
  };

  const opened = async <T>(use: (fd: number) => Promise<T>): Promise<T> => {
    const fd = (await kernel.json({ op: 'sock-open', domain: 'inet' })) as number;
    try {
      return await use(fd);
    } catch (err) {
      await io.close(fd);
      throw err;
    }
  };

  const serve: ListenerOps['serve'] = (...args) => serveOn(kernel, ...args);

  const ops: ListenerOps = { kernel, io, connection, serve };
  const rooms = new Map<number, ListenerRoom>();
  const listener = (fd: number, at: JsAddress, mode: TlsListening, select?: JsTlsSelect) =>
    listenerOf(ops, fd, at, mode.id, mode.tls ? tlsOf(rooms, mode, select) : undefined);

  const connect = async (options: JsConnectOptions): Promise<JsConnection> => {
    const signal = options.signal ?? NEVER;
    const host = options.host ?? '127.0.0.1';
    if (host.includes(':')) throw new JsCallError('EADDRNOTAVAIL', host);
    const addr: InetAddr = {
      family: 'inet',
      host: await resolve(host, signal),
      port: port(options.port as number),
    };
    return opened(async (fd) => {
      const r = await kernel.raw({ op: 'sock-connect', fd, addr, nonblock: true });
      if (!r.ok && r.errno !== 'EINPROGRESS') throw new JsCallError(r.errno, 'connect');
      await kernel.blocking({ op: 'fd-select', read: [], write: [fd], timeoutMs: -1 }, signal);
      const failed = (await kernel.json({
        op: 'sock-getopt',
        fd,
        level: SOL_SOCKET,
        name: SO_ERROR,
      })) as number;
      if (failed !== 0) throw new JsCallError(errnoName(failed), 'connect');
      return connection(fd);
    });
  };

  const tlsConnect = async (
    options: JsConnectOptions,
    tls: JsTlsOptions
  ): Promise<JsConnection> => {
    const host = options.host ?? 'localhost';
    if (!options.socket && LOOPBACK.test(host)) {
      const { tls: _, ...plain } = options;
      const socket = await connect({ ...plain, host });
      return tlsConnect({ ...plain, host, socket }, tls).catch(async (err: unknown) => {
        await socket.close();
        throw err;
      });
    }
    const common = tlsRequest(
      options.socket && !tls.servername && options.host ? { ...tls, servername: options.host } : tls
    );
    const r = (await secureCall(async () => {
      if (!options.socket)
        return kernel.json({
          op: 'sock-tls',
          host,
          port: port(options.port as number),
          ...common,
          ...(tls.path ? { path: tls.path } : {}),
        });
      const req = {
        op: 'sock-tls-upgrade' as const,
        fd: options.socket.fd,
        ...common,
        ...guardOf(options.socket),
      };
      const done = await kernel.blocking(req, options.signal ?? NEVER);
      return done.ok && done.kind === 'json' ? done.json : undefined;
    })) as WireSession & { fd?: number };
    const session = sessionOf(r);
    if (options.socket) return withSession(options.socket, session);
    return Object.assign(await connection(r.fd as number), { tls: session });
  };

  const lookup = async (name: string, options: JsResolveOptions = {}): Promise<string[]> => {
    const family = options.family ?? 0;
    if (family !== 0 && family !== 4 && family !== 6) {
      throw new JsCallError('EAI_FAMILY', `resolve ${name}`);
    }
    const signal = options.signal ?? NEVER;
    signal.throwIfAborted();
    const req = { op: 'sock-resolve' as const, name: String(name), family };
    const r = await kernel.blocking(req, signal).catch((err: unknown) => {
      signal.throwIfAborted();
      const code = (err as { code?: unknown }).code;
      if (code === 'ETIMEDOUT') throw new JsCallError('EAI_AGAIN', `resolve ${name}`);
      if (code !== 'ENOENT') throw err;
      throw new JsCallError('ENOTFOUND', `resolve ${name}`);
    });
    return [...((r.ok && r.kind === 'json' ? r.json : []) as string[])];
  };

  const listenSync = (options: JsListenOptions = {}): JsListener => {
    const lane = sync as JsSyncKernel;
    const addr = inetAt(options);
    const select = options.tls?.select;
    const tls = options.tls ? serveRequest(options.tls) : undefined;
    const fd = lane.json({ op: 'sock-open', domain: 'inet' }) as number;
    try {
      lane.call({ op: 'sock-bind', fd, addr });
      const mode = lane.json(listenRequest(fd, backlogOf(options), tls)) as TlsListening;
      const at = addressOf(lane.json({ op: 'sock-name', fd, peer: false, socketId: mode.id }));
      return listener(fd, at, mode, select);
    } catch (err) {
      lane.raw({ op: 'fd-close', fd });
      throw err;
    }
  };

  return {
    sync: { listen: listenSync },
    resolve: lookup,
    adopt: adoptOf(kernel, connection, listener, name, rooms),
    listen: async (options = {}) => {
      const select = options.tls?.select;
      const tls = options.tls ? serveRequest(options.tls) : undefined;
      return opened(async (fd) => {
        const addr = inetAt(options);
        await kernel.call({ op: 'sock-bind', fd, addr });
        const req = listenRequest(fd, backlogOf(options), tls);
        const mode = (await secureCall(() => kernel.json(req), 'listen')) as TlsListening;
        return listener(fd, await name(fd, false, mode.id), mode, select);
      });
    },
    secure: async (conn, tls) => {
      if (tls.server !== true) return tlsConnect({ socket: conn }, tls);
      return serve(conn, serveRequest(tls), undefined, tls.select, tls.handshakeTimeout);
    },
    tlsContext: (options) => contextOf(kernel, io, options),
    connect: (options) => {
      (options.signal ?? NEVER).throwIfAborted();
      return options.tls ? tlsConnect(options, options.tls) : connect(options);
    },
  };
}
