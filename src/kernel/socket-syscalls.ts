import type { SyncFsResult } from '../realm/sync-fs-wire.ts';
import { KernelDgram } from './dgram.ts';
import { receiveRights, sendRights } from './fd-rights.ts';
import {
  type CallerOf,
  type FdTable,
  type FileRef,
  fileRef,
  KernelError,
  OpenFile,
  pollFile,
} from './fd-table.ts';
import { encodeReceived } from './net/datagram-wire.ts';
import { isLoopbackHost } from './net/proxy-service.ts';
import {
  contextSecure,
  fixedSessions,
  listenSecure,
  selectSecure,
  serveSecure,
  tlsListening,
} from './net/tls-server.ts';
import {
  type ClientCertRequest,
  connectSecure,
  upgradeSecure,
  uplinkAddress,
} from './net/tls-uplink.ts';
import { clientVersions } from './net/tls-versions.ts';
import type { ResolveFamily } from './net/uplink.ts';
import type { SealedBroker } from './sealed.ts';
import {
  type ConnectorStamp,
  KernelSocket,
  keyOf,
  type LoopbackNet,
  type PeerCred,
  type SockAddr,
  type SocketDomain,
} from './socket.ts';
import { filePath, type SocketNames } from './socket-nodes.ts';
import { type UnixAddr, UnixDgram } from './unix-dgram.ts';

type SocketFd = { fd: number; fileId?: number };

type WithoutSocketRef =
  | {
      op: 'sock-open';
      withRef?: true;
      domain: SocketDomain;
      type?: 'stream' | 'dgram';
    }
  | {
      op: 'sock-pair';
      domain: SocketDomain;
      type?: 'stream' | 'dgram';
    }
  | { op: 'sock-validate-accept'; socket: FileRef; listener: FileRef }
  | { op: 'sock-sendmsg'; fd: number; body: Uint8Array; fds: number[]; nonblock: boolean }
  | { op: 'sock-recvmsg'; fd: number; max: number; cloexec: boolean; nonblock: boolean }
  | {
      op: 'sock-resolve';
      name: string;
      family: ResolveFamily;
    }
  | {
      op: 'sock-tls';
      host: string;
      port: number;
      servername?: string;
      alpn?: string[];
      ca?: true | string[];
      insecure?: boolean;
      sni?: false;
      checkHostname?: false;
      clientCert?: ClientCertRequest;
      keylog?: boolean;
      minVersion?: string;
      maxVersion?: string;
      path?: 'kernel' | 'transport';
    }
  | {
      op: 'sock-tls-context';
      cert?: ClientCertRequest;
      ca?: string[];
      requestCert?: boolean;
      rejectUnauthorized?: boolean;
    };

type SocketOperation =
  | {
      op: 'sock-bind';
      addr: SockAddr;
    }
  | {
      op: 'sock-listen';
      backlog: number;
    }
  | {
      op: 'sock-connect';
      addr: SockAddr;
      nonblock: boolean;
    }
  | {
      op: 'sock-shutdown';
      how: number;
    }
  | { op: 'sock-reset' }
  | { op: 'sock-describe' }
  | {
      op: 'sock-name';
      peer: boolean;
    }
  | {
      op: 'sock-getopt';
      level: number;
      name: number;
    }
  | {
      op: 'sock-setopt';
      level: number;
      name: number;
      value: number;
    }
  | {
      op: 'sock-sendto';
      body: Uint8Array;
      addr?: SockAddr;
      nonblock: boolean;
    }
  | {
      op: 'sock-tls-upgrade';
      servername?: string;
      alpn?: string[];
      ca?: true | string[];
      insecure?: boolean;
      sni?: false;
      checkHostname?: false;
      clientCert?: ClientCertRequest;
      keylog?: boolean;
      minVersion?: string;
      maxVersion?: string;
    }
  | {
      op: 'sock-tls-serve' | 'sock-tls-listen';
      addr?: Extract<SockAddr, { family: 'inet' }>;
      backlog?: number;
      from?: number;
      fromId?: number;
      selector?: string;
      cert?: ClientCertRequest;
      ca?: string[];
      requestCert?: boolean;
      rejectUnauthorized?: boolean;
      alpn?: string[];
      handshakeTimeout?: number;
      select?: boolean;
      keylog?: boolean;
      minVersion?: string;
      maxVersion?: string;
    }
  | {
      op: 'sock-tls-select';
      selector?: string;
      context?: number;
      contextId?: number;
      alpn?: string;
      refuse?: number;
    }
  | {
      op: 'sock-recvfrom';
      max: number;
      peek: boolean;
      nonblock: boolean;
    };

type AcceptRequest = { op: 'sock-accept' } & (
  | { fd: number; nonblock: boolean; fileId?: never; tls?: boolean; fixed?: never }
  | (FileRef & { nonblock: true } & (
        | { tls: true; fixed?: true }
        | { tls?: boolean; fixed?: never }
      ))
);

type ClaimRequest = FileRef & { op: 'sock-tls-claim'; wait?: true };

export type SocketSyscall =
  | (WithoutSocketRef & { fileId?: never })
  | (SocketOperation & SocketFd)
  | AcceptRequest
  | ClaimRequest;
export const SOCKET_OPS: readonly SocketSyscall['op'][] = [
  'sock-open',
  'sock-pair',
  'sock-bind',
  'sock-listen',
  'sock-accept',
  'sock-connect',
  'sock-shutdown',
  'sock-reset',
  'sock-tls-claim',
  'sock-describe',
  'sock-validate-accept',
  'sock-sendmsg',
  'sock-recvmsg',
  'sock-name',
  'sock-getopt',
  'sock-setopt',
  'sock-resolve',
  'sock-sendto',
  'sock-recvfrom',
  'sock-tls',
  'sock-tls-upgrade',
  'sock-tls-serve',
  'sock-tls-listen',
  'sock-tls-context',
  'sock-tls-select',
];
export interface SocketProcess {
  fds: FdTable;
  net: LoopbackNet;
  blocking(): AbortSignal;
  cancelled?: AbortSignal;
  resolve(name: string, family: ResolveFamily, blocking: () => AbortSignal): Promise<string[]>;
  cred?(): PeerCred;
  stamp?(): Promise<ConnectorStamp>;
  caller: CallerOf;
  names?: SocketNames;
  sealed?: SealedBroker | undefined;
}

function socketAt(fds: FdTable, ref: SocketFd): KernelSocket {
  const file = anySocketAt(fds, ref);
  if (!(file instanceof KernelSocket)) throw new KernelError('EOPNOTSUPP');
  return file;
}
function anySocketAt(
  fds: FdTable,
  { fd, fileId }: SocketFd
): KernelSocket | KernelDgram | UnixDgram {
  const file = fds.get(fd, fileId).file;
  if (
    !(file instanceof KernelSocket) &&
    !(file instanceof KernelDgram) &&
    !(file instanceof UnixDgram)
  ) {
    throw new KernelError('ENOTSOCK');
  }
  return file;
}
function dgramAt(fds: FdTable, ref: SocketFd): KernelDgram | UnixDgram {
  const file = anySocketAt(fds, ref);
  if (file instanceof KernelSocket) throw new KernelError('EOPNOTSUPP');
  return file;
}
async function unixTarget(proc: SocketProcess, addr: SockAddr): Promise<UnixDgram> {
  if (addr.family !== 'unix') throw new KernelError('EAFNOSUPPORT');
  const path = filePath(addr);
  const name = path !== undefined ? await proc.names?.find(path) : undefined;
  return proc.net.unixDgramAt(keyOf(path !== undefined ? { family: 'unix', path } : addr, name));
}
const ok = (json?: unknown): SyncFsResult =>
  json === undefined ? { ok: true, kind: 'void' } : { ok: true, kind: 'json', json };
function openSocket(
  req: Extract<SocketSyscall, { op: 'sock-open' }>,
  { fds, net }: SocketProcess
): SyncFsResult {
  const file =
    req.type !== 'dgram'
      ? net.socket(req.domain)
      : req.domain === 'unix'
        ? new UnixDgram(net)
        : new KernelDgram(net);
  const fd = fds.install(new OpenFile(file), 3);
  return ok(req.withRef ? fileRef(fd, file) : fd);
}

function describeSocket(fds: FdTable, req: SocketFd): SyncFsResult {
  const socket = anySocketAt(fds, req);
  const local =
    socket.local ?? unnamed(socket instanceof KernelSocket ? socket.domain : domainOf(socket));
  return ok({
    ...fileRef(req.fd, socket),
    local,
    peer: socket.peer,
    listening: socket instanceof KernelSocket && socket.listening,
    ...(socket instanceof KernelSocket && socket.serving ? { tls: tlsListening(socket) } : {}),
  });
}

function refuseUnixNames(net: LoopbackNet, req: SocketSyscall): void {
  if (net.offline && 'addr' in req && req.addr?.family === 'unix') throw new KernelError('EPERM');
}

export async function socketSyscall(
  req: SocketSyscall,
  proc: SocketProcess
): Promise<SyncFsResult> {
  const { fds, net } = proc;
  refuseUnixNames(net, req);
  switch (req.op) {
    case 'sock-open':
      return openSocket(req, proc);
    case 'sock-pair': {
      const [a, b] =
        req.type === 'dgram' && req.domain === 'unix'
          ? UnixDgram.pair(net, proc.cred?.())
          : KernelSocket.pair(net, req.domain, proc.cred?.());
      const first = fds.install(new OpenFile(a), 3);
      try {
        return ok([first, fds.install(new OpenFile(b), 3)]);
      } catch (e) {
        await Promise.resolve(fds.close(first));
        throw e;
      }
    }
    case 'sock-bind':
      await bind(proc, req, req.addr);
      return ok();
    case 'sock-listen':
      socketAt(fds, req).listen(req.backlog, proc.cred?.());
      return ok();
    case 'sock-accept':
      return ok(await accept(proc, req, req.nonblock, req.tls === true, req.fixed));
    case 'sock-connect':
      return connect(req, proc);
    case 'sock-tls-claim':
      return claimSecure(proc, req);
    case 'sock-shutdown':
      anySocketAt(fds, req).shutdown(req.how);
      return ok();
    case 'sock-reset':
      socketAt(fds, req).resetOnClose();
      return ok();
    case 'sock-sendmsg':
      return ok(await sendRights(fds, req, proc.blocking()));
    case 'sock-recvmsg':
      return { ok: true, kind: 'bytes', bytes: await receiveRights(fds, req, proc.blocking()) };
    case 'sock-validate-accept': {
      const listener = fds.referenced(req.listener);
      if (!(listener instanceof KernelSocket)) throw new KernelError('EBADF');
      const socket = fds.referenced(req.socket);
      return ok(socket instanceof KernelSocket && socket.deliver(listener));
    }
    case 'sock-describe':
      return describeSocket(fds, req);
    case 'sock-name': {
      const socket = anySocketAt(fds, req);
      const addr = req.peer ? socket.peer : socket.local;
      if (req.peer && !addr) throw new KernelError('ENOTCONN');
      return ok(addr ?? unnamed(socket instanceof KernelSocket ? socket.domain : domainOf(socket)));
    }
    case 'sock-getopt':
      return ok(anySocketAt(fds, req).getOption(req.level, req.name));
    case 'sock-setopt':
      anySocketAt(fds, req).setOption(req.level, req.name, req.value);
      return ok();
    case 'sock-resolve': {
      const addresses = await proc.resolve(req.name, req.family, () => proc.blocking());
      if (addresses.length === 0) throw new KernelError('ENOENT');
      return ok(addresses);
    }
    case 'sock-tls':
      return ok(await secureConnect(req, proc));
    case 'sock-tls-upgrade':
      return ok(await upgradeSecure(proc, socketAt(fds, req), req));
    case 'sock-tls-serve': {
      const { from, fromId, ...rest } = req;
      const listener =
        from === undefined ? {} : { listener: socketAt(fds, { fd: from, fileId: fromId }) };
      return ok(await serveSecure(proc, socketAt(fds, req), { ...rest, ...listener }));
    }
    case 'sock-tls-context':
      return ok(await contextSecure(proc, req));
    case 'sock-tls-select': {
      return ok(await selectSecure(fds, socketAt(fds, req), req));
    }
    case 'sock-tls-listen': {
      const socket = socketAt(fds, req);
      if (req.addr) socket.bind(req.addr);
      return ok(await listenSecure(proc, socket, req, req.backlog ?? 128, proc.cred?.()));
    }
    default:
      return datagram(req, proc);
  }
}
async function connector(proc: SocketProcess): Promise<PeerCred | undefined> {
  const caller = await proc.caller();
  const cred = proc.cred?.();
  return cred && { ...cred, caller };
}
async function connect(
  req: Extract<SocketSyscall, { op: 'sock-connect' }>,
  proc: SocketProcess
): Promise<SyncFsResult> {
  const target = anySocketAt(proc.fds, req);
  if (target instanceof KernelDgram) {
    target.connectTo(req.addr);
    return ok();
  }
  if (target instanceof UnixDgram) {
    target.connectTo(req.addr as UnixAddr, await unixTarget(proc, req.addr));
    return ok();
  }
  const path = filePath(req.addr);
  const name = path !== undefined ? await proc.names?.find(path) : undefined;
  const stamp = proc.net.dials(req.addr)
    ? await proc.caller()
    : proc.net.stampsPeers(req.addr) && (await proc.stamp?.());
  const cred = proc.net.namesConnector(req.addr) ? await connector(proc) : proc.cred?.();
  const dialing = target.connect(req.addr, true, cred, stamp || undefined, true, name);
  if (req.nonblock) {
    dialing?.catch(() => undefined);
    throw new KernelError('EINPROGRESS');
  }
  if (dialing !== undefined) await interruptible(dialing, proc.blocking());
  return ok();
}
async function bindUnixDgram(
  proc: SocketProcess,
  socket: UnixDgram,
  addr: SockAddr
): Promise<void> {
  const path = filePath(addr);
  if (path === undefined || !proc.names) {
    socket.bind(addr, keyOf(addr));
    return;
  }
  const name = await proc.names.make(path);
  try {
    socket.bind({ family: 'unix', path }, keyOf({ family: 'unix', path }, name));
  } catch (err) {
    await name.remove();
    throw err;
  }
}
async function bind(proc: SocketProcess, ref: SocketFd, addr: SockAddr): Promise<void> {
  const socket = anySocketAt(proc.fds, ref);
  if (socket instanceof UnixDgram) return bindUnixDgram(proc, socket, addr);
  const path = filePath(addr);
  if (!(socket instanceof KernelSocket) || path === undefined || !proc.names) {
    socket.bind(addr);
    return;
  }
  socket.bindable(addr);
  const name = await proc.names.make(path);
  try {
    socket.bind({ family: 'unix', path }, false, name);
  } catch (err) {
    await name.remove();
    throw err;
  }
}
async function datagram(
  req: Extract<SocketSyscall, { op: 'sock-sendto' | 'sock-recvfrom' }>,
  proc: SocketProcess
): Promise<SyncFsResult> {
  const dgram = dgramAt(proc.fds, req);
  if (dgram instanceof UnixDgram) return unixDatagram(req, dgram, proc);
  if (req.op === 'sock-sendto') {
    if (req.nonblock && !pollFile(dgram).writable) throw new KernelError('EAGAIN');
    return ok(await dgram.send(req.body, req.addr, proc.caller));
  }
  const ready = pollFile(dgram).readable;
  if (req.nonblock && !ready) throw new KernelError('EAGAIN');
  const got = await dgram.receive(req.max, req.peek, ready ? undefined : proc.blocking());
  const { bytes, from, truncated } = got;
  return { ok: true, kind: 'bytes', bytes: encodeReceived({ bytes, truncated, ...from }) };
}
async function unixDatagram(
  req: Extract<SocketSyscall, { op: 'sock-sendto' | 'sock-recvfrom' }>,
  dgram: UnixDgram,
  proc: SocketProcess
): Promise<SyncFsResult> {
  if (req.op === 'sock-sendto') {
    const to = req.addr ? await unixTarget(proc, req.addr) : dgram.destination();
    return ok(await dgram.send(req.body, to, req.nonblock, proc.blocking()));
  }
  const ready = pollFile(dgram).readable;
  if (req.nonblock && !ready) throw new KernelError('EAGAIN');
  const got = await dgram.receive(req.max, req.peek, ready ? undefined : proc.blocking());
  const { bytes, from, truncated } = got;
  return {
    ok: true,
    kind: 'bytes',
    bytes: encodeReceived({ bytes, truncated, host: from.path, port: 0, unix: true }),
  };
}
function domainOf(socket: KernelDgram | UnixDgram): SocketDomain {
  return socket instanceof UnixDgram ? 'unix' : 'inet';
}
function interruptible(dialing: Promise<void>, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new KernelError('EINTR'));
    signal.addEventListener('abort', abort, { once: true });
    dialing.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
function unnamed(domain: SocketDomain): SockAddr {
  return domain === 'inet'
    ? { family: 'inet', host: '0.0.0.0', port: 0 }
    : { family: 'unix', path: '' };
}
function claimSecure(proc: SocketProcess, ref: ClaimRequest): SyncFsResult | Promise<SyncFsResult> {
  const listener = proc.fds.referenced(ref);
  if (!(listener instanceof KernelSocket)) throw new KernelError('EBADF');
  const sessions = fixedSessions(listener);
  if (ref.wait) {
    if (sessions.available) return ok();
    const signal = proc.blocking();
    return waitForClaim(proc.fds, ref, sessions, signal);
  }
  const item = sessions.take();
  if (!item) throw new KernelError('EAGAIN');
  const { open, socket, session } = item;
  let fd: number;
  try {
    fd = proc.fds.install(open.retain(), 3);
  } catch (err) {
    sessions.put(item, true);
    throw err;
  }
  void open.release();
  if (!socket.deliver(listener)) {
    void proc.fds.close(fd);
    throw new KernelError('EBADF');
  }
  return ok({ ...fileRef(fd, socket), local: socket.local, peer: socket.peer, session });
}

async function waitForClaim(
  fds: FdTable,
  ref: FileRef,
  sessions: ReturnType<typeof fixedSessions>,
  signal: AbortSignal
): Promise<SyncFsResult> {
  const changed = Promise.withResolvers<void>();
  const unready = sessions.wait(changed.resolve);
  const unbind = fds.onRemove(ref.fd, changed.resolve);
  const wake = () => changed.resolve();
  signal.addEventListener('abort', wake, { once: true });
  try {
    if (!signal.aborted) await changed.promise;
    fds.get(ref.fd, ref.fileId);
    if (signal.aborted) throw new KernelError('EINTR');
    return ok();
  } finally {
    signal.removeEventListener('abort', wake);
    unbind();
    unready();
  }
}

async function accept(
  proc: SocketProcess,
  ref: SocketFd,
  nonblock: boolean,
  secures: boolean,
  fixed?: true
): Promise<{ fd: number; peer: SockAddr | undefined } | void> {
  const listener = socketAt(proc.fds, ref);
  const sessions = fixed ? fixedSessions(listener) : undefined;
  const waits = !nonblock && Boolean(listener.serving) === secures && !pollFile(listener).readable;
  const socket = await listener.accept(waits ? proc.blocking() : undefined, nonblock, secures);
  try {
    if (secures && proc.fds.get(ref.fd, ref.fileId).file !== listener)
      throw new KernelError('EBADF');
    if (sessions) {
      void serveSecure({ ...proc, cancelled: sessions.signal }, socket, { listener }).then(
        (session) => {
          if ('select' in session) socket.close();
          else sessions.put({ socket, session, open: new OpenFile(socket) });
        },
        () => socket.close()
      );
      return;
    }
    const fd = proc.fds.install(new OpenFile(socket), 3);
    if (secures) socket.trackAdmission((removed) => proc.fds.onRemove(fd, removed));
    return { ...(ref.fileId === undefined ? { fd } : fileRef(fd, socket)), peer: socket.peer };
  } catch (err) {
    socket.close();
    throw err;
  }
}

const NOT_HTTP_PORTS = new Set([
  465, 563, 585, 636, 853, 989, 990, 992, 993, 994, 995, 5061, 5671, 6697, 8883,
]);
const HOST_NAME = /^[A-Za-z0-9.-]+$|^\[?[0-9A-Fa-f:.]+\]?$/;
function sessionControls(req: Extract<SocketSyscall, { op: 'sock-tls' }>): boolean {
  return (
    clientVersions(req) !== 0 ||
    req.sni === false ||
    req.checkHostname === false ||
    req.clientCert !== undefined ||
    req.keylog === true
  );
}

function wantsKernel(req: Extract<SocketSyscall, { op: 'sock-tls' }>, controls: boolean): boolean {
  if (req.path === 'kernel') return true;
  if (req.path === 'transport') return false;
  return (
    Array.isArray(req.ca) ||
    controls ||
    (req.alpn !== undefined && req.alpn.length > 0 && !req.alpn.includes('http/1.1')) ||
    NOT_HTTP_PORTS.has(req.port)
  );
}

async function secureConnect(
  req: Extract<SocketSyscall, { op: 'sock-tls' }>,
  proc: SocketProcess
): Promise<unknown> {
  if (!Number.isInteger(req.port) || req.port < 1 || req.port > 65535)
    throw new KernelError('EINVAL');
  if (proc.net.offline) throw new KernelError('ENETUNREACH');
  const controls = sessionControls(req);
  const kernelPath = wantsKernel(req, controls) && (await uplinked(proc, req.host));
  if (!kernelPath) {
    if (req.path === 'kernel' || Array.isArray(req.ca) || controls) {
      delete req.clientCert;
      throw new KernelError('ENOTSUP');
    }
    return { ...(await tlsOverTransport(req, proc)), path: 'transport', substitutes: true };
  }
  const socket = proc.net.socket('inet');
  const fd = proc.fds.install(new OpenFile(socket), 3);
  try {
    const session = await connectSecure(proc, socket, req.host, req.port, req);
    return { ...fileRef(fd, socket), ...session };
  } catch (e) {
    if (proc.fds.has(fd) && proc.fds.get(fd).file === socket) await proc.fds.close(fd);
    throw e;
  }
}

async function uplinked(proc: SocketProcess, host: string): Promise<boolean> {
  if (!proc.net.tlsClient || isLoopbackHost(host)) return false;
  try {
    return proc.net.uplinkFor(await uplinkAddress(proc, host)) !== undefined;
  } catch {
    return false;
  }
}

async function tlsOverTransport(
  req: Extract<SocketSyscall, { op: 'sock-tls' }>,
  proc: SocketProcess
): Promise<FileRef & { alpnProtocol: string; servername: string }> {
  if (req.ca) throw new KernelError('ENOTSUP');
  if (req.alpn && req.alpn.length > 0 && !req.alpn.includes('http/1.1')) {
    throw new KernelError('EPROTONOSUPPORT');
  }
  if (!Number.isInteger(req.port) || req.port < 1 || req.port > 65535)
    throw new KernelError('EINVAL');
  if (NOT_HTTP_PORTS.has(req.port)) throw new KernelError('EPROTONOSUPPORT');
  const servername = req.servername || req.host;
  if (!HOST_NAME.test(servername)) throw new KernelError('EINVAL');
  if (isLoopbackHost(servername) || isLoopbackHost(req.host)) throw new KernelError('ENOTSUP');
  const host =
    servername.includes(':') && !servername.startsWith('[') ? `[${servername}]` : servername;
  const origin = req.port === 443 ? `https://${host}` : `https://${host}:${req.port}`;
  const stamp = proc.net.originsStamped ? await proc.stamp?.() : undefined;
  const [mine, theirs] = KernelSocket.pair(proc.net, 'inet', await connector(proc));
  theirs.peerStamp = stamp;
  mine.peer = { family: 'inet', host: req.host, port: req.port };
  try {
    proc.net.serveOrigin(theirs, origin);
  } catch (err) {
    mine.close();
    theirs.close();
    throw err;
  }
  return {
    ...fileRef(proc.fds.install(new OpenFile(mine), 3), mine),
    alpnProtocol: 'http/1.1',
    servername,
  };
}
