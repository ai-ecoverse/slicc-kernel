import type { FileRef } from '../../kernel/fd-table.ts';
import { TLS_HANDSHAKES_MAX } from '../../kernel/net/tls-admission.ts';
import type { TlsListening } from '../../kernel/net/tls-server.ts';
import { E } from '../wasi/wasi-abi.ts';
import { fixedListener } from './js-fixed-accepts.ts';
import { JsCallError, type JsKernel } from './js-kernel.ts';
import { type AcceptLane, ListenerAccepts } from './js-listener-accepts.ts';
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

export type JsTlsVersion = 'TLSv1' | 'TLSv1.1' | 'TLSv1.2' | 'TLSv1.3';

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
  minVersion?: JsTlsVersion;
  maxVersion?: JsTlsVersion;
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
  stopReading(): Promise<void>;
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

function versionsOf({ minVersion, maxVersion }: JsTlsOptions) {
  return {
    ...(minVersion != null ? { minVersion: String(minVersion) } : {}),
    ...(maxVersion != null ? { maxVersion: String(maxVersion) } : {}),
  };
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
    ...versionsOf(tls),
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
    ...versionsOf(tls),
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

function secureError(err: unknown, what: string): unknown {
  const e = err as JsCallError;
  const code = e.code === 'EPROTO' && e.detail ? TLS_CODE.exec(e.detail)?.[1] : undefined;
  return code ? withAlert(new JsCallError(code, what, e.detail)) : err;
}

async function secureCall<T>(call: () => Promise<T>, what = 'connect'): Promise<T> {
  try {
    return await call();
  } catch (err) {
    throw secureError(err, what);
  }
}

export interface NetIo {
  read(ref: FileRef, signal: AbortSignal): Promise<Uint8Array>;
  send(ref: FileRef, data: Uint8Array, signal: AbortSignal): Promise<void>;
  close(ref: FileRef): Promise<void>;
}

function wireRef(wire: unknown): FileRef {
  if (!Number.isSafeInteger((wire as FileRef | undefined)?.fileId))
    throw new JsCallError('EBADF', 'socket reference');
  const { fd, fileId } = wire as FileRef;
  return { fd, fileId };
}

class Handles {
  private refs = new WeakMap<object, FileRef>();
  private owners = new WeakMap<object, ReadOwner>();

  bind<T extends object>(wrapper: T, ref: FileRef, owner?: ReadOwner): T {
    this.refs.set(wrapper, ref);
    if (owner) this.owners.set(wrapper, owner);
    return wrapper;
  }

  get(wrapper: object): FileRef {
    const ref = this.refs.get(wrapper);
    if (!ref) throw new JsCallError('EBADF', 'socket reference');
    return ref;
  }

  secured<T extends object>(conn: T, extra: object): T {
    const wrapper = Object.assign(Object.create(conn) as T, extra);
    return this.bind(wrapper, this.get(conn), this.owners.get(conn));
  }

  async upgrade<T>(conn: object, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } finally {
      this.owners.get(conn)?.resume();
    }
  }
}

interface ReadOwner {
  pull(deliver: (chunk: Uint8Array) => void): Promise<void>;
  stop(): Promise<void>;
  resume(): void;
}

function readOwner(
  read: (signal: AbortSignal) => Promise<Uint8Array>,
  closed: AbortSignal
): ReadOwner {
  let stopped: PromiseWithResolvers<void> | undefined;
  let turn: { yielded: AbortController; done: Promise<void> } | undefined;
  const resume = () => {
    stopped?.resolve();
    stopped = undefined;
  };
  closed.addEventListener('abort', resume, { once: true });
  return {
    async pull(deliver) {
      for (;;) {
        if (stopped) await stopped.promise;
        const yielded = new AbortController();
        const done = Promise.withResolvers<void>();
        turn = { yielded, done: done.promise };
        try {
          deliver(await read(AbortSignal.any([closed, yielded.signal])));
          return;
        } catch (err) {
          if (!yielded.signal.aborted || err !== yielded.signal.reason || closed.aborted) throw err;
        } finally {
          turn = undefined;
          done.resolve();
        }
      }
    },
    stop() {
      if (!closed.aborted) stopped ??= Promise.withResolvers<void>();
      turn?.yielded.abort();
      return turn?.done ?? Promise.resolve();
    },
    resume,
  };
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
interface Description extends FileRef {
  local: InetAddr;
  peer?: InetAddr;
  listening: boolean;
  tls?: TlsListening;
}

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

function contextWire(handles: Handles, context: JsTlsChoice['context']) {
  if (context === undefined) return {};
  if (typeof context === 'number') return { context };
  const { fd, fileId } = handles.get(context);
  return { context: fd, contextId: fileId };
}

function choiceWire(handles: Handles, choice: JsTlsChoice | undefined) {
  if (!choice) return {};
  const { context, alpn, refuse } = choice;
  return {
    ...contextWire(handles, context),
    ...(alpn === undefined ? {} : { alpn: String(alpn) }),
    ...(refuse === undefined ? {} : { refuse: ALERTS[String(refuse)] ?? Number(refuse) }),
  };
}

type Selected = { wire: object; thrown?: unknown };

const HANDSHAKE_TIMEOUT_MS = 120_000;

function expiry(ms: number): { late: Promise<never>; clear(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(timeoutError()), ms);
  });
  late.catch(() => undefined);
  return { late, clear: () => clearTimeout(timer) };
}

const timeoutError = () =>
  new JsCallError('ERR_TLS_HANDSHAKE_TIMEOUT', 'accept', 'ERR_TLS_HANDSHAKE_TIMEOUT');

async function selected(
  handles: Handles,
  pick: JsTlsSelect | undefined,
  offer: JsTlsOffer,
  ms: number
): Promise<Selected> {
  if (ms <= 0) return { wire: { refuse: ALERTS.handshake_failure }, thrown: timeoutError() };
  const limit = expiry(ms);
  try {
    if (!pick) return { wire: {} };
    const choice = await Promise.race([pick(Object.freeze({ ...offer })), limit.late]);
    return { wire: choiceWire(handles, choice) };
  } catch (thrown) {
    return { wire: { refuse: ALERTS.handshake_failure }, thrown };
  } finally {
    limit.clear();
  }
}

async function serveOn(
  kernel: JsKernel,
  handles: Handles,
  conn: JsConnection,
  req: object,
  signal: AbortSignal = NEVER,
  pick?: JsTlsSelect,
  ms = HANDSHAKE_TIMEOUT_MS,
  selector?: string
): Promise<JsConnection> {
  const call = (body: object) =>
    secureCall(async () => {
      const r = await kernel.blocking(body as Parameters<JsKernel['blocking']>[0], signal);
      return (r.ok && r.kind === 'json' ? r.json : {}) as ServedWire & {
        select?: JsTlsOffer;
        expiresAt?: number;
      };
    }, 'accept');
  const ref = handles.get(conn);
  let wire = await call({ op: 'sock-tls-serve', ...ref, ...req, selector });
  while (wire.select) {
    const remaining =
      wire.expiresAt === undefined
        ? ms
        : Math.ceil(wire.expiresAt - (performance.timeOrigin + performance.now()));
    const { wire: choice, thrown } = await selected(handles, pick, wire.select, remaining);
    wire = await call({ op: 'sock-tls-select', ...ref, selector, ...choice }).catch((err) => {
      throw thrown ?? err;
    });
  }
  return handles.secured(conn, { tls: servedOf(wire) });
}

function discard(conn: JsConnection): Promise<void> {
  return conn.close().catch(() => undefined);
}

interface ListenerOps {
  kernel: JsKernel;
  io: NetIo;
  handles: Handles;
  connection(ref: FileRef): Promise<JsConnection>;
  serve(
    conn: JsConnection,
    req: object,
    signal?: AbortSignal,
    pick?: JsTlsSelect,
    ms?: number,
    selector?: string
  ): Promise<JsConnection>;
}

function listenerOf(
  ops: ListenerOps,
  ref: FileRef,
  at: JsAddress,
  service?: ListenerService
): JsListener {
  const { kernel, io, handles, connection, serve } = ops;
  const { fd, fileId } = ref;
  const stop = new AbortController();
  let closing = false;
  const secures = service ? { tls: true } : {};
  const acceptPlain = async (signal: AbortSignal): Promise<JsConnection> => {
    for (;;) {
      signal.throwIfAborted();
      const r = await kernel.raw({ op: 'sock-accept', ...ref, nonblock: true, ...secures });
      if (r.ok) {
        const accepted = wireRef(r.kind === 'json' ? r.json : {});
        try {
          return await connection(accepted);
        } catch (err) {
          await io.close(accepted).catch(() => undefined);
          if ((err as JsCallError).code !== 'EBADF') throw err;
          continue;
        }
      }
      if (r.errno !== 'EAGAIN') throw new JsCallError(r.errno, 'accept');
      await kernel.blocking(
        { op: 'fd-select', fileId, read: [fd], write: [], timeoutMs: -1 },
        signal
      );
    }
  };
  const lane: AcceptLane = {
    take: acceptPlain,
    serve: (conn, signal) =>
      serve(
        conn,
        { from: fd, fromId: fileId },
        signal,
        service?.selection?.pick,
        service?.mode.timeoutMs,
        service?.selection?.key
      ),
    fail: (err) => {
      if (!stop.signal.aborted) {
        stop.abort(err);
        service?.release(lane, err);
      }
    },
  };
  service?.pool.attach(lane);
  const accept = async (options: { signal?: AbortSignal } = {}): Promise<JsConnection> => {
    const signal = AbortSignal.any([options.signal ?? NEVER, stop.signal]);
    for (;;) {
      signal.throwIfAborted();
      if (!service) return acceptPlain(signal);
      const conn = await service.pool.next(signal);
      try {
        const live = await kernel.json({
          op: 'sock-validate-accept',
          socket: handles.get(conn),
          listener: ref,
        });
        service.pool.finish(conn);
        if (live === true) return conn;
      } catch (err) {
        lane.fail(err);
        service.pool.finish(conn, true);
        throw err;
      }
      await discard(conn);
    }
  };
  return {
    fd,
    ...at,
    accept,
    async close() {
      closing = true;
      lane.fail(new JsCallError('EBADF', 'listener closed'));
      await io.close(ref);
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        try {
          yield await accept();
        } catch (err) {
          if (closing) return;
          throw err;
        }
      }
    },
  };
}

async function contextOf(
  kernel: JsKernel,
  io: NetIo,
  handles: Handles,
  options: JsTlsContextOptions
): Promise<JsTlsContext> {
  const own = clientCert(options ?? {}, 'tlsContext').clientCert;
  if (!own)
    throw new JsCallError(
      'EINVAL',
      'tlsContext',
      'ERR_INVALID_ARG_VALUE: a context needs cert and key'
    );
  const ref = wireRef(
    await secureCall(
      () =>
        kernel.json({
          op: 'sock-tls-context',
          cert: own,
          ...(options.ca ? { ca: caList(options.ca) } : {}),
          ...(options.requestCert !== undefined
            ? { requestCert: options.requestCert === true }
            : {}),
          ...(options.rejectUnauthorized !== undefined
            ? { rejectUnauthorized: options.rejectUnauthorized !== false }
            : {}),
        }),
      'tlsContext'
    )
  );
  let closed: Promise<void> | undefined;
  return handles.bind(
    Object.freeze({
      fd: ref.fd,
      close: () => {
        closed ??= io.close(ref);
        return closed;
      },
    }),
    ref
  );
}

function listenRequest(
  ref: FileRef,
  addr: InetAddr,
  asked: number | undefined,
  tls?: ReturnType<typeof serveRequest>
) {
  const backlog = typeof asked === 'number' && asked >= 0 ? asked : 128;
  return tls
    ? { op: 'sock-tls-listen' as const, ...ref, addr, backlog, ...tls }
    : { op: 'sock-listen' as const, ...ref, backlog };
}

interface Selection {
  key: string;
  pick: JsTlsSelect;
}

interface ListenerService {
  pool: ListenerAccepts;
  selection?: Selection;
  mode: TlsListening;
  release(lane: AcceptLane, reason: unknown): void;
}

function listeners(ops: ListenerOps) {
  const pools = new Map<number, ListenerAccepts>();
  const selections = new Map<number, Selection>();
  return (
    ref: FileRef,
    at: JsAddress,
    mode?: TlsListening & { selector?: string; liveSelectors?: number[] },
    pick?: JsTlsSelect
  ) => {
    if (pick && mode?.selector) {
      const live = new Set(mode.liveSelectors);
      for (const id of selections.keys()) if (!live.has(id)) selections.delete(id);
      selections.set(ref.fileId, { key: mode.selector, pick });
    }
    const selection = mode?.select ? selections.get(ref.fileId) : undefined;
    if (mode?.select && !selection)
      throw new JsCallError('EINVAL', 'adopt', 'selection belongs to the creating TLS listener');
    if (!mode) return listenerOf(ops, ref, at);
    if (!mode.select)
      return fixedListener(
        ops.kernel,
        ref,
        at,
        () => ops.io.close(ref),
        (wire) => {
          const description = wire as Description & { session: ServedWire };
          const conn = connectionOf(ops.kernel, ops.io, ops.handles, description);
          return Object.assign(conn, { tls: servedOf(description.session) });
        }
      );
    let pool = pools.get(ref.fileId);
    if (!pool) {
      pool = new ListenerAccepts(Math.min(mode.backlog, TLS_HANDSHAKES_MAX));
      pools.set(ref.fileId, pool);
    }
    const shared = pool;
    return listenerOf(ops, ref, at, {
      pool,
      mode,
      selection,
      release(lane, reason) {
        if (shared.detach(lane, reason)) pools.delete(ref.fileId);
      },
    });
  };
}

function resetOf(
  kernel: JsKernel,
  ref: FileRef,
  closed: () => boolean,
  close: () => Promise<void>
): () => Promise<void> {
  return async () => {
    if (!closed()) await kernel.call({ op: 'sock-reset', ...ref });
    await close();
  };
}

const inetAt = (options: JsListenOptions): InetAddr => ({
  family: 'inet',
  host: options.host ?? '127.0.0.1',
  port: port(options.port ?? 0),
});

function connectionOf(
  kernel: JsKernel,
  io: NetIo,
  handles: Handles,
  desc: Description
): JsConnection {
  const ref = wireRef(desc);
  if (!desc.peer) throw new JsCallError('ENOTCONN', 'socket');
  const local = addressOf(desc.local);
  const remote = addressOf(desc.peer);
  const stop = new AbortController();
  let closed: Promise<void> | undefined;
  const close = (): Promise<void> => {
    stop.abort(new JsCallError('EBADF', 'socket closed'));
    closed ??= io.close(ref);
    return closed;
  };
  const shut = async (how: number) => {
    if (closed !== undefined) return closed;
    const r = await kernel.raw({ op: 'sock-shutdown', ...ref, how });
    if (!r.ok && r.errno === 'EBADF') throw new JsCallError(r.errno, 'shutdown');
  };
  const owner = readOwner((signal) => secureCall(() => io.read(ref, signal), 'read'), stop.signal);
  const readable = new ReadableStream<Uint8Array>(
    {
      pull: (controller) =>
        owner.pull((chunk) => {
          if (chunk.length > 0) controller.enqueue(chunk);
          else controller.close();
        }),
      cancel: async () => void (await shut(SHUT_RD)),
    },
    { highWaterMark: 0 }
  );
  const writable = new WritableStream<Uint8Array>({
    write: (chunk, controller) =>
      secureCall(
        () => io.send(ref, chunk, AbortSignal.any([controller.signal, stop.signal])),
        'write'
      ),
    close: async () => void (await shut(SHUT_WR)),
    abort: () => close(),
  });
  const reset = resetOf(kernel, ref, () => closed !== undefined, close);
  const stopReading = () => owner.stop();
  return handles.bind(
    { fd: ref.fd, local, remote, readable, writable, close, reset, stopReading },
    ref,
    owner
  );
}

export function netOps(
  kernel: JsKernel,
  io: NetIo,
  sync?: JsSyncKernel
): JsNet & { sync: JsSyncNet } {
  const handles = new Handles();
  const describe = async (ref: { fd: number; fileId?: number }): Promise<Description> =>
    (await kernel.json({ op: 'sock-describe', ...ref })) as Description;

  const connection = async (ref: FileRef) => connectionOf(kernel, io, handles, await describe(ref));

  const resolve = async (host: string, signal: AbortSignal): Promise<string> => {
    if (IPV4.test(host)) return host;
    const r = await kernel.blocking({ op: 'sock-resolve', name: host, family: 4 }, signal);
    return ((r.ok && r.kind === 'json' ? r.json : []) as string[])[0] as string;
  };

  const open = { op: 'sock-open', domain: 'inet', withRef: true } as const;
  const opened = async <T>(use: (ref: FileRef) => Promise<T>): Promise<T> => {
    const ref = wireRef(await kernel.json(open));
    try {
      return await use(ref);
    } catch (err) {
      await io.close(ref).catch(() => undefined);
      throw err;
    }
  };

  const serve: ListenerOps['serve'] = (...args) => serveOn(kernel, handles, ...args);

  const ops: ListenerOps = { kernel, io, handles, connection, serve };
  const listener = listeners(ops);

  const connect = async (options: JsConnectOptions): Promise<JsConnection> => {
    const signal = options.signal ?? NEVER;
    const host = options.host ?? '127.0.0.1';
    if (host.includes(':')) throw new JsCallError('EADDRNOTAVAIL', host);
    const addr: InetAddr = {
      family: 'inet',
      host: await resolve(host, signal),
      port: port(options.port as number),
    };
    return opened(async (ref) => {
      const { fd, fileId } = ref;
      const r = await kernel.raw({ op: 'sock-connect', ...ref, addr, nonblock: true });
      if (!r.ok && r.errno !== 'EINPROGRESS') throw new JsCallError(r.errno, 'connect');
      await kernel.blocking(
        { op: 'fd-select', fileId, read: [], write: [fd], timeoutMs: -1 },
        signal
      );
      const failed = (await kernel.json({
        op: 'sock-getopt',
        ...ref,
        level: SOL_SOCKET,
        name: SO_ERROR,
      })) as number;
      if (failed !== 0) throw new JsCallError(errnoName(failed), 'connect');
      return connection(ref);
    });
  };

  const tlsConnect = async (
    options: JsConnectOptions,
    tls: JsTlsOptions
  ): Promise<JsConnection> => {
    const host = options.host ?? 'localhost';
    const { socket } = options;
    if (!socket && LOOPBACK.test(host)) {
      const { tls: _, ...plain } = options;
      const socket = await connect({ ...plain, host });
      return tlsConnect({ ...plain, host, socket }, tls).catch(async (err: unknown) => {
        await discard(socket);
        throw err;
      });
    }
    const common = tlsRequest(
      socket && !tls.servername && options.host ? { ...tls, servername: options.host } : tls
    );
    const r = (await secureCall(async () => {
      if (!socket)
        return kernel.json({
          op: 'sock-tls',
          host,
          port: port(options.port as number),
          ...common,
          ...(tls.path ? { path: tls.path } : {}),
        });
      const req = { op: 'sock-tls-upgrade' as const, ...handles.get(socket), ...common };
      const done = await kernel.blocking(req, options.signal ?? NEVER);
      return done.ok && done.kind === 'json' ? done.json : undefined;
    })) as WireSession & Partial<FileRef>;
    const session = sessionOf(r);
    if (socket) return handles.secured(socket, { tls: session });
    return Object.assign(await connection(wireRef(r)), { tls: session });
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
    const tls = options.tls ? serveRequest(options.tls) : undefined;
    const ref = wireRef(lane.json(open));
    try {
      if (!tls) lane.call({ op: 'sock-bind', ...ref, addr });
      const mode = lane.json(listenRequest(ref, addr, options.backlog, tls)) as TlsListening;
      const at = addressOf(lane.json({ op: 'sock-name', ...ref, peer: false }));
      return listener(ref, at, tls && mode, options.tls?.select);
    } catch (err) {
      lane.raw({ op: 'fd-close', ...ref });
      throw secureError(err, 'listen');
    }
  };

  return {
    sync: { listen: listenSync },
    resolve: lookup,
    adopt: async (fd) => {
      const desc = await describe({ fd });
      return desc.listening
        ? listener(wireRef(desc), addressOf(desc.local), desc.tls)
        : connectionOf(kernel, io, handles, desc);
    },
    listen: async (options = {}) => {
      const tls = options.tls ? serveRequest(options.tls) : undefined;
      return opened(async (ref) => {
        const addr = inetAt(options);
        if (!tls) await kernel.call({ op: 'sock-bind', ...ref, addr });
        const req = listenRequest(ref, addr, options.backlog, tls);
        const mode = (await secureCall(() => kernel.json(req), 'listen')) as TlsListening;
        return listener(
          ref,
          addressOf((await describe(ref)).local),
          tls && mode,
          options.tls?.select
        );
      });
    },
    secure: (conn, tls) =>
      handles.upgrade(conn, async () => {
        if (tls.server !== true) return tlsConnect({ socket: conn }, tls);
        return serve(conn, serveRequest(tls), undefined, tls.select, tls.handshakeTimeout);
      }),
    tlsContext: (options) => contextOf(kernel, io, handles, options),
    connect: (options) => {
      (options.signal ?? NEVER).throwIfAborted();
      if (!options.tls) return connect(options);
      const tls = options.tls;
      if (!options.socket) return tlsConnect(options, tls);
      return handles.upgrade(options.socket, () => tlsConnect(options, tls));
    },
  };
}
