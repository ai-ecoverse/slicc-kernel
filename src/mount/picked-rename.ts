import { PrivatePaths, type PrivateRename } from '../fs/private-rename.ts';
import { type LockManagerLike, lockManager } from '../fs/remote.ts';
import { localCleanup } from '../fs/rename-cleanup.ts';
import type { CopyRecord, CopyStep } from '../fs/rename-manifest.ts';
import { anySpelling } from '../fs/spelling.ts';
import { joinName, parentOf } from '../fs/walk.ts';
import { fsError } from './driver.ts';

type Dir = FileSystemDirectoryHandle;
type Handle = FileSystemFileHandle | Dir;
type Copied = [path: string, size?: number, mtime?: number];

export interface CutRename {
  id: string;
  at: number;
  root: Dir;
  names: string[];
  kind: Handle['kind'];
  onto?: true;
  leg: number;
  phase: 'copy' | 'remove';
  copied?: Copied[];
}

export interface RenameStore {
  list(): Promise<CutRename[]>;
  get(id: string): Promise<CutRename | undefined>;
  put(record: CutRename): Promise<void>;
  drop(id: string): Promise<void>;
}

export interface LeftRename {
  from: string;
  to: string;
  left: string[];
}

export function memoryRenames(): RenameStore {
  const records = new Map<string, CutRename>();
  return {
    list: async () => [...records.values()],
    get: async (id) => records.get(id),
    put: async (record) => void records.set(record.id, { ...record }),
    drop: async (id) => void records.delete(id),
  };
}

const KEPT_MS = 30 * 24 * 60 * 60 * 1000;
export const expired = ({ at }: CutRename) => Date.now() - at > KEPT_MS;
const PART = 4 * 1024 * 1024;
const LOCKED_MS = [20, 50, 100, 200, 400, 800, 1600, 3200, 3200];
const ABSENT = new Set(['NotFoundError', 'TypeMismatchError']);

const nothing = () => undefined;
const nameOf = (err: unknown) => (err as { name?: unknown } | null)?.name;
const partsOf = (path: string) => path.split('/').slice(1);
const baseOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);

async function ifThere<T>(look: Promise<T>): Promise<T | undefined> {
  try {
    return await look;
  } catch (err) {
    if (ABSENT.has(nameOf(err) as string)) return undefined;
    throw err;
  }
}

async function entry(dir: Dir | undefined, name: string): Promise<Handle | undefined> {
  if (!dir) return undefined;
  return (
    (await ifThere<Handle>(dir.getFileHandle(name))) ??
    (await ifThere<Handle>(dir.getDirectoryHandle(name)))
  );
}

async function folderOf(folder: Dir, path: string): Promise<Dir | undefined> {
  let at: Dir | undefined = folder;
  for (const name of partsOf(path).slice(0, -1))
    at = at && (await ifThere(at.getDirectoryHandle(name)));
  return at;
}

async function children(dir: Dir): Promise<Handle[]> {
  const found: Handle[] = [];
  const list = async () => {
    for await (const child of dir.values()) found.push(child as Handle);
  };
  await ifThere(list());
  return found;
}

const fileOf = async (handle: Handle | undefined) =>
  handle?.kind === 'file' ? ifThere(handle.getFile()) : undefined;

const asDir = (handle: Handle | undefined) => (handle?.kind === 'directory' ? handle : undefined);

async function remove(dir: Dir, name: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await ifThere(dir.removeEntry(name));
    } catch (err) {
      const delay = LOCKED_MS[attempt];
      if (nameOf(err) !== 'NoModificationAllowedError' || delay === undefined) throw err;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

function removeEmpty(dir: Dir, name: string): Promise<boolean> {
  return remove(dir, name).then(
    () => true,
    (err: unknown) => {
      if (nameOf(err) === 'InvalidModificationError') return false;
      throw err;
    }
  );
}

async function sameBytes(a: File, b: File): Promise<boolean> {
  if (a.size !== b.size) return false;
  for (let at = 0; at < a.size; at += PART) {
    const [x, y] = await Promise.all(
      [a, b].map(async (file) => new Uint8Array(await file.slice(at, at + PART).arrayBuffer()))
    );
    if (!(x as Uint8Array).every((byte, i) => byte === y?.[i])) return false;
  }
  return true;
}

const unreadable = (err: unknown) => {
  if (nameOf(err) === 'NotReadableError' || nameOf(err) === 'NotFoundError') return false;
  throw err;
};

const stampOf = (...files: (File | undefined)[]) =>
  files.map((file) => file && `${file.size} ${file.lastModified}`).join(', ');

interface Seen {
  files: { dir: Dir; made: FileSystemFileHandle; source: FileSystemFileHandle; was: string }[];
  folders: { dir: Dir; name: string }[];
}

async function onlyCopied(
  source: Handle | undefined,
  made: Handle,
  dir: Dir,
  seen: Seen
): Promise<boolean> {
  if (made.kind === 'file') {
    const [a, b] = [await fileOf(source), await fileOf(made)];
    if (source?.kind !== 'file' || !a) return false;
    if (b && b.size > 0 && !(await sameBytes(a, b).catch(unreadable))) return false;
    seen.files.push({ dir, made, source, was: stampOf(a, b) });
    return true;
  }
  if (source?.kind !== 'directory') return false;
  for (const child of await children(made))
    if (!(await onlyCopied(await entry(source, child.name), child, made, seen))) return false;
  seen.folders.push({ dir, name: made.name });
  return true;
}

async function takenBack({ files, folders }: Seen): Promise<boolean> {
  for (const { dir, made, source, was } of files) {
    const old = await fileOf(source);
    const now = await fileOf(made);
    if (!now) continue;
    if (stampOf(old, now) !== was) return false;
    await remove(dir, made.name);
  }
  for (const { dir, name } of folders) if (!(await removeEmpty(dir, name))) return false;
  return true;
}

async function undone(folder: Dir, from: string, to: string, onto: boolean): Promise<boolean> {
  for (;;) {
    const dir = await folderOf(folder, to);
    const made = await entry(dir, baseOf(to));
    if (!dir || !made) return true;
    const source = await entry(await folderOf(folder, from), baseOf(from));
    const seen: Seen = { files: [], folders: [] };
    if (!(await onlyCopied(source, made, dir, seen))) return false;
    if (onto) seen.folders.pop();
    if (await takenBack(seen)) return true;
  }
}

async function fill(made: FileSystemFileHandle, file: File): Promise<boolean> {
  const writable = await made.createWritable();
  try {
    for (let at = 0; at < file.size; at += PART) await writable.write(file.slice(at, at + PART));
    const free = (await fileOf(made))?.size === 0;
    await (free ? writable.close() : writable.abort());
    return free;
  } catch (err) {
    await writable.abort().catch(nothing);
    throw err;
  }
}

async function copyTo(
  source: Handle,
  dir: Dir,
  name: string,
  copied: Copied[],
  rest = ''
): Promise<boolean> {
  if (source.kind === 'file') {
    const file = await fileOf(source);
    if (!file) return true;
    copied.push([rest, file.size, file.lastModified]);
    const made = await ifThere(dir.getFileHandle(name, { create: true }));
    return made !== undefined && fill(made, file);
  }
  copied.push([rest]);
  const made = await ifThere(dir.getDirectoryHandle(name, { create: true }));
  if (!made) return false;
  for (const child of await children(source))
    if (!(await copyTo(child, made, child.name, copied, `${rest}/${child.name}`))) return false;
  return true;
}

async function cleared(
  source: Handle,
  made: Handle | undefined,
  dir: Dir,
  copied: ReadonlyMap<string, Copied>,
  rest = ''
): Promise<boolean> {
  const was = copied.get(rest);
  if (source.kind === 'file') {
    const copy = await fileOf(made);
    const file = await fileOf(source);
    if (!file) return true;
    if (!was || file.size !== was[1] || file.lastModified !== was[2]) return false;
    if (!copy || (copy.size === 0 && file.size > 0)) return false;
    await remove(dir, source.name);
    return true;
  }
  let all = was !== undefined && was[1] === undefined;
  for (const child of await children(source)) {
    const other = await entry(asDir(made), child.name);
    if (!(await cleared(child, other, source, copied, `${rest}/${child.name}`))) all = false;
  }
  return all && removeEmpty(dir, source.name);
}

interface Leg {
  folder: Dir;
  record: CutRename;
  save(change: Partial<CutRename>): Promise<void>;
  from: string;
  to: string;
}

async function overwritten({ folder, from, to, save }: Leg): Promise<boolean> {
  const [old, now] = [
    await fileOf(await entry(await folderOf(folder, from), baseOf(from))),
    await fileOf(await entry(await folderOf(folder, to), baseOf(to))),
  ];
  if (!old || !now || !(await sameBytes(old, now).catch(unreadable))) return false;
  await save({ phase: 'remove', copied: [['', old.size, old.lastModified]] });
  return true;
}

async function copiedAgain({ folder, from, to, save }: Leg): Promise<boolean> {
  const source = await entry(await folderOf(folder, from), baseOf(from));
  const target = await folderOf(folder, to);
  const copied: Copied[] = [];
  if (!source || !target || !(await copyTo(source, target, baseOf(to), copied))) return false;
  await save({ phase: 'remove', copied });
  return true;
}

async function sourceGone({ folder, record, from, to }: Leg): Promise<boolean> {
  const dir = await folderOf(folder, from);
  const source = await entry(dir, baseOf(from));
  if (!dir || !source) return true;
  const made = await entry(await folderOf(folder, to), baseOf(to));
  return cleared(source, made, dir, new Map((record.copied ?? []).map((each) => [each[0], each])));
}

async function settled(folder: Dir, record: CutRename, store: RenameStore): Promise<boolean> {
  const save = (change: Partial<CutRename>) => store.put(Object.assign(record, change));
  for (;;) {
    const [from, to] = record.names.slice(record.leg - 1) as [string, string];
    const leg = { folder, record, save, from, to };
    if (record.phase === 'copy') {
      if (record.kind === 'file' && record.onto) {
        if (!(await overwritten(leg))) return true;
        continue;
      }
      if (!(await undone(folder, from, to, record.onto === true))) return false;
      if (record.leg === 1) return true;
      if (!(await copiedAgain(leg))) return false;
      continue;
    }
    if (!(await sourceGone(leg))) return false;
    if (record.leg === record.names.length - 1) return true;
    await save({ phase: 'copy', leg: record.leg + 1, copied: [] });
  }
}

async function namesIn(folder: Dir, { root, names }: CutRename): Promise<string[] | undefined> {
  if (await folder.isSameEntry(root)) return names;
  const below = await folder.resolve(root);
  if (below) return names.map((name) => `/${[...below, ...partsOf(name)].join('/')}`);
  const above = await root.resolve(folder);
  if (!above) return undefined;
  const inside = `/${above.join('/')}/`;
  return names.every((name) => name.startsWith(inside))
    ? names.map((name) => name.slice(inside.length - 1))
    : undefined;
}

export interface PickedRenamesOptions {
  store?: RenameStore | undefined;
  locks?: LockManagerLike | undefined;
  changed?: (() => void) | undefined;
}

interface Respelling {
  record: CutRename;
  stuck: boolean;
}

export class PickedRenames {
  readonly left: LeftRename[] = [];
  private readonly folder: Dir;
  private readonly store: RenameStore;
  private readonly locks: LockManagerLike | undefined;
  private readonly changed: () => void;
  private readonly respellings = new Map<string, Respelling>();

  constructor(folder: Dir, options: PickedRenamesOptions = {}) {
    this.folder = folder;
    this.store = options.store ?? memoryRenames();
    this.locks = options.locks ?? lockManager();
    this.changed = options.changed ?? nothing;
  }

  private locked(id: string, run: () => Promise<void>): Promise<unknown> {
    const key = `slicc-picked-rename:${id}`;
    return this.locks ? this.locks.request(key, run) : localCleanup(key, undefined, run);
  }

  private async take(id: string): Promise<() => void> {
    const [taken, over] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    this.locked(id, () => {
      taken.resolve();
      return over.promise;
    }).catch(taken.reject);
    await taken.promise;
    return over.resolve;
  }

  private async there(names: readonly string[]): Promise<string[]> {
    const found: string[] = [];
    for (const name of names)
      if (await entry(await folderOf(this.folder, name), baseOf(name))) found.push(name);
    return found;
  }

  private async leave(record: CutRename, names: readonly string[], why?: unknown): Promise<void> {
    const [from, to] = [names[0], names.at(-1)] as [string, string];
    const last = names.length > 2 && record.leg === 2 ? names.slice(1) : names.slice(0, 2);
    const left = await this.there(last).catch(() => last);
    if (left.length === 0 || (left.length === 1 && why === undefined)) return;
    this.left.push({ from, to, left });
    console.warn(
      `slicc-kernel: the rename of ${from} to ${to} in a picked folder is not complete, and ` +
        `${left.join(' and ')} ${left.length > 1 ? 'are' : 'is'} left as found` +
        (why === undefined ? '' : `: ${String(why)}`)
    );
  }

  private fresh(names: string[], kind: Handle['kind'], onto: boolean): CutRename {
    return {
      id: crypto.randomUUID(),
      at: Date.now(),
      root: this.folder,
      names,
      kind,
      ...(onto && { onto }),
      leg: 1,
      phase: 'copy',
    };
  }

  readonly recordCopy = async (step: CopyStep): Promise<CopyRecord | undefined> => {
    const { from, to, kind, onto } = step;
    const whole = this.respellings.get(`${from}\n${to}`);
    if (!whole && anySpelling(from) === anySpelling(to)) return undefined;
    const record = whole?.record ?? this.fresh([from, to], kind, onto);
    const release = whole ? nothing : await this.take(record.id);
    const last = () => record.leg === record.names.length - 1;
    let copied: Copied[] = [];
    let kept = true;
    const save = async (change: Partial<CutRename>) => {
      Object.assign(record, change);
      if (!kept) return;
      await this.store.put(record).catch(async () => {
        kept = false;
        await this.store.drop(record.id).catch(nothing);
      });
    };
    const drop = () => this.store.drop(record.id).catch(nothing);
    await save({ leg: from === record.names[0] ? 1 : 2, phase: 'copy', copied: [] });
    return {
      entry: ({ path, size, mtime }) => {
        copied.push(size === undefined ? [path] : [path, size, mtime as number]);
      },
      copied: () => save({ phase: 'remove', copied }),
      undone: async () => {
        copied = [];
        if (record.leg === 1) await drop();
      },
      moved: async () => {
        const stuck = (await this.there([from])).length > 0;
        if (stuck) await this.leave(record, record.names);
        if (stuck && whole) whole.stuck = true;
        if (stuck || last()) await drop();
        return !stuck;
      },
      release,
    };
  };

  async respell(
    source: string,
    target: string,
    aside: string,
    move: (from: string, to: string) => Promise<void>
  ): Promise<void> {
    const record = this.fresh([source, aside, target], 'directory', false);
    const release = await this.take(record.id);
    const whole = { record, stuck: false };
    const leg = async (from: string, to: string) => {
      const key = `${from}\n${to}`;
      this.respellings.set(key, whole);
      try {
        await move(from, to);
      } finally {
        this.respellings.delete(key);
      }
      if (whole.stuck) throw fsError('EBUSY', source);
    };
    try {
      await leg(source, aside);
      await leg(aside, target).catch(async (err: unknown) => {
        if (whole.stuck) throw err;
        record.names = [source, aside, source];
        await leg(aside, source).catch(async (back: unknown) => {
          if (!whole.stuck) await this.leave(record, record.names, back);
        });
        throw err;
      });
    } finally {
      release();
    }
  }

  private async cut(): Promise<{ record: CutRename; names: string[] }[]> {
    const found: { record: CutRename; names: string[] }[] = [];
    for (const record of await this.store.list()) {
      if (expired(record)) await this.store.drop(record.id);
      else {
        const names = await namesIn(this.folder, record);
        if (names) found.push({ record, names });
      }
    }
    return found.sort((a, b) => a.record.at - b.record.at);
  }

  private async resume(id: string, names: string[]): Promise<void> {
    const record = await this.store.get(id);
    if (!record) return;
    const here = { ...record, names: names.slice() };
    const store = {
      ...this.store,
      put: (now: CutRename) => this.store.put({ ...now, names: record.names }),
    };
    try {
      if (!(await settled(this.folder, here, store))) await this.leave(here, names);
      await this.store.drop(id);
    } catch (err) {
      await this.leave(here, names, err);
    } finally {
      this.changed();
    }
  }

  async recover(gate: PrivateRename): Promise<void> {
    const cut = await this.cut();
    if (cut.length === 0) return;
    const names = cut.flatMap((each) => each.names).map(anySpelling);
    void gate
      .exclusive(new PrivatePaths(names, false, true), async () => {
        for (const { record, names: at } of cut)
          await this.locked(record.id, () => this.resume(record.id, at));
      })
      .catch((err: unknown) =>
        console.warn(`slicc-kernel: a cut-off rename waits: ${String(err)}`)
      );
  }
}

export const listingOf = (dir: string) => joinName(dir, '\0');

export function asideOf(source: string, target: string): string {
  const short = [...baseOf(target)].slice(0, 40).join('');
  return joinName(parentOf(source), `.${short}.${crypto.randomUUID().slice(0, 8)}`);
}
