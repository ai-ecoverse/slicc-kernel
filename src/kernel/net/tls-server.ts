import {
  type FdTable,
  type FileRef,
  fileIdOf,
  fileRef,
  KernelError,
  type KernelFile,
  OpenFile,
} from '../fd-table.ts';
import { KernelSocket, type PeerCred } from '../socket.ts';
import type { TlsCipher } from './tls-ciphers.ts';
import {
  refuseVersions,
  type ServerChoice,
  type ServerOffer,
  type TlsServerInfo,
  tlsServer,
} from './tls-client.ts';
import { TlsDeadline, timedOut } from './tls-deadline.ts';
import {
  TLS_KEYLOG,
  TLS_SERVER_REQUEST_CERT,
  TLS_SERVER_REQUIRE_CERT,
  TLS_SERVER_SELECT,
  type TlsEngine,
  type TlsLeaf,
  type TlsStore,
} from './tls-engine.ts';
import {
  base64Der,
  type ClientCert,
  type ClientCertRequest,
  certBytes,
  defaultStore,
  encode,
  encryptedKey,
  handshakeAbort,
  keyRefused,
  type SecureProcess,
  supportOf,
  wipe,
} from './tls-uplink.ts';
import { checkVersions, type TlsVersions, versionFlags, versionless } from './tls-versions.ts';

export interface ServeRequest extends TlsVersions {
  cert?: ClientCertRequest;
  ca?: string[];
  requestCert?: boolean;
  rejectUnauthorized?: boolean;
  alpn?: string[];
  handshakeTimeout?: number;
  select?: boolean;
  keylog?: boolean;
  listener?: KernelSocket;
  selector?: string;
}

export interface ContextRequest {
  cert?: ClientCertRequest;
  ca?: string[];
  requestCert?: boolean;
  rejectUnauthorized?: boolean;
}

export interface SelectRequest {
  selector?: string;
  context?: number;
  contextId?: number;
  alpn?: string;
  refuse?: number;
}

const HANDSHAKE_TIMEOUT_MS = 120_000;

export interface ServedSession {
  path: 'kernel';
  protocol: 'TLSv1.2' | 'TLSv1.3';
  alpnProtocol: string | false;
  servername: string;
  authorized: boolean;
  authorizationError?: string;
  peerCertificates: string[];
  cipher: TlsCipher;
  keylog?: string[];
}

interface FixedSession {
  open: OpenFile;
  socket: KernelSocket;
  session: ServedSession;
}

export class FixedSessions {
  private readonly ready: FixedSession[] = [];
  private readonly waiting = new Set<() => void>();
  private readonly stop = new AbortController();
  readonly signal = this.stop.signal;

  get available(): boolean {
    return this.ready.length > 0;
  }

  wait(wake: () => void): () => void {
    this.waiting.add(wake);
    return () => {
      this.waiting.delete(wake);
    };
  }

  put(item: FixedSession, retry = false): void {
    if (this.signal.aborted) void item.open.release();
    else {
      if (retry) this.ready.unshift(item);
      else this.ready.push(item);
      this.wake();
    }
  }

  take(): FixedSession | undefined {
    return this.ready.shift();
  }

  close(): void {
    this.stop.abort();
    for (const item of this.ready.splice(0)) void item.open.release();
    this.wake();
  }

  private wake(): void {
    for (const wake of this.waiting) wake();
    this.waiting.clear();
  }
}

interface Server {
  fixed?: FixedSessions;
  engine: TlsEngine;
  leaf: TlsLeaf | undefined;
  store: TlsStore | undefined;
  alpn: string[];
  flags: number;
  timeoutMs: number;
  release(): void;
}

function leafOf(engine: TlsEngine, cert: ClientCert): TlsLeaf {
  try {
    return engine.importLeaf(cert.chain, cert.key, cert.pass);
  } catch (err) {
    throw keyRefused(err, cert.pass.length > 0 && encryptedKey(cert.key));
  } finally {
    wipe(cert);
  }
}

function storeOf(engine: TlsEngine, ca: readonly string[]): TlsStore {
  const store = engine.store();
  try {
    for (const der of ca) store.add(base64Der(der));
    return store;
  } catch (err) {
    store.release();
    throw new KernelError('EINVAL', `ERR_INVALID_ARG_VALUE: ca: ${(err as Error).message}`);
  }
}

function certFlags(req: ServeRequest): number {
  if (!req.requestCert) return 0;
  return req.rejectUnauthorized === false ? TLS_SERVER_REQUEST_CERT : TLS_SERVER_REQUIRE_CERT;
}

const CERT_FLAGS = TLS_SERVER_REQUEST_CERT | TLS_SERVER_REQUIRE_CERT;

function selectFlag(req: ServeRequest): number {
  if (!req.select) return 0;
  if (req.alpn && req.alpn.length > 0)
    throw new KernelError('EINVAL', 'ERR_TLS_ALPN_CALLBACK_WITH_PROTOCOLS: alpn with select');
  return TLS_SERVER_SELECT;
}

function flagsOf(req: ServeRequest): number {
  return certFlags(req) | selectFlag(req) | (req.keylog ? TLS_KEYLOG : 0) | versionFlags(req);
}

type Needs = Pick<ServeRequest, 'select' | 'keylog' | keyof TlsVersions>;

async function engineOf(proc: SecureProcess, needs: Needs): Promise<TlsEngine> {
  const { select, keylog } = needs;
  const versions = versionFlags(needs);
  const engine = await supportOf(proc.net).engine();
  if (!engine.serverSessions)
    throw new KernelError('ENOTSUP', 'the installed tls engine has no server sessions');
  if (keylog && !engine.keylogs)
    throw new KernelError('ENOTSUP', 'the installed tls engine has no key log');
  if (select && !engine.serverSelect)
    throw new KernelError('ENOTSUP', 'the installed tls engine has no server selection');
  checkVersions(engine, versions);
  return engine;
}

async function importedLeaf(proc: SecureProcess, own: ClientCertRequest, needs: Needs = {}) {
  const cert = certBytes(own);
  let engine: TlsEngine;
  try {
    engine = await engineOf(proc, needs);
  } catch (err) {
    wipe(cert);
    throw err;
  }
  return { engine, leaf: leafOf(engine, cert) };
}

function timeoutOf(req: ServeRequest): number {
  const ms = req.handshakeTimeout ?? HANDSHAKE_TIMEOUT_MS;
  if (!Number.isInteger(ms) || ms <= 0)
    throw new KernelError(
      'EINVAL',
      'ERR_OUT_OF_RANGE: handshakeTimeout must be a positive integer'
    );
  return ms;
}

function handshakeSignal(proc: SecureProcess, ms: number, accepted?: TlsDeadline) {
  const deadline = accepted ?? new TlsDeadline(ms);
  return {
    signal: AbortSignal.any([handshakeAbort(proc), deadline.signal]),
    expiresAt: deadline.expiresAt,
    done: () => {
      if (!accepted) deadline.finish();
    },
  };
}

export async function serverOf(proc: SecureProcess, req: ServeRequest): Promise<Server> {
  const own = req.cert;
  delete req.cert;
  if (!own && !req.select)
    throw new KernelError('EINVAL', 'ERR_INVALID_ARG_VALUE: a server needs cert and key');
  const { engine, leaf } = own
    ? await importedLeaf(proc, own, req)
    : { engine: await engineOf(proc, { ...req, select: true }), leaf: undefined };
  let mine: TlsStore | undefined;
  try {
    mine = req.ca !== undefined ? storeOf(engine, req.ca) : undefined;
    const flags = flagsOf(req);
    const store =
      mine ??
      (flags & CERT_FLAGS ? await defaultStore(engine, supportOf(proc.net).roots) : undefined);
    return {
      engine,
      leaf,
      store,
      alpn: req.alpn ?? [],
      flags,
      timeoutMs: timeoutOf(req),
      release() {
        leaf?.release();
        mine?.release();
      },
    };
  } catch (err) {
    leaf?.release();
    mine?.release();
    throw err;
  }
}

const selectors = new WeakMap<Server, { owner: FdTable; key: string }>();

function checkSelector(server: Server | undefined, owner: FdTable, key: string | undefined): void {
  const permit = server && selectors.get(server);
  if (permit && (permit.owner !== owner || permit.key !== key))
    throw new KernelError('EINVAL', 'selection belongs to the creating TLS listener');
}

function liveSelectors(fds: FdTable): number[] {
  const live = new Set<number>();
  for (const fd of fds.numbers()) {
    const file = fds.get(fd).file;
    if (file instanceof KernelSocket && selectors.get(file.serving as Server)?.owner === fds)
      live.add(fileIdOf(file));
  }
  return [...live];
}

export async function listenSecure(
  proc: SecureProcess & { fds: FdTable },
  socket: KernelSocket,
  req: ServeRequest,
  backlog: number,
  cred?: PeerCred
) {
  const key = req.select ? crypto.randomUUID() : undefined;
  await socket.listenTls(backlog, cred, async () => {
    const server = await serverOf(proc, req);
    if (!key) {
      const fixed = new FixedSessions();
      const release = server.release;
      server.fixed = fixed;
      server.release = () => {
        fixed.close();
        release();
      };
    }
    if (key) selectors.set(server, { owner: proc.fds, key });
    return server;
  });
  const listening = tlsListening(socket);
  if (!listening) throw new KernelError('EBADF');
  return {
    ...listening,
    ...(key ? { selector: key, liveSelectors: liveSelectors(proc.fds) } : {}),
  };
}

export function fixedSessions(listener: KernelSocket): FixedSessions {
  const queue = (listener.serving as Server | undefined)?.fixed;
  if (!queue) throw new KernelError('EOPNOTSUPP');
  return queue;
}

export interface TlsListening {
  select: boolean;
  backlog: number;
  timeoutMs: number;
}

export function tlsListening(socket: KernelSocket): TlsListening | undefined {
  const server = socket.serving as Server | undefined;
  if (!server) return;
  return {
    select: (server.flags & TLS_SERVER_SELECT) !== 0,
    backlog: socket.listenBacklog,
    timeoutMs: server.timeoutMs,
  };
}

function servedOf(info: TlsServerInfo): ServedSession {
  return {
    path: 'kernel',
    protocol: info.protocol,
    alpnProtocol: info.alpnProtocol,
    servername: info.servername,
    authorized: info.authorized,
    ...(info.authorizationError ? { authorizationError: info.authorizationError } : {}),
    peerCertificates: info.peerCertificates.map(encode),
    cipher: info.cipher,
    ...(info.keylog ? { keylog: info.keylog } : {}),
  };
}

interface Pause {
  offer: ServerOffer;
  choose(choice: ServerChoice): void;
  fail(err: unknown): void;
}

interface Selecting {
  pause: Pause;
  run: Promise<TlsServerInfo>;
  server: Server;
}

const selections = new WeakMap<KernelSocket, Selecting>();

function pausing(signal: AbortSignal) {
  let paused!: (pause: Pause) => void;
  const pausedAt = new Promise<Pause>((resolve) => {
    paused = resolve;
  });
  const select = (offer: ServerOffer) =>
    new Promise<ServerChoice>((choose, fail) => {
      if (signal.aborted) fail(signal.reason);
      signal.addEventListener('abort', () => fail(signal.reason), { once: true });
      paused({ offer, choose, fail });
    });
  return { pausedAt, select };
}

export async function serveSecure(
  proc: SecureProcess & { fds: FdTable },
  socket: KernelSocket,
  req: ServeRequest
): Promise<ServedSession | { select: ServerOffer; expiresAt: number }> {
  const shared = req.listener?.serving as Server | undefined;
  if (req.listener && !shared) throw new KernelError('EINVAL', 'the listener has no tls');
  if (socket.tlsFrom && socket.tlsFrom !== shared)
    throw new KernelError(
      'EINVAL',
      "a tls listener's connection is secured only with that listener's tls"
    );
  checkSelector(shared, proc.fds, req.selector);
  const server = shared ?? (await serverOf(proc, req));
  const { engine, leaf, alpn, store, flags } = server;
  const limit = handshakeSignal(proc, server.timeoutMs, socket.tlsDeadline);
  const { pausedAt, select } = pausing(limit.signal);
  const certs = (flags & CERT_FLAGS) !== 0;
  const run = socket
    .secureLink(
      (raw) =>
        versionless(flags)
          ? refuseVersions(raw)
          : tlsServer(
              raw,
              engine.serverSession(leaf, alpn, store, flags),
              certs,
              flags & TLS_SERVER_SELECT ? select : undefined,
              (flags & TLS_KEYLOG) !== 0
            ),
      limit.signal,
      (reason) => !shared && reason === timedOut,
      shared
    )
    .finally(() => {
      limit.done();
      selections.delete(socket);
      socket.pending = undefined;
      if (!shared) server.release();
    });
  run.catch(() => undefined);
  const first = await Promise.race([run, pausedAt.then((pause) => ({ pause }))]);
  if (!('pause' in first)) return servedOf(first);
  selections.set(socket, { pause: first.pause, run, server });
  socket.pending = () => first.pause.fail(new KernelError('ECONNRESET'));
  return { select: first.pause.offer, expiresAt: limit.expiresAt };
}

const REFUSALS: ReadonlySet<number> = new Set([112, 120, 40, 49, 80]);

interface ContextAuth {
  store: TlsStore | undefined;
  request: boolean | undefined;
  reject: boolean | undefined;
  release(): void;
}

export class TlsContext implements KernelFile {
  readonly leaf: TlsLeaf;
  readonly auth: ContextAuth | undefined;
  constructor(leaf: TlsLeaf, auth?: ContextAuth) {
    this.leaf = leaf;
    this.auth = auth;
  }
  close(): void {
    this.leaf.release();
    this.auth?.release();
  }
}

async function authOf(
  proc: SecureProcess,
  engine: TlsEngine,
  req: ContextRequest
): Promise<ContextAuth | undefined> {
  const { ca, requestCert: request, rejectUnauthorized: reject } = req;
  if (ca === undefined && request === undefined && reject === undefined) return undefined;
  if (!engine.serverSelectCa)
    throw new KernelError(
      'ENOTSUP',
      "the installed tls engine can't check client certificates per context"
    );
  const roots = () =>
    request === false ? undefined : defaultStore(engine, supportOf(proc.net).roots);
  const mine = ca ? storeOf(engine, ca) : undefined;
  const store = mine ?? (await roots());
  return { store, request, reject, release: () => mine?.release() };
}

export const TLS_CONTEXTS_MAX = 64;

export async function contextSecure(
  proc: SecureProcess & { fds: FdTable },
  req: ContextRequest
): Promise<FileRef> {
  const cert = req.cert;
  if (!cert) throw new KernelError('EINVAL', 'ERR_INVALID_ARG_VALUE: a context needs cert and key');
  const held = proc.fds.numbers().filter((fd) => proc.fds.get(fd).file instanceof TlsContext);
  if (held.length >= TLS_CONTEXTS_MAX) {
    wipe(certBytes(cert));
    throw new KernelError('EMFILE', `at most ${TLS_CONTEXTS_MAX} tls contexts per process`);
  }
  const { engine, leaf } = await importedLeaf(proc, cert);
  let auth: ContextAuth | undefined;
  try {
    auth = await authOf(proc, engine, req);
  } catch (err) {
    leaf.release();
    throw err;
  }
  const file = new OpenFile(new TlsContext(leaf, auth));
  const fd = proc.fds.install(file, 3);
  proc.fds.setCloseOnExec(fd);
  return fileRef(fd, file.file);
}

function authChoice(auth: ContextAuth | undefined, server: Server) {
  if (!auth) return {};
  const listener = server.flags & CERT_FLAGS;
  const request = auth.request ?? listener !== 0;
  const reject = auth.reject ?? listener !== TLS_SERVER_REQUEST_CERT;
  const flags = request ? (reject ? TLS_SERVER_REQUIRE_CERT : TLS_SERVER_REQUEST_CERT) : 0;
  return { clientCa: flags ? auth.store : undefined, certFlags: flags };
}

function contextAt(fds: FdTable, fd: number, server: Server, contextId?: number): ServerChoice {
  const open = fds.get(fd, contextId);
  const file = open.file;
  if (!(file instanceof TlsContext)) throw new KernelError('EBADF', 'not a tls context');
  const held = open.retain();
  let released = false;
  return {
    leaf: file.leaf,
    ...authChoice(file.auth, server),
    done: () => {
      if (released) return;
      released = true;
      void held.release();
    },
  };
}

function choiceOf(fds: FdTable, selecting: Selecting, req: SelectRequest): ServerChoice {
  const { pause, server } = selecting;
  if (req.refuse !== undefined) {
    if (!REFUSALS.has(req.refuse)) throw new KernelError('EINVAL', 'not a refusal alert');
    return { refuse: req.refuse };
  }
  if (req.alpn !== undefined && !pause.offer.protocols.includes(req.alpn))
    throw new KernelError('EINVAL', 'ERR_TLS_ALPN_CALLBACK_INVALID_RESULT: not offered');
  return {
    ...(req.context === undefined ? {} : contextAt(fds, req.context, server, req.contextId)),
    ...(req.alpn === undefined ? {} : { alpn: req.alpn }),
  };
}

export async function selectSecure(
  fds: FdTable,
  socket: KernelSocket,
  req: SelectRequest
): Promise<ServedSession> {
  const selecting = selections.get(socket);
  if (!selecting) throw new KernelError('EINVAL', 'no handshake waits for a selection');
  checkSelector(selecting.server, fds, req.selector);
  selections.delete(socket);
  let choice: ServerChoice;
  try {
    choice = choiceOf(fds, selecting, req);
  } catch (err) {
    selecting.pause.choose({ refuse: 40 });
    throw err;
  }
  selecting.pause.choose(choice);
  try {
    return servedOf(await selecting.run);
  } finally {
    choice.done?.();
  }
}
