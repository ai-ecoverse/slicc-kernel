export const DRIVER_PROTOCOL: readonly [number, number] = [1, 8];

export interface DriverCapabilities {
  deferredCreate?: boolean;
  checkedMkdir?: boolean;
  checkedCreate?: boolean;
  checkedChmod?: boolean;
  nofollow?: boolean | 'always';
  checkedPaths?: boolean;
  setattrByHandle?: boolean;
  readonly?: boolean;
  symlinks?: boolean;
  links?: boolean;
  fifos?: boolean;
  chmod?: boolean;
  owners?: boolean;
  linkTimes?: boolean;
  anyName?: boolean;
  ranges?: boolean;
  growth?: boolean;
  sessions?: boolean;
  cutsInSession?: boolean;
  listingStats?: boolean;
  caseInsensitive?: boolean;
  normalization?: 'none' | 'nfc' | 'nfd-insensitive';
  maxIo?: number;
  maxFile?: number;
  attrTtl?: number;
  entryTtl?: number;
}

export interface DriverAttr {
  kind: 'file' | 'directory' | 'symlink' | 'fifo';
  size: number;
  mtime: number;
  atime?: number;
  mode?: number;
  ino?: number;
  pathIno?: true;
  pendingIdentity?: true;
  nlink?: number;
  etag?: string;
  uid?: number;
  gid?: number;
  readonly?: boolean;
  directoryKey?: string;
  directoryScope?: string;
}

export type DriverLinkSource = Pick<DriverAttr, 'ino' | 'mode' | 'uid' | 'gid' | 'kind'>;

export interface DriverOwner {
  uid?: number;
  gid?: number;
  mode?: number;
}

export interface DriverEntry {
  name: string;
  kind: DriverAttr['kind'];
  attr?: DriverAttr;
}

export interface DriverStatfs {
  bsize: number;
  blocks: number;
  bfree: number;
}

export interface MountRequestInfo {
  source: string;
  options: Record<string, string>;
}

export type DriverCall =
  | { op: 'getattr'; path: string; forOpen?: true }
  | { op: 'readdir'; path: string }
  | ({
      op: 'open';
      path: string;
      write: boolean;
      create: boolean;
      truncate: boolean;
      exclusive: boolean;
      newEntry?: true;
      ifMatch?: string;
    } & DriverOwner)
  | { op: 'read'; fh: number; offset: number; size: number }
  | { op: 'write'; fh: number; offset: number; bytes: Uint8Array }
  | { op: 'release'; fh: number }
  | { op: 'opened'; fh: number }
  | { op: 'set-opened'; fh: number; size?: number; mtime?: number }
  | ({
      op: 'create-checked';
      path: string;
      kind: 'file' | 'fifo';
      parentId: number | string;
    } & DriverOwner)
  | ({ op: 'mkdir'; path: string; parentId?: number | string } & DriverOwner)
  | { op: 'rmdir'; path: string }
  | { op: 'unlink'; path: string }
  | { op: 'rename'; from: string; to: string }
  | { op: 'link'; from: string; to: string; expected?: DriverLinkSource }
  | ({ op: 'symlink'; target: string; path: string } & DriverOwner)
  | ({ op: 'mkfifo'; path: string } & DriverOwner)
  | { op: 'readlink'; path: string }
  | {
      op: 'setattr';
      path: string;
      directoryId?: number | string;
      mode?: number;
      mtime?: number;
      atime?: number;
      size?: number;
      grow?: true;
      uid?: number;
      gid?: number;
    }
  | { op: 'statfs' };

export interface PathKeys {
  parent?: string;
  fromParent?: string;
  toParent?: string;
  directory?: string;
}

export type DriverRequest = DriverCall & { id: number; nofollow?: true; keys?: PathKeys };

export interface DriverReply {
  id: number;
  result?: unknown;
  errno?: string;
  message?: string;
}

export interface KernelDriverHello {
  protocol: readonly [number, number];
  mount: MountRequestInfo;
}

export interface DriverHello {
  protocol: readonly [number, number];
  capabilities?: DriverCapabilities;
  error?: string;
  errno?: string;
}

export type KernelToDriver = { hello: KernelDriverHello } | DriverRequest;

export type DriverToKernel =
  { hello: DriverHello } | DriverReply | { invalidate: string[] | true } | { alive: true };

export function driverVersionError(theirs: unknown): string | undefined {
  const major = Array.isArray(theirs) ? theirs[0] : undefined;
  if (major === DRIVER_PROTOCOL[0]) return undefined;
  const named = typeof major === 'number' ? `${major}.x` : 'without a version';
  return `slicc-kernel driver protocol ${named} is not supported: this side speaks ${DRIVER_PROTOCOL.join('.')}`;
}
