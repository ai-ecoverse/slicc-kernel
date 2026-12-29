import { type Guard, heldChmodMode, heldRetimable } from '../fs/dac.ts';
import { mayChown } from '../fs/owners.ts';
import { directoryRef, type FsStat, fsError } from '../fs/types.ts';
import { boundKeyOf, sameDirectory, sameKey } from '../realm/sync-fs-wire.ts';
import type { Cred } from './cred.ts';
import { DIRECTORY_RETRIES, type HeldDirectory } from './held-cwd.ts';
import type { WasmSyscall } from './process.ts';

export type DirectoryChange = Extract<WasmSyscall, { op: 'fd-chmod' | 'fd-chown' | 'fd-utimes' }>;

export function changesDirectory(req: { op: string }): req is DirectoryChange {
  return req.op === 'fd-chmod' || req.op === 'fd-chown' || req.op === 'fd-utimes';
}

export interface DirectoryLocation {
  dir: string;
  detached?: true;
}

export interface KnownDirectory {
  known: string;
  key?: string | undefined;
}

export class OpenDirectory implements HeldDirectory {
  readonly meta: DirectoryLocation;
  readonly id: string;
  readonly ref?: object | undefined;
  readonly ino?: number | undefined;
  readonly key: string | undefined;
  private saved: FsStat | undefined;
  private readonly lookup: (path: string) => Promise<FsStat>;

  constructor(
    meta: DirectoryLocation,
    st: FsStat | KnownDirectory,
    lookup: (path: string) => Promise<FsStat>
  ) {
    this.meta = meta;
    this.lookup = lookup;
    if ('known' in st) {
      this.id = st.known;
      this.key = st.key;
      return;
    }
    this.id = `${st.dev ?? 0}:${st.ino}`;
    this.ref = st[directoryRef] ?? undefined;
    this.ino = st.ino;
    this.key = boundKeyOf(st);
    this.saved = { ...st };
  }

  keyed(st: FsStat): boolean | undefined {
    return sameKey(this.key, boundKeyOf(st));
  }

  async stat(): Promise<FsStat> {
    for (let i = 0; i < DIRECTORY_RETRIES; i++) {
      if (this.meta.detached) {
        if (!this.saved) throw fsError('ENOENT', this.meta.dir);
        this.saved.nlink = 0;
        return this.saved;
      }
      const path = this.meta.dir;
      const found = await this.lookup(path).catch((err: unknown) => {
        const code = (err as { code?: string })?.code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
        return undefined;
      });
      if (path !== this.meta.dir || this.meta.detached) continue;
      if (found?.isDirectory && `${found.dev ?? 0}:${found.ino}` === this.id) {
        this.saved = { ...found };
        return this.saved;
      }
      throw fsError('ENOENT', path);
    }
    throw fsError('EAGAIN', this.meta.dir);
  }

  private names(st: FsStat): boolean {
    if (sameDirectory(this, st)) return true;
    const unknown =
      st.dev !== undefined && st.pathIno && sameKey(this.key, st.directoryKey) === undefined;
    return st.isDirectory && unknown === true;
  }

  async describe(
    follow: (ref: object) => Promise<FsStat | undefined> = async () => undefined
  ): Promise<FsStat> {
    for (let i = 0; i < DIRECTORY_RETRIES; i++) {
      if (this.meta.detached) return this.stat();
      const path = this.meta.dir;
      const found = await this.lookup(path).catch((err: unknown) => {
        const code = (err as { code?: string })?.code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
        return undefined;
      });
      if (path !== this.meta.dir || this.meta.detached) continue;
      if (found && this.names(found)) return found;
      const moved = this.ref && (await follow(this.ref));
      if (moved) return moved;
      if (path === this.meta.dir && !this.meta.detached) throw fsError('ENOENT', path);
    }
    throw fsError('EAGAIN', this.meta.dir);
  }

  remember(st: FsStat): void {
    if (st.isDirectory && this.id === `${st.dev ?? 0}:${st.ino}` && !this.meta.detached)
      this.saved = st;
  }

  private retime(
    req: Extract<DirectoryChange, { op: 'fd-utimes' }>,
    guard: Guard | undefined,
    now: Date
  ): void {
    const st = this.saved!;
    if (guard) heldRetimable(guard, this.meta.dir, st, req.now === true);
    if (req.atimeMs !== null) st.atime = req.now ? now : new Date(req.atimeMs);
    if (req.mtimeMs !== null) st.mtime = req.now ? now : new Date(req.mtimeMs);
  }

  changeDetached(
    req: DirectoryChange,
    cred: Readonly<Cred>,
    guard: Guard | undefined,
    owners: boolean
  ): void {
    const st = this.saved;
    const path = this.meta.dir;
    if (!this.meta.detached || !st) throw fsError('EAGAIN', path);
    const now = new Date();
    if (req.op === 'fd-chmod')
      st.mode = (st.mode & ~0o7777) | (guard ? heldChmodMode(guard, path, st, req.mode) : req.mode);
    else if (req.op === 'fd-chown') {
      if (!owners) return;
      const owner = { uid: st.uid ?? 0, gid: st.gid ?? 0 };
      if (!mayChown(cred, owner, req.uid, req.gid)) throw fsError('EPERM', path);
      st.uid = req.uid ?? owner.uid;
      st.gid = req.gid ?? owner.gid;
    } else this.retime(req, guard, now);
    st.ctime = now;
  }

  get snapshot(): FsStat | undefined {
    return this.meta.detached ? this.saved : undefined;
  }

  async current(): Promise<string> {
    await this.stat();
    if (this.meta.detached) throw fsError('ENOENT', this.meta.dir);
    return this.meta.dir;
  }
}
