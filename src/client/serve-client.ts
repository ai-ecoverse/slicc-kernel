import { fresh } from '../bytes.ts';
import { PORT_CAPABILITIES } from '../capabilities.ts';
import { portCdpHook } from '../cdp/port.ts';
import { devicesAsker, devicesReplyOf } from '../devices-relay.ts';
import { embedderAsker, embedderReplyOf } from '../embedder-relay.ts';
import { portFacadeHook } from '../facade/port.ts';
import { access, R_OK, X_OK } from '../fs/access.ts';
import {
  type Guard,
  inParent,
  listable,
  mkdirParents,
  readable,
  removable,
  renamable,
  searchable,
  writable,
} from '../fs/dac.ts';
import type { Folders } from '../fs/folders.ts';
import { physicalPathAsync } from '../fs/physical-path.ts';
import { fsError, type KernelFs, type NewOwner, type Owner } from '../fs/types.ts';
import { joinName, parentOf } from '../fs/walk.ts';
import type { WatchChange } from '../fs/watch.ts';
import { dialSocket, serveSocket } from '../kernel/dial.ts';
import type { TransportCall } from '../kernel/net/remote-transport.ts';
import type { RealmTransport } from '../kernel/net/transport.ts';
import { SIG, signalField } from '../kernel/signals.ts';
import { type TraceBatch, type TraceSubscription, traceLimit } from '../kernel/trace.ts';
import {
  cronPath,
  type Launcher,
  laterPath,
  shownTo,
  sudoFailure,
  type TerminalSession,
  tagList,
  withTag,
} from '../launcher.ts';
import type { HostfsOrigin } from '../mount/hostfs-records.ts';
import type { MountSpec } from '../mount/mount-fs.ts';
import { serveTransport, type TransportServer } from '../transport.ts';
import { type Account, credOf, isAccountUid } from '../users.ts';
import type { Withheld } from '../withheld.ts';
import { claimedCall, type FileViews } from './claimed-files.ts';
import {
  type ClientHello,
  type ClientRequest,
  FS_METHODS,
  type LockManagerLike,
  type MessagePortLike,
  PROTOCOL,
  type ProcessEntry,
  type TerminalAction,
  versionError,
} from './protocol.ts';
import { refusedTransport, refuseWithheld } from './refusals.ts';

export interface ClientHost {
  scope?: 'transport';
  launcher: () => Promise<Launcher>;
  transport?: () => RealmTransport;
  locks?: LockManagerLike;
  lock?: string;
  signal?: (name: string) => number;
  user?: string | number;
  tag?: string;
  session?: number;
  attachRequests?: boolean;
  attachDevices?: boolean;
  withheld?: Withheld | undefined;
}

export interface ServedClient {
  detach(kill?: boolean): void;
  readonly closed: Promise<void>;
}

interface Answer {
  result: unknown;
  signal?: string;
  transfer?: Transferable[];
}

const MAX_LINKS = 40;

function act(session: TerminalSession, req: TerminalAction, signal: (name: string) => number) {
  if (req.action === 'write') session.write(req.bytes);
  else if (req.action === 'resize') session.resize(req.cols, req.rows);
  else if (req.action === 'signal') session.signal(signal(req.signal));
  else session.close();
}

async function realpath(fs: KernelFs, path: string): Promise<string> {
  let parts = fs.resolvePath('/', path).split('/').filter(Boolean);
  let resolved = '';
  for (let hops = 0; parts.length > 0; ) {
    const [name, ...rest] = parts;
    const next = `${resolved}/${name}`;
    if (!(await fs.lstat(next)).isSymbolicLink) {
      resolved = next;
      parts = rest;
      continue;
    }
    if (++hops > MAX_LINKS) throw fsError('ELOOP', path);
    const target = await fs.readlink(next);
    const base = target.startsWith('/') ? '/' : resolved || '/';
    parts = [...fs.resolvePath(base, target).split('/').filter(Boolean), ...rest];
    resolved = '';
  }
  return resolved || '/';
}

type ClientCheck = (g: Guard, at: (i: number) => string) => Promise<unknown>;

const CLIENT_CHECKS: Readonly<Record<string, ClientCheck>> = {
  readFile: (g, at) => readable(g, 'read', at(0)),
  writeFile: (g, at) => writable(g, 'write', at(0)),
  stat: (g, at) => searchable(g, 'stat', at(0), true),
  lstat: (g, at) => searchable(g, 'lstat', at(0), false),
  readdir: (g, at) => listable(g, 'readdir', at(0)),
  rm: (g, at) => removable(g, 'rm', at(0)),
  rename: (g, at) => renamable(g, at(0), at(1)),
  realpath: (g, at) => searchable(g, 'realpath', at(0), true),
  symlink: (g, at) => inParent(g, 'symlink', at(1), 'exclusive'),
  readlink: (g, at) => searchable(g, 'readlink', at(0), false),
  exists: (g, at) => searchable(g, 'exists', at(0), true),
};

const CRON_CHANGES: Readonly<Record<string, readonly number[]>> = {
  writeFile: [0],
  rm: [0],
  rename: [0, 1],
  symlink: [1],
};

async function landing(
  l: Launcher,
  path: string,
  follow: boolean,
  folders: Folders | undefined
): Promise<string> {
  if (folders) return l.placed(folders, path, follow);
  if (follow) return physicalPathAsync(l.fs, path);
  const parent = await physicalPathAsync(l.fs, parentOf(path));
  return joinName(parent, path.slice(path.lastIndexOf('/') + 1));
}

async function refuseCron(
  l: Launcher,
  self: Account | undefined,
  { tag, withheld }: Pick<ClientHost, 'tag' | 'withheld'>,
  { method, args }: Extract<ClientRequest, { op: 'fs' }>
): Promise<void> {
  const folders = withheld?.folders;
  const fenced = folders ? laterPath : cronPath;
  for (const i of CRON_CHANGES[method] ?? []) {
    const path = l.fs.resolvePath('/', String(args[i]));
    if (!fenced(await landing(l, path, method === 'writeFile', folders))) continue;
    const tagged = tag === undefined ? {} : { tag };
    l.dac?.fence({ pid: 0, uid: self?.uid ?? 0, op: method, path, errno: 'EACCES', ...tagged });
    throw fsError('EACCES', path);
  }
}

function cronFence({ dac, cred, tag }: Guard): NonNullable<Guard['changing']> {
  return (op, path) => {
    if (!cronPath(path)) return;
    const tagged = tag === undefined ? {} : { tag };
    dac.fence({ pid: 0, uid: cred.euid, op, path, errno: 'EACCES', ...tagged });
  };
}

function refuseCronAt(
  l: Launcher,
  self: Account | undefined,
  { tag, withheld }: Pick<ClientHost, 'tag' | 'withheld'>,
  op: string,
  path: string
): void {
  if (!withheld || !(withheld.folders ? laterPath : cronPath)(path)) return;
  const tagged = tag === undefined ? {} : { tag };
  l.dac?.fence({ pid: 0, uid: self?.uid ?? 0, op, path, errno: 'EACCES', ...tagged });
}

async function claimedAnswer(
  views: FileViews,
  g: Guard,
  method: string,
  args: unknown[],
  owner: (Owner & { umask: number }) | undefined,
  limits: Parameters<typeof claimedCall>[5]
): Promise<Answer> {
  const owners = { file: created(owner, 0o666), directory: owner && made(owner) };
  const found = await claimedCall(views, g, method, args, owners, limits);
  if (method !== 'readFile') return { result: found };
  const bytes = fresh(found as Uint8Array);
  return { result: bytes, transfer: [bytes.buffer] };
}

async function clientFs(
  l: Launcher,
  { tag, withheld }: ClientHost,
  self: Account | undefined,
  req: Extract<ClientRequest, { op: 'fs' }>
): Promise<Answer> {
  const { method, args } = req;
  if (!(FS_METHODS as readonly string[]).includes(method)) {
    throw new Error(`unknown file system call ${method}`);
  }
  const folders = withheld?.folders;
  const guard = guardFor(l, self, tag, folders);
  const fenced = tag !== undefined && method in CRON_CHANGES;
  const views = guard?.dac.enforcing ? l.claimedFor(tag, folders) : undefined;
  if (guard && views && !(withheld?.writes && method === 'readFile')) {
    const refuse = (path: string) => refuseCronAt(l, self, { tag, withheld }, method, path);
    const g = {
      ...guard,
      fs: folders ? views.looks : l.fsFor(tag),
      ...(fenced && { changing: cronFence(guard) }),
    };
    return claimedAnswer(views, g, method, args, ownerFor(l, self), { folders, refuse });
  }
  const fs = l.fsFor(tag, folders);
  if (withheld) await refuseCron(l, self, { tag, withheld }, req);
  const plain = guard && fenced ? { ...guard, changing: cronFence(guard) } : guard;
  if (withheld?.writes && method === 'readFile') {
    const bytes = fresh(await l.readRegular(String(args[0]), plain, folders));
    return { result: bytes, transfer: [bytes.buffer] };
  }
  return fsCall(fs, method, args, ownerFor(l, self), plain);
}

async function fsCall(
  fs: KernelFs,
  method: string,
  args: unknown[],
  owner?: Owner & { umask: number },
  guard?: Guard
): Promise<Answer> {
  const path = (i: number) => fs.resolvePath('/', String(args[i]));
  const g = guard && { ...guard, fs };
  if (g && method === 'mkdir') {
    const own = owner && made(owner);
    await mkdirParents(g, path(0), fs, own);
    return { result: true };
  }
  if (g) {
    try {
      await (CLIENT_CHECKS[method] as ClientCheck)(g, path);
    } catch (err) {
      if (method === 'exists') return { result: false };
      if (method === 'writeFile' && (err as { code?: string }).code === 'ENOENT')
        await fs.mayChange?.(path(0), true);
      throw err;
    }
  }
  switch (method) {
    case 'readFile': {
      const bytes = fresh(await fs.readFileBuffer(path(0)));
      return { result: bytes, transfer: [bytes.buffer] };
    }
    case 'writeFile':
      await fs.writeFile(path(0), args[1] as Uint8Array | string, created(owner, 0o666));
      return { result: true };
    case 'stat':
      return { result: await fs.stat(path(0)) };
    case 'lstat':
      return { result: await fs.lstat(path(0)) };
    case 'readdir':
      return { result: await fs.readdir(path(0)) };
    case 'mkdir':
      await fs.mkdir(
        path(0),
        owner ? { recursive: true, owner: made(owner) } : { recursive: true }
      );
      return { result: true };
    case 'rm':
      await fs.rm(path(0), { recursive: true, force: args[1] === true });
      return { result: true };
    case 'rename':
      await fs.rename(path(0), path(1));
      return { result: true };
    case 'realpath':
      return { result: await realpath(fs, String(args[0])) };
    case 'symlink':
      await fs.symlink(String(args[0]), path(1), owner && { uid: owner.uid, gid: owner.gid });
      return { result: true };
    case 'readlink':
      return { result: await fs.readlink(path(0)) };
    default:
      return { result: await fs.exists(path(0)) };
  }
}

function signalOf(host: ClientHost): (name: string) => number {
  return (
    host.signal ??
    ((name) => {
      throw fsError('EINVAL', `this kernel names no signal ${name}`);
    })
  );
}

function dialFor(
  l: Launcher,
  req: Extract<ClientRequest, { op: 'dial' }>,
  open: Map<number, () => void>
): Answer {
  const socket = dialSocket(l.net, req.port, req.host);
  const { port1, port2 } = l.ports();
  open.set(
    req.id,
    serveSocket(socket, port1, () => open.delete(req.id))
  );
  return { result: port2, transfer: [port2] };
}

function created(owner: (Owner & { umask: number }) | undefined, mode: number) {
  return owner && { uid: owner.uid, gid: owner.gid, mode: mode & ~owner.umask };
}

function made(owner: Owner & { umask: number }): NewOwner {
  const mode = 0o777 & ~owner.umask;
  return { uid: owner.uid, gid: owner.gid, mode, parents: mode | 0o300 };
}

function ownerFor(l: Launcher, self: Account | undefined): (Owner & { umask: number }) | undefined {
  if (!l.owners || !self) return undefined;
  return { uid: self.uid, gid: self.gid, umask: self.umask ?? 0o022 };
}

function guardFor(
  l: Launcher,
  self: Account | undefined,
  tag?: string,
  folders?: Folders
): Guard | undefined {
  if (!l.dac || !self) return undefined;
  return {
    fs: folders ? l.fsFor(tag, folders) : l.fs,
    cred: credOf(self),
    pid: 0,
    dac: l.dac,
    tag,
  };
}

async function accountOf(l: Launcher, user: string | number): Promise<Account> {
  const found = await l.users.lookup(user);
  if (!found) throw fsError('ENOENT', `no user ${String(user)}`);
  return found;
}

async function withHome(l: Launcher, self: Account): Promise<Account> {
  if (!isAccountUid(self.uid)) return self;
  const now = await l.users.lookup(self.name).catch(() => undefined);
  return now?.uid === self.uid ? { ...self, home: now.home } : self;
}

async function runAs(l: Launcher, self: Account, requested?: string | number): Promise<Account> {
  if (requested === undefined) return withHome(l, self);
  const target = await accountOf(l, requested);
  if (self.uid !== 0 && target.uid !== self.uid) {
    throw fsError('EPERM', `${self.name} may not run as ${target.name}`);
  }
  return target;
}

function clientOrigin(host: ClientHost, self: Account): HostfsOrigin {
  const tags = host.tag === undefined ? [] : [host.tag];
  if (host.user === undefined) return { kind: 'unbound-client', tags };
  return { kind: 'client', uid: self.uid, gid: self.gid, user: self.name, tags };
}

async function clientMount(
  l: Launcher,
  host: ClientHost,
  self: Account,
  spec: MountSpec
): Promise<Answer> {
  return { result: await l.mountAs(credOf(self), spec, clientOrigin(host, self)) };
}

async function runTagged(
  l: Launcher,
  self: Account,
  options: { user?: string | number | undefined; tag?: unknown },
  { tag, session = -1, withheld }: ClientHost
): Promise<{
  user: Account;
  tag: string | undefined;
  tags: readonly string[] | undefined;
  tagBase: number;
  session: number;
  withheld: Withheld | undefined;
}> {
  let tags = withTag(undefined, tag);
  for (const added of tagList(options.tag)) tags = withTag(tags, added);
  return {
    user: await runAs(l, self, options.user),
    tag,
    tags,
    tagBase: tag === undefined ? 0 : 1,
    session,
    withheld,
  };
}

function processes(l: Launcher, self: Account, folders: Folders | undefined): ProcessEntry[] {
  const viewer = credOf(self);
  return l
    .list(viewer)
    .map((info) => shownTo(folders, info))
    .map(
      ({ tid: _, tpgid: _tpgid, cred = viewer, umask: _umask, threads: _threads, ...entry }) => ({
        ...entry,
        rss: entry.memory,
        uid: cred.euid,
        gid: cred.egid,
      })
    );
}

async function mountsFor(
  l: Launcher,
  self: Account,
  folders: Folders | undefined
): Promise<Answer> {
  return { result: await l.mountsFor(credOf(self), folders, l.mounts.listed()) };
}

function killAs(
  l: Launcher,
  host: ClientHost,
  self: Account,
  req: Extract<ClientRequest, { op: 'kill' }>
): Answer {
  if (!l.kill(req.pid, signalOf(host)(req.signal), credOf(self))) {
    throw fsError('ESRCH', `pid ${req.pid}`);
  }
  return { result: true };
}

function terminalAction(
  terminals: Map<number, TerminalSession>,
  req: Extract<ClientRequest, { op: 'terminal' }>,
  host: ClientHost
): Answer {
  const session = terminals.get(req.terminal);
  if (!session) throw new Error(`no terminal ${req.terminal}`);
  act(session, req, signalOf(host));
  return { result: true };
}

function killGroups(host: ClientHost, pgids: number[]): void {
  if (pgids.length === 0) return;
  void host.launcher().then((launcher) => {
    for (const pgid of pgids) launcher.kill(-pgid, SIG.KILL);
  });
}

function joinable(l: Launcher, pgid: number, ours: (sid: number) => boolean): void {
  const sid = l.groupSession(pgid);
  if (sid === undefined) throw fsError('ESRCH', `no process group ${pgid}`);
  if (!ours(sid)) throw fsError('EPERM', `process group ${pgid} is in another session`);
}

function cdpRegistry(
  send: (message: object, transfer: Transferable[]) => void,
  gone: Promise<void>
) {
  const registered = new Map<number, () => void>();
  const drop = (id: number) => {
    registered.get(id)?.();
    return registered.delete(id);
  };
  return {
    serve(l: Launcher, req: Extract<ClientRequest, { op: 'serve-cdp' }>): number {
      const hook = portCdpHook(
        (request, cdp) =>
          send({ cdpOpen: { ...request, registration: req.id }, port: cdp }, [
            cdp as unknown as Transferable,
          ]),
        gone,
        l.ports
      );
      registered.set(req.id, l.cdp.register(hook, req.runtime));
      return req.id;
    },
    drop,
    close: () => {
      for (const id of [...registered.keys()]) drop(id);
    },
  };
}

function facadeRegistry(
  send: (message: object, transfer: Transferable[]) => void,
  gone: Promise<void>
) {
  const registered = new Map<number, () => void>();
  const drop = (id: number) => {
    registered.get(id)?.();
    return registered.delete(id);
  };
  return {
    serve(l: Launcher, req: Extract<ClientRequest, { op: 'serve-facade' }>): number {
      const hook = portFacadeHook(
        (request, facade) =>
          send({ facadeOpen: { ...request, registration: req.id }, port: facade }, [
            facade as unknown as Transferable,
          ]),
        gone,
        l.ports
      );
      registered.set(req.id, l.facades.register(req.name, hook));
      return req.id;
    },
    drop,
    close: () => {
      for (const id of [...registered.keys()]) drop(id);
    },
  };
}

type HostOp = Extract<
  ClientRequest,
  { op: 'serve-cdp' | 'unserve-cdp' | 'serve-facade' | 'unserve-facade' }
>;

function hostRegistries(
  send: (message: object, transfer: Transferable[]) => void,
  gone: Promise<void>,
  port: MessagePortLike
) {
  const cdps = cdpRegistry(send, gone);
  const facades = facadeRegistry(send, gone);
  const requests = requestBinding(send, port);
  const devices = deviceBinding(send, port);
  return {
    requests,
    devices,
    answer(l: Launcher, req: HostOp): number | boolean {
      if (req.op === 'serve-cdp') return cdps.serve(l, req);
      if (req.op === 'unserve-cdp') return cdps.drop(req.registration);
      if (req.op === 'serve-facade') return facades.serve(l, req);
      return facades.drop(req.registration);
    },
    close(): void {
      requests.close();
      devices.close();
      cdps.close();
      facades.close();
    },
  };
}

function visibleTo(g: Guard | undefined, notify: (change: WatchChange) => void) {
  if (!g?.dac.enforcing) return notify;
  let queue = Promise.resolve();
  const seen = async (path: string) =>
    (await access(g.fs, g.cred, parentOf(path), R_OK | X_OK, { directory: true })).denied ===
    undefined;
  return (change: WatchChange) => {
    queue = queue.then(async () => {
      if (!('paths' in change)) return notify(change);
      const paths: string[] = [];
      for (const path of change.paths) if (await seen(path)) paths.push(path);
      if (paths.length > 0) notify({ paths });
    });
  };
}

async function watchOp(
  l: Launcher,
  req: Extract<ClientRequest, { op: 'watch' | 'unwatch' }>,
  watches: Map<number, () => void>,
  send: (message: object) => void,
  g?: Guard,
  folders?: Folders
): Promise<Answer> {
  if (req.op === 'unwatch') {
    watches.get(req.watch)?.();
    watches.delete(req.watch);
    return { result: true };
  }
  if (folders) for (const path of req.paths) await l.fsFor(undefined, folders).stat(path);
  if (g) for (const path of req.paths) await readable(g, 'watch', l.fs.resolvePath('/', path));
  const tell = (change: WatchChange) => {
    const shown =
      folders && 'paths' in change
        ? { paths: change.paths.filter((path) => folders.shows(path)) }
        : change;
    if (!('paths' in shown) || shown.paths.length > 0) send({ watch: req.id, change: shown });
  };
  const notify = visibleTo(g, tell);
  const unwatch = l.watchers.watch(req.paths, { recursive: req.recursive, peers: true }, notify);
  watches.set(req.id, unwatch);
  return { result: req.id };
}

function traceRegistry(send: (message: object) => void, folders: Folders | undefined) {
  const traces = new Map<number, TraceSubscription>();
  return {
    answer(
      l: Launcher,
      self: Account,
      req: Extract<ClientRequest, { op: 'trace' | 'untrace' }>
    ): Answer {
      if (req.op === 'untrace') {
        traces.get(req.trace)?.close();
        return { result: traces.delete(req.trace) };
      }
      if (typeof req.tag !== 'string' || req.tag === '') {
        throw fsError('EINVAL', 'trace: a tag is a non-empty string');
      }
      const limit = traceLimit(req.limit);
      const id = req.id;
      const deliver = ({ events, dropped }: TraceBatch) =>
        send({
          trace: id,
          events: events.map((e) => ('exe' in e ? shownTo(folders, e) : e)),
          ...(dropped > 0 ? { dropped } : {}),
        });
      traces.set(id, l.traces.subscribe(req.tag, credOf(self), deliver, limit));
      return { result: id };
    },
    ack(data: { traceAck?: unknown }): boolean {
      if (typeof data.traceAck !== 'number') return false;
      traces.get(data.traceAck)?.ack();
      return true;
    },
    close(): void {
      for (const trace of traces.values()) trace.close();
      traces.clear();
    },
  };
}

const TRAITS_WATCH = -1;

function traitsWatch(
  launcher: Launcher,
  transport: RealmTransport,
  send: (message: object) => void
): () => void {
  return launcher.onTraits(() => send({ traits: transport.traits }));
}

function requestBinding(
  send: (message: object, transfer: Transferable[]) => void,
  port: MessagePortLike
) {
  const asker = embedderAsker({ postMessage: (m, t) => send(m as object, t as Transferable[]) });
  let unbind: (() => void) | undefined;
  port.addEventListener('message', (event) => {
    const reply = embedderReplyOf(event.data);
    if (reply) asker.answer(reply);
  });
  return {
    async accept(host: ClientHost, hello: ClientHello) {
      if (!hello.requests) return undefined;
      if (!host.attachRequests || host.session === undefined)
        return 'EPERM: this port may not answer requests';
      const launcher = await host.launcher();
      unbind = launcher.embedder.register(
        host.session,
        asker.hookFor(host.session, hello.requests)
      );
      return undefined;
    },
    close: () => unbind?.(),
  };
}

async function sudoRunAs(
  l: Launcher,
  self: Account,
  host: ClientHost,
  req: Extract<ClientRequest, { op: 'sudo-run' }>,
  reply: (id: number, body: object) => void
): Promise<Answer> {
  if (self.uid !== 0) throw sudoFailure('EPERM', 'sudo: only a root client may run a sudo request');
  const { stdout, stderr, tag } = req.options;
  const running = await l.sudoRun(req.replay, {
    stdout,
    stderr,
    tag,
    base: host.tag,
    session: host.session,
    withheld: host.withheld,
  });
  reply(req.id, { started: running.pid });
  const { status, signal } = await running.ended;
  return { result: status, ...signalField(signal) };
}

function answered(
  pending: Promise<Answer>,
  req: ClientRequest,
  reply: (id: number, body: object, transfer?: Transferable[]) => void,
  detach: (kill: boolean) => void
): void {
  pending.then(
    ({ result, signal, transfer }) => {
      reply(req.id, { result, ...(signal ? { signal } : {}) }, transfer);
      if (req.op === 'detach') detach(req.kill === true);
    },
    (err: unknown) => {
      const code = (err as { code?: unknown })?.code;
      reply(req.id, {
        error: err instanceof Error ? err.message : String(err),
        ...(typeof code === 'string' ? { code } : {}),
      });
    }
  );
}

async function helloRefused(
  host: ClientHost,
  hosts: ReturnType<typeof hostRegistries>,
  message: ClientHello
): Promise<string | undefined> {
  return (
    versionError(message.protocol) ??
    (await hosts.requests.accept(host, message)) ??
    (await hosts.devices.accept(host, message))
  );
}

function deviceBinding(
  send: (message: object, transfer: Transferable[]) => void,
  port: MessagePortLike
) {
  const asker = devicesAsker({ postMessage: (m, t) => send(m as object, t as Transferable[]) });
  let unbind: (() => void) | undefined;
  port.addEventListener('message', (event) => {
    const reply = devicesReplyOf(event.data);
    if (reply) asker.answer(reply);
  });
  return {
    async accept(host: ClientHost, hello: ClientHello) {
      if (!hello.devices) return undefined;
      if (!host.attachDevices || host.session === undefined)
        return 'EPERM: this port may not answer device opens';
      const launcher = await host.launcher();
      unbind = launcher.devices.register(host.session, asker.hookFor(host.session));
      return undefined;
    },
    close: () => unbind?.(),
  };
}

function transportFor(host: ClientHost, l: Launcher): RealmTransport {
  if (host.withheld?.network) return refusedTransport();
  return host.transport?.() ?? l.transport;
}

function mayAsk(host: ClientHost, req: ClientRequest): void {
  if (host.scope === 'transport' && req.op !== 'detach') {
    throw fsError('EPERM', `${req.op}: this client may only use the network transport`);
  }
  refuseWithheld(req, host.withheld);
}

function notStarted([name = '']: readonly string[], failed: string | undefined): Error {
  return failed === 'ENOEXEC'
    ? fsError(failed, `${name}: Exec format error`)
    : fsError('ENOENT', `${name}: command not found`);
}

export function serveClient(port: MessagePortLike, host: ClientHost): ServedClient {
  let state: 'new' | 'open' | 'closed' = 'new';
  let self: Account | undefined;
  const guard = (l: Launcher) => guardFor(l, self, host.tag, host.withheld?.folders);
  const terminals = new Map<number, TerminalSession>();
  const groups = new Set<number>();
  const sessions = new Set<number>();
  const watches = new Map<number, () => void>();
  let net: TransportServer | undefined;
  const ended = Promise.withResolvers<void>();
  const send = (message: object, transfer: Transferable[] = []) => {
    if (state !== 'closed') port.postMessage(message, transfer);
  };
  const reply = (id: number, body: object, transfer?: Transferable[]) =>
    send({ id, ...body }, transfer);
  const hosts = hostRegistries(send, ended.promise, port);
  const traces = traceRegistry(send, host.withheld?.folders);

  function detach(kill = false, bye = 'the slicc-kernel detached this client'): void {
    if (state === 'closed') return;
    send({ bye });
    state = 'closed';
    net?.close();
    for (const unwatch of watches.values()) unwatch();
    watches.clear();
    traces.close();
    hosts.close();
    for (const session of terminals.values()) session.close();
    terminals.clear();
    if (kill) killGroups(host, [...groups]);
    groups.clear();
    port.close?.();
    ended.resolve();
  }

  async function hello(message: ClientHello): Promise<void> {
    const refused = await helloRefused(host, hosts, message);
    if (refused) {
      send({ hello: { protocol: PROTOCOL, error: refused } });
      detach();
      return;
    }
    const launcher = await host.launcher();
    if (host.scope !== 'transport') self = await accountOf(launcher, host.user ?? 0);
    const transport = transportFor(host, launcher);
    net = serveTransport({ postMessage: (m, t) => send(m, t) }, transport);
    state = 'open';
    if (message.lock && host.locks) void host.locks.request(message.lock, () => detach());
    send({
      hello: {
        protocol: PROTOCOL,
        traits: transport.traits,
        ...(launcher.usersMode ? { users: launcher.usersMode } : {}),
        ...(host.lock ? { lock: host.lock } : {}),
        ...(message.capabilities === true ? { capabilities: PORT_CAPABILITIES } : {}),
      },
    });
    watches.set(TRAITS_WATCH, traitsWatch(launcher, transport, send));
  }

  async function terminal(req: Extract<ClientRequest, { op: 'open-terminal' }>, l: Launcher) {
    const session = await l.openTerminal(req.argv, {
      ...req.options,
      ...(await runTagged(l, self as Account, req.options, host)),
      onData: (bytes) => reply(req.id, { fd: 1, bytes: bytes.slice() }),
    });
    if (state === 'closed') {
      session.close();
    } else {
      terminals.set(req.id, session);
      sessions.add(session.pid);
      reply(req.id, { started: session.pid });
    }
    try {
      const status = await session.exited;
      return { result: status, ...signalField(session.termsig()) };
    } finally {
      terminals.delete(req.id);
    }
  }

  async function spawn(req: Extract<ClientRequest, { op: 'spawn' }>, l: Launcher) {
    const out = (fd: 1 | 2) => (bytes: Uint8Array) => reply(req.id, { fd, bytes: bytes.slice() });
    if (req.options.pgid !== undefined) joinable(l, req.options.pgid, (sid) => sessions.has(sid));
    let leader: number | undefined;
    const result = await l.run(req.argv, {
      ...req.options,
      ...(await runTagged(l, self as Account, req.options, host)),
      collect: false,
      onStdout: out(1),
      onStderr: out(2),
      onStarted: (pid) => {
        leader = pid;
        if (state === 'closed') return;
        groups.add(req.options.pgid ?? pid);
        if (req.options.pgid === undefined) sessions.add(pid);
        reply(req.id, { started: pid });
      },
    });
    if (result.launchRefusal) throw fsError('EACCES', result.launchRefusal);
    if (leader === undefined) throw notStarted(req.argv, result.failed);
    if (!l.list().some((p) => p.pgid === leader)) groups.delete(leader);
    return { result: result.status, ...signalField(result.signal) };
  }

  async function handle(req: ClientRequest): Promise<Answer> {
    mayAsk(host, req);
    const l = await host.launcher();
    switch (req.op) {
      case 'spawn':
        return spawn(req, l);
      case 'open-terminal':
        return terminal(req, l);
      case 'terminal':
        return terminalAction(terminals, req, host);
      case 'kill':
        return killAs(l, host, self as Account, req);
      case 'ps':
        return { result: processes(l, self as Account, host.withheld?.folders) };
      case 'fs':
        return clientFs(l, host, self, req);
      case 'watch':
      case 'unwatch':
        return watchOp(l, req, watches, send, guard(l), host.withheld?.folders);
      case 'mount':
        return clientMount(l, host, self as Account, req.spec);
      case 'umount':
        return { result: await l.umountAs(credOf(self as Account), req.target).then(() => true) };
      case 'mounts':
        return mountsFor(l, self as Account, host.withheld?.folders);
      case 'dial':
        return dialFor(l, req, watches);
      case 'serve-cdp':
      case 'unserve-cdp':
      case 'serve-facade':
      case 'unserve-facade':
        return { result: hosts.answer(l, req) };
      case 'trace':
      case 'untrace':
        return traces.answer(l, self as Account, req);
      case 'sudo-run':
        return sudoRunAs(l, self as Account, host, req, reply);
      case 'detach':
        return { result: true };
      default:
        throw new Error(`unknown op ${(req as { op: string }).op}`);
    }
  }

  port.addEventListener('message', (event) => {
    const data = event.data as { hello?: ClientHello; net?: unknown; traceAck?: unknown };
    if (state === 'closed') return;
    if (data.hello) {
      if (state === 'new') {
        hello(data.hello).catch((err: unknown) => {
          send({ hello: { protocol: PROTOCOL, error: String((err as Error)?.message ?? err) } });
          detach();
        });
      }
      return;
    }
    if (state !== 'open') return;
    if (data.net !== undefined) {
      net?.answer(data as TransportCall);
      return;
    }
    if (traces.ack(data)) return;
    const req = data as ClientRequest;
    answered(handle(req), req, reply, detach);
  });
  port.addEventListener('close', () => detach());
  port.start?.();
  return { detach, closed: ended.promise };
}
