import { MemoryBudget } from '../fs/memory-budget.ts';
import type { FileStamp } from '../fs/rename-cleanup.ts';
import { snapshotPart } from '../fs/snapshot-part.ts';

type Handle = MemoryFile | MemoryDirectory;

const fail = (name: string): never => {
  throw new DOMException(name, name);
};

function valid(name: string): void {
  if (name === '' || name === '.' || name === '..' || name.includes('/')) {
    throw new TypeError(`invalid name: ${name}`);
  }
}

const CHUNK = 1024 * 1024;

function bytesOf(data: unknown): Promise<Uint8Array> | Uint8Array {
  if (typeof data === 'string') return new TextEncoder().encode(data);
  if (data instanceof Blob) return data.arrayBuffer().then((buffer) => new Uint8Array(buffer));
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return new Uint8Array(data as ArrayBuffer);
}

interface WriteParams {
  type: 'write' | 'seek' | 'truncate';
  data?: unknown;
  position?: number;
  size?: number;
}

const isParams = (data: unknown): data is WriteParams =>
  ['write', 'seek', 'truncate'].includes((data as { type?: unknown } | null)?.type as string) &&
  !(data instanceof Blob);

let hole: Blob | undefined;

function zeros(length: number): Blob {
  hole ??= new Blob([new Uint8Array(CHUNK)]);
  return length === CHUNK ? hole : hole.slice(0, length);
}

class Chunks {
  blobs: Blob[];
  size: number;

  constructor(blobs: Blob[] = [], size = 0) {
    this.blobs = blobs;
    this.size = size;
  }

  private pad(index: number, length: number): void {
    const blob = this.blobs[index];
    if (!blob) this.blobs[index] = zeros(length);
    else if (blob.size < length) this.blobs[index] = new Blob([blob, zeros(length - blob.size)]);
  }

  private grow(end: number): void {
    if (end <= this.size) return;
    const last = Math.floor((end - 1) / CHUNK);
    for (let i = 0; i < last; i++) this.pad(i, CHUNK);
    this.pad(last, end - last * CHUNK);
    this.size = end;
  }

  async write(at: number, bytes: Uint8Array): Promise<void> {
    if (bytes.length === 0) return;
    const first = Math.floor(at / CHUNK);
    for (let i = 0; i < first; i++) this.pad(i, CHUNK);
    for (let done = 0; done < bytes.length; ) {
      const index = Math.floor((at + done) / CHUNK);
      const from = at + done - index * CHUNK;
      const n = Math.min(CHUNK - from, bytes.length - done);
      const view = bytes.subarray(done, done + n);
      const part = (
        view.buffer instanceof ArrayBuffer ? view : view.slice()
      ) as Uint8Array<ArrayBuffer>;
      const old = this.blobs[index];
      if (from === 0 && n >= (old?.size ?? 0)) this.blobs[index] = new Blob([part]);
      else {
        const merged = new Uint8Array(Math.max(old?.size ?? 0, from + n));
        if (old) merged.set(new Uint8Array(await old.arrayBuffer()));
        merged.set(part, from);
        this.blobs[index] = new Blob([merged]);
      }
      done += n;
    }
    this.size = Math.max(this.size, at + bytes.length);
  }

  truncate(size: number): void {
    if (size >= this.size) {
      this.grow(size);
      return;
    }
    const keep = Math.ceil(size / CHUNK);
    this.blobs.length = keep;
    if (keep > 0)
      this.blobs[keep - 1] = (this.blobs[keep - 1] as Blob).slice(0, size - (keep - 1) * CHUNK);
    this.size = size;
  }
}

const identities = new WeakMap<object, string>();

function entryId(handle: object): string {
  let id = identities.get(handle);
  if (!id) {
    id = crypto.randomUUID();
    identities.set(handle, id);
  }
  return id;
}

class MemoryFile {
  async getUniqueId(): Promise<string> {
    return entryId(this);
  }
  readonly kind = 'file';
  version = 0;
  name: string;
  parent: MemoryDirectory;
  data = new Chunks();
  writers = 0;
  pending: (() => void) | undefined;
  private removed = false;
  private staging = new Set<() => void>();

  remove(): void {
    this.removed = true;
    this.pending = undefined;
    for (const done of this.staging) done();
    this.parent.budget?.resize(this.data.size, 0);
    this.data = new Chunks();
    this.parent.budget?.entry(-1);
  }
  lastModified = Date.now();

  constructor(name: string, parent: MemoryDirectory) {
    this.name = name;
    this.parent = parent;
  }

  async getFile(): Promise<File> {
    if (this.parent.removed || this.parent.children.get(this.name) !== this) fail('NotFoundError');
    return Object.assign(
      new File(this.data.blobs, this.name, { lastModified: this.lastModified }),
      { sliccVersion: this.version }
    );
  }

  async createWritable({ keepExistingData = false } = {}) {
    if (this.removed) fail('NotFoundError');
    const next = keepExistingData ? new Chunks([...this.data.blobs], this.data.size) : new Chunks();
    let position = 0;
    const budget = this.parent.budget;
    let reserved = next.size;
    budget?.resize(0, reserved);
    let ended = false;
    let aborted = false;
    let counted = true;
    const release = (kept: boolean) => {
      if (!counted) return;
      counted = false;
      this.staging.delete(stop);
      if (--this.writers > 0 && !kept) return;
      const pending = this.pending;
      this.pending = undefined;
      if (!kept) pending?.();
    };
    const stop = () => {
      if (aborted) return;
      aborted = true;
      if (!ended) budget?.resize(reserved, 0);
      ended = true;
      release(false);
    };
    this.staging.add(stop);
    this.writers++;
    const reserve = (size: number) => {
      if (budget && (ended || this.removed)) fail('NotFoundError');
      budget?.resize(reserved, size);
      reserved = size;
    };
    const truncate = (size: number) => {
      reserve(size);
      next.truncate(size);
    };
    const put = async (data: unknown) => {
      const bytes = await bytesOf(data);
      reserve(Math.max(next.size, position + bytes.length));
      await next.write(position, bytes);
      position += bytes.length;
    };
    return {
      write: async (data: unknown) => {
        if (!isParams(data)) return put(data);
        if (data.type === 'truncate') return truncate(data.size ?? 0);
        position = data.position ?? position;
        if (data.type === 'write') await put(data.data);
      },
      seek: async (at: number) => {
        position = at;
      },
      truncate: async (size: number) => truncate(size),
      close: async () => {
        if ((budget && ended) || aborted || this.removed) fail('NotFoundError');
        budget?.resize(this.data.size, 0);
        ended = true;
        this.data = next;
        this.version++;
        this.lastModified = Date.now();
        release(true);
      },
      abort: async () => stop(),
    };
  }

  async move(parent: MemoryDirectory, name: string): Promise<void> {
    valid(name);
    const old = parent.children.get(name);
    if (old?.kind === 'directory') fail('InvalidModificationError');
    if (old && old !== this) old.remove();
    this.parent.children.delete(this.name);
    this.name = name;
    this.parent = parent;
    parent.children.set(name, this);
  }
}

const unlimited = new WeakSet<object>();

class MemoryDirectory {
  async getUniqueId(): Promise<string> {
    return entryId(this);
  }
  readonly freeDirectoryIds = true;
  readonly kind = 'directory';
  name: string;
  parent: MemoryDirectory | null;
  readonly children = new Map<string, Handle>();
  removed = false;

  readonly budget: MemoryBudget | undefined;

  constructor(name: string, parent: MemoryDirectory | null, budget = parent?.budget) {
    this.budget = budget;
    if (!budget) unlimited.add(this);
    this.name = name;
    this.parent = parent;
  }

  private present(): void {
    if (this.removed) fail('NotFoundError');
  }

  directoryIdAt(path: string): string | undefined {
    let dir: MemoryDirectory = this;
    if (dir.removed) return undefined;
    for (const name of path.split('/').filter(Boolean)) {
      const child = dir.children.get(name);
      if (child?.kind !== 'directory' || child.removed) return undefined;
      dir = child;
    }
    return entryId(dir);
  }

  private make(name: string, kind: Handle['kind']): Handle {
    this.budget?.entry(1);
    const child = kind === 'file' ? new MemoryFile(name, this) : new MemoryDirectory(name, this);
    this.children.set(name, child);
    return child;
  }

  async prepareExclusiveDirectory(
    name: string,
    bind: (id: string) => Promise<boolean>,
    stable: () => boolean
  ): Promise<MemoryDirectory | undefined> {
    this.present();
    valid(name);
    if (this.children.has(name)) return undefined;
    const child = new MemoryDirectory(name, this);
    if (!(await bind(entryId(child)))) return undefined;
    this.present();
    if (this.children.has(name) || !stable()) return undefined;
    this.budget?.entry(1);
    this.children.set(name, child);
    return child;
  }

  async copyFileExclusive(name: string, file: File): Promise<MemoryFile | undefined> {
    this.present();
    valid(name);
    if (this.children.has(name)) return undefined;
    this.budget?.resize(0, file.size);
    let published = false;
    try {
      const data = new Chunks();
      for (let at = 0; at < file.size; at += CHUNK) {
        const bytes = await snapshotPart(file, at, CHUNK);
        await data.write(at, bytes);
      }
      this.present();
      if (this.children.has(name)) return undefined;
      const claimed = this.make(name, 'file') as MemoryFile;
      claimed.data = data;
      published = true;
      return claimed;
    } finally {
      if (!published) this.budget?.resize(file.size, 0);
    }
  }

  async discardEmptyClaim(name: string, claim: Handle): Promise<void> {
    this.present();
    valid(name);
    this.unclaim(name, claim);
  }

  private unclaim(name: string, claim: Handle): void {
    if (
      this.removed ||
      this.children.get(name) !== claim ||
      (claim.kind === 'directory' ? claim.children.size : claim.data.size) !== 0
    )
      return;
    if (claim.kind === 'file' && claim.writers > 0) {
      claim.pending = () => this.unclaim(name, claim);
      return;
    }
    this.children.delete(name);
    claim.remove();
  }

  async createExclusiveChild(name: string, kind: Handle['kind']): Promise<Handle | undefined> {
    this.present();
    valid(name);
    return this.children.has(name) ? undefined : this.make(name, kind);
  }

  async getDirectoryHandle(name: string, { create = false } = {}): Promise<MemoryDirectory> {
    this.present();
    valid(name);
    const found = this.children.get(name);
    if (found?.kind === 'file') fail('TypeMismatchError');
    if (found) return found as MemoryDirectory;
    if (!create) fail('NotFoundError');
    return this.make(name, 'directory') as MemoryDirectory;
  }

  async getFileHandle(name: string, { create = false } = {}): Promise<MemoryFile> {
    this.present();
    valid(name);
    const found = this.children.get(name);
    if (found?.kind === 'directory') fail('TypeMismatchError');
    if (found) return found as MemoryFile;
    if (!create) fail('NotFoundError');
    return this.make(name, 'file') as MemoryFile;
  }

  async removeEntry(
    name: string,
    {
      recursive = false,
      sliccExpectedHandle,
      sliccExpectedFile,
    }: {
      recursive?: boolean;
      sliccExpectedHandle?: Handle;
      sliccExpectedFile?: FileStamp;
    } = {}
  ): Promise<void> {
    this.present();
    valid(name);
    const found = this.children.get(name);
    if (!found) return fail('NotFoundError');
    if (sliccExpectedHandle && sliccExpectedHandle !== found)
      return fail('InvalidModificationError');
    if (
      sliccExpectedFile &&
      (found.kind !== 'file' ||
        found.data.size !== sliccExpectedFile.size ||
        found.lastModified !== sliccExpectedFile.lastModified ||
        (sliccExpectedFile.sliccVersion !== undefined &&
          found.version !== sliccExpectedFile.sliccVersion))
    )
      return fail('InvalidModificationError');
    if (found.kind === 'directory' && found.children.size > 0 && !recursive) {
      fail('InvalidModificationError');
    }
    this.children.delete(name);
    found.remove();
  }

  async resolve(handle: Handle): Promise<string[] | null> {
    const names: string[] = [];
    for (let at: Handle | null = handle; at !== this; at = at.parent) {
      if (!at || (at.kind === 'directory' && at.removed)) return null;
      names.unshift(at.name);
    }
    return names;
  }

  remove(): void {
    this.removed = true;
    for (const child of this.children.values()) child.remove();
    if (this.budget) {
      this.children.clear();
      if (this.parent) this.budget.entry(-1);
    }
  }

  async *keys(): AsyncGenerator<string> {
    this.present();
    for (const name of [...this.children.keys()]) yield name;
  }

  async *values(): AsyncGenerator<Handle> {
    for (const handle of [...this.children.values()]) yield handle;
  }

  async *entries(): AsyncGenerator<[string, Handle]> {
    for (const entry of [...this.children]) yield entry;
  }

  async move(parent: MemoryDirectory, name: string): Promise<void> {
    valid(name);
    if (parent.children.has(name)) fail('InvalidModificationError');
    this.parent?.children.delete(this.name);
    this.name = name;
    this.parent = parent;
    parent.children.set(name, this);
  }
}

export function leaseMemoryRoot() {
  const budget = new MemoryBudget();
  const dir = new MemoryDirectory('', null, budget);
  return {
    root: dir as unknown as FileSystemDirectoryHandle,
    clear() {
      dir.remove();
      budget.close();
    },
  };
}

export function memoryRoot(): FileSystemDirectoryHandle {
  return new MemoryDirectory('', null) as unknown as FileSystemDirectoryHandle;
}

export function isMemoryRoot(handle: FileSystemDirectoryHandle): boolean {
  return (handle as unknown) instanceof MemoryDirectory;
}

export function isUnlimited(handle: FileSystemDirectoryHandle): boolean {
  return unlimited.has(handle);
}
