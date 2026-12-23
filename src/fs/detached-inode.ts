import type { Cred } from '../kernel/cred.ts';
import { permits, R_OK, W_OK } from './access.ts';

export interface DetachedInode {
  uid: number;
  gid: number;
  mode: number;
  readonly: boolean;
  ino?: number;
  dev?: number;
}

export interface DetachedShown {
  nlink?: number;
}

export function detachedShown(value: unknown): DetachedShown | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { nlink } = value as { nlink?: unknown };
  if (nlink === undefined) return {};
  return Number.isSafeInteger(nlink) && (nlink as number) >= 0
    ? { nlink: nlink as number }
    : undefined;
}

export function detachedLinks(st: object): { nlink?: number } {
  return detachedShown((st as { shown?: unknown }).shown) ?? { nlink: 0 };
}

export function detachedInode(st?: Partial<DetachedInode>): DetachedInode {
  return {
    uid: st?.uid ?? 0,
    gid: st?.gid ?? 0,
    mode: st?.mode ?? 0o600,
    readonly: !!st?.readonly,
    ...(st?.ino !== undefined && { ino: st.ino }),
    ...(st?.dev !== undefined && { dev: st.dev }),
  };
}

export function reopenAccess(flags: number): number {
  const access = flags & 3;
  return (access === 1 ? 0 : R_OK) | (access !== 0 || flags & 0o1000 ? W_OK : 0);
}

export function detachedError(
  inode: DetachedInode,
  flags: number,
  op: 'open' | 'fchmod',
  cred?: Readonly<Cred>
) {
  if (op === 'open') return reopenError(inode, flags, cred);
  if (inode.readonly) return 'EROFS';
  if (cred && cred.euid !== 0 && cred.euid !== inode.uid) return 'EPERM';
}

export function reopenError(inode: DetachedInode, flags: number, cred?: Readonly<Cred>) {
  const want = reopenAccess(flags);
  if (want & W_OK && inode.readonly) return 'EROFS';
  if (cred && !permits(cred, inode, want, false)) return 'EACCES';
}
