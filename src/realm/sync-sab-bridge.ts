import { ChangeView } from '../fs/changes.ts';
import { rawWait } from '../kernel/cpu-clock.ts';
import {
  type DirectoryRoute,
  HOLD_QUIET,
  HOLD_SYNC,
  parseSyncFsStat,
  parseSyncFsUsage,
  ReplacedLookup,
  SYNC_FS_OPS,
  SYNC_FS_READ_ONLY,
  SYNC_FS_REQUEST_TIMEOUT_MS,
  type SyncFsBridgeStat,
  type SyncFsCreated,
  type SyncFsFileIo,
  type SyncFsPosixBridge,
  type SyncFsRenames,
  type SyncFsRequest,
  type SyncFsResult,
  syncError,
} from './sync-fs-wire.ts';
import {
  copyWindow,
  decodeSabResult,
  loadU53,
  publishMemory,
  SAB_I_CHUNK,
  SAB_I_OFFSET,
  SAB_I_OFFSET_HI,
  SAB_I_PUB,
  SAB_I_REQ,
  SAB_I_SEQ,
  SAB_I_STATE,
  SAB_I_STATUS,
  SAB_I_TOTAL,
  SAB_I_TOTAL_HI,
  SAB_STATE_IDLE,
  SAB_STATE_PENDING,
  SAB_STATE_READY,
  SAB_STATUS_BYTES,
  type SabViews,
  SYNC_SAB_NEXT_MSG,
  SYNC_SAB_REQ_MSG,
  type SyncSabNextMsg,
  type SyncSabReqMsg,
  type SyncSabRequestBody,
  sabLoad,
  sabStore,
  sabViews,
} from './sync-sab-wire.ts';

export interface SabPostLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
}

export interface SyncSabTransport {
  call(
    req: SyncSabRequestBody,
    timeoutMs: number,
    label: string,
    transfer?: Transferable[],
    sink?: Uint8Array
  ): SyncFsResult;
  publish?(): void;
  wakeOn?(taken: () => boolean): void;
}

export type AtomicsWaitLike = (
  typedArray: Int32Array,
  index: number,
  value: number,
  timeout?: number
) => 'ok' | 'not-equal' | 'timed-out';

const UNCOUNTED_OPS: ReadonlySet<string> = new Set([...SYNC_FS_OPS, 'cwd-check', 'cwd-chdir']);

export function directoryBookkeeping(req: SyncSabRequestBody): boolean {
  if (
    req.op === 'fd-directory-track' ||
    req.op === 'fd-directory-inspect' ||
    req.op === 'fd-directory-promote' ||
    req.op === 'fd-directory-promote-route'
  )
    return true;
  return (
    (req.op === 'fd-directory-route' ||
      req.op === 'fd-directory-state' ||
      req.op === 'fd-close' ||
      req.op === 'fd-reserve') &&
    req.directoryLease === true
  );
}

let calls = 0;

export function exactBody<T extends object>(
  req: T,
  transfer: Transferable[] = []
): { req: T; transfer: Transferable[] } {
  const body: unknown = (req as { body?: unknown }).body;
  if (!ArrayBuffer.isView(body)) return { req, transfer };
  if (Object.prototype.toString.call(body.buffer) === '[object SharedArrayBuffer]') {
    return { req, transfer };
  }
  const whole =
    (body as { constructor?: unknown }).constructor === Uint8Array &&
    body.byteOffset === 0 &&
    body.byteLength === body.buffer.byteLength;
  if (whole) return { req, transfer };
  const copy = new Uint8Array(body.byteLength);
  copy.set(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
  return { req: { ...req, body: copy }, transfer: [...transfer, copy.buffer] };
}

export function syncCallCount(): number {
  return calls;
}

let looks = 0;

export function lookedOutside(): void {
  looks++;
}

export function syncEpoch(): number {
  return calls + looks;
}

const SPIN_MS = 0.06;
const SPIN_STRIDE = 128;
const SPIN_STRIDES = 256;
const SPIN_CORES = 4;
const spinning = (globalThis.navigator?.hardwareConcurrency ?? 0) >= SPIN_CORES;
const SPIN_CAP_MS = 1;

export function createSyncSabTransport(
  sab: SharedArrayBuffer,
  port: SabPostLike,
  deps: { wait?: AtomicsWaitLike; now?: () => number; memory?: () => number } = {}
): SyncSabTransport {
  const views: SabViews = sabViews(sab);
  const { header, window } = views;
  const wait: AtomicsWaitLike = deps.wait ?? ((a, i, v, t) => rawWait(a, i, v, t));
  const now = deps.now ?? (() => performance.now());
  let seq = 0;
  let typical = 0;

  const ready = (id: number): boolean =>
    sabLoad(header, SAB_I_STATE) === SAB_STATE_READY && sabLoad(header, SAB_I_SEQ) === id;

  function spinUntil(id: number, until: number): boolean {
    for (let stride = 0; stride < SPIN_STRIDES; stride++) {
      for (let i = 0; i < SPIN_STRIDE; i++) if (ready(id)) return true;
      if (now() >= until) return false;
    }
    return false;
  }

  function settled(start: number): void {
    typical += (Math.min(now() - start, SPIN_CAP_MS) - typical) / 8;
  }

  function awaitReady(id: number, deadline: number, label: string): void {
    const start = now();
    if (spinning && typical < SPIN_MS && spinUntil(id, start + SPIN_MS)) {
      settled(start);
      return;
    }
    for (;;) {
      const published = sabLoad(header, SAB_I_PUB);
      if (ready(id)) {
        settled(start);
        return;
      }
      const remaining = deadline - now();
      if (remaining <= 0) throw syncError('EIO', label);
      wait(header, SAB_I_PUB, published, remaining);
    }
  }

  return {
    call(asked, timeoutMs, label, given = [], sink?: Uint8Array): SyncFsResult {
      if (deps.memory) publishMemory(sab, deps.memory());
      const { req, transfer } = exactBody(asked, given);
      const id = ++seq;
      calls += Number(!UNCOUNTED_OPS.has(req.op) && !directoryBookkeeping(req));
      let out: Uint8Array | null = null;
      let status = 0;
      let offset = 0;
      sabStore(header, SAB_I_REQ, id);
      try {
        for (;;) {
          sabStore(header, SAB_I_STATE, SAB_STATE_PENDING);
          const msg: SyncSabReqMsg | SyncSabNextMsg =
            offset === 0
              ? { type: SYNC_SAB_REQ_MSG, id, req }
              : { type: SYNC_SAB_NEXT_MSG, id, offset };
          try {
            if (offset === 0 && transfer.length > 0) port.postMessage(msg, transfer);
            else port.postMessage(msg);
          } catch {
            throw syncError('EIO', label);
          }
          awaitReady(id, now() + timeoutMs, label);
          const total = loadU53(header, SAB_I_TOTAL, SAB_I_TOTAL_HI);
          const chunk = sabLoad(header, SAB_I_CHUNK);
          const at = loadU53(header, SAB_I_OFFSET, SAB_I_OFFSET_HI);
          if (at !== offset || chunk < 0 || total < 0 || offset + chunk > total) {
            throw syncError('EIO', label);
          }
          if (out === null) {
            status = sabLoad(header, SAB_I_STATUS);
            out = landing(status, total, sink);
          }
          copyWindow(out, window, chunk, offset);
          offset += chunk;
          if (offset >= total) break;

          if (chunk === 0) throw syncError('EIO', label);
        }
      } finally {
        sabStore(header, SAB_I_REQ, 0);
        sabStore(header, SAB_I_STATE, SAB_STATE_IDLE);
      }
      return decodeSabResult(status, out);
    },
  };
}

const typed = Object.getPrototypeOf(Uint8Array.prototype) as object;
const getter = (name: string) =>
  Object.getOwnPropertyDescriptor(typed, name)?.get as (this: Uint8Array) => unknown;
const bufferOf = getter('buffer') as (this: Uint8Array) => ArrayBufferLike;
const offsetOf = getter('byteOffset') as (this: Uint8Array) => number;
const lengthOf = getter('length') as (this: Uint8Array) => number;

function landing(status: number, total: number, sink: Uint8Array | undefined): Uint8Array {
  if (!sink || status !== SAB_STATUS_BYTES || total > lengthOf.call(sink)) {
    return new Uint8Array(total);
  }
  return new Uint8Array(bufferOf.call(sink), offsetOf.call(sink), total);
}

function errnoError(code: string, path: string, direct?: true): Error & { code: string } {
  const err = syncError(code, `sync-sab bridge, '${path}'`);
  return direct ? Object.assign(err, { direct }) : err;
}

function statReply(value: unknown, path: string) {
  const st = parseSyncFsStat(value);
  if (!st) throw errnoError('EIO', path);
  return st;
}

function holdSeen(seen: { gen?: number; nofollow?: boolean; ino?: number }) {
  return { gen: seen.gen, ino: seen.ino, ...(seen.nofollow ? { nofollow: true } : {}) };
}

type FsRequest = Omit<SyncFsRequest, 'token'>;

function holds(
  json: (req: FsRequest, path: string) => unknown,
  run: (req: FsRequest, path: string) => SyncFsResult
): Pick<SyncFsPosixBridge, 'hold' | 'sync' | 'heldReal' | 'openedStat' | 'resizeAccess'> {
  const reals = new Map<number, string>();
  const current = new Map<number, SyncFsBridgeStat>();
  return {
    hold: (path, held, open, handle, want = 0, seen = {}) => {
      const mode = (held ? 1 : 0) | (open ? 2 : 0);
      if (mode === 3) {
        const reply = json({ op: 'hold', path, mode: mode | want, ...holdSeen(seen) }, path) as
          | number
          | { relookup: true }
          | { handle: number; real: string; stat?: unknown };
        if (typeof reply !== 'object' || reply === null) return reply;
        if ('relookup' in reply) throw new ReplacedLookup(path);
        if (reply.stat !== undefined) current.set(reply.handle, statReply(reply.stat, path));
        reals.set(reply.handle, reply.real);
        return reply.handle;
      }
      if (open && handle !== undefined) {
        reals.delete(handle);
        current.delete(handle);
      }
      const at = handle !== undefined ? { handle } : {};
      run({ op: 'hold', path, mode: mode | (open ? want & HOLD_QUIET : 0), ...at }, path);
      return undefined;
    },
    sync: (path, handle) => {
      run({ op: 'hold', path, mode: HOLD_SYNC, ...(handle !== undefined ? { handle } : {}) }, path);
    },
    heldReal: (handle) => reals.get(handle),
    openedStat: (handle) => current.get(handle),
    resizeAccess: (path, handle) => {
      run({ op: 'access', path, arg2: 'resize', handle }, path);
    },
  };
}

interface BridgeOptions {
  timeoutMs?: number;
  owners?: boolean;
  links?: boolean;
  changes?: SharedArrayBuffer;
  direct?: boolean;
  directory?: DirectoryRoute | undefined;
  targetDirectory?: DirectoryRoute | undefined;
  unscoped?: (() => SyncFsPosixBridge) | undefined;
}

function routed(req: FsRequest, opts: BridgeOptions): FsRequest {
  if (req.handle !== undefined || req.detached) return req;
  return {
    ...req,
    ...(opts.directory && { directory: opts.directory }),
    ...(opts.targetDirectory && { targetDirectory: opts.targetDirectory }),
  };
}

function directoryViews(
  transport: SyncSabTransport,
  opts: BridgeOptions,
  base: () => SyncFsPosixBridge
): Pick<SyncFsPosixBridge, 'fromDirectory' | 'unscoped'> {
  return {
    fromDirectory: (directory, targetDirectory) =>
      createSyncFsSabBridge(transport, {
        ...opts,
        directory,
        targetDirectory,
        unscoped: opts.unscoped ?? base,
      }),
    ...(opts.unscoped && { unscoped: opts.unscoped }),
  };
}

function presence(
  json: (req: FsRequest, label: string) => unknown
): Pick<SyncFsPosixBridge, 'tops'> {
  return {
    tops: () => {
      let found: unknown;
      try {
        found = json({ op: 'tops', path: '/' }, '/');
      } catch (err) {
        if ((err as { code?: unknown }).code === 'EINVAL') return undefined;
        throw err;
      }
      if (!Array.isArray(found) || found.length !== 2) throw errnoError('EIO', '/');
      if (!found.every((s) => typeof s === 'string')) throw errnoError('EIO', '/');
      return found as string[];
    },
  };
}

function accessMethods(
  run: (req: FsRequest, label: string) => unknown,
  json: (req: FsRequest, label: string) => unknown
): Pick<SyncFsPosixBridge, 'checkPath' | 'access' | 'detachedAccess' | 'tops'> {
  return {
    ...presence(json),
    detachedAccess: (path, inode, op, flags) => {
      run({ op: 'access', path, detached: { inode, op }, mode: flags }, path);
    },
    checkPath: (raw, dir, mode, effective, nofollow) => {
      const reply = json(
        { op: 'access', path: dir, accessPath: raw, mode, effective, nofollow },
        raw
      );
      return typeof reply === 'string' ? reply : reply === true;
    },
    access: (path, mode, kind = 'access', nofollow) => {
      run({ op: 'access', path, mode, arg2: kind, ...(nofollow ? { nofollow } : {}) }, path);
    },
  };
}

function createdStat(json: unknown): SyncFsCreated | undefined {
  const st = parseSyncFsStat(json);
  if (!st) return undefined;
  const { seen, hidden } = json as { seen?: unknown; hidden?: unknown };
  return {
    ...st,
    ...(typeof seen === 'number' ? { seen } : {}),
    ...(typeof hidden === 'number' ? { hidden } : {}),
  };
}

function copyFlags(exclusive: boolean, keepsMode?: boolean) {
  return { ...(exclusive ? { exclusive } : {}), ...(keepsMode ? { keepsMode } : {}) };
}

function making(
  run: (req: FsRequest, path: string) => SyncFsResult
): Pick<SyncFsPosixBridge, 'mkdir' | 'settle'> & Required<Pick<SyncFsPosixBridge, 'create'>> {
  return {
    mkdir: (path, mode, settles) => {
      const given = { ...(mode !== undefined ? { mode } : {}), ...(settles ? { settles } : {}) };
      run({ op: 'mkdir', path, exclusive: true, ...given }, path);
    },
    settle: (path, settles, asked) => {
      run({ op: 'settle', path, settles, now: asked }, path);
    },
    create: (path, mode, opening, exclusive = true, settles) => {
      const flags = {
        ...(mode !== undefined ? { mode } : {}),
        ...(opening ? { opening } : {}),
        ...(settles ? { settles } : {}),
      };
      const r = run({ op: 'create', path, ...flags, exclusive, identity: true }, path);
      return r.ok && r.kind === 'json' ? createdStat(r.json) : undefined;
    },
  };
}

export function createSyncFsSabBridge(
  transport: SyncSabTransport,
  opts: BridgeOptions = {}
): SyncFsPosixBridge {
  const direct = opts.direct ? { direct: true } : {};
  const timeoutMs = opts.timeoutMs ?? SYNC_FS_REQUEST_TIMEOUT_MS;
  let identity: { identity: true } | Record<string, never> = {};
  let once = false;
  let last: SyncFsBridgeStat | null = null;

  function run(req: FsRequest, path: string, transfer?: Transferable[]): SyncFsResult {
    last = null;
    const silence = SYNC_FS_READ_ONLY.has(req.op) ? timeoutMs : Number.POSITIVE_INFINITY;
    const result = transport.call(
      routed(req, opts),
      silence,
      `sync-sab bridge, '${path}'`,
      transfer
    );
    if (!result.ok) throw errnoError(result.errno, path, result.direct);
    return result;
  }
  function bytes(req: FsRequest, path: string): Uint8Array {
    const r = run(req, path);
    if (r.ok && r.kind === 'bytes') return r.bytes;
    throw errnoError('EIO', path);
  }
  function json(req: FsRequest, path: string): unknown {
    const r = run(req, path);
    if (r.ok && r.kind === 'json') return r.json;
    throw errnoError('EIO', path);
  }

  const changing = (req: FsRequest, path: string, transfer?: Transferable[]): void => {
    const ask = once ? { identity: true as const } : identity;
    once = false;
    const r = run({ ...req, ...ask }, path, transfer);
    if (r.ok && r.kind === 'json') last = parseSyncFsStat(r.json);
  };

  const io = (id: { handle?: number }): SyncFsFileIo => ({
    readFile: (path) => bytes({ op: 'read', path, ...id }, path),
    writeFile: (path, data, open) => {
      changing({ op: 'write', path, body: data, ...(open ? { mode: 1 } : {}), ...id }, path);
    },
    pread: (path, offset, length, version) =>
      bytes({ op: 'pread', path, offset, length, ...(version ? { version } : {}), ...id }, path),
    pwrite: (path, offset, body, transfer) => {
      const whole = body.byteOffset === 0 && body.byteLength === body.buffer.byteLength;
      const owned = transfer && whole && body.buffer instanceof ArrayBuffer;
      const transferred = owned ? [body.buffer as ArrayBuffer] : [];
      changing({ op: 'pwrite', path, offset, body, ...id }, path, transferred);
    },
    truncate: (path, length, grow) => {
      changing({ op: 'truncate', path, length, ...(grow && { grow }), ...id }, path);
    },
    append: (path, body) => json({ op: 'append', path, body, ...id }, path) as number,
  });

  const bridge: SyncFsPosixBridge = {
    ...io({}),
    ...directoryViews(transport, opts, () => bridge),
    pinned: (handle) => io({ handle }),
    kept: (handle) => json({ op: 'kept', path: '/', handle }, '/') === true,
    keptStat: (handle, identity) =>
      statReply(json({ op: 'stat', path: '/', handle, ...(identity && { identity }) }, '/'), '/'),
    stat: (path) => statReply(json({ op: 'stat', path, ...direct }, path), path),
    room: (path, handle) => {
      const held = handle === undefined ? { path } : { path: '/', handle, identity: true };
      return statReply(json({ op: 'stat', ...held, room: true }, path), path).slack ?? 0;
    },
    openStat: (path, follow, want) =>
      statReply(
        json({ op: follow ? 'stat' : 'lstat', path, forOpen: true, mode: want }, path),
        path
      ),
    lstat: (path, freshParent) =>
      statReply(
        json({ op: 'lstat', path, ...direct, ...(freshParent && { freshParent }) }, path),
        path
      ),
    readdir: (path) => {
      const list = json({ op: 'readdir', path }, path);
      if (!Array.isArray(list) || !list.every((s) => typeof s === 'string')) {
        throw errnoError('EIO', path);
      }
      return list as string[];
    },
    readdirStat: (path) => {
      const list = json({ op: 'readdir-stat', path }, path);
      if (!Array.isArray(list)) throw errnoError('EIO', path);
      return list.map((entry): [string, SyncFsBridgeStat | null] => {
        if (!Array.isArray(entry) || typeof entry[0] !== 'string') throw errnoError('EIO', path);

        if (entry[1] === null) return [entry[0], null];
        const stat = parseSyncFsStat(entry[1]);
        if (!stat) throw errnoError('EIO', path);
        return [entry[0], stat];
      });
    },
    exists: (path) => {
      const v = json({ op: 'exists', path }, path);
      if (typeof v !== 'boolean') throw errnoError('EIO', path);
      return v;
    },
    rm: (path) => {
      run({ op: 'rm', path }, path);
    },
    rename: (from, to) => {
      const r = run({ op: 'rename', path: from, arg2: to }, from);
      const seq = r.ok && r.kind === 'json' ? (r.json as { seq?: unknown }).seq : undefined;
      return typeof seq === 'number' ? seq : undefined;
    },
    link: (from, to, follow) => {
      run({ op: 'link', path: from, arg2: to, ...(follow ? { mode: 1 } : {}) }, from);
    },
    unlink: (path) => {
      run({ op: 'unlink', path }, path);
    },
    rmdir: (path) => {
      run({ op: 'rmdir', path }, path);
    },
    symlink: (target, linkPath) => {
      run({ op: 'symlink', path: linkPath, arg2: target }, linkPath);
    },
    readlink: (path) => {
      const target = json({ op: 'readlink', path }, path);
      if (typeof target !== 'string') throw errnoError('EIO', path);
      return target;
    },
    chmod: (path, mode, made) => {
      changing({ op: 'chmod', path, mode, ...(made ? { made } : {}) }, path);
    },
    utimes: (path, atimeMs, mtimeMs, now) => {
      changing({ op: 'utimes', path, atimeMs, mtimeMs, ...(now ? { now } : {}) }, path);
    },
    identify: () => {
      identity = { identity: true };
    },
    identifyNext: () => {
      once = true;
      last = null;
    },
    identified: () => {
      once = false;
      return last;
    },
    lutimes: (path, atimeMs, mtimeMs, now) => {
      run({ op: 'lutimes', path, atimeMs, mtimeMs, ...(now ? { now } : {}) }, path);
    },
    mkfifo: (path, mode) => {
      run({ op: 'mkfifo', path, mode }, path);
    },
    copy: (from, to, mode, exclusive, keepsMode) => {
      run({ op: 'copy', path: from, arg2: to, mode, ...copyFlags(exclusive, keepsMode) }, to);
    },
    ...making(run),
    chown: (path, uid, gid, follow, handle) => {
      const ids = { ...(uid !== undefined ? { uid } : {}), ...(gid !== undefined ? { gid } : {}) };
      changing(
        {
          op: follow ? 'chown' : 'lchown',
          path,
          ...ids,
          ...(handle !== undefined ? { handle } : {}),
        },
        path
      );
    },
    ...(opts.owners ? { owners: true } : {}),
    ...(opts.links ? { links: true } : {}),
    ...(opts.changes ? { changes: new ChangeView(opts.changes) } : {}),
    ...accessMethods(run, json),
    ...holds(json, run),
    statfs: (path = '/') => parseSyncFsUsage(json({ op: 'statfs', path }, path)),
    renames: (since, held) =>
      json(
        { op: 'renames', path: '/', offset: since, arg2: JSON.stringify(held) },
        '/'
      ) as SyncFsRenames,
  };
  return bridge;
}
