import { decodeName, encodeName } from '../../fs/name-bytes.ts';
import { SIG } from '../../kernel/signals.ts';
import type { SockAddr } from '../../kernel/socket.ts';
import { abstractBytes, isAbstract, SUN_PATH } from '../abstract-name.ts';
import { WasiExit } from '../wasi/wasi-host.ts';
import type { EmContext } from './context.ts';
import { AT_FDCWD } from './cwd.ts';
import { EM, EmError, errnoOf } from './errno.ts';

const KILLED_BY_SIGPIPE = 128 + SIG.PIPE;

const AF_UNIX = 1;
const AF_INET = 2;
const SOCK_STREAM = 1;
const SOCK_NONBLOCK = 0o4000;
const SOCK_CLOEXEC = 0o2000000;
const IPPROTO_TCP = 6;
const SUN_FAMILY = 2;
const SOCKADDR_IN = 16;
const MSG_DONTWAIT = 0x40;
const MSG_NOSIGNAL = 0x4000;
const MSG_HINTS = 0x80 | 0x800 | 0x8000;

function guard(ctx: EmContext, op: () => number): number {
  for (;;) {
    try {
      return op();
    } catch (e) {
      const errno = errnoOf(e);
      if (errno === undefined) throw e;
      if (errno === 27 && ctx.gate.restartable()) continue;
      return -errno;
    }
  }
}

function socketFd(ctx: EmContext, fd: number): void {
  const e = ctx.host.fds.get(fd);
  if (e.type !== 'kernel' || ctx.host.fds.kind(fd, e) !== 'socket') throw new EmError(EM.NOTSOCK);
}

function resolved(ctx: EmContext, addr: SockAddr): SockAddr {
  if (addr.family !== 'unix' || !addr.path || addr.path.startsWith('\0')) return addr;
  return { family: 'unix', path: ctx.cwd.resolve(AT_FDCWD, addr.path) };
}

function install(ctx: EmContext, fd: number, nonblock: boolean, cloexec: boolean): number {
  ctx.host.fds.adopt(fd, 'socket', nonblock);
  if (cloexec) ctx.host.fds.setCloexec(fd, true);
  return fd;
}

function openStream(ctx: EmContext, unix: boolean, nonblock: boolean, cloexec: boolean): number {
  const fd = ctx.call({ op: 'sock-open', domain: unix ? 'unix' : 'inet' }) as number;
  return install(ctx, fd, nonblock, cloexec);
}

function connect(ctx: EmContext, fd: number, addr: SockAddr): void {
  ctx.call({ op: 'sock-connect', fd, addr: resolved(ctx, addr), nonblock: false });
}

function readSockaddr(ctx: EmContext, at: number, len: number): SockAddr {
  if (len < SUN_FAMILY) throw new EmError(EM.INVAL);
  const family = ctx.mem.view().getUint16(at, true);
  if (family === AF_UNIX) {
    if (len === SUN_FAMILY || len > SUN_FAMILY + SUN_PATH) throw new EmError(EM.INVAL);
    const name = ctx.mem.bytes(at + SUN_FAMILY, len - SUN_FAMILY);
    const end = name.indexOf(0);
    return { family: 'unix', path: decodeName(end > 0 ? name.subarray(0, end) : name) };
  }
  if (family !== AF_INET) throw new EmError(EM.AFNOSUPPORT);
  if (len < SOCKADDR_IN) throw new EmError(EM.INVAL);
  const host = ctx.mem.bytes(at + 4, 4).join('.');
  return { family: 'inet', host, port: ctx.mem.view().getUint16(at + 2) };
}

function unixName(ctx: EmContext, at: number, length: number): string {
  if (length === 0 || ctx.mem.bytes(at, 1)[0] !== 0) return ctx.mem.cString(at);
  if (length < 0 || length > SUN_PATH) throw new EmError(EM.INVAL);
  return decodeName(ctx.mem.bytes(at, length));
}

function gathered(ctx: EmContext, iov: number, count: number): Uint8Array {
  const v = ctx.mem.view();
  const parts: Uint8Array[] = [];
  for (let i = 0; i < count; i++)
    parts.push(ctx.mem.bytes(v.getUint32(iov + i * 8, true), v.getUint32(iov + i * 8 + 4, true)));
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function send(
  ctx: EmContext,
  fd: number,
  bytes: Uint8Array,
  nonblock: boolean,
  nosignal: boolean
): number {
  try {
    return ctx.sys.write(fd, bytes, { nonblock });
  } catch (err) {
    const broken = (err as { code?: unknown }).code === 'EPIPE';
    if (broken && !nosignal && !sigpipeSpared(ctx)) throw new WasiExit(KILLED_BY_SIGPIPE);
    throw err;
  }
}

function writeAddr(ctx: EmContext, out: number, a: SockAddr | undefined): void {
  if (!a) return;
  const v = ctx.mem.view();
  if (a.family === 'unix') {
    v.setInt32(out, 1, true);
    if (isAbstract(a.path)) {
      const name = abstractBytes(a.path);
      v.setInt32(out + 8, name.length, true);
      ctx.mem.bytes(out + 12, name.length).set(name);
      return;
    }
    v.setInt32(out + 8, 0, true);
    const bytes = encodeName(a.path).subarray(0, 107);
    ctx.mem.bytes(out + 12, bytes.length + 1).set(bytes);
    ctx.mem.bytes(out + 12 + bytes.length, 1)[0] = 0;
    return;
  }
  const q = a.host.split('.');
  const ip =
    ((Number(q[0]) << 24) | (Number(q[1]) << 16) | (Number(q[2]) << 8) | Number(q[3])) >>> 0;
  v.setInt32(out, 2, true);
  v.setUint32(out + 4, ip, true);
  v.setInt32(out + 8, a.port, true);
}

export function netImports(ctx: EmContext): WebAssembly.ModuleImports {
  const { mem } = ctx;
  const json = (req: Parameters<EmContext['call']>[0]) => ctx.call(req);
  const named = (call: () => number) => ctx.cwd.following(() => guard(ctx, call));
  return {
    slicc_net_ready: () => 1,
    slicc_socket_js: (unix: number, nonblock: number, cloexec: number) =>
      guard(ctx, () => openStream(ctx, !!unix, !!nonblock, !!cloexec)),
    __syscall_socket: (domain: number, type: number, protocol: number) =>
      guard(ctx, () => {
        if (domain !== AF_UNIX && domain !== AF_INET) return -EM.AFNOSUPPORT;
        const known = protocol === 0 || (domain === AF_INET && protocol === IPPROTO_TCP);
        if (!known || (type & ~(SOCK_NONBLOCK | SOCK_CLOEXEC)) !== SOCK_STREAM)
          return -EM.PROTONOSUPPORT;
        const [nonblock, cloexec] = [(type & SOCK_NONBLOCK) !== 0, (type & SOCK_CLOEXEC) !== 0];
        return openStream(ctx, domain === AF_UNIX, nonblock, cloexec);
      }),
    __syscall_connect: (fd: number, addr: number, len: number) =>
      named(() => {
        socketFd(ctx, fd);
        connect(ctx, fd, readSockaddr(ctx, addr, len));
        return 0;
      }),
    __syscall_sendmsg: (fd: number, msg: number, flags: number) =>
      guard(ctx, () => {
        socketFd(ctx, fd);
        if (flags & ~(MSG_DONTWAIT | MSG_NOSIGNAL | MSG_HINTS)) return -EM.NOTSUP;
        const v = mem.view();
        if (v.getUint32(msg + 20, true) !== 0) return -EM.NOTSUP;
        const count = v.getInt32(msg + 12, true);
        if (count < 0) return -EM.INVAL;
        const bytes = gathered(ctx, v.getUint32(msg + 8, true), count);
        return send(ctx, fd, bytes, (flags & MSG_DONTWAIT) !== 0, (flags & MSG_NOSIGNAL) !== 0);
      }),
    slicc_bind_js: (
      fd: number,
      family: number,
      ip: number,
      port: number,
      path: number,
      dial: number
    ) =>
      named(() => {
        const host = [ip >>> 24, (ip >>> 16) & 255, (ip >>> 8) & 255, ip & 255].join('.');
        const given: SockAddr =
          family === 1
            ? { family: 'unix', path: unixName(ctx, path, port) }
            : { family: 'inet', host, port };
        socketFd(ctx, fd);
        if (dial) connect(ctx, fd, given);
        else json({ op: 'sock-bind', fd, addr: resolved(ctx, given) });
        return 0;
      }),
    slicc_socketpair_js: (unix: number, nonblock: number, cloexec: number, out: number) =>
      guard(ctx, () => {
        const pair = json({ op: 'sock-pair', domain: unix ? 'unix' : 'inet' }) as [number, number];
        install(ctx, pair[0], !!nonblock, !!cloexec);
        install(ctx, pair[1], !!nonblock, !!cloexec);
        mem.view().setInt32(out, pair[0], true);
        mem.view().setInt32(out + 4, pair[1], true);
        return 0;
      }),
    slicc_listen_js: (fd: number, backlog: number) =>
      guard(ctx, () => {
        socketFd(ctx, fd);
        json({ op: 'sock-listen', fd, backlog });
        return 0;
      }),
    slicc_addr_call_js: (op: number, fd: number, arg: number, out: number) =>
      guard(ctx, () => {
        socketFd(ctx, fd);
        if (op === 0) {
          const got = json({ op: 'sock-accept', fd, nonblock: false }) as {
            fd: number;
            peer: SockAddr;
          };
          const at = install(ctx, got.fd, (arg & 1) !== 0, (arg & 2) !== 0);
          writeAddr(ctx, out, got.peer);
          return at;
        }
        writeAddr(ctx, out, json({ op: 'sock-name', fd, peer: op === 2 }) as SockAddr);
        return 0;
      }),
    slicc_shutdown_js: (fd: number, how: number) =>
      guard(ctx, () => {
        socketFd(ctx, fd);
        json({ op: 'sock-shutdown', fd, how });
        return 0;
      }),
    slicc_getopt_js: (fd: number, level: number, name: number, value: number) =>
      guard(ctx, () => {
        socketFd(ctx, fd);
        const got = json({ op: 'sock-getopt', fd, level, name }) as number;
        mem.view().setInt32(value, got, true);
        return 0;
      }),
    slicc_setopt_js: (fd: number, level: number, name: number, value: number) =>
      guard(ctx, () => {
        socketFd(ctx, fd);
        json({ op: 'sock-setopt', fd, level, name, value });
        return 0;
      }),
    slicc_send_js: (fd: number, buf: number, len: number, dontwait: number, nosignal: number) =>
      guard(ctx, () => {
        socketFd(ctx, fd);
        return send(ctx, fd, mem.bytes(buf, len).slice(), !!dontwait, !!nosignal);
      }),
    slicc_recv_js: (fd: number, buf: number, len: number, dontwait: number, peek: number) =>
      guard(ctx, () => {
        socketFd(ctx, fd);
        const got = ctx.sys.read(fd, len, { nonblock: !!dontwait, peek: !!peek });
        mem.bytes(buf, got.length).set(got);
        return got.length;
      }),
    slicc_resolve_js: (name: number, out: number, max: number) => {
      let r: string[];
      try {
        r = json({ op: 'sock-resolve', name: mem.cString(name), family: 4 }) as string[];
      } catch (e) {
        const errno = errnoOf(e);
        if (errno === undefined) throw e;
        return -errno;
      }
      if (!Array.isArray(r)) return -EM.NOSYS;
      let n = 0;
      for (const a of r) {
        const parts = String(a).split('.');
        if (parts.length !== 4 || n >= max) continue;
        let ok = true;
        let ip = 0;
        for (let i = 0; i < 4; i++) {
          const x = Number(parts[i]);
          if (String(x) !== parts[i] || x > 255) ok = false;
          ip = (ip << 8) | (x & 255);
        }
        if (!ok) continue;
        mem.view().setUint32(out + 4 * n++, ip >>> 0, true);
      }
      return n;
    },
  };
}

export function sigpipeSpared(ctx: EmContext): boolean {
  const spare = ctx.exports().slicc_sigpipe;
  if (typeof spare === 'function' && ctx.enter('slicc_sigpipe', spare as () => number, []) === 1) {
    return true;
  }
  try {
    const r = ctx.call({ op: 'proc-kill-self', sig: SIG.PIPE, probe: true });
    return r !== 'terminate';
  } catch {
    return false;
  }
}
