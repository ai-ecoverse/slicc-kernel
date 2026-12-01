import { longParent, PATH_MAX } from '../../fs/limits.ts';
import type { ChildStdio, InheritedSlot } from '../../kernel/children.ts';
import type { FdInfo } from '../../kernel/process.ts';
import type { SpawnAttributes } from '../../kernel/spawn-setup.ts';
import { OFLAGS } from './wasi-abi.ts';
import { WasiError } from './wasi-files.ts';
import { type SpawnDirectory, WasiExit, type WasiHost } from './wasi-host.ts';
import type { AsyncifyDriver, WasiForkState } from './wasix-fork.ts';

export interface SpawnFdOp {
  cmd: 'close' | 'dup2' | 'open' | 'chdir' | 'fchdir';
  fd: number;
  srcFd: number;
  path: string;
  pathLength: number;
  oflags: number;
  rightsWrite: boolean;
  append: boolean;
}

export interface ChildRequest {
  name: string;
  argv: string[];

  env?: Record<string, string>;
  pathLength: number;
  search: string | false;
  ops?: readonly SpawnFdOp[];
  attrs?: SpawnAttributes;
  dispositions?: { defaults: number; ignored: number };
}

export function restarted(issue: () => unknown): unknown {
  for (;;) {
    try {
      return issue();
    } catch (e) {
      if ((e as { code?: unknown } | null)?.code !== 'EINTR') throw e;
    }
  }
}

function from(cwd: string, path: string): string {
  return path.startsWith('/') ? path : `${cwd}/${path}`;
}

function checkActionPath(op: SpawnFdOp): void {
  if (op.pathLength >= PATH_MAX) throw new WasiError('ENAMETOOLONG');
  if (!op.path) throw new WasiError('ENOENT');
}

const O_WRONLY = 0o1;
const O_RDWR = 0o2;
const O_APPEND = 0o2000;
const JOIN_NON_BLOCKING = 1;
const JOIN_WAKE_STOPPED = 2;
const JOIN_STOPPED = 3;

export class WasixProcess {
  private readonly host: WasiHost;
  private readonly driver: AsyncifyDriver;
  private readonly inThread: () => boolean;
  constructor(host: WasiHost, driver: AsyncifyDriver, inThread: () => boolean = () => false) {
    this.host = host;
    this.driver = driver;
    this.inThread = inThread;
  }

  private restart(): { restart?: true } {
    return this.inThread() ? {} : { restart: true };
  }

  private call(req: Parameters<WasiHost['o']['kernel']['call']>[0]): unknown {
    return this.host.o.kernel.call(req);
  }

  private environment(): Record<string, string> {
    return { ...this.host.o.env, PWD: this.host.workingDir() };
  }

  private componentLimit(path: string, cwd: SpawnDirectory): void {
    const prefix = longParent(path);
    if (prefix === undefined) return;
    this.host.lookup(3, from(this.fromDir(cwd, prefix), prefix + '.'));
    throw new WasiError('ENAMETOOLONG');
  }

  private located(
    req: ChildRequest,
    cwd: SpawnDirectory
  ): { file: string; search: string | false } {
    if (req.pathLength >= PATH_MAX) throw new WasiError('ENAMETOOLONG');
    this.componentLimit(req.name, cwd);
    if (req.name === '') throw new WasiError('ENOENT');
    const file = req.name.includes('/') ? this.host.lookup(3, from(cwd.path, req.name)) : req.name;
    return { file, search: req.search };
  }

  private childFds(ops: readonly SpawnFdOp[]): {
    stdio: ChildStdio[];
    inherit: InheritedSlot[];
    cwd: SpawnDirectory;
    opened: number[];
  } {
    const { fds } = this.host;
    fds.promoteFiles();
    const map = fds.inheritable();

    const nulls = new Set<number>();
    const opened: number[] = [];
    let cwd: SpawnDirectory = { path: this.host.workingDir() };
    try {
      for (const op of ops) {
        if (op.cmd === 'chdir' || op.cmd === 'open') {
          checkActionPath(op);
          this.componentLimit(op.path, cwd);
        }
        if (op.cmd === 'chdir' || op.cmd === 'fchdir') {
          const next =
            op.cmd === 'fchdir'
              ? this.host.enterFd(op.fd)
              : this.host.enterPath(this.fromDir(cwd, op.path), op.path);
          if (cwd.fd !== undefined) this.host.o.kernel.sys.close(cwd.fd);
          cwd = next;
        } else this.applyFdOp(op, { map, nulls, opened }, cwd);
      }
    } catch (e) {
      if (cwd.fd !== undefined) this.host.o.kernel.sys.close(cwd.fd);
      for (const kfd of opened) this.host.o.kernel.sys.close(kfd);
      throw e;
    }
    const stdio: ChildStdio[] = [0, 1, 2].map((fd) => {
      const k = map.get(fd);
      return k === undefined ? { none: true } : { fd: k };
    });
    const inherit: InheritedSlot[] = [
      ...[...map].filter(([fd]) => fd > 2).map(([fd, kernel]) => ({ fd, kernel })),
      ...[...nulls].filter((fd) => fd > 2).map((fd) => ({ fd, device: 'null' as const })),
    ];
    if (cwd.fd !== undefined) opened.push(cwd.fd);
    return { stdio, inherit, cwd, opened };
  }

  private fromDir(cwd: SpawnDirectory, path: string): string {
    if (cwd.fd !== undefined && !path.startsWith('/')) {
      const { meta } = this.call({ op: 'fd-info', fd: cwd.fd }) as FdInfo;
      if (!meta || !('dir' in meta)) throw Object.assign(new Error('EBADF'), { code: 'EBADF' });
      return meta.dir;
    }
    return cwd.path;
  }

  private applyFdOp(
    op: SpawnFdOp,
    slots: { map: Map<number, number>; nulls: Set<number>; opened: number[] },
    cwd: SpawnDirectory
  ): void {
    const { map, nulls, opened } = slots;
    const { fds } = this.host;
    const point = (fd: number, kfd: number | undefined) => {
      if (kfd === undefined) {
        map.delete(fd);
        nulls.add(fd);
      } else {
        map.set(fd, kfd);
        nulls.delete(fd);
      }
    };
    if (op.cmd === 'close') {
      map.delete(op.fd);
      nulls.delete(op.fd);
    } else if (op.cmd === 'dup2' && nulls.has(op.srcFd)) point(op.fd, undefined);
    else if (op.cmd === 'dup2') {
      const src =
        map.get(op.srcFd) ?? (fds.find(op.srcFd)?.type === 'kernel' ? op.srcFd : undefined);
      if (src === undefined) throw Object.assign(new Error('EBADF'), { code: 'EBADF' });
      point(op.fd, src);
    } else if (op.cmd === 'open') {
      const kfd = this.openFor(op, this.fromDir(cwd, op.path));
      if (kfd !== undefined) opened.push(kfd);
      point(op.fd, kfd);
    }
  }

  private openFor(op: SpawnFdOp, cwd: string): number | undefined {
    const create = (op.oflags & OFLAGS.CREAT) !== 0;
    const exclusive = create && (op.oflags & OFLAGS.EXCL) !== 0;
    const directory = (op.oflags & OFLAGS.DIRECTORY) !== 0;
    const truncate = (op.oflags & OFLAGS.TRUNC) !== 0;
    const path = this.host.spawnOpenPath(from(cwd, op.path), op.oflags, op.rightsWrite);
    if (path === '/dev/null') return undefined;
    const flags = (op.rightsWrite ? O_RDWR : 0) | (op.append ? O_APPEND : 0);

    return this.host.o.kernel.sys.openVfs(path, op.rightsWrite ? flags || O_WRONLY : 0, 0, {
      ...(create ? { create } : {}),
      ...(exclusive ? { exclusive } : {}),
      ...(directory ? { directory } : {}),
      ...(truncate ? { truncate } : {}),
    });
  }

  spawn(req: ChildRequest, exec = false): number {
    if (!req.attrs) return this.runSpawn(req, exec);
    if (!this.host.spawnSetup) throw new WasiError('ENOSYS');
    this.host.fds.promoteFiles();
    const setup = this.host.spawnSetup(req.attrs, this.host.workingDir());
    try {
      setup.host.fds.copyForSpawn(this.host.fds);
      const child = new WasixProcess(setup.host, this.driver, this.inThread);
      return child.runSpawn(req, false);
    } finally {
      setup.close();
      this.host.o.fs.invalidate?.();
    }
  }

  private runSpawn(req: ChildRequest, exec: boolean): number {
    const ops = req.ops ?? [];
    const { stdio, inherit, cwd, opened } = this.childFds(ops);
    const moved = ops.some((op) => op.cmd === 'chdir' || op.cmd === 'fchdir');
    try {
      const spawn = {
        op: 'proc-spawn' as const,
        ...this.located(req, cwd),
        argv: req.argv.length > 0 ? req.argv : [req.name],
        env: req.env ?? this.environment(),
        cwd: cwd.path,
        ...(cwd.fd !== undefined ? { dirfd: cwd.fd } : {}),
        ...(moved ? { chdir: true as const } : {}),
        stdio,
        inherit,
        ...(req.dispositions ? { dispositions: req.dispositions } : {}),
        ...(exec ? { exec } : {}),
        ...this.restart(),
      };
      return restarted(() => this.call(spawn)) as number;
    } finally {
      for (const kfd of opened) this.host.o.kernel.sys.close(kfd);

      this.host.o.fs.invalidate?.();
    }
  }

  exec(req: ChildRequest): never {
    const pid = this.spawn(req, true);
    const [, status] = this.call({ op: 'proc-exec', pid }) as [number, number];
    const sig = status & 0x7f;
    throw new WasiExit(sig ? 128 + sig : (status >> 8) & 0xff);
  }

  join(pidPtr: number, flags: number, statusPtr: number): void {
    const v = this.host.mem.view();
    const pid = v.getUint8(pidPtr) === 1 ? v.getUint32(pidPtr + 4, true) : -1;
    this.host.mem.bytes(statusPtr, 6).fill(0);
    const [child, status] = this.call({
      op: 'proc-wait',
      pid,
      nohang: (flags & JOIN_NON_BLOCKING) !== 0,
      ...(flags & JOIN_WAKE_STOPPED ? { untraced: true } : {}),
    }) as [number, number];
    if (child === 0) return;

    this.host.o.fs.invalidate?.();
    v.setUint8(pidPtr, 1);
    v.setUint32(pidPtr + 4, child, true);
    const sig = status & 0x7f;
    if (sig === 0x7f) {
      v.setUint8(statusPtr, JOIN_STOPPED);
      v.setUint8(statusPtr + 2, (status >> 8) & 0xff);
    } else if (sig) {
      v.setUint8(statusPtr, 2);
      v.setUint8(statusPtr + 4, sig);
    } else {
      v.setUint8(statusPtr, 1);
      v.setUint16(statusPtr + 2, (status >> 8) & 0xff, true);
    }
  }

  fork(pidPtr: number): number | undefined {
    const back = this.driver.rewound();
    if (back !== undefined) {
      this.host.mem.view().setUint32(pidPtr, back, true);
      return undefined;
    }
    return this.driver.fork(
      (asyncifyData, globals, forkSp) =>
        restarted(() => this.forkCall(asyncifyData, globals, forkSp)) as number
    );
  }

  private forkCall(
    asyncifyData: number,
    globals: Array<[string, number]>,
    forkSp: number
  ): unknown {
    const { fds } = this.host;
    fds.promoteFiles();
    const memory = this.host.mem.bytes(0, this.host.mem.size()).slice();
    const wasi: WasiForkState = {
      asyncifyData,
      globals,
      fds: fds.snapshot(),
      cloexec: [...fds.cloexec],
      cwd: this.host.workingDir(),
      ...(fds.isShared ? { shared: true as const } : {}),
      setjmps: this.driver.setjmps(),
      ...(this.host.signals ? { signals: this.host.signals.snapshot() } : {}),
      ...(this.host.sigmask ? { blocked: this.host.sigmask.inherited() } : {}),
      ...(this.host.linkedTls ? { tls: this.host.linkedTls() } : {}),
      ...(this.host.linkedModules ? { modules: this.host.linkedModules() } : {}),
    };
    if (this.host.threadEntry) wasi.entry = this.host.threadEntry;
    return this.call({
      op: 'proc-fork',
      state: { memory, currData: 0, forkSp, callStackNames: [], ppid: this.host.o.pid, wasi },
      ...this.restart(),
    });
  }
}
