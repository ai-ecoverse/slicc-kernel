import type { Claims } from '../fs/acting.ts';
import type { ChangeView } from '../fs/changes.ts';
import type { Created, Dac } from '../fs/dac.ts';
import type { Confined } from '../fs/folders.ts';
import type { Made } from '../fs/made.ts';
import type { CreateTarget, KernelFs, LinkSource } from '../fs/types.ts';
import type { KeptFile, Replacements } from '../fs/unlinked.ts';
import type { Cred } from '../kernel/cred.ts';
import type { MountedFileExtent } from '../mount/mount-fs.ts';

export interface SyncFsTokenEntry {
  fs: KernelFs;
  linkSource?: LinkSource;
  absent?: true;
  createIn?: CreateTarget['createIn'];
  noLinks?: KernelFs;
  acts?: KernelFs | undefined;
  claims?: Claims | undefined;
  confined?: Confined;
  cwd: string;
  directoryPath?(fd: number, id: string, cancelled?: AbortSignal): Promise<string>;
  start?: string;
  targetStart?: string;
  strayed?: () => boolean;
  holdsMount?: (path: string) => boolean;
  statfs?: (path: string) => Promise<{ quota: number; usage: number } | undefined>;
  hold?: (
    path: string,
    held: boolean,
    open: boolean,
    real?: string,
    handle?: number,
    ino?: number,
    fid?: string,
    access?: number,
    mounted?: MountedFileExtent,
    ref?: object
  ) => number | undefined;
  synced?: (path: string) => Promise<unknown> | undefined;
  saved?: (quiet: boolean) => Promise<void>;
  accessOf?: (handle: number) => number | undefined;
  heldRef?: (handle: number) => object | undefined;
  keptFor?: (handle: number) => KeptFile | undefined;
  heldAt?: (handle: number) => string | undefined;
  heldIdentity?: (handle: number) => { ino: number; fid?: string } | undefined;
  boundIno?: (handle: number) => { ino: number; fid?: string; doubt: number } | undefined;
  retired?: (handle: number) => boolean;
  replaced?: (handle: number) => boolean;
  fileId?: (path: string) => Promise<string | undefined> | undefined;
  mountedExtent?:
    | ((path: string, ino: number) => Promise<MountedFileExtent | undefined> | undefined)
    | undefined;
  announceHold?: (
    path: string,
    fid: string | undefined,
    created: boolean
  ) => Promise<void> | undefined;
  trust?: (handle: number, doubt: number) => void;
  gate?: <T>(path: string, op: () => Promise<T>) => Promise<T>;
  unlinked?: (path: string) => KeptFile | undefined;
  own?: <T>(path: string, op: () => Promise<T>) => Promise<T>;
  revoked?: (path: string) => boolean;
  preopened?: (path: string, id: string) => boolean;
  renamed?: (from: string, to: string) => void;
  renames?: (
    since: number,
    held: readonly string[]
  ) => { now: number; renames: Array<[string, string]> };
  renameSeq?: (from: string, to: string) => number | undefined;
  cred?: () => Readonly<Cred>;
  umask?: () => number;
  dac?: Dac;
  pid?: number;
  links?: number;
  created?: Created;
  settle?: (id: string, asked: boolean) => Promise<void>;
  made?: Made;
  holdsKept?: (path: string) => Promise<boolean>;
  replacements?: Replacements;
  changes?: Pick<ChangeView, 'now' | 'foreign' | 'changedSince'>;
  fresh?: (path: string) => void;
  source?: SourceCheck;
}

export interface SourceCheck {
  read(path: string, plain: () => Promise<Uint8Array>): Promise<Uint8Array>;
  open(path: string, real?: string): Promise<void>;
}

const registry = new Map<string, SyncFsTokenEntry>();

export function mintSyncFsToken(entry: SyncFsTokenEntry): string {
  const token = crypto.randomUUID();
  registry.set(token, entry);
  return token;
}

export function resolveSyncFsToken(token: string): SyncFsTokenEntry | null {
  return registry.get(token) ?? null;
}

export function revokeSyncFsToken(token: string): void {
  registry.delete(token);
}
