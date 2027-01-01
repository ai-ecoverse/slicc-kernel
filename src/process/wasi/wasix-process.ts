import { longParent, overName, PATH_MAX } from '../../fs/limits.ts';
import type { ChildStdio, InheritedSlot } from '../../kernel/children.ts';
import type { FdInfo } from '../../kernel/process.ts';
import type { SpawnAttributes, SpawnDirectory } from '../../kernel/spawn-setup.ts';
import { descriptorPath } from '../fd-path.ts';
import { FDFLAGS, OFLAGS, RIGHTS } from './wasi-abi.ts';
import { normalize, slashed, WasiError } from './wasi-files.ts';
import { WasiExit, type WasiHost } from './wasi-host.ts';
import { inProc } from './wasi-procfs.ts';
import type { AsyncifyDriver, WasiForkState } from './wasix-fork.ts';

export interface SpawnFdOp {
  cmd: 'close' | 'dup2' | 'open' | 'chdir' | 'fchdir';
  fd: number;
  srcFd: number;
  path: string;
  pathLength: number;
  oflags: number;
  rights: bigint;
  fdflags: number;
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
const O_NONBLOCK = 0o4000;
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

  private componentLimit(path: string, cwd: string): void {
    const prefix = longParent(path);
    if (prefix === undefined) return;
    this.host.lookup(3, from(cwd, prefix + '.'));
    throw new WasiError('ENAMETOOLONG');
  }

  private located(
    req: ChildRequest,
    cwd: string,
    scoped: boolean
  ): { file: string; search: string | false } {
    if (req.pathLength >= PATH_MAX) throw new WasiError('ENAMETOOLONG');
    if (req.name === '') throw new WasiError('ENOENT');
    if (!req.name.includes('/')) {
      if (req.search === false) this.componentLimit(req.name, cwd);
      else if (overName(req.name)) throw new WasiError('ENAMETOOLONG');
      return { file: req.name, search: req.search };
    }
    this.componentLimit(req.name, cwd);
    const path = from(cwd, req.name);
    const alias = scoped ? descriptorPath(path, '/', this.host.o.pid) : undefined;
    if (alias?.tail)
      return { file: this.host.execFromDescriptor(alias.fd, alias.tail), search: req.search };
    const file = this.host.lookup(3, path);
    const relative = scoped && !req.name.startsWith('/') && file === normalize(path);
    return { file: relative ? req.name : file, search: req.search };
  }

  private fileActions(
    ops: readonly SpawnFdOp[],
    keep: Set<number>,
    directory: (next?: SpawnDirectory, live?: boolean) => string
  ): void {
    const { fds } = this.host;
    for (const op of ops) {
      if (op.cmd === 'close') {
        if (fds.find(op.fd)) fds.close(op.fd);
        keep.delete(op.fd);
      } else if (op.cmd === 'dup2') {
        fds.renumber(op.srcFd, op.fd, true);
        keep.add(op.fd);
      } else if (op.cmd === 'fchdir') {
        directory(this.host.enterFd(op.fd));
      } else {
        checkActionPath(op);
        this.pathAction(op, directory);
        if (op.cmd === 'open') keep.add(op.fd);
      }
    }
  }

  private pathAction(op: SpawnFdOp, directory: (next?: SpawnDirectory, live?: boolean) => string) {
    const relative = !op.path.startsWith('/');
    const basis = relative
      ? this.host.spawnOperand?.(op.path, op.cmd === 'chdir' ? 'chdir' : 'open')
      : undefined;
    const cwd = basis?.base ?? (relative ? directory(undefined, true) : '/');
    const raw = basis?.tail ?? op.path;
    if (op.cmd === 'chdir') {
      if (basis?.held && !raw) {
        this.host.spawnSelect!();
        return;
      }
      this.componentLimit(raw, cwd);
      directory(this.host.enterPath(cwd, raw));
    } else this.openAt({ ...op, path: raw }, cwd, basis?.held ? op.path : undefined);
  }

  private openAt(op: SpawnFdOp, cwd: string, held?: string): void {
    const { fds } = this.host;
    this.componentLimit(op.path, cwd);
    const fd = this.openFor(op, cwd, held);
    const { kind, meta } = this.call({ op: 'fd-info', fd }) as FdInfo;
    if (kind === 'held' && meta && 'dir' in meta) fds.adoptDirectory(fd, meta.dir);
    else fds.adopt(fd, kind, false);
    if (fd !== op.fd) {
      fds.renumber(fd, op.fd, true);
      fds.close(fd);
    }
  }

  private openFor(op: SpawnFdOp, cwd: string, held?: string): number {
    const create = (op.oflags & OFLAGS.CREAT) !== 0;
    const exclusive = create && (op.oflags & OFLAGS.EXCL) !== 0;
    const directory = (op.oflags & OFLAGS.DIRECTORY) !== 0;
    const truncate = (op.oflags & OFLAGS.TRUNC) !== 0;
    const write = (op.rights & RIGHTS.FD_WRITE) !== 0n;
    const read = (op.rights & RIGHTS.FD_READ) !== 0n || !write;
    const append = (op.fdflags & FDFLAGS.APPEND) !== 0;
    const nonblock = (op.fdflags & FDFLAGS.NONBLOCK) !== 0;
    const { path, device } =
      held && !op.path
        ? { path: cwd, device: undefined }
        : this.host.spawnOpenPath(from(cwd, op.path), op.oflags, write);
    const flags =
      (write ? (read ? O_RDWR : O_WRONLY) : 0) |
      (append ? O_APPEND : 0) |
      (nonblock ? O_NONBLOCK : 0);
    if (device !== undefined) return this.host.spawnDevice(device, flags, truncate);
    return this.host.o.kernel.sys.openVfs(path, flags, 0, {
      ...(held && { spawnOperand: held }),
      ...(create ? { create } : {}),
      ...(exclusive ? { exclusive } : {}),
      ...(directory ? { directory } : {}),
      ...(truncate ? { truncate } : {}),
    });
  }

  private delegated(req: ChildRequest): { file: string; cwd: string } | undefined {
    const { name } = req;
    if (req.pathLength >= PATH_MAX || longParent(name) !== undefined || slashed(name)) return;
    const cwd = this.host.workingDir();
    const path = from(cwd, name);
    if (path.split('/').includes('..')) return;
    const absolute = normalize(path);
    if (inProc(absolute) || descriptorPath(absolute, '/')) return;
    return { cwd, file: name.startsWith('/') ? absolute : name };
  }

  spawn(req: ChildRequest, exec = false): number {
    const blocked = this.inThread() ? this.host.sigmask?.inherited() : undefined;
    if (!req.attrs && !req.ops?.length) {
      if (exec || !req.name.includes('/')) return this.runSpawn(req, exec, undefined, blocked);
      const direct = this.delegated(req);
      if (direct) return this.runSpawn(req, false, undefined, blocked, direct);
    }
    if (!this.host.spawnSetup) throw new WasiError('ENOSYS');
    this.host.fds.promoteFiles();
    const setup = this.host.spawnSetup(
      { ...(blocked ? { blocked } : {}), ...req.attrs },
      this.host.workingDir()
    );
    try {
      setup.host.fds.copyForSpawn(this.host.fds);
      const child = new WasixProcess(setup.host, this.driver, this.inThread);
      return child.runSpawn(req, false, setup.directory);
    } finally {
      setup.close();
      this.host.o.fs.invalidate?.();
    }
  }

  private childStdio(fd: number, keep: ReadonlySet<number>): ChildStdio {
    if (!keep.has(fd)) return this.host.fds.cloexec.has(fd) ? { closed: true } : { none: true };
    const entry = this.host.fds.get(fd);
    if (entry.type === 'device')
      return { device: entry.device, ...(entry.access ? { access: entry.access } : {}) };
    return { fd };
  }

  private runSpawn(
    req: ChildRequest,
    exec: boolean,
    directory?: (next?: SpawnDirectory, live?: boolean) => string,
    blocked?: SpawnAttributes['blocked'],
    direct?: { cwd: string; file: string }
  ): number {
    const { fds } = this.host;
    fds.promoteFiles();
    const keep = fds.inheritable();
    const env = req.env ?? this.environment();
    try {
      const ops = req.ops ?? [];
      if (directory) this.fileActions(ops, keep, directory);
      const relative = req.name.includes('/') && !req.name.startsWith('/');
      const basis = directory && relative ? this.host.spawnOperand?.(req.name, 'exec') : undefined;
      if (basis?.held && !basis.tail) throw new WasiError('EACCES');
      const cwd =
        direct?.cwd ??
        basis?.base ??
        (directory ? directory(undefined, relative) : this.host.workingDir());
      const command = basis?.held ? { ...req, name: basis.tail } : req;
      const stdio: ChildStdio[] = [];
      for (const fd of [0, 1, 2]) stdio.push(this.childStdio(fd, keep));
      const inherit: InheritedSlot[] = [...keep]
        .filter((fd) => fd > 2)
        .map((fd) => ({ fd, kernel: fd }));
      const spawn = {
        op: 'proc-spawn' as const,
        ...(direct
          ? { file: direct.file, search: req.search }
          : this.located(command, cwd, directory !== undefined)),
        argv: req.argv.length > 0 ? req.argv : [req.name],
        env,
        cwd,
        stdio,
        inherit,
        ...(blocked ? { blocked } : {}),
        ...(req.dispositions ? { dispositions: req.dispositions } : {}),
        ...(exec ? { exec } : {}),
        ...this.restart(),
      };
      return restarted(() => this.call(spawn)) as number;
    } finally {
      this.host.o.fs.invalidate?.();
    }
  }

  exec(req: ChildRequest): never {
    this.host.flushAll();
    const pid = this.spawn(req, true);
    const [, status] = this.call({ op: 'proc-exec', pid, tid: this.host.tid }) as [number, number];
    const sig = status & 0x7f;
    throw new WasiExit(sig ? 128 + sig : (status >> 8) & 0xff);
  }

  join(pidPtr: number, flags: number, statusPtr: number): void {
    const v = this.host.mem.view();
    const pid = v.getUint8(pidPtr) === 1 ? v.getUint32(pidPtr + 4, true) : -1;
    this.host.mem.bytes(statusPtr, 6).fill(0);
    const [child, status] = this.host.fds.restarting(() =>
      this.call({
        op: 'proc-wait',
        pid,
        nohang: (flags & JOIN_NON_BLOCKING) !== 0,
        ...(flags & JOIN_WAKE_STOPPED ? { untraced: true } : {}),
      })
    ) as [number, number];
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
      ...(this.host.pwd !== undefined && { pwd: this.host.pwd }),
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
