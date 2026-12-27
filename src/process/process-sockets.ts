import { escapes } from '../fs/name-bytes.ts';
import { normalizePath } from '../fs/types.ts';
import { followingCwd } from '../kernel/held-cwd.ts';
import type { SockAddr, SocketDomain } from '../kernel/socket.ts';
import type { SocketSyscall } from '../kernel/socket-syscalls.ts';
import type { SyncFsResult } from '../realm/sync-fs-wire.ts';
import type { SyncSabTransport } from '../realm/sync-sab-bridge.ts';
import { socketBytes } from './abstract-name.ts';
import {
  type KernelStreams,
  O_NONBLOCK,
  ProcessExit,
  type ProcessFs,
  type ProcessStream,
  type ProcessSys,
  SyscallError,
} from './kernel-streams.ts';
import type { SocketNames } from './process-fds.ts';
import { setCloseOnExec } from './process-fds.ts';
import { wasiErrno } from './wasi-errno.ts';

const O_RDWR = 2;
const KILLED_BY_SIGPIPE = 128 + 13;
export interface SocketKernel {
  names?: SocketNames;
  socket(domain: SocketDomain, nonblock: boolean, cloexec?: boolean): number;
  socketpair(domain: SocketDomain, nonblock: boolean, cloexec?: boolean): [number, number] | number;
  bind(fd: number, addr: SockAddr): number;
  listen(fd: number, backlog: number): number;
  accept(
    fd: number,
    nonblock: boolean,
    cloexec?: boolean
  ):
    | {
        fd: number;
        peer: SockAddr;
      }
    | number;
  connect(fd: number, addr: SockAddr): number;
  shutdown(fd: number, how: number): number;
  name(fd: number, peer: boolean): SockAddr | number;
  getopt(
    fd: number,
    level: number,
    name: number
  ):
    | {
        value: number;
      }
    | number;
  setopt(fd: number, level: number, name: number, value: number): number;
  resolve(name: string, family?: 0 | 4 | 6): string[] | number;
  send(
    fd: number,
    bytes: Uint8Array,
    flags: {
      dontwait?: boolean;
      nosignal?: boolean;
    }
  ): number;
  recv(
    fd: number,
    max: number,
    flags: {
      dontwait?: boolean;
      peek?: boolean;
    }
  ): Uint8Array | number;
}
export interface SocketKernelDeps {
  transport: SyncSabTransport;
  Fs: ProcessFs;
  sys: ProcessSys;
  streams: KernelStreams;
  sigpipe?: () => boolean;
  restartable?: () => boolean;
}
function errno(e: unknown): number {
  if (e instanceof SyscallError) return -wasiErrno(e.code);
  const code = (
    e as {
      errno?: unknown;
    } | null
  )?.errno;
  if (typeof code === 'number') return -code;
  throw e;
}
function resolved(Fs: ProcessFs, addr: SockAddr): SockAddr {
  if (addr.family !== 'unix' || !addr.path || addr.path.startsWith('\0')) return addr;
  const name = Fs.sliccCwdOperand?.(addr.path) ?? addr.path;
  const path = name.startsWith('/') ? name : `${Fs.cwd()}/${name}`;
  return { family: 'unix', path: normalizePath(path) };
}

export function createSocketKernel(deps: SocketKernelDeps): SocketKernel {
  const { transport, Fs, sys, streams } = deps;
  const call = (req: SocketSyscall): SyncFsResult => {
    const r = transport.call(req, Number.POSITIVE_INFINITY, req.op);
    if (!r.ok) throw new SyscallError(r.errno);
    return r;
  };
  const json = (req: SocketSyscall): unknown => {
    const r = call(req);
    return r.ok && r.kind === 'json' ? r.json : undefined;
  };
  const done = (req: SocketSyscall): number => {
    call(req);
    return 0;
  };
  const guard = <T>(op: () => T): T | number => {
    for (;;) {
      try {
        return op();
      } catch (e) {
        const restart = e instanceof SyscallError && e.code === 'EINTR' && deps.restartable?.();
        if (!restart) return errno(e);
      }
    }
  };
  const named = (op: () => number): number => {
    const call = () => guard(op);
    return Fs.sliccHeldCwd ? followingCwd(Fs.sliccHeldCwd, -wasiErrno('ENOENT'), call) : call();
  };
  const socketAt = (
    fd: number
  ): ProcessStream & {
    sliccKernelFd: number;
  } => {
    const stream = Fs.getStream(fd);
    if (!stream) throw new SyscallError('EBADF');
    if (!stream.sliccKernelSocket || stream.sliccKernelFd === undefined) {
      throw new SyscallError('ENOTSOCK');
    }
    return stream as ProcessStream & {
      sliccKernelFd: number;
    };
  };
  const kfd = (fd: number): number => socketAt(fd).sliccKernelFd;
  const names: SocketNames = {};
  const shown = (addr: SockAddr): SockAddr => {
    names.seen = addr?.family === 'unix' && escapes(addr.path) ? addr.path : undefined;
    if (names.seen === undefined) return addr;
    const plain = Array.from(socketBytes(names.seen), (b) => (b === 0 ? '\0' : 'x')).join('');
    return { family: 'unix', path: plain };
  };
  const meant = (addr: SockAddr): SockAddr =>
    names.given === undefined ? addr : { family: 'unix', path: names.given };
  const install = (k: number, nonblock: boolean, cloexec = false): number => {
    let stream: ProcessStream;
    try {
      if (nonblock) sys.setStatusFlags?.(k, O_NONBLOCK);
      stream = streams.socketStream(O_RDWR | (nonblock ? O_NONBLOCK : 0));
    } catch (e) {
      sys.close(k);
      throw e;
    }
    streams.attachSocket(stream, k);
    setCloseOnExec(stream, cloexec);
    return stream.fd;
  };
  return {
    names,
    socket: (domain, nonblock, cloexec) =>
      guard(() => install(json({ op: 'sock-open', domain }) as number, nonblock, cloexec)),
    socketpair: (domain, nonblock, cloexec) =>
      guard(() => {
        const [a, b] = json({ op: 'sock-pair', domain }) as [number, number];
        let first: number;
        try {
          first = install(a, nonblock, cloexec);
        } catch (e) {
          sys.close(b);
          throw e;
        }
        try {
          return [first, install(b, nonblock, cloexec)] as [number, number];
        } catch (e) {
          const stream = Fs.getStream(first);
          if (stream) stream.stream_ops.close?.(stream);
          Fs.closeStream(first);
          throw e;
        }
      }),
    bind: (fd, given) =>
      named(() => done({ op: 'sock-bind', fd: kfd(fd), addr: resolved(Fs, meant(given)) })),
    listen: (fd, backlog) => guard(() => done({ op: 'sock-listen', fd: kfd(fd), backlog })),
    accept: (fd, nonblock, cloexec) =>
      guard(() => {
        const listener = socketAt(fd);
        const req = {
          op: 'sock-accept' as const,
          fd: listener.sliccKernelFd,
          nonblock: false,
        };
        const got = json(req) as {
          fd: number;
          peer: SockAddr;
        };
        return { fd: install(got.fd, nonblock, cloexec), peer: shown(got.peer) };
      }),
    connect: (fd, addr) =>
      named(() => {
        const stream = socketAt(fd);
        return done({
          op: 'sock-connect',
          fd: stream.sliccKernelFd,
          addr: resolved(Fs, meant(addr)),
          nonblock: false,
        });
      }),
    shutdown: (fd, how) => guard(() => done({ op: 'sock-shutdown', fd: kfd(fd), how })),
    name: (fd, peer) =>
      guard(() => shown(json({ op: 'sock-name', fd: kfd(fd), peer }) as SockAddr)),
    getopt: (fd, level, name) =>
      guard(() => ({ value: json({ op: 'sock-getopt', fd: kfd(fd), level, name }) as number })),
    setopt: (fd, level, name, value) =>
      guard(() => done({ op: 'sock-setopt', fd: kfd(fd), level, name, value })),
    resolve: (name, family = 4) =>
      guard(() => json({ op: 'sock-resolve', name, family }) as string[]),
    send: (fd, bytes, flags) =>
      guard(() => {
        const stream = socketAt(fd);
        const nonblock = flags.dontwait === true;
        try {
          return sys.write(stream.sliccKernelFd, bytes, { nonblock });
        } catch (e) {
          const broken = e instanceof SyscallError && e.code === 'EPIPE';
          if (broken && !flags.nosignal && !deps.sigpipe?.())
            throw new ProcessExit(KILLED_BY_SIGPIPE);
          throw e;
        }
      }),
    recv: (fd, max, flags) =>
      guard(() => {
        const stream = socketAt(fd);
        const nonblock = flags.dontwait === true;
        return sys.read(stream.sliccKernelFd, max, { nonblock, peek: flags.peek === true });
      }),
  };
}
