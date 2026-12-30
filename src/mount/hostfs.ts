import { type MakePortPair, messageChannel } from '../ports.ts';
import { type WakingLimit, WakingLimits } from '../waking-limit.ts';
import { type FilesystemHandlers, fsError, type OpenFlags, serveFilesystem } from './driver.ts';
import type { HostfsOrigin } from './hostfs-records.ts';
import { type MediumHandlers, mediumSlot } from './medium.ts';
import type { MountSpec, OpenedDriver } from './mount-fs.ts';
import type {
  DriverAttr,
  DriverCapabilities,
  DriverEntry,
  DriverOwner,
  DriverStatfs,
  PathKeys,
} from './protocol.ts';

export interface HostfsPortGrant {
  port: MessagePort;
  token?: string;
  capabilities?: DriverCapabilities;
}

export interface HostfsRefusal {
  refused: true;
}

export interface HostfsGrantOptions {
  readonly: boolean;
  origin?: HostfsOrigin;
  reconnect?: true;
}

export type HostfsGrantHook = (
  source: string,
  options: HostfsGrantOptions
) => Promise<HostfsPortGrant | HostfsRefusal | undefined>;

export class HostfsRefused extends Error {
  readonly code = 'EACCES';

  constructor(source: string) {
    super(`EACCES: the page refused the host folder ${source}`);
  }
}

export interface HostfsEvent {
  paths?: string[];
  all?: boolean;
  ping?: number;
}

export interface HostfsTransport {
  readonly capabilities: DriverCapabilities;
  readonly token: string;
  readonly maxIo: number;
  readonly gone?: boolean;
  retire?(why: string): void;
  cleanup?(op: string, body: Record<string, unknown>): Promise<unknown>;
  call<T>(op: string, body?: Record<string, unknown>, handle?: boolean): Promise<T>;
  read(fh: number, offset: number, size: number, ifMatch?: string): Promise<Uint8Array>;
  write(fh: number, offset: number, bytes: Uint8Array): Promise<void>;
  watch(
    signal: AbortSignal,
    onEvent: (event: HostfsEvent) => void,
    onOpen?: () => void
  ): Promise<void>;
}

export type HostfsConnect = (
  source: string,
  options: { readonly: boolean }
) => Promise<HostfsTransport>;

export const HOSTFS_IO = 16 * 1024 * 1024;

const codeOf = (err: unknown) => (err as { code?: unknown } | null)?.code;

export const unreachable = (err: unknown) => codeOf(err) === 'ENOTCONN';

const WALKS: ReadonlySet<string> = new Set(
  'open setattr list stat readlink unlink mkdir rmdir symlink rename'.split(' ')
);

const bases = new WeakMap<HostfsTransport, HostfsTransport>();
const views = new WeakMap<HostfsTransport, HostfsTransport>();
const baseOf = (client: HostfsTransport) => bases.get(client) ?? client;

function straightOf(client: HostfsTransport): HostfsTransport {
  const known = views.get(client);
  if (known) return known;
  const asked = (op: string) => (WALKS.has(op) ? { nofollow: true } : {});
  const { cleanup } = client;
  const view: HostfsTransport = {
    get capabilities() {
      return client.capabilities;
    },
    get token() {
      return client.token;
    },
    get maxIo() {
      return client.maxIo;
    },
    get gone() {
      return client.gone;
    },
    ...(cleanup && {
      cleanup: (op, body) => cleanup.call(client, op, { ...body, ...asked(op) }),
    }),
    call: (op, body, handle) => client.call(op, { ...body, ...asked(op) }, handle),
    read: (fh, offset, size, ifMatch) => client.read(fh, offset, size, ifMatch),
    write: (fh, offset, bytes) => client.write(fh, offset, bytes),
    watch: client.watch.bind(client),
  };
  bases.set(view, client);
  views.set(client, view);
  return view;
}

function keyedOf(client: HostfsTransport, keys: PathKeys): HostfsTransport {
  const { parent, fromParent, toParent, directory } = keys;
  const keysOf = (op: string, body: Record<string, unknown> = {}) => {
    if (!WALKS.has(op) || body.path === '') return op === 'list' && directory ? { directory } : {};
    if (op === 'rename') return { fromParent, toParent };
    if (op === 'list') return { ...(directory && { directory }) };
    return { ...(parent && { parent }) };
  };
  const straight = straightOf(client);
  const view = Object.create(straight) as HostfsTransport;
  view.call = (op, body, handle) => straight.call(op, { ...keysOf(op, body), ...body }, handle);
  bases.set(view, baseOf(client));
  return view;
}

function rel(path: string): string {
  return path.replace(/^\/+/, '');
}

interface Remote {
  client: HostfsTransport;
  token: string;
  fh: number;
  etag: string | undefined;
  attr: DriverAttr | undefined;
  restore: Restore | undefined;
}

type Restore = {
  path: string;
  mode: number;
  client: HostfsTransport;
  straight: boolean;
  ino?: number;
  lent?: number;
};

type Opened = { fh: number; attr?: DriverAttr; created?: boolean };

const MODE_BITS = 0o7777;
const S_ISGID = 0o2000;
const BITS_A_WRITE_KEEPS = 0o1777;
const FIXED_MODES = new Set<unknown>(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']);
const REFUSED_WRITE = new Set<unknown>(['EACCES', 'EPERM']);
const OPEN_ROUNDS = 3;
const LEND_ROUNDS = 3;

type Asked = { mode?: number };

const askedMode = (owner: DriverOwner | undefined): Asked =>
  owner?.mode === undefined ? {} : { mode: owner.mode & MODE_BITS };

const wasThere = ({ created, attr }: Opened): boolean =>
  created === false || (attr !== undefined && (attr.kind !== 'file' || attr.size !== 0));

async function giveMode(
  client: HostfsTransport,
  path: string,
  { attr }: Pick<Opened, 'attr'>,
  { mode }: Asked
): Promise<void> {
  if (mode === undefined || (attr?.mode !== undefined && (attr.mode & MODE_BITS) === mode)) return;
  await client.call('setattr', { path: rel(path), mode }).catch((err: unknown) => {
    if (!FIXED_MODES.has(codeOf(err))) throw err;
  });
}

const lentMode = ({ mode = 0 }: DriverAttr) => mode & BITS_A_WRITE_KEEPS;

async function putBack(client: HostfsTransport, { path, mode, ino, lent }: Restore) {
  try {
    if (lent !== undefined) {
      const now = await client.call<DriverAttr>('stat', { path });
      if (now.ino !== ino || lentMode(now) !== lent) return;
    }
    await client.call('setattr', { path, mode });
  } catch (err) {
    if (!client.gone || !client.cleanup) throw err;
    void client.cleanup('setattr', { path, mode }).catch(() => {});
  }
}

const holds = (at: string, path: string) => path === at || path.startsWith(`${at}/`);

class Lending {
  private readonly restores = new Map<string, Restore>();
  private readonly turns = new Map<Promise<unknown>, string[]>();

  private inTurn<T>(paths: string[], work: () => Promise<T>): Promise<T> {
    const meets = (other: string) => paths.some((own) => holds(own, other) || holds(other, own));
    const before = [...this.turns].filter(([, others]) => others.some(meets));
    const turn = Promise.allSettled(before.map(([earlier]) => earlier)).then(work);
    this.turns.set(turn, paths);
    const done = () => this.turns.delete(turn);
    turn.then(done, done);
    return turn;
  }

  async write<T extends { attr?: DriverAttr }>(
    client: HostfsTransport,
    path: string,
    write: () => Promise<T>
  ): Promise<{ done: T; restore: Restore | undefined }> {
    try {
      return { done: await write(), restore: undefined };
    } catch (err) {
      if (!REFUSED_WRITE.has(codeOf(err))) throw err;
      return this.inTurn([path], () => this.lend(client, path, write));
    }
  }

  private async lend<T extends { attr?: DriverAttr }>(
    client: HostfsTransport,
    path: string,
    write: () => Promise<T>
  ) {
    for (let round = 1; ; round++) {
      let refusal: unknown;
      const attempt = () =>
        write().catch((err: unknown) => {
          if (REFUSED_WRITE.has(codeOf(err))) refusal = err;
          throw err;
        });
      try {
        return await this.lendOnce(client, path, attempt);
      } catch (err) {
        if (err !== refusal || round >= LEND_ROUNDS) throw err;
      }
    }
  }

  private async lendOnce<T extends { attr?: DriverAttr }>(
    client: HostfsTransport,
    path: string,
    write: () => Promise<T>
  ) {
    if (this.restores.get(path)?.client === baseOf(client))
      try {
        return { done: await write(), restore: undefined };
      } catch (err) {
        if (!REFUSED_WRITE.has(codeOf(err))) throw err;
      }
    const { mode = 0, ino } = await client.call<DriverAttr>('stat', { path });
    if (mode & 0o200) return { done: await write(), restore: undefined };
    const base = baseOf(client);
    const restore: Restore = { path, mode, client: base, straight: base !== client, ino };
    this.restores.set(path, restore);
    try {
      await client.call('setattr', { path, mode: mode | 0o200 });
      const done = await write();
      if (done.attr?.mode !== undefined) restore.lent = lentMode(done.attr);
      return { done, restore };
    } catch (err) {
      await putBack(client, restore).catch(() => {});
      this.restores.delete(path);
      throw err;
    }
  }

  settle(client: HostfsTransport, restore: Restore): Promise<void> {
    const { path } = restore;
    return this.inTurn([path], async () => {
      if (this.restores.get(restore.path) !== restore) return undefined;
      if (restore.path !== path) return () => this.settle(client, restore);
      const base = baseOf(client);
      const by = restore.straight ? straightOf(base) : base;
      await putBack(by, restore).finally(() => this.restores.delete(path));
      return undefined;
    }).then((again) => again?.());
  }

  rename(from: string, to: string, move: () => Promise<unknown>): Promise<void> {
    return this.inTurn([from, to], async () => {
      await move();
      const all = [...this.restores];
      for (const [path] of all)
        if (holds(from, path) || holds(to, path)) this.restores.delete(path);
      for (const [path, restore] of all) {
        if (!holds(from, path)) continue;
        restore.path = to + path.slice(from.length);
        this.restores.set(restore.path, restore);
      }
    });
  }

  chmod(path: string, change: () => Promise<unknown>): Promise<void> {
    return this.inTurn([path], async () => {
      await change();
      this.restores.delete(path);
    });
  }

  shown(client: HostfsTransport, path: string, attr: DriverAttr): DriverAttr {
    const restore = [...this.restores.values()].find(
      ({ ino, ...lent }) =>
        lent.client === baseOf(client) && ino === attr.ino && (ino || lent.path === path)
    );
    if (!restore) return attr;
    if (restore.lent !== undefined && restore.lent !== lentMode(attr)) return attr;
    return { ...attr, mode: restore.mode };
  }
}

async function openAs(lending: Lending, client: HostfsTransport, path: string, flags: OpenFlags) {
  const { ifMatch, ...asked } = flags;
  const mode = flags.create ? askedMode(flags.owner) : {};
  const opening = () => client.call<Opened>('open', { path: rel(path), ...asked, ...mode });
  const { done: opened, restore } =
    flags.write && !flags.exclusive
      ? await lending.write(client, rel(path), opening)
      : { done: await opening(), restore: undefined };
  try {
    if (flags.exclusive && wasThere(opened)) throw fsError('EEXIST', path);
    if (ifMatch !== undefined && opened.attr?.etag !== ifMatch)
      throw fsError('ESTALE', `${path} changed on the host while it was being read`);
    if (flags.exclusive) await giveMode(client, path, opened, mode);
  } catch (err) {
    await client.call('release', { fh: opened.fh }, true);
    if (restore) await lending.settle(client, restore);
    throw err;
  }
  return { opened, restore };
}

async function openOrCreate(
  lending: Lending,
  client: HostfsTransport,
  path: string,
  flags: OpenFlags
) {
  for (let round = 1; ; round++) {
    try {
      return await openAs(lending, client, path, { ...flags, create: false });
    } catch (err) {
      if (codeOf(err) !== 'ENOENT') throw err;
    }
    try {
      return await openAs(lending, client, path, { ...flags, exclusive: true });
    } catch (err) {
      if (codeOf(err) !== 'EEXIST' || round >= OPEN_ROUNDS) throw err;
    }
  }
}

function modeRefusals() {
  const refusing = new WeakSet<HostfsTransport>();
  return async <T>(
    client: HostfsTransport,
    mode: Asked,
    create: (how: Asked) => Promise<T>
  ): Promise<T> => {
    const sent = refusing.has(baseOf(client)) ? {} : mode;
    return create(sent).catch(async (err: unknown) => {
      if (codeOf(err) !== 'ENOTSUP' || sent.mode === undefined) throw err;
      const made = await create({});
      refusing.add(baseOf(client));
      return made;
    });
  };
}

const createWithMode = modeRefusals();
const mkdirWithMode = modeRefusals();

async function makeDirectory(
  client: HostfsTransport,
  path: string,
  owner: DriverOwner | undefined,
  parent: { parent?: string }
): Promise<void> {
  const asked = askedMode(owner);
  const made = await mkdirWithMode(client, asked, (how) =>
    client.call<{ attr?: DriverAttr } | null>('mkdir', { path: rel(path), ...how, ...parent })
  );
  if (asked.mode === undefined || client.capabilities.chmod === false) return;
  const attr = made?.attr ?? (await client.call<DriverAttr>('stat', { path: rel(path) }));
  if (attr.kind !== 'directory') throw fsError('ESTALE', `${path} was replaced on the host`);
  const mode = asked.mode | ((attr.mode ?? 0) & S_ISGID);
  await giveMode(client, path, { attr }, { mode });
}

async function createIn(
  client: HostfsTransport,
  path: string,
  parent: string,
  owner: DriverOwner | undefined
): Promise<DriverAttr | undefined> {
  const mode = askedMode(owner);
  const opened = await createWithMode(client, mode, (how) =>
    client.call<Opened>('open', {
      path: rel(path),
      write: true,
      create: true,
      exclusive: true,
      truncate: false,
      ...(owner ? { owner } : {}),
      ...how,
      parent,
    })
  );
  try {
    if (wasThere(opened)) throw fsError('EEXIST', path);
    await giveMode(client, path, opened, mode);
    return opened.attr;
  } finally {
    await client.call('release', { fh: opened.fh }, true);
  }
}

export function hostfsHandlers(current: () => HostfsTransport): MediumHandlers {
  const handles = new Map<number, Remote>();
  const lending = new Lending();
  const scopes = new WeakMap<HostfsTransport, string>();
  let nextFh = 0;
  let nextScope = 0;
  const scope = (granted: HostfsTransport): string => {
    const client = baseOf(granted);
    const known = scopes.get(client);
    if (known) return known;
    const made = `${++nextScope}:`;
    scopes.set(client, made);
    return made;
  };
  const identified = (client: HostfsTransport, { directoryKey, ...attr }: DriverAttr) =>
    attr.kind === 'directory' && typeof directoryKey === 'string'
      ? {
          ...attr,
          directoryKey: scope(client) + directoryKey,
          directoryScope: scope(client).slice(0, -1),
        }
      : attr;
  const fresh = (remote: Remote): Remote => {
    if (remote.client.token === remote.token && !remote.client.gone) return remote;
    throw fsError('ESTALE', 'the folder was granted again, so this open file is gone');
  };
  const live = (fh: number): Remote => {
    const remote = handles.get(fh);
    if (!remote) throw fsError('EBADF', `handle ${fh}`);
    return fresh(remote);
  };
  const serving = (current: () => HostfsTransport, keyed = false): MediumHandlers => {
    const call = <T>(op: string, body: Record<string, unknown> = {}) => current().call<T>(op, body);
    const handlers: MediumHandlers = {
      async getattr(path) {
        const client = current();
        const attr = await client.call<DriverAttr>('stat', { path: rel(path) });
        return identified(client, lending.shown(client, rel(path), attr));
      },
      async readdir(path) {
        const client = current();
        const { entries } = await client.call<{
          entries: Array<{ name: string; attr: DriverAttr }>;
        }>('list', { path: rel(path) });
        return entries.map(
          ({ name, attr }): DriverEntry => ({
            name,
            kind: attr.kind,
            attr: identified(client, lending.shown(client, rel(`${path}/${name}`), attr)),
          })
        );
      },
      async open(path: string, flags: OpenFlags) {
        const client = current();
        const token = client.token;
        const asked = flags.owner?.mode !== undefined || keyed;
        const mayCreate = flags.create && !flags.exclusive && asked;
        const { opened, restore } = await (mayCreate ? openOrCreate : openAs)(
          lending,
          client,
          path,
          flags
        );
        handles.set(++nextFh, {
          client,
          token,
          fh: opened.fh,
          etag: flags.write ? undefined : opened.attr?.etag,
          attr: opened.attr && { ...opened.attr, ...(restore && { mode: restore.mode }) },
          restore,
        });
        return nextFh;
      },
      async read(fh, offset, size) {
        const remote = live(fh);
        return remote.client.read(
          remote.fh,
          offset,
          Math.min(size, remote.client.maxIo),
          remote.etag
        );
      },
      async write(fh, offset, bytes) {
        const remote = live(fh);
        const most = remote.client.maxIo;
        for (let at = 0; at < bytes.length; at += most) {
          await remote.client.write(remote.fh, offset + at, bytes.subarray(at, at + most));
        }
      },
      async opened(fh) {
        const { attr } = live(fh);
        if (!attr) throw fsError('ENOTSUP', 'the host said nothing about the file it opened');
        return attr;
      },
      async setOpened(fh, attr) {
        const { client, fh: open } = live(fh);
        await baseOf(client).call('setattr', { fh: open, ...attr }, true);
      },
      async release(fh) {
        const remote = handles.get(fh);
        if (!remote) throw fsError('EBADF', `handle ${fh}`);
        handles.delete(fh);
        try {
          await fresh(remote).client.call('release', { fh: remote.fh }, true);
        } finally {
          if (remote.restore) await lending.settle(current(), remote.restore);
        }
      },
      async mkdir(path, owner, parentId) {
        const client = current();
        const parent =
          parentId === undefined
            ? {}
            : { parent: hostDirectory(client, scope(client), path, parentId, 'checkedMkdir') };
        await makeDirectory(client, path, owner, parent);
      },
      createChecked: async (path, parentId, kind, owner) => {
        if (kind !== 'file') throw fsError('EPERM', `${path}: this folder has no FIFOs`);
        const client = current();
        const parent = hostDirectory(client, scope(client), path, parentId, 'checkedCreate');
        return createIn(client, path, parent, owner);
      },
      rmdir: async (path) => void (await call('rmdir', { path: rel(path) })),
      unlink: async (path) => void (await call('unlink', { path: rel(path) })),
      rename: (from, to) =>
        lending.rename(rel(from).replace(/\/+$/, ''), rel(to), () =>
          call('rename', { from: rel(from), to: rel(to) })
        ),
      symlink: async (target, path) => void (await call('symlink', { target, path: rel(path) })),
      readlink: async (path) =>
        (await call<{ target: string }>('readlink', { path: rel(path) })).target,
      async setattr(path, { size, directoryId, ...change }) {
        const client = current();
        const directory =
          directoryId === undefined
            ? {}
            : {
                directory: hostDirectory(client, scope(client), path, directoryId, 'checkedChmod'),
              };
        if (size !== undefined && client.capabilities.ranges) {
          const cut = async () => {
            await client.call('setattr', { path: rel(path), size });
            return {};
          };
          const { restore } = await lending.write(client, rel(path), cut);
          if (restore) await lending.settle(client, restore);
        } else if (size !== undefined) await resize(handlers, path, size);
        if (Object.keys(change).length === 0) return;
        const set = () => client.call('setattr', { path: rel(path), ...change, ...directory });
        await (change.mode === undefined ? set() : lending.chmod(rel(path), set));
      },
      statfs: () => call<DriverStatfs>('statfs'),
    };
    return handlers;
  };
  const keysFor = (keys: PathKeys): PathKeys => {
    const client = current();
    const own = ([name, key]: [string, unknown]) => [
      name,
      hostDirectory(client, scope(client), '/', key as string, 'checkedPaths'),
    ];
    return Object.fromEntries(Object.entries(keys).map(own));
  };
  return {
    ...serving(current),
    nofollow: serving(() => straightOf(current())),
    keyed: (keys) => serving(() => keyedOf(current(), keysFor(keys)), true),
  };
}

function hostDirectory(
  client: HostfsTransport,
  prefix: string,
  path: string,
  id: number | string,
  capability: 'checkedMkdir' | 'checkedCreate' | 'checkedChmod' | 'checkedPaths'
): string {
  if (client.capabilities[capability] !== true || typeof id !== 'string')
    throw fsError('ENOTSUP', `${path}: this folder has no ${capability}`);
  if (!id.startsWith(prefix))
    throw fsError('ESTALE', `${path}: the folder was granted again since it was looked up`);
  return id.slice(prefix.length);
}

const KEEP: OpenFlags = { write: false, create: false, truncate: false, exclusive: false };

async function resize(h: FilesystemHandlers, path: string, size: number): Promise<void> {
  const was = (await h.getattr(path)).size;
  if (size === was) return;
  const kept: Uint8Array[] = [];
  if (size < was && size > 0) {
    const fh = await h.open(path, KEEP);
    try {
      for (let at = 0; at < size; ) {
        const bytes = await h.read(fh, at, size - at);
        if (bytes.length === 0) break;
        kept.push(bytes);
        at += bytes.length;
      }
    } finally {
      await h.release(fh);
    }
  }
  const fh = await h.open(path, { ...KEEP, write: true, truncate: size < was });
  try {
    if (size > was) await h.write(fh, size - 1, new Uint8Array(1));
    let at = 0;
    for (const bytes of kept) {
      await h.write(fh, at, bytes);
      at += bytes.length;
    }
  } finally {
    await h.release(fh);
  }
}

export interface WatchLoop {
  connect(): Promise<HostfsTransport>;
  up(client: HostfsTransport): void;
  event(event: HostfsEvent): void;
  down(): void;
  silenceMs?: number;
  backoffMs?: [number, number];
  connectMs?: number;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done);
  });
}

export interface Watching {
  ready: Promise<void>;
  lost(client: HostfsTransport): void;
}

export function keepWatching(loop: WatchLoop, signal: AbortSignal): Watching {
  const silenceMs = loop.silenceMs ?? 45_000;
  const [first, most] = loop.backoffMs ?? [1000, 30_000];
  const ready = Promise.withResolvers<void>();
  const capped = setTimeout(ready.resolve, loop.connectMs ?? 15_000);
  const uncap = () => clearTimeout(capped);
  void ready.promise.then(uncap);
  signal.addEventListener('abort', uncap, { once: true });
  let wait = first;
  let up = false;
  let current: { client: HostfsTransport; stop: () => void } | undefined;
  async function session(): Promise<boolean> {
    const session = new AbortController();
    const stop = () => session.abort();
    signal.addEventListener('abort', stop);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const quiet = () => {
      clearTimeout(timer);
      timer = setTimeout(stop, silenceMs);
    };
    let opened = false;
    try {
      const client = await loop.connect();
      current = { client, stop };
      quiet();
      await client.watch(
        session.signal,
        (event) => {
          quiet();
          if (!event.ping) loop.event(event);
        },
        () => {
          quiet();
          opened = true;
          up = true;
          loop.up(client);
          ready.resolve();
        }
      );
      return opened;
    } catch {
      return opened;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
    }
  }
  void (async () => {
    while (!signal.aborted) {
      const began = Date.now();
      const opened = await session();
      if (signal.aborted) return;
      if (opened && Date.now() - began >= first) {
        wait = first;
        continue;
      }
      if (!opened && up) {
        up = false;
        loop.down();
      }
      ready.resolve();
      await sleep(wait, signal);
      wait = Math.min(wait * 2, most);
    }
  })();
  return {
    ready: ready.promise,
    lost(client) {
      if (current?.client === client) current.stop();
    },
  };
}

export function invalidation(event: HostfsEvent): string[] | true {
  return event.paths ?? true;
}

export interface HostfsTiming {
  silenceMs?: number;
  backoffMs?: [number, number];
  connectMs?: number;
  requestMs?: number;
  callMs?: number;
  beatMs?: number;
  deadMs?: number;
}

export const PORT_REQUEST_MS = 60_000;
export const HOSTFS_CALL_MS = 20_000;
export const PORT_BEAT_MS = 1000;
export const PORT_DEAD_MS = 10_000;
export const PORT_LINGER_MS = 1000;

export interface PortLiveness {
  requestMs?: number;
  beatMs?: number;
  deadMs?: number;
  lingerMs?: number;
}

export function timed(transport: HostfsTransport, ms: number): HostfsTransport {
  const inflight = new Set<Promise<unknown>>();
  const limits = new WakingLimits({ tidy: true });
  const guard = <T>(
    name: string,
    run: () => Promise<T>,
    late?: (value: T) => void,
    expire?: (running: Promise<T>) => void
  ) =>
    new Promise<T>((resolve, reject) => {
      let expired = false;
      const running = run();
      inflight.add(running);
      const done = () => inflight.delete(running);
      running.then(done, done);
      const silent = () => {
        expired = true;
        const why = `the host folder did not answer ${name} within ${ms} ms`;
        transport.retire?.(why);
        expire?.(running);
        reject(fsError('ENOTCONN', why));
      };
      const limit = limits.limited(ms, silent);
      running.then(
        (value) => {
          limit.stop();
          if (expired) late?.(value);
          resolve(value);
        },
        (err) => {
          limit.stop();
          reject(err);
        }
      );
    });
  const cleanup = async (op: string, body: Record<string, unknown>, skip?: Promise<unknown>) => {
    await Promise.allSettled([...inflight].filter((work) => work !== skip));
    return await transport.cleanup?.(op, body);
  };
  const release = (opened: unknown) => {
    const fh = (opened as { fh?: unknown } | null)?.fh;
    if (typeof fh === 'number') void cleanup('release', { fh }).catch(() => {});
  };
  return {
    get capabilities() {
      return transport.capabilities;
    },
    get token() {
      return transport.token;
    },
    get maxIo() {
      return transport.maxIo;
    },
    get gone() {
      return transport.gone;
    },
    retire: (why) => transport.retire?.(why),
    ...(transport.cleanup ? { cleanup } : {}),
    call: (op, body, handle) =>
      guard(
        op,
        () => transport.call(op, body, handle),
        op === 'open' ? release : undefined,
        op === 'release'
          ? (running) => void cleanup('release', body ?? {}, running).catch(() => {})
          : undefined
      ),
    read: (fh, offset, size, ifMatch) =>
      guard('read', () => transport.read(fh, offset, size, ifMatch)),
    write: (fh, offset, bytes) => guard('write', () => transport.write(fh, offset, bytes)),
    watch: (signal, onEvent, onOpen) => transport.watch(signal, onEvent, onOpen),
  };
}
const PORT_MS_PER_MIB = 1000;

let nextPortToken = 0;

type PortReply = {
  id: number;
  pong?: boolean;
  result?: unknown;
  bytes?: Uint8Array;
  event?: HostfsEvent;
  open?: boolean;
  end?: boolean;
  error?: { code?: string; message?: string };
};

export class PortTransport implements HostfsTransport {
  readonly capabilities: DriverCapabilities;
  readonly token: string;
  private readonly port: MessagePort;
  private readonly requestMs: number;
  private readonly waiting = new Map<number, (reply: PortReply) => void>();
  private next = 0;
  private dead: string | undefined;
  private readonly beatMs: number;
  private readonly deadMs: number;
  private readonly lingerMs: number;
  private beat: ReturnType<typeof setInterval> | undefined;
  private answers = false;
  private readonly limits = new WakingLimits({ tidy: true });
  private pinged: WakingLimit | undefined;

  constructor(grant: HostfsPortGrant, liveness: PortLiveness = {}) {
    this.port = grant.port;
    this.requestMs = liveness.requestMs ?? PORT_REQUEST_MS;
    this.beatMs = liveness.beatMs ?? PORT_BEAT_MS;
    this.deadMs = liveness.deadMs ?? PORT_DEAD_MS;
    this.lingerMs = liveness.lingerMs ?? PORT_LINGER_MS;
    this.capabilities = grant.capabilities ?? {};
    this.token = grant.token ?? `port-${++nextPortToken}`;
    this.port.addEventListener('message', (event: MessageEvent<PortReply>) => {
      if (event.data?.pong) {
        this.answers = true;
        this.unping();
      } else this.waiting.get(event.data?.id)?.(event.data);
    });
    this.port.addEventListener('close', () => this.fail("the folder's port closed"));
    this.port.start();
  }

  get maxIo(): number {
    return this.capabilities.maxIo ?? HOSTFS_IO;
  }

  get gone(): boolean {
    return this.dead !== undefined;
  }

  retire(why: string): void {
    this.fail(why);
  }

  private unping(): void {
    this.pinged?.stop();
    this.pinged = undefined;
  }

  private ping(): void {
    if (this.pinged !== undefined) return;
    const silent = () => {
      if (this.answers) this.fail("the folder's port stopped answering");
    };
    this.pinged = this.limits.limited(this.deadMs, silent);
    try {
      this.port.postMessage({ id: 0, op: 'ping' });
    } catch {}
  }

  private watchBeat(): void {
    if (this.beat || this.dead) return;
    this.ping();
    this.beat = setInterval(() => {
      if (this.waiting.size === 0) {
        clearInterval(this.beat);
        this.beat = undefined;
        this.unping();
        return;
      }
      this.ping();
    }, this.beatMs);
  }

  async cleanup(op: string, body: Record<string, unknown>): Promise<void> {
    if (this.closed) throw fsError('ENOTCONN', "the folder's port is closed");
    this.port.postMessage({ id: 0, op: 'cleanup', name: op, body });
  }

  private closed = false;

  fail(why: string): void {
    if (this.dead === undefined) {
      setTimeout(() => {
        try {
          this.port.postMessage({ id: 0, op: 'bye' });
        } catch {}
        this.closed = true;
        this.port.close();
      }, this.lingerMs);
    }
    clearInterval(this.beat);
    this.beat = undefined;
    this.unping();
    this.dead ??= why;
    for (const settle of [...this.waiting.values()])
      settle({ id: 0, error: { code: 'ENOTCONN', message: why } });
  }

  private ask(
    message: Record<string, unknown>,
    bytes = 0,
    transfer: Transferable[] = []
  ): Promise<PortReply> {
    const id = ++this.next;
    if (this.dead) return Promise.reject(fsError('ENOTCONN', this.dead));
    return new Promise((resolve, reject) => {
      const limit = this.limits.limited(
        this.requestMs + Math.ceil(bytes / 1_048_576) * PORT_MS_PER_MIB,
        () => {
          this.waiting.delete(id);
          reject(fsError('ETIMEDOUT', "the folder's port did not answer"));
          this.fail("the folder's port stopped answering");
        }
      );
      this.watchBeat();
      this.waiting.set(id, (reply) => {
        limit.stop();
        this.waiting.delete(id);
        if (reply.error) reject(fsError(reply.error.code ?? 'EIO', reply.error.message ?? ''));
        else resolve(reply);
      });
      try {
        this.port.postMessage({ id, ...message }, transfer);
      } catch (err) {
        this.fail(`the folder's port is closed: ${(err as Error).message}`);
      }
    });
  }

  async call<T>(op: string, body: Record<string, unknown> = {}): Promise<T> {
    return (await this.ask({ op: 'call', name: op, body })).result as T;
  }

  async read(fh: number, offset: number, size: number, ifMatch?: string): Promise<Uint8Array> {
    const reply = await this.ask(
      { op: 'read', fh, offset, size, ...(ifMatch ? { ifMatch } : {}) },
      size
    );
    return reply.bytes ?? new Uint8Array(0);
  }

  async write(fh: number, offset: number, bytes: Uint8Array): Promise<void> {
    await this.ask({ op: 'write', fh, offset, bytes }, bytes.length);
  }

  watch(
    signal: AbortSignal,
    onEvent: (event: HostfsEvent) => void,
    onOpen: () => void = () => undefined
  ): Promise<void> {
    const id = ++this.next;
    if (this.dead) return Promise.reject(fsError('ENOTCONN', this.dead));
    if (signal.aborted) {
      this.fail("the folder's watch ended");
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const finish = () => {
        this.waiting.delete(id);
        signal.removeEventListener('abort', stop);
      };
      const stop = () => {
        finish();
        try {
          this.port.postMessage({ id, op: 'unwatch' });
        } catch {}
        resolve();
      };
      this.watchBeat();
      this.waiting.set(id, (reply) => {
        if (reply.open) return onOpen();
        if (reply.event) return onEvent(reply.event);
        finish();
        if (reply.error) reject(fsError(reply.error.code ?? 'ENOTCONN', reply.error.message ?? ''));
        else resolve();
      });
      signal.addEventListener('abort', stop, { once: true });
      try {
        this.port.postMessage({ id, op: 'watch' });
      } catch (err) {
        finish();
        reject(fsError('ENOTCONN', `the folder's port is closed: ${(err as Error).message}`));
      }
    }).finally(() => this.fail("the folder's watch ended"));
  }
}

const errorOf = (err: unknown) => ({
  code: typeof codeOf(err) === 'string' ? (codeOf(err) as string) : 'EIO',
  message: (err as Error | null)?.message ?? String(err),
});

const served = new Set<() => void>();

export function stopHostfsPorts(): void {
  for (const stop of [...served]) stop();
}

export function serveHostfsPort(port: MessagePort, transport: HostfsTransport): () => void {
  const watches = new Map<number, AbortController>();
  const handles = new Set<number>();
  let stopped = false;
  const closeHandles = () => {
    for (const fh of handles) void transport.call('release', { fh }, true).catch(() => {});
    handles.clear();
  };
  const send = (reply: PortReply, transfer: Transferable[] = []) =>
    port.postMessage(reply, transfer);
  const pending = new Set<Promise<unknown>>();
  const track = <T>(work: Promise<T>) => {
    pending.add(work);
    const done = () => pending.delete(work);
    work.then(done, done);
    return work;
  };
  const answer = async (name: string, body: Record<string, unknown>) => {
    const result = await track(transport.call(name, body));
    const opened = (result as { fh?: unknown } | null)?.fh;
    if (name === 'open' && typeof opened === 'number') handles.add(opened);
    if (name === 'release') handles.delete(body?.fh as number);
    if (stopped) closeHandles();
    return result;
  };
  const listener = async ({
    data,
  }: MessageEvent<Record<string, unknown> & { id: number; op: string }>) => {
    const { id, op } = data;
    if (op === 'ping') return send({ id, pong: true });
    if (op === 'bye') return stop();
    if (op === 'cleanup')
      return void Promise.allSettled([...pending])
        .then(() => answer(data.name as string, data.body as Record<string, unknown>))
        .catch(() => {});
    if (op === 'unwatch') return watches.get(id)?.abort();
    if (op === 'watch') {
      const stop = new AbortController();
      watches.set(id, stop);
      try {
        await transport.watch(
          stop.signal,
          (event) => send({ id, event }),
          () => send({ id, open: true })
        );
        send({ id, end: true });
      } catch (err) {
        send({ id, error: errorOf(err) });
      } finally {
        watches.delete(id);
      }
      return;
    }
    try {
      if (op === 'read') {
        const read = await track(
          transport.read(
            data.fh as number,
            data.offset as number,
            data.size as number,
            data.ifMatch as string | undefined
          )
        );
        const bytes = read.slice();
        return send({ id, bytes }, [bytes.buffer as ArrayBuffer]);
      }
      if (op === 'write') {
        await track(
          transport.write(data.fh as number, data.offset as number, data.bytes as Uint8Array)
        );
        return send({ id });
      }
      if (op !== 'call') throw fsError('EINVAL', `unknown hostfs port op ${op}`);
      send({ id, result: await answer(data.name as string, data.body as Record<string, unknown>) });
    } catch (err) {
      send({ id, error: errorOf(err) });
    }
  };
  const stop = () => {
    stopped = true;
    served.delete(stop);
    port.removeEventListener('message', listener as (event: MessageEvent) => void);
    port.removeEventListener('close', stop);
    for (const watch of watches.values()) watch.abort();
    closeHandles();
    port.close();
  };
  port.addEventListener('message', listener as (event: MessageEvent) => void);
  port.addEventListener('close', stop);
  port.start();
  served.add(stop);
  return stop;
}

export class CutPorts {
  private readonly open = new Set<PortTransport>();

  add(transport: PortTransport): PortTransport {
    for (const each of this.open) if (each.gone) this.open.delete(each);
    this.open.add(transport);
    return transport;
  }

  cut(): void {
    for (const each of this.open) each.fail("the browser cut the folder's port");
    this.open.clear();
  }
}

export function grantConnect(
  hook: HostfsGrantHook,
  liveness: PortLiveness = {},
  ports?: CutPorts
): HostfsConnect {
  return async (source, options) => {
    const grant = await hook(source, options);
    if (typeof grant !== 'object' || !grant || !('port' in grant))
      throw fsError('EINVAL', 'a hostfs grant is { port, token?, capabilities? }');
    const transport = new PortTransport(grant, liveness);
    return ports?.add(transport) ?? transport;
  };
}

export async function openHostfs(
  spec: MountSpec,
  connect: HostfsConnect,
  timing: HostfsTiming = {},
  ports: MakePortPair = messageChannel,
  onRefused?: () => void
): Promise<OpenedDriver> {
  const readonly = spec.options?.ro !== undefined;
  const { port1, port2 } = ports();
  const slot = mediumSlot<HostfsTransport>(
    async (err) => unreachable(err),
    (client) => watching.lost(client)
  );
  const stop = new AbortController();
  let active: HostfsTransport | undefined;
  const handlers = hostfsHandlers(() => active as HostfsTransport);
  const granted = () => ({
    ...(active?.capabilities.ranges === true ? { ranges: true } : {}),
    ...(active?.capabilities.checkedMkdir === true ? { checkedMkdir: true } : {}),
    ...(active?.capabilities.checkedCreate === true ? { checkedCreate: true } : {}),
    ...(active?.capabilities.checkedChmod === true ? { checkedChmod: true } : {}),
    ...(active?.capabilities.nofollow === true ? { nofollow: true } : {}),
    ...(active?.capabilities.checkedPaths === true ? { checkedPaths: true } : {}),
    ...(active?.capabilities.setattrByHandle === true ? { setattrByHandle: true } : {}),
    ...(active ? { maxIo: Math.min(active.maxIo, HOSTFS_IO) } : {}),
  });
  const served = serveFilesystem(
    port2,
    { ...slot.handlers, mount: granted },
    {
      symlinks: true,
      chmod: true,
      listingStats: true,
      maxIo: HOSTFS_IO,
      ...(readonly ? { readonly: true } : {}),
    }
  );
  const refused = Promise.withResolvers<never>();
  let settled = false;
  const refusal = (err: unknown): never => {
    if (err instanceof HostfsRefused) {
      stop.abort();
      if (settled) onRefused?.();
      else refused.reject(err);
    }
    throw err;
  };
  const watching = keepWatching(
    {
      connect: () => connect(spec.source, { readonly }).catch(refusal),
      up(client) {
        active = timed(client, timing.callMs ?? HOSTFS_CALL_MS);
        slot.insert(client, handlers);
        served.invalidate(true);
      },
      event: (event) => served.invalidate(invalidation(event)),
      down() {
        slot.eject();
        served.invalidate(true);
      },
      ...timing,
    },
    stop.signal
  );
  const dispose = () => {
    stop.abort();
    port1.close();
    port2.close();
  };
  try {
    await Promise.race([watching.ready, refused.promise]);
  } catch (err) {
    dispose();
    throw err;
  }
  settled = true;
  return { port: port1, present: slot.present, dispose };
}
