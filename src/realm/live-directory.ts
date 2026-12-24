import { type ChangeView, SHARED_TTL_MS } from '../fs/changes.ts';
import { heldDirectoryPath } from '../fs/dev-removal.ts';
import { normalizePath } from '../fs/types.ts';
import { joinName } from '../fs/walk.ts';
import { descriptorPath } from '../process/fd-path.ts';
import { wasiErrno } from '../process/wasi-errno.ts';
import { type LiveFsApi, type LiveFsNode, liveNodePath } from './live-vfs-fs.ts';
import {
  type DirectoryBasis,
  type DirectoryRoute,
  directoryBasis,
  type SyncFsBridgeStat,
  type SyncFsPosixBridge,
} from './sync-fs-wire.ts';
import { type SyncSabTransport, syncEpoch } from './sync-sab-bridge.ts';

export interface DirectoryLease {
  readonly fd: number;
  readonly pathOnly: boolean;
  current(): string;
  spelling(): string;
  stat(): SyncFsBridgeStat;
  retime(atimeMs: number | null, mtimeMs: number | null, now: boolean): void;
  name(): string;
  retain(): void;
  release(): void;
  view(node: LiveFsNode, path: string): LiveFsNode;
  removedCopy(): { lease: DirectoryLease; path: string } | undefined;
}

interface Anchor {
  route: DirectoryRoute;
  bridge: SyncFsPosixBridge;
  lease: DirectoryLease;
  nodes: Set<LiveFsNode>;
  source?: LiveFsNode;
}

const anchors = new WeakMap<LiveFsNode, Anchor>();
const active = new WeakMap<object, number>();
let outside = new WeakSet<LiveFsNode>();

export function directoryReparented(): void {
  outside = new WeakSet();
}
export function directoryRoot(node: LiveFsNode): string | undefined {
  return anchors.get(node)?.route.root;
}

function moveView(a: Anchor, path: string): void {
  const before = a.route.root;
  if (before === path) return;
  a.route.root = a.route.path = path;
  for (const n of a.nodes) {
    if (anchor(n) !== a) continue;
    n.live.stat = n.live.listed = undefined;
    const r = n.live.ranged;
    if (r?.path.startsWith(before + '/')) r.path = path + r.path.slice(before.length);
  }
}

function mounted(node: LiveFsNode): boolean {
  let at = node;
  while (at !== at.mount.root) {
    if (anchors.has(at) || at === at.parent) return false;
    at = at.parent;
  }
  return true;
}

export function namedSource(node: LiveFsNode): LiveFsNode | undefined {
  const a = anchors.get(node);
  if (!a?.source || !mounted(a.source) || liveNodePath(a.source) !== a.route.root) return undefined;
  const st = a.source.live.stat;
  return st && a.route.id === `${st.dev ?? 0}:${st.ino}` ? a.source : undefined;
}

export function directoryView(node: LiveFsNode): DirectoryAlias | undefined {
  const a = anchor(node);
  if (!a) return undefined;
  const current = a.lease.current();
  const suffix = directoryBasis(a.route, liveNodePath(node))?.suffix;
  if (suffix === undefined) return undefined;
  return { node: a.lease.view(node, current), current, spelling: current, suffix: '/' + suffix };
}

function anchor(node: LiveFsNode): Anchor | undefined {
  if (!active.has(node.mount) || outside.has(node)) return undefined;
  for (let at = node; ; at = at.parent) {
    const bound = anchors.get(at);
    if (bound) return bound;
    if (at === at.mount.root || at === at.parent || outside.has(at)) break;
  }
  outside.add(node);
  return undefined;
}

export const liveBridge = (node: LiveFsNode) => anchor(node)?.bridge ?? node.mount.opts.bridge;
export const leaseOf = (node: LiveFsNode) => anchor(node)?.lease;
export const routeOf = (node: LiveFsNode) => anchor(node)?.route;
export function scopedChild(parent: LiveFsNode, node: LiveFsNode): void {
  anchor(parent)?.nodes.add(node);
}
export function pairBridge(
  from: LiveFsNode,
  to: LiveFsNode,
  a: string,
  b: string,
  fromRoute?: DirectoryRoute,
  toRoute?: DirectoryRoute
): SyncFsPosixBridge {
  const left = fromRoute ?? routeOf(from),
    right = toRoute ?? routeOf(to);
  const base = from.mount.opts.bridge;
  if (!left && !right) return base;
  if (!base.fromDirectory)
    throw Object.assign(new Error('directory route unavailable'), { code: 'ENOTSUP' });
  return base.fromDirectory(left && { ...left, path: a }, right && { ...right, path: b });
}

export interface DirectoryAlias {
  node: LiveFsNode;
  spelling: string;
  current: string;
  suffix: string;
}

function stableRead<T>(
  changes: ChangeView | undefined,
  read: () => T,
  cacheable: (value: T) => boolean = () => true
) {
  let saved: { value: T; gen: number; moves: number; epoch: number; until: number } | undefined;
  return () => {
    if (!changes) return read();
    const gen = changes.now(),
      moves = changes.renames(),
      epoch = syncEpoch(),
      now = performance.now();
    if (
      saved &&
      saved.gen === gen &&
      saved.moves === moves &&
      saved.epoch === epoch &&
      now < saved.until
    )
      return saved.value;
    saved = undefined;
    const value = read();
    if (cacheable(value) && changes.now() === gen && changes.renames() === moves)
      saved = { value, gen, moves, epoch: syncEpoch(), until: now + SHARED_TTL_MS };
    return value;
  };
}

function directoryDescriptor(
  call: (req: Parameters<SyncSabTransport['call']>[0]) => unknown,
  slots: Int32Array | undefined,
  path: string,
  id: string,
  pathOnly: boolean,
  parent?: DirectoryBasis,
  inherited?: number
) {
  const basis = parent && { parent };
  const slot =
    inherited === undefined ? (slots?.findIndex((_, i) => Atomics.load(slots, i) === 0) ?? -1) : -1;
  const close = (fd: number) => call({ op: 'fd-close', fd, directoryLease: true });
  const state = (fd: number, full?: true) =>
    call({ op: 'fd-directory-state', fd, full, directoryLease: true });
  const route = (fd: number) => call({ op: 'fd-directory-route', fd, directoryLease: true });
  if (!slots || slot < 0) {
    const fd =
      inherited ??
      (call({
        op: 'fd-reserve',
        directoryLease: true,
        ...basis,
        meta: { dir: path, ...(pathOnly && { pathOnly: true }) },
        directoryId: id,
      }) as number);
    return {
      fd: () => fd,
      close: () => close(fd),
      state: (full?: true) => state(fd, full),
      route: () => route(fd),
    };
  }
  const ticket = call({
    op: 'fd-directory-track',
    slot,
    path,
    id,
    ...(pathOnly && { pathOnly: true }),
    ...basis,
  }) as number;
  let fd: number | undefined;
  return {
    fd: () => (fd ??= call({ op: 'fd-directory-promote', slot, ticket }) as number),
    state: (full?: true) =>
      fd === undefined ? call({ op: 'fd-directory-inspect', slot, ticket, full }) : state(fd, full),
    route() {
      if (fd !== undefined) return route(fd);
      const first = call({ op: 'fd-directory-promote-route', slot, ticket }) as {
        fd: number;
        root: string;
        id: string;
      };
      fd = first.fd;
      return first;
    },
    close() {
      if (fd !== undefined) close(fd);
      else if (Atomics.compareExchange(slots, slot, ticket, 0) === ticket)
        Atomics.notify(slots, slot);
    },
  };
}

interface Stream {
  node: object;
  sliccDirectory?: DirectoryLease;
}
export function directoryAliases(
  fs: LiveFsApi & { getStream(fd: number): Stream | null },
  transport: SyncSabTransport,
  pid: number,
  directorySlots?: SharedArrayBuffer
) {
  const slots = directorySlots && new Int32Array(directorySlots);
  const call = (req: Parameters<SyncSabTransport['call']>[0]) => {
    const r = transport.call(req, Infinity, req.op);
    if (!r.ok) throw new fs.ErrnoError(wasiErrno(r.errno));
    return r.kind === 'json' ? r.json : undefined;
  };
  const getPath = fs.getPath?.bind(fs);
  if (getPath) fs.getPath = (node) => (anchor(node) ? liveNodePath(node) : getPath(node));
  fs.sliccDirectoryHold = (path, st, bridge, from, pathOnly = true, inherited) => {
    const base = bridge.unscoped?.() ?? bridge;
    const scope = base.fromDirectory;
    if (!scope || st.ino === undefined || (inherited === undefined && !heldDirectoryPath(path)))
      return undefined;
    const id = `${st.dev ?? 0}:${st.ino}`;
    const parent = directoryBasis(from, path);
    const descriptor = directoryDescriptor(call, slots, path, id, pathOnly, parent, inherited);
    let refs = 1,
      root: LiveFsNode | undefined;
    const readStat = stableRead(
      base.changes,
      () => (descriptor.state(true) as { stat: SyncFsBridgeStat }).stat,
      (value) => value.nlink !== 0
    );
    const lease: DirectoryLease = {
      get fd() {
        return descriptor.fd();
      },
      pathOnly,
      name() {
        const state = descriptor.state() as {
          path: string;
          detached?: SyncFsBridgeStat;
        };
        return state.path + (state.detached ? ' (deleted)' : '');
      },
      stat: readStat,
      spelling: stableRead(base.changes, () => lease.current()),
      retime(atimeMs, mtimeMs, now) {
        call({ op: 'fd-utimes', fd: descriptor.fd(), atimeMs, mtimeMs, now });
      },
      current() {
        const route = descriptor.route() as {
          root: string;
          id: string;
        } | null;
        if (route?.id !== id) throw new fs.ErrnoError(wasiErrno('ENOENT'));
        if (root) moveView(anchors.get(root)!, route.root);
        return route.root;
      },
      retain() {
        refs++;
      },
      release() {
        if (--refs) return;
        try {
          descriptor.close();
        } finally {
          if (root) {
            const a = anchors.get(root)!;
            for (const n of a.nodes) if (anchor(n) === a) fs.hashRemoveNode?.(n);
            anchors.delete(root);
            const left = active.get(root.mount)! - 1;
            if (left) active.set(root.mount, left);
            else active.delete(root.mount);
          }
        }
      },
      removedCopy() {
        const state = descriptor.state(true) as {
          path: string;
          stat: SyncFsBridgeStat;
          detached?: SyncFsBridgeStat;
        };
        if (!state.detached) return undefined;
        const at = { fd: descriptor.fd(), id, root: state.path, path: state.path };
        const copy = fs.sliccDirectoryHold!(state.path, state.stat, bridge, at, true);
        return copy && { lease: copy, path: state.path };
      },
      view(source, real) {
        if (root) return root;
        const route = { fd: descriptor.fd(), id, root: real, path: real };
        const node = fs.createNode(null, source.name, source.mode, 0);
        fs.hashRemoveNode?.(node);
        node.mount = source.mount;
        node.live = { loaded: false, dirty: false, openCount: 0, len: 0 };
        node.node_ops = source.node_ops;
        node.stream_ops = source.stream_ops;
        anchors.set(node, {
          route,
          bridge: scope.call(base, route),
          lease,
          ...(inherited === undefined && { source }),
          nodes: new Set(),
        });
        active.set(node.mount, (active.get(node.mount) ?? 0) + 1);
        root = node;
        return node;
      },
    };
    return lease;
  };
  fs.sliccDirectoryAlias = (path, cwd, followBare) => {
    const alias = descriptorPath(path, cwd, pid);
    if (!alias || (!alias.tail && !followBare)) return undefined;
    const held = fs.getStream(alias.fd);
    if (!held?.sliccDirectory) return undefined;
    const real = held.sliccDirectory.spelling();
    const full = (path.startsWith('/') ? path : joinName(cwd, path)).replace(/\/{2,}/g, '/');
    const spelling = normalizePath(full.slice(0, full.length - alias.tail.length));
    return {
      node: held.sliccDirectory.view(held.node as LiveFsNode, real),
      current: real,
      spelling,
      suffix: alias.tail,
    };
  };
}
