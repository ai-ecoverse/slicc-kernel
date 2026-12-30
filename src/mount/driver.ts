import {
  DRIVER_PROTOCOL,
  type DriverAttr,
  type DriverCapabilities,
  type DriverEntry,
  type DriverLinkSource,
  type DriverOwner,
  type DriverRequest,
  type DriverStatfs,
  driverVersionError,
  type KernelDriverHello,
  type MountRequestInfo,
  type PathKeys,
} from './protocol.ts';

export type {
  DriverAttr,
  DriverCapabilities,
  DriverEntry,
  DriverOwner,
  DriverStatfs,
  MountRequestInfo,
  PathKeys,
} from './protocol.ts';

import { fresh } from '../bytes.ts';

export interface OpenFlags {
  write: boolean;
  create: boolean;
  truncate: boolean;
  exclusive: boolean;
  newEntry?: true;
  ifMatch?: string;
  owner?: DriverOwner;
}

export interface FilesystemHandlers {
  mount?(
    info: MountRequestInfo
  ): Promise<DriverCapabilities | undefined> | DriverCapabilities | undefined;
  getattr(path: string, forOpen?: true): Promise<DriverAttr>;
  readdir(path: string): Promise<DriverEntry[]>;
  open(path: string, flags: OpenFlags): Promise<number>;
  read(fh: number, offset: number, size: number): Promise<Uint8Array>;
  write(fh: number, offset: number, bytes: Uint8Array, alive?: () => void): Promise<void>;
  release(fh: number, alive?: () => void): Promise<void>;
  createChecked?(
    path: string,
    parentId: number | string,
    kind: 'file' | 'fifo',
    owner?: DriverOwner
  ): Promise<unknown>;
  mkdir(path: string, owner?: DriverOwner, parentId?: number | string): Promise<void>;
  rmdir(path: string): Promise<void>;
  unlink(path: string): Promise<void>;
  rename(from: string, to: string, alive?: () => void): Promise<void>;
  link?(from: string, to: string, expected?: DriverLinkSource): Promise<void>;
  symlink?(target: string, path: string, owner?: DriverOwner): Promise<void>;
  mkfifo?(path: string, owner?: DriverOwner): Promise<void>;
  readlink?(path: string): Promise<string>;
  setattr?(path: string, attr: DriverSetAttr, alive?: () => void): Promise<void>;
  statfs?(): Promise<DriverStatfs>;
  nofollow?: PathHandlers;
  keyed?(keys: PathKeys): PathHandlers;
  opened?(fh: number): Promise<DriverAttr>;
  setOpened?(fh: number, attr: Pick<DriverSetAttr, 'size' | 'mtime'>): Promise<void>;
}

export type PathHandlers = Omit<
  FilesystemHandlers,
  'mount' | 'read' | 'write' | 'release' | 'statfs' | 'nofollow' | 'keyed' | 'opened' | 'setOpened'
>;

export interface DriverSetAttr {
  directoryId?: number | string;
  mode?: number;
  mtime?: number;
  atime?: number;
  size?: number;
  grow?: true;
  uid?: number;
  gid?: number;
}

function ownerOf(req: DriverOwner): DriverOwner | undefined {
  const owner = {
    ...(req.uid !== undefined ? { uid: req.uid } : {}),
    ...(req.gid !== undefined ? { gid: req.gid } : {}),
    ...(req.mode !== undefined ? { mode: req.mode } : {}),
  };
  return Object.keys(owner).length > 0 ? owner : undefined;
}

function withOwner<T extends object>(base: T, owner: DriverOwner | undefined): T {
  return owner ? { ...base, owner } : base;
}

export interface DriverPort {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: 'message', handler: (event: MessageEvent) => void): void;
  start?(): void;
}

export interface ServedFilesystem {
  invalidate(paths: string[] | true): void;
  ended(): Promise<void>;
}

export function fsError(code: string, message = code): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

const SET_ATTRS = ['mode', 'mtime', 'atime', 'size', 'uid', 'gid'] as const;

function setAttrOf(req: DriverSetAttr): DriverSetAttr {
  const attr: DriverSetAttr = {};
  if (req.directoryId !== undefined) attr.directoryId = req.directoryId;
  for (const key of SET_ATTRS) if (req[key] !== undefined) attr[key] = req[key];
  if (req.grow) attr.grow = true;
  return attr;
}

export function checkLinkSource(
  current: DriverLinkSource,
  expected: DriverLinkSource,
  path: string
): void {
  if (
    current.ino !== expected.ino ||
    current.kind !== expected.kind ||
    current.mode !== expected.mode ||
    current.uid !== expected.uid ||
    current.gid !== expected.gid
  )
    throw fsError('ESTALE', path);
}

function mkdir(
  h: FilesystemHandlers,
  req: Extract<DriverRequest, { op: 'mkdir' }>,
  checked: boolean
) {
  if (req.parentId !== undefined) {
    if (!checked) throw fsError('ENOTSUP', req.path);
    return h.mkdir(req.path, ownerOf(req), req.parentId);
  }
  const owner = ownerOf(req);
  return owner ? h.mkdir(req.path, owner) : h.mkdir(req.path);
}

function checkedCreate(
  h: FilesystemHandlers,
  req: Extract<DriverRequest, { op: 'create-checked' }>,
  caps: DriverCapabilities
) {
  if (!caps.checkedCreate || !h.createChecked) throw fsError('ENOTSUP', req.path);
  if (
    (typeof req.parentId !== 'string' && !Number.isSafeInteger(req.parentId)) ||
    (req.kind !== 'file' && req.kind !== 'fifo')
  )
    throw fsError('EINVAL', req.path);
  if (req.kind === 'fifo' && !caps.fifos) throw fsError('EPERM', req.path);
  return h.createChecked(req.path, req.parentId, req.kind, ownerOf(req));
}

function handlersFor(
  h: FilesystemHandlers,
  req: DriverRequest,
  caps: DriverCapabilities
): FilesystemHandlers {
  if (!req.nofollow) return h;
  if (caps.nofollow !== true || !h.nofollow)
    throw fsError('ENOTSUP', 'this driver has no nofollow');
  if (req.keys) {
    if (!caps.checkedPaths || !h.keyed) throw fsError('ENOTSUP', 'this driver checks no parents');
    return h.keyed(req.keys) as FilesystemHandlers;
  }
  return h.nofollow as FilesystemHandlers;
}

function setOpened(
  h: FilesystemHandlers,
  { fh, size, mtime }: Extract<DriverRequest, { op: 'set-opened' }>,
  caps: DriverCapabilities
): Promise<void> {
  if (!caps.setattrByHandle || !h.setOpened) throw fsError('ENOTSUP');
  return h.setOpened(fh, {
    ...(size !== undefined && { size }),
    ...(mtime !== undefined && { mtime }),
  });
}

function opened(h: FilesystemHandlers, fh: number): Promise<DriverAttr> {
  if (!h.opened) throw fsError('ENOTSUP');
  return h.opened(fh);
}

async function dispatch(
  all: FilesystemHandlers,
  req: DriverRequest,
  caps: DriverCapabilities,
  alive: () => void
): Promise<unknown> {
  const h = handlersFor(all, req, caps);
  switch (req.op) {
    case 'getattr':
      return h.getattr(req.path, req.forOpen);
    case 'readdir':
      return h.readdir(req.path);
    case 'open':
      return h.open(
        req.path,
        withOwner(
          {
            write: req.write,
            create: req.create,
            truncate: req.truncate,
            exclusive: req.exclusive,
            ...(req.newEntry ? { newEntry: true as const } : {}),
            ...(req.ifMatch !== undefined ? { ifMatch: req.ifMatch } : {}),
          },
          ownerOf(req)
        )
      );
    case 'read':
      return h.read(req.fh, req.offset, req.size);
    case 'write':
      return h.write(req.fh, req.offset, req.bytes, alive);
    case 'release':
      return h.release(req.fh, alive);
    case 'opened':
      return opened(h, req.fh);
    case 'set-opened':
      return setOpened(h, req, caps);
    case 'create-checked':
      return checkedCreate(h, req, caps);
    case 'mkdir':
      return mkdir(h, req, caps.checkedMkdir === true);
    case 'rmdir':
      return h.rmdir(req.path);
    case 'unlink':
      return h.unlink(req.path);
    case 'rename':
      return h.rename(req.from, req.to, alive);
    case 'link':
      if (!h.link) throw fsError('EPERM', 'this file system has no hard links');
      if (req.expected) {
        checkLinkSource(await h.getattr(req.from), req.expected, req.from);
        return h.link(req.from, req.to, req.expected);
      }
      return h.link(req.from, req.to);
    case 'mkfifo':
      if (!h.mkfifo) throw fsError('EPERM', 'this file system has no FIFOs');
      return ownerOf(req) ? h.mkfifo(req.path, ownerOf(req)) : h.mkfifo(req.path);
    case 'symlink':
      if (!h.symlink) throw fsError('EPERM', 'this file system has no symlinks');
      return ownerOf(req)
        ? h.symlink(req.target, req.path, ownerOf(req))
        : h.symlink(req.target, req.path);
    case 'readlink':
      if (!h.readlink) throw fsError('EINVAL', `${req.path} is not a symlink`);
      return h.readlink(req.path);
    case 'setattr':
      if (req.directoryId !== undefined && !(caps.checkedChmod && h.setattr))
        throw fsError('ENOTSUP', req.path);
      return h.setattr?.(req.path, setAttrOf(req), alive);
    case 'statfs':
      return h.statfs?.() ?? null;
    default:
      throw fsError('ENOSYS', `unknown driver op ${(req as { op: string }).op}`);
  }
}

const ALIVE_MS = 1000;

export function serveFilesystem(
  port: DriverPort,
  handlers: FilesystemHandlers,
  capabilities: DriverCapabilities = {},
  options: { owned?: boolean; before?: () => Promise<void> | undefined } = {}
): ServedFilesystem {
  let open = false;
  let caps: DriverCapabilities = {};
  const running = new Set<Promise<unknown>>();
  const reply = (message: object, transfer: Transferable[] = []) =>
    port.postMessage(message, transfer);
  let said = Number.NEGATIVE_INFINITY;
  const alive = () => {
    const now = performance.now();
    if (now - said < ALIVE_MS) return;
    said = now;
    reply({ alive: true });
  };
  async function hello(message: KernelDriverHello): Promise<void> {
    const refused = driverVersionError(message.protocol);
    if (refused) {
      reply({ hello: { protocol: DRIVER_PROTOCOL, error: refused, errno: 'EPROTO' } });
      return;
    }
    try {
      const refined = await handlers.mount?.(message.mount);
      open = true;
      caps = { ...capabilities, ...refined };
      reply({
        hello: { protocol: DRIVER_PROTOCOL, capabilities: caps },
      });
    } catch (err) {
      const code = (err as { code?: unknown })?.code;
      reply({
        hello: {
          protocol: DRIVER_PROTOCOL,
          error: err instanceof Error ? err.message : String(err),
          errno: typeof code === 'string' ? code : 'EIO',
        },
      });
    }
  }
  async function started(request: DriverRequest): Promise<unknown> {
    const before = options.before?.();
    if (before !== undefined) {
      await before;
      if (!open) throw fsError('EIO');
    }
    return dispatch(handlers, request, caps, alive);
  }
  port.addEventListener('message', (event) => {
    const data = event.data as { hello?: KernelDriverHello } & DriverRequest;
    if (data.hello) {
      void hello(data.hello);
      return;
    }
    if (!open) return;
    const call = started(data);
    running.add(call);
    const over = () => running.delete(call);
    call.then(over, over);
    call.then(
      (result) => {
        if (result instanceof Uint8Array) {
          const whole = result.byteOffset === 0 && result.byteLength === result.buffer.byteLength;
          const bytes = options.owned && whole ? result : fresh(result);
          reply({ id: data.id, result: bytes }, [bytes.buffer]);
        } else reply({ id: data.id, result: result ?? null });
      },
      (err: unknown) => {
        const code = (err as { code?: unknown })?.code;
        reply({
          id: data.id,
          errno: typeof code === 'string' ? code : 'EIO',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    );
  });
  port.start?.();
  return {
    invalidate: (paths) => reply({ invalidate: paths }),
    async ended() {
      open = false;
      await Promise.allSettled(running);
    },
  };
}
