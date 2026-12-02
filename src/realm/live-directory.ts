import { heldDirectoryPath } from '../fs/dev-removal.ts';
import { normalizePath } from '../fs/types.ts';
import { joinName } from '../fs/walk.ts';
import { descriptorPath } from '../process/fd-path.ts';
import { wasiErrno } from '../process/wasi-errno.ts';
import type { LiveFsApi, LiveFsNode } from './live-vfs-fs.ts';
import { type DirectoryRoute, directoryBasis, type SyncFsPosixBridge } from './sync-fs-wire.ts';
import type { SyncSabTransport } from './sync-sab-bridge.ts';

export interface DirectoryLease {
  current(): string;
  retain(): void;
  release(): void;
  view(node: LiveFsNode, path: string): LiveFsNode;
}

interface Anchor {
  route: DirectoryRoute;
  bridge: SyncFsPosixBridge;
  lease: DirectoryLease;
  nodes: Set<LiveFsNode>;
}

const anchors = new WeakMap<LiveFsNode, Anchor>();
const active = new WeakMap<object, number>();
export const directoryRoot = (node: LiveFsNode) => anchors.get(node)?.route.root;

function anchor(node: LiveFsNode): Anchor | undefined {
  if (!active.has(node.mount)) return undefined;
  for (let at = node; ; at = at.parent) {
    const bound = anchors.get(at);
    if (bound || at === at.mount.root || at === at.parent) return bound;
  }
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

interface Stream {
  node: object;
  sliccDirectory?: DirectoryLease;
}
export function directoryAliases(
  fs: LiveFsApi & { getStream(fd: number): Stream | null },
  transport: SyncSabTransport,
  pid: number
) {
  const call = (req: Parameters<SyncSabTransport['call']>[0]) => {
    const r = transport.call(req, Infinity, req.op);
    if (!r.ok) throw new fs.ErrnoError(wasiErrno(r.errno));
    return r.kind === 'json' ? r.json : undefined;
  };
  fs.sliccDirectoryHold = (path, st, bridge, from) => {
    const base = bridge.unscoped?.() ?? bridge;
    const scope = base.fromDirectory;
    if (!scope || st.ino === undefined || !heldDirectoryPath(path)) return undefined;
    const id = `${st.dev ?? 0}:${st.ino}`;
    const parent = directoryBasis(from, path);
    const fd = call({
      op: 'fd-reserve',
      directoryLease: true,
      ...(parent && { parent }),
      meta: { dir: path, pathOnly: true },
      directoryId: id,
    }) as number;
    let refs = 1,
      root: LiveFsNode | undefined;
    const lease: DirectoryLease = {
      current() {
        const route = call({ op: 'fd-directory-route', fd, directoryLease: true }) as {
          root: string;
          id: string;
        } | null;
        if (route?.id !== id) throw new fs.ErrnoError(wasiErrno('ENOENT'));
        return route.root;
      },
      retain() {
        refs++;
      },
      release() {
        if (--refs) return;
        try {
          call({ op: 'fd-close', fd, directoryLease: true });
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
      view(source, real) {
        if (root) return root;
        const route = { fd, id, root: real, path: real };
        const node = fs.createNode(null, source.name, source.mode, 0);
        fs.hashRemoveNode?.(node);
        node.mount = source.mount;
        node.parent = source === source.mount.root ? node : source.parent;
        node.live = { loaded: false, dirty: false, openCount: 0, len: 0 };
        node.node_ops = source.node_ops;
        node.stream_ops = source.stream_ops;
        anchors.set(node, { route, bridge: scope.call(base, route), lease, nodes: new Set() });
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
    const real = held.sliccDirectory.current();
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
