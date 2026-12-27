import { longParent, overPath } from '../../fs/limits.ts';
import { physicalPath } from '../../fs/physical-path.ts';
import { type CwdAnswer, followingCwd, HeldCwd, type HeldCwdReply } from '../../kernel/held-cwd.ts';
import type { WasmSyscall } from '../../kernel/process.ts';
import type { HeldCwdInit } from '../../kernel/protocol.ts';
import { departedPath, parentStep } from '../../realm/emscripten-held-cwd.ts';
import { DEPARTED_PARENT } from '../../realm/sync-fs-wire.ts';
import type { SearchKind, WasiEntry } from '../wasi/wasi-files.ts';
import type { WasiHost } from '../wasi/wasi-host.ts';
import { EM, EmError } from './errno.ts';

export const AT_FDCWD = -100;

const X_OK = 1;

export class EmCwd {
  path: string;
  private held: HeldCwd | undefined;
  private readonly host: WasiHost;
  private readonly call: (req: WasmSyscall) => unknown;

  constructor(
    host: WasiHost,
    path: string,
    call: (req: WasmSyscall) => unknown,
    held: HeldCwdInit | undefined
  ) {
    this.host = host;
    this.path = path;
    this.call = call;
    if (held) {
      const ask = () => call({ op: 'cwd-check' }) as CwdAnswer;
      this.held = new HeldCwd(held.sab, held.slot, ask, { ...held, path });
    }
  }

  gone(): boolean {
    if (this.held === undefined) return false;
    const alive = this.held.alive(this.path);
    const renamed = this.held.path;
    if (alive && renamed !== undefined) this.path = renamed;
    return !alive;
  }

  following(call: () => number, dirs: readonly number[] = []): number {
    const at = () => {
      this.gone();
      const from = [this.path];
      for (const dir of dirs) from.push(this.host.fds.directoryAt(dir));
      return from.join('\0');
    };
    return followingCwd(at, -EM.NOENT, call);
  }

  base(dirfd: number, empty = false): string {
    if (dirfd === AT_FDCWD) return this.path;
    const e = this.host.fds.get(dirfd);
    if (e.type === 'dir') {
      if (e.detached && !empty) throw new EmError(EM.NOENT);
      return e.path;
    }
    if (empty && e.type === 'file') return e.file.path;
    if (empty && e.type === 'kernel' && this.host.fds.kind(dirfd, e) === 'file') {
      const st = this.call({ op: 'fd-vfs-stat', fd: dirfd }) as { path: string; orphan?: true };
      if (st.orphan) throw new EmError(EM.NOENT);
      return st.path;
    }
    throw new EmError(EM.NOTDIR);
  }

  resolve(
    dirfd: number,
    raw: string,
    allowEmpty = false,
    kind?: SearchKind,
    follow = false
  ): string {
    if (overPath(raw)) throw new EmError(EM.NAMETOOLONG);
    const prefix = longParent(raw);
    if (prefix !== undefined) {
      const before = prefix + '.';
      this.host.looked(this.resolve(dirfd, before, false, kind, true), before, kind);
      throw new EmError(EM.NAMETOOLONG);
    }
    if (raw === '') {
      if (!allowEmpty || (dirfd === AT_FDCWD && this.gone())) throw new EmError(EM.NOENT);
      return this.base(dirfd, true);
    }
    if (raw.startsWith('/')) return this.host.fds.resolve(0, raw, kind, follow);
    const gone = dirfd === AT_FDCWD && this.gone();
    const base = this.base(dirfd);
    const from = gone
      ? departedPath(raw, () => (this.call({ op: 'cwd-parent' }) as { root: string }).root)
      : `${base === '/' ? '' : base}/${raw}`;
    if (from === undefined) throw new EmError(EM.NOENT);
    return this.host.fds.resolve(0, from, kind, follow);
  }

  up(raw: string): boolean {
    if (!this.held || !parentStep(raw) || !this.gone()) return false;
    const reply = this.call({ op: 'cwd-chdir', path: '..', fd: DEPARTED_PARENT }) as HeldCwdReply;
    if (reply.path === undefined || !this.held.moved(reply, reply.path))
      throw new EmError(EM.NOENT);
    this.path = reply.path;
    return true;
  }

  fchdir(fd: number): void {
    this.enter(fd, this.host.fds.dir(fd));
  }

  enter(fd: number, e: Extract<WasiEntry, { type: 'dir' }>): void {
    if (!e.held) {
      this.chdir(e.path);
      return;
    }
    const reply = this.call({ op: 'cwd-chdir', path: e.path, fd }) as HeldCwdReply;
    this.path = reply.path ?? e.path;
    this.held?.moved(reply, this.path);
  }

  chdir(abs: string): void {
    const fs = this.host.o.fs;
    const real = physicalPath(fs, abs);
    const st = fs.stat(real);
    if (!st.isDirectory) throw new EmError(EM.NOTDIR);
    if (fs.owners) fs.access?.(real, X_OK, 'eaccess', false);
    this.path = real;
    if (this.held) {
      const reply = this.call({ op: 'cwd-chdir', path: real }) as HeldCwdReply;
      this.held.moved(reply, real);
    }
  }
}
