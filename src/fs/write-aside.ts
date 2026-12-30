import { openAccess } from './open-access.ts';
import type { LockManagerLike } from './remote.ts';
import { fsError } from './types.ts';

export const IN_PLACE_BYTES = 64 * 1024;
const PART = 4 * 1024 * 1024;
const BUSY_MS = [5, 10, 20, 40, 80];
const BUSY = new Set(['NotReadableError', 'NoModificationAllowedError', 'InvalidStateError']);
const GONE: Readonly<Record<string, string>> = {
  NotFoundError: 'ENOENT',
  TypeMismatchError: 'EISDIR',
};
const FOLDER_TRIES = 3;
const SOURCE_TRIES = 4;
const CHANGED = Symbol('changed');
const FOLDER_GONE = new Set(['NotFoundError', 'UnknownError']);

interface Access {
  write(bytes: Uint8Array, options: { at: number }): number;
  truncate(size: number): void;
  flush(): void;
  close(): void;
  getSize(): number;
}

type SyncFile = FileSystemFileHandle & {
  createSyncAccessHandle(): Promise<Access>;
  move(parent: FileSystemDirectoryHandle, name: string): Promise<void>;
};

export interface Place {
  dir: FileSystemDirectoryHandle;
  name: string;
}

export interface Source {
  size: number;
  part(from: number, to: number): Promise<Uint8Array> | Uint8Array;
  again?(): Promise<void>;
}

export interface AsideHost {
  locks: LockManagerLike | undefined;
  folder(again: boolean): Promise<FileSystemDirectoryHandle>;
  again?: (<T>(op: () => Promise<T>) => Promise<T>) | undefined;
}

export interface AsideSteps {
  ready?: (() => Promise<void>) | undefined;
  shown<T>(op: () => Promise<T>): Promise<T>;
  step(): void;
}

export function bytesSource(content: Uint8Array | string): Source {
  const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
  return { size: bytes.length, part: (from, to) => bytes.subarray(from, to) };
}

export function fileSource(
  file: File,
  now: () => Promise<File>,
  shown: AsideSteps['shown'] = (op) => op()
): Source {
  let seen = file;
  let was = { size: file.size, lastModified: file.lastModified };
  return {
    get size() {
      return was.size;
    },
    again: () =>
      shown(async () => {
        seen = await now();
        was = { size: seen.size, lastModified: seen.lastModified };
      }),
    part: (from, to) =>
      shown(async () => {
        const { size, lastModified } = await now();
        if (size !== was.size || lastModified !== was.lastModified)
          throw Object.assign(new DOMException(`${file.name} has changed`, 'NotReadableError'), {
            [CHANGED]: true,
          });
        return new Uint8Array(await seen.slice(from, to).arrayBuffer());
      }),
  };
}

interface Reading {
  mode: 'shared' | 'exclusive';
  done: Promise<void>;
}

export class ReadGate {
  private readonly queues = new Map<string, Reading[]>();

  async run<T>(path: string, mode: Reading['mode'], op: () => Promise<T>): Promise<T> {
    const before = this.queues.get(path) ?? [];
    const { promise, resolve } = Promise.withResolvers<void>();
    const mine = { mode, done: promise };
    this.queues.set(path, [...before, mine]);
    try {
      for (const other of before)
        if (mode === 'exclusive' || other.mode === 'exclusive') await other.done;
      return await op();
    } finally {
      const left = (this.queues.get(path) as Reading[]).filter((each) => each !== mine);
      if (left.length > 0) this.queues.set(path, left);
      else this.queues.delete(path);
      resolve();
    }
  }
}

const nameOf = (err: unknown) => (err as { name?: unknown } | null)?.name as string;
const full = () =>
  Object.assign(new Error('the file system took no more bytes'), { code: 'ENOSPC' });

async function patient<T>(name: string, op: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await op();
    } catch (err) {
      if (!BUSY.has(nameOf(err))) throw err;
      const delay = BUSY_MS[attempt];
      if (delay === undefined) throw fsError('EBUSY', name);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

export function gone(err: unknown, path: string): unknown {
  const code = GONE[nameOf(err)];
  return code === undefined ? err : fsError(code, path);
}

const placed = ({ dir, name }: Place) => dir.getFileHandle(name);

export class WriteAside {
  private readonly host: AsideHost;
  private readonly id = crypto.randomUUID();
  private announced: Promise<void> | undefined;
  private count = 0;

  constructor(host: AsideHost) {
    this.host = host;
  }

  again<T>(op: () => Promise<T>): Promise<T> {
    return this.host.again ? this.host.again(op) : op();
  }

  async whole(place: Place, source: Source, steps: AsideSteps): Promise<void> {
    for (let tries = 1; ; tries++) {
      try {
        return await this.again(() => this.wholeOnce(place, source, steps));
      } catch (err) {
        const changed = (err as { [CHANGED]?: true } | null)?.[CHANGED] === true;
        if (!changed || !source.again || tries >= SOURCE_TRIES) throw err;
        await source.again();
      }
    }
  }

  private async wholeOnce(place: Place, source: Source, steps: AsideSteps): Promise<void> {
    const file = (await placed(place)) as SyncFile;
    const { size } = await file.getFile();
    if (source.size === 0 || (size === 0 && source.size <= IN_PLACE_BYTES)) {
      const bytes = await source.part(0, source.size);
      if (await steps.shown(() => this.inPlace(file, bytes, steps))) return;
    }
    await this.aside(place, source, steps);
  }

  private async inPlace(file: SyncFile, bytes: Uint8Array, steps: AsideSteps): Promise<boolean> {
    const access = await patient(file.name, () => openAccess(file));
    try {
      if (bytes.length > 0 && access.getSize() > 0) return false;
      await steps.ready?.();
      if (bytes.length === 0) access.truncate(0);
      else this.once(access, bytes);
      access.flush();
      return true;
    } finally {
      access.close();
    }
  }

  private once(access: Access, bytes: Uint8Array): void {
    let stored = 0;
    try {
      stored = access.write(bytes, { at: 0 });
      if (stored < bytes.length) throw full();
    } finally {
      if (stored < bytes.length) access.truncate(0);
    }
  }

  private async aside(place: Place, source: Source, steps: AsideSteps): Promise<void> {
    const { file, drop } = await this.hidden();
    try {
      await this.fill(file, source, steps);
      await steps.ready?.();
      await placed(place);
      await steps.shown(() => patient(place.name, () => file.move(place.dir, place.name)));
    } catch (err) {
      await drop();
      await placed(place);
      throw err;
    }
  }

  private async fill(file: SyncFile, source: Source, steps: AsideSteps): Promise<void> {
    const access = await openAccess(file);
    try {
      for (let at = 0; at < source.size; at += PART) {
        const bytes = await source.part(at, Math.min(source.size, at + PART));
        for (let done = 0; done < bytes.length; ) {
          const n = access.write(bytes.subarray(done), { at: at + done });
          if (!(n > 0)) throw full();
          done += n;
        }
        steps.step();
      }
      access.flush();
      if (access.getSize() !== source.size) throw full();
    } finally {
      access.close();
    }
  }

  private async hidden(): Promise<{ file: SyncFile; drop: () => Promise<void> }> {
    this.announced ??= this.announce();
    await this.announced;
    const name = `${this.id}.${++this.count}`;
    for (let tries = 1; ; tries++) {
      try {
        const dir = await this.host.folder(tries > 1);
        const file = (await dir.getFileHandle(name, { create: true })) as SyncFile;
        return { file, drop: () => dir.removeEntry(name).catch(() => undefined) };
      } catch (err) {
        if (!FOLDER_GONE.has(nameOf(err)) || tries >= FOLDER_TRIES) throw err;
      }
    }
  }

  private announce(): Promise<void> {
    const { locks } = this.host;
    if (!locks) return Promise.resolve();
    return new Promise((resolve, reject) => {
      locks
        .request(`slicc-unlinked:${this.id}`, () => {
          resolve();
          return new Promise<void>(() => undefined);
        })
        .catch(reject);
    });
  }
}
