import { holdLimits, later, WakingLimits } from '../waking-limit.ts';
import { checkLanding, fileAt, type Spot } from './landing.ts';
import type { LockManagerLike } from './remote.ts';
import { fsError } from './types.ts';
import { UNLINKED_DIR } from './unlinked.ts';

const TRY_MS = 50;
const TRY_MAX_MS = 1000;
const PATIENCE_MS = 8000;
const ASK_FOR_MS = 5000;
const GIVEN_UP_MS = 300_000;
const NOT_BACK = "the browser's storage has not come back";
const SILENT_MS = 10_000;
const WATCHED_MS = 60_000;
const PROVED = Symbol('proved');
const FILE_CLOCK_MS = 1000;

export type LastingHandle = LastingFile | LastingDirectory;
type Native = FileSystemFileHandle | FileSystemDirectoryHandle;
type Movable = Native & { move(dir: FileSystemDirectoryHandle, name: string): Promise<void> };
type SyncFile = FileSystemFileHandle & {
  createSyncAccessHandle(options?: object): Promise<object>;
};

interface FileStamp {
  size: number;
  lastModified: number;
}

interface Moved {
  kind: Native['kind'];
  from: string;
  to: string;
  stamp: FileStamp | undefined;
}

export interface Link {
  readonly root: FileSystemDirectoryHandle;
  readonly db: IDBDatabase | undefined;
}

export type LastingRoot = FileSystemDirectoryHandle & { lasting?: LastingStorage };

export interface LastingOptions {
  top(): Promise<FileSystemDirectoryHandle>;
  open?: (() => Promise<IDBDatabase>) | undefined;
  locks?: LockManagerLike | undefined;
  alone?: (() => Promise<boolean>) | undefined;
  shown?: (() => boolean | undefined) | undefined;
}

interface Waiting {
  readonly since: number;
  readonly drop: (err: Error) => void;
  readonly ask: () => Promise<unknown>;
}

class Unanswered extends Error {}

type Asks = <T>(what: string, answer: Promise<T>) => Promise<T>;

async function gathered<T>(each: AsyncIterable<T>): Promise<T[]> {
  const all: T[] = [];
  for await (const one of each) all.push(one);
  return all;
}

const soon = (answer: Promise<unknown>): Promise<unknown> =>
  Promise.race([
    answer.then(
      () => true,
      () => false
    ),
    later(ASK_FOR_MS),
  ]);

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const CERTAIN = new Set([
  'NotFoundError',
  'TypeMismatchError',
  'InvalidModificationError',
  'NoModificationAllowedError',
  'NotAllowedError',
  'NotSupportedError',
  'TypeError',
]);

const nameOf = (err: unknown) => String((err as { name?: unknown } | null)?.name);
const coded = (err: unknown) => typeof (err as { code?: unknown } | null)?.code === 'string';
const cutOff = (name: string) => new DOMException('the storage was cut off', name);
const unclear = (path: string) =>
  fsError('EIO', `${path}: the browser's storage was cut off, and another tab was at work there`);
const uniquelyNamed = (path: string) => path.startsWith(`/${UNLINKED_DIR}/`);
const partsOf = (path: string) => path.split('/').filter(Boolean);

const same = (a: FileStamp | undefined, b: FileStamp | undefined) =>
  a?.size === b?.size && a?.lastModified === b?.lastModified;

function there<T>(lookup: Promise<T>): Promise<T | undefined> {
  return lookup.catch((err: unknown) => {
    if (nameOf(err) === 'NotFoundError' || nameOf(err) === 'TypeMismatchError') return undefined;
    throw err;
  });
}

export function isOpen(db: IDBDatabase): boolean {
  try {
    db.transaction([]);
    return true;
  } catch (err) {
    return nameOf(err) !== 'InvalidStateError';
  }
}

export class StorageCut extends Error {
  readonly back: Promise<unknown>;

  constructor(back: Promise<unknown>) {
    super("the browser's storage was cut off");
    this.back = back;
    back.catch(() => undefined);
  }
}

export class StorageGone extends Error {
  readonly code = 'EIO';
}

async function walk(root: FileSystemDirectoryHandle, path: string, kind: Native['kind']) {
  const parts = partsOf(path);
  const name = parts.pop();
  let dir = root;
  for (const part of parts) dir = await dir.getDirectoryHandle(part);
  if (name === undefined) return dir;
  return kind === 'file' ? dir.getFileHandle(name) : dir.getDirectoryHandle(name);
}

async function spotAt(root: FileSystemDirectoryHandle, path: string): Promise<Spot> {
  const at = path.lastIndexOf('/');
  const dir = (await walk(root, path.slice(0, at), 'directory')) as FileSystemDirectoryHandle;
  return { dir, name: path.slice(at + 1) };
}

export class LastingStorage {
  private readonly options: LastingOptions;
  readonly id = crypto.randomUUID();
  private readonly limits: WakingLimits;
  private link: Link | undefined;
  private opening: Promise<Link>;
  private readonly asked = new WeakMap<Link, { now: Promise<boolean>; next?: Promise<boolean> }>();
  private readonly waiting = new WeakMap<Link, Set<Waiting>>();
  private readonly dead = new WeakSet<Link>();
  private readonly checks: Array<[what: string, run: (link: Link) => Promise<void>]> = [];
  private readonly listeners: Array<() => void> = [];
  private readonly over = Promise.withResolvers<StorageGone>();
  readonly gone: Promise<StorageGone> = this.over.promise;

  private constructor(options: LastingOptions) {
    this.options = options;
    const { locks, shown } = options;
    this.limits = new WakingLimits({ tidy: true, unheld: true, locks, shown });
    this.opening = this.connect().then((link) => this.use(link));
  }

  static async start(options: LastingOptions): Promise<LastingStorage> {
    const storage = new LastingStorage(options);
    await storage.opening;
    await storage.keepLock();
    return storage;
  }

  root(): FileSystemDirectoryHandle {
    return new LastingDirectory(this, '', '') as unknown as FileSystemDirectoryHandle;
  }

  async adopt(handle: FileSystemDirectoryHandle): Promise<FileSystemDirectoryHandle> {
    const parts = await this.step((link) => this.hear(link, link.root.resolve(handle)));
    if (!parts) return handle;
    const path = parts.map((part) => `/${part}`).join('');
    return new LastingDirectory(this, path, handle.name) as unknown as FileSystemDirectoryHandle;
  }

  check(what: string, run: (link: Link) => Promise<void>): void {
    this.checks.push([what, run]);
  }

  onBack(listener: () => void): void {
    this.listeners.push(listener);
  }

  private async keepLock(): Promise<void> {
    const { locks } = this.options;
    if (!locks) return;
    const name = `slicc-storage:${this.id}`;
    await new Promise<void>((resolve, reject) => {
      const held = () => {
        resolve();
        return new Promise<void>(() => undefined);
      };
      locks.request(name, held).catch(reject);
    });
    this.check('its locks', async () => {
      const { held = [] } = await locks.query();
      if (held.some((lock) => lock.name === name)) return;
      throw new StorageGone("the browser has given this kernel's locks away");
    });
  }

  private async connect(asks: Asks = (_, answer) => answer): Promise<Link> {
    const { top, open } = this.options;
    const [root, db] = await Promise.all([
      asks('its folder', top()),
      open && asks('its database', open()),
    ]);
    return { root, db };
  }

  private use(link: Link): Link {
    this.link = link;
    link.db?.addEventListener('close', () => this.lost(link));
    if (link.db && !isOpen(link.db)) this.lost(link);
    return link;
  }

  lost(link: Link): void {
    if (this.link !== link) return;
    this.link = undefined;
    this.dead.add(link);
    link.db?.close();
    this.opening = this.reopen();
    this.opening.catch(() => undefined);
    for (const each of [...this.waitingOn(link)]) each.drop(new Unanswered());
  }

  private waitingOn(link: Link): Set<Waiting> {
    const all = this.waiting.get(link) ?? new Set<Waiting>();
    this.waiting.set(link, all);
    return all;
  }

  expect(
    link: Link,
    drop: Waiting['drop'],
    ask: Waiting['ask'] = () => link.root.resolve(link.root)
  ): () => void {
    const all = this.waitingOn(link);
    const each = { since: performance.now(), drop, ask };
    all.add(each);
    return () => void all.delete(each);
  }

  hear<T>(link: Link, answer: Promise<T>, ask?: Waiting['ask']): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.dead.has(link)) reject(new Unanswered());
      const end = this.expect(link, reject, ask);
      answer.finally(end).then(resolve, reject);
    });
  }

  private async attend(link: Link): Promise<void> {
    const until = performance.now() + WATCHED_MS;
    const all = this.waitingOn(link);
    while (this.link === link) {
      await later(TRY_MAX_MS);
      const now = performance.now();
      if (now > until && ![...all].some(({ since }) => since < until)) return;
      for (const each of [...all].filter(({ since }) => now - since > SILENT_MS)) {
        const answered = await soon(each.ask());
        if (!all.has(each)) continue;
        if (answered) {
          all.delete(each);
          each.drop(new Unanswered());
        } else if (now - each.since > GIVEN_UP_MS) return this.lost(link);
      }
    }
  }

  private async attempt(over: () => boolean, asks: Asks): Promise<Link | undefined> {
    const link = await this.connect(asks);
    try {
      for (const [what, run] of this.checks) if (!over()) await asks(what, run(link));
      if (!over() && (await asks('its root', this.answers(link))) && !over()) return link;
    } catch (err) {
      link.db?.close();
      throw err;
    }
    link.db?.close();
    return undefined;
  }

  private async reopen(): Promise<Link> {
    const found = Promise.withResolvers<Link>();
    let over = false;
    const release = holdLimits();
    const open = new Set<string>();
    let failure = '';
    const giveUp = () => {
      const silent = open.size > 0 ? `, no answer about ${[...open].join(' and ')}` : '';
      found.reject(new StorageGone(`${NOT_BACK}${silent}${failure}`));
    };
    const limit = this.limits.limited(GIVEN_UP_MS, giveUp);
    const asks: Asks = (what, answer) => {
      open.add(what);
      return answer.finally(() => open.delete(what));
    };
    const attempts = async () => {
      let patience = TRY_MAX_MS;
      for (let wait = 0; !over; wait = Math.min(TRY_MAX_MS, wait * 2 || TRY_MS)) {
        if (wait > 0) await pause(wait);
        const attempt = this.attempt(() => over, asks).then(
          (link) => {
            if (!link) return;
            over = true;
            found.resolve(link);
          },
          (err: unknown) => {
            if (err instanceof StorageGone) found.reject(err);
            else failure = `, last error: ${nameOf(err)}`;
          }
        );
        const silent = pause(patience).then(() => true);
        if (await Promise.race([attempt, silent])) patience = Math.min(PATIENCE_MS, patience * 2);
      }
    };
    void attempts();
    try {
      const link = await found.promise;
      for (const listener of this.listeners) listener();
      this.use(link);
      void this.attend(link);
      return link;
    } catch (err) {
      this.over.resolve(err as StorageGone);
      throw err;
    } finally {
      over = true;
      limit.stop();
      release();
    }
  }

  sure(): Promise<unknown> {
    return this.step((link) => this.hear(link, link.root.resolve(link.root)));
  }

  now(): Link | undefined {
    return this.link;
  }

  cut(): StorageCut {
    return new StorageCut(this.live());
  }

  live(): Promise<Link> {
    return this.link ? Promise.resolve(this.link) : this.opening.then(() => this.live());
  }

  private answers(link: Link): Promise<boolean> {
    const ask = () =>
      this.hear(link, link.root.resolve(link.root)).then(
        (parts) => parts !== null,
        () => false
      );
    const asked = this.asked.get(link);
    if (!asked) {
      const now = ask();
      const mine: { now: Promise<boolean>; next?: Promise<boolean> } = { now };
      this.asked.set(link, mine);
      void now.then(() => {
        if (!mine.next) this.asked.delete(link);
      });
      return now;
    }
    asked.next ??= asked.now.then(() => {
      this.asked.delete(link);
      return this.answers(link);
    });
    return asked.next;
  }

  private async still(link: Link): Promise<boolean> {
    return this.link === link && (await this.answers(link));
  }

  async file(link: Link, handle: FileSystemFileHandle): Promise<[File, FileStamp]> {
    const file = await this.hear(link, handle.getFile());
    const { size, lastModified } = file;
    if (size === 0 && !(await this.still(link))) throw new Unanswered();
    return [file, { size, lastModified }];
  }

  walk(link: Link, path: string, kind: Native['kind']): Promise<Native> {
    return this.hear(link, walk(link.root, path, kind));
  }

  private async look(link: Link, path: string, kinds: readonly Native['kind'][]) {
    for (const kind of kinds) {
      const found = await there(this.walk(link, path, kind));
      if (found) return found;
    }
    return undefined;
  }

  land(link: Link, from: string, to: Spot | string, size: number | undefined): Promise<void> {
    const check = async () => {
      const at = typeof to === 'string' ? await spotAt(link.root, to) : to;
      await checkLanding(await spotAt(link.root, from), at, size);
    };
    return this.hear(link, check());
  }

  private async stampOf(link: Link, found: Native | undefined): Promise<FileStamp | undefined> {
    return found?.kind === 'file' ? (await this.file(link, found))[1] : undefined;
  }

  async failed(link: Link, err: unknown, sure = CERTAIN): Promise<boolean> {
    if (err instanceof Unanswered) return false;
    if (coded(err) || sure.has(nameOf(err)) || (await this.still(link))) return true;
    this.lost(link);
    return false;
  }

  async step<T>(op: (link: Link) => Promise<T>, sure?: Set<string>): Promise<T> {
    for (;;) {
      const link = await this.live();
      try {
        return await op(link);
      } catch (err) {
        if (await this.failed(link, err, sure)) throw err;
      }
    }
  }

  async change(
    op: (link: Link) => Promise<unknown>,
    undone: (link: Link, sent: number) => Promise<boolean>
  ): Promise<void> {
    let sent: number | undefined;
    for (;;) {
      const link = await this.live();
      try {
        if (sent !== undefined && !(await undone(link, sent))) return;
        sent ??= Date.now();
        if ((await op(link)) === PROVED || (await this.still(link))) return;
        this.lost(link);
      } catch (err) {
        if (await this.failed(link, err)) throw err;
      }
    }
  }

  async again<T>(op: () => Promise<T>): Promise<T> {
    for (;;) {
      const link = await this.live();
      try {
        return await op();
      } catch (err) {
        if (await this.failed(link, err)) throw err;
      }
    }
  }

  private alone(): Promise<boolean> {
    return this.options.alone?.() ?? Promise.resolve(false);
  }

  async unmoved(link: Link, moved: Moved): Promise<boolean> {
    const { kind, from, to, stamp } = moved;
    const [source, target] = [
      await this.look(link, from, [kind]),
      await this.look(link, to, [kind]),
    ];
    if (uniquelyNamed(to)) return !target;
    if (!source && target) return false;
    if (!target && kind === 'file') await this.land(link, from, to, stamp?.size);
    if (uniquelyNamed(from)) return source !== undefined;
    if (source && ((kind === 'directory' && !target) || (await this.alone()))) return true;
    const [mine, theirs] = [await this.stampOf(link, source), await this.stampOf(link, target)];
    if (same(mine, stamp) === same(theirs, stamp)) throw unclear(from);
    return same(mine, stamp);
  }

  async unremoved(link: Link, path: string, whole: boolean, sent: number): Promise<boolean> {
    const found = await this.look(link, path, ['file', 'directory']);
    if (!found) return false;
    if ((found.kind === 'directory' && !whole) || (await this.alone())) return true;
    const now = await this.stampOf(link, found);
    const second = sent - (sent % FILE_CLOCK_MS);
    if (!now || now.lastModified === second) throw unclear(path);
    return now.lastModified < second;
  }

  async stream(
    open: (link: Link) => Promise<FileSystemWritableFileStream>
  ): Promise<FileSystemWritableFileStream> {
    const [link, stream] = await this.step(async (at) => [at, await open(at)] as const);
    const proved = async <T>(op: Promise<T>, prove = false): Promise<T> => {
      let failure: unknown;
      try {
        const result = await this.hear(link, op);
        if (!prove || (await this.still(link))) return result;
        this.lost(link);
      } catch (err) {
        if (await this.failed(link, err, new Set())) throw err;
        failure = err;
      }
      throw Object.assign(cutOff('NotReadableError'), { cause: failure });
    };
    return {
      write: (chunk: FileSystemWriteChunkType) => proved(stream.write(plain(chunk))),
      truncate: (size: number) => proved(stream.truncate(size)),
      close: () => proved(stream.close(), true),
      abort: () => stream.abort().catch(() => undefined),
    } as unknown as FileSystemWritableFileStream;
  }
}

function plain(chunk: FileSystemWriteChunkType): FileSystemWriteChunkType {
  if (chunk instanceof LastingBytes) return chunk.file as File;
  const { data } = chunk as { data?: unknown };
  if (!(data instanceof LastingBytes)) return chunk;
  return { ...(chunk as WriteParams), data: data.file as File };
}

abstract class Lasting<T extends Native> {
  readonly name: string;
  readonly lasting: LastingStorage;
  protected native: { link: Link; handle: T } | undefined;
  at: string;

  constructor(storage: LastingStorage, at: string, name: string, link?: Link, handle?: T) {
    this.lasting = storage;
    this.at = at;
    this.name = name;
    this.native = link && handle && { link, handle };
  }

  abstract get kind(): T['kind'];

  async on(link: Link): Promise<T> {
    if (this.native?.link !== link) {
      const handle = (await this.lasting.walk(link, this.at, this.kind)) as T;
      this.native = { link, handle };
    }
    return this.native.handle;
  }

  async isSameEntry(other: Lasting<Native>): Promise<boolean> {
    return other.kind === this.kind && other.at === this.at;
  }

  async move(dir: LastingDirectory, name: string): Promise<void> {
    const { lasting, at, kind } = this;
    const to = `${dir.at}/${name}`;
    const stamp = uniquelyNamed(at) || uniquelyNamed(to) ? undefined : await this.stamped();
    const moved = { kind, from: at, to, stamp };
    await lasting.change(
      async (link) => {
        const [mine, into] = [await this.on(link), await dir.on(link)];
        await lasting.hear(link, (mine as Native as Movable).move(into, name));
        return this.landed(link, { dir: into, name }, stamp);
      },
      (link) => lasting.unmoved(link, moved)
    );
    this.at = to;
  }

  protected async stamped(): Promise<FileStamp | undefined> {
    return undefined;
  }

  protected async landed(_link: Link, _to: Spot, _stamp?: FileStamp): Promise<unknown> {
    return undefined;
  }
}

export class LastingFile extends Lasting<FileSystemFileHandle> {
  get kind(): 'file' {
    return 'file';
  }

  protected override stamped(): Promise<FileStamp> {
    return this.lasting.step(
      async (link) => (await this.lasting.file(link, await this.on(link)))[1]
    );
  }

  protected override async landed(link: Link, to: Spot, stamp?: FileStamp): Promise<unknown> {
    if ((await this.lasting.hear(link, fileAt(to))) === 'folder') {
      this.native = undefined;
      await this.lasting.land(link, this.at, to, stamp?.size);
    }
    return PROVED;
  }

  getFile(): Promise<File> {
    return this.lasting.step(async (link) => {
      const [file, stamp] = await this.lasting.file(link, await this.on(link));
      return new LastingBytes(this.lasting, this, link, file, stamp) as unknown as File;
    });
  }

  createSyncAccessHandle(options?: object): Promise<object> {
    return this.lasting.step(async (link) =>
      this.lasting.hear(link, ((await this.on(link)) as SyncFile).createSyncAccessHandle(options))
    );
  }

  createWritable(options?: FileSystemCreateWritableOptions): Promise<FileSystemWritableFileStream> {
    return this.lasting.stream(async (link) =>
      this.lasting.hear(link, (await this.on(link)).createWritable(options))
    );
  }
}

const NONE = new Set<string>();

class LastingBytes {
  readonly name: string;
  readonly size: number;
  readonly lastModified: number;
  file: File | Blob;
  private readonly storage: LastingStorage;
  private readonly of: LastingFile;
  readonly whole: FileStamp;
  private readonly from: number;
  private link: Link;

  constructor(
    storage: LastingStorage,
    of: LastingFile,
    link: Link,
    file: File | Blob,
    whole: FileStamp,
    [from, to] = [0, whole.size]
  ) {
    this.storage = storage;
    this.of = of;
    this.link = link;
    this.file = file;
    this.from = from;
    this.whole = whole;
    this.name = of.name;
    this.size = to - from;
    this.lastModified = whole.lastModified;
  }

  slice(start = 0, end = this.size): Blob {
    const [from, to] = [Math.min(start, this.size), Math.min(end, this.size)];
    const range = [this.from + from, this.from + Math.max(from, to)] as [number, number];
    const part = this.file.slice(from, Math.max(from, to));
    const { storage, of, link, whole } = this;
    return new LastingBytes(storage, of, link, part, whole, range) as unknown as Blob;
  }

  arrayBuffer(): Promise<ArrayBuffer> {
    return this.storage.step(async (link) => {
      if (this.link !== link) await this.renew(link);
      return this.storage.hear(link, this.file.arrayBuffer());
    }, NONE);
  }

  async text(): Promise<string> {
    return new TextDecoder().decode(await this.arrayBuffer());
  }

  private async renew(link: Link): Promise<void> {
    const [file, now] = await this.storage.file(link, await this.of.on(link));
    const { whole } = this;
    if (!same(now, whole)) throw new DOMException(`${this.name} has changed`, 'NotReadableError');
    this.file = this.size === whole.size ? file : file.slice(this.from, this.from + this.size);
    this.link = link;
  }
}

export class LastingDirectory extends Lasting<FileSystemDirectoryHandle> {
  get kind(): 'directory' {
    return 'directory';
  }

  private child(link: Link, handle: Native): LastingHandle {
    const at = `${this.at}/${handle.name}`;
    return handle.kind === 'file'
      ? new LastingFile(this.lasting, at, handle.name, link, handle)
      : new LastingDirectory(this.lasting, at, handle.name, link, handle);
  }

  getFileHandle(name: string, options?: FileSystemGetFileOptions): Promise<LastingHandle> {
    return this.lasting.step(async (link) => {
      const dir = await this.on(link);
      return this.child(link, await this.lasting.hear(link, dir.getFileHandle(name, options)));
    });
  }

  getDirectoryHandle(
    name: string,
    options?: FileSystemGetDirectoryOptions
  ): Promise<LastingHandle> {
    return this.lasting.step(async (link) => {
      const dir = await this.on(link);
      return this.child(link, await this.lasting.hear(link, dir.getDirectoryHandle(name, options)));
    });
  }

  removeEntry(name: string, options?: FileSystemRemoveOptions): Promise<void> {
    const { lasting } = this;
    const at = `${this.at}/${name}`;
    return lasting.change(
      async (link) => lasting.hear(link, (await this.on(link)).removeEntry(name, options)),
      (link, sent) => lasting.unremoved(link, at, options?.recursive === true, sent)
    );
  }

  async resolve(other: Lasting<Native>): Promise<string[] | null> {
    if (other.at !== this.at && !other.at.startsWith(`${this.at}/`)) return null;
    return partsOf(other.at.slice(this.at.length));
  }

  async *keys(): AsyncGenerator<string> {
    yield* await this.lasting.step(async (link) =>
      this.lasting.hear(link, gathered((await this.on(link)).keys()))
    );
  }

  async *values(): AsyncGenerator<LastingHandle> {
    yield* await this.lasting.step(async (link) => {
      const found = gathered((await this.on(link)).values());
      return (await this.lasting.hear(link, found)).map((each) => this.child(link, each as Native));
    });
  }

  async *entries(): AsyncGenerator<[string, LastingHandle]> {
    for await (const each of this.values()) yield [each.name, each];
  }
}
