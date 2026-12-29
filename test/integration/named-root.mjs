const fail = (name) => {
  throw new DOMException(name, name);
};
let clock = 0;
const stamp = () => Date.now() + (++clock % 1000) / 1000;
export function namedStore({ locks = true } = {}) {
  return { top: { kind: 'directory', children: new Map() }, locks: locks ? new Map() : undefined };
}
const parts = (path) => path.split('/').filter(Boolean);
export const nodeAt = (store, path) =>
  parts(path).reduce((node, name) => node?.children?.get(name), store.top);
export function putNode(store, path, node) {
  const names = parts(path);
  const name = names.pop();
  nodeAt(store, names.join('/')).children.set(name, node);
}
export const fileNode = (text) => ({
  kind: 'file',
  bytes: typeof text === 'string' ? new TextEncoder().encode(text) : new Uint8Array(text),
  mtime: stamp(),
});
export const dirNode = () => ({ kind: 'directory', children: new Map() });

function lock(store, path, kind) {
  if (!store.locks) return () => {};
  for (const [at, held] of store.locks)
    if (
      held.size &&
      (at === path ||
        (kind === 'exclusive' && at.startsWith(`${path}/`)) ||
        path.startsWith(`${at}/`))
    )
      if (at !== path || kind === 'exclusive' || [...held].some((one) => one.kind !== kind))
        fail('NoModificationAllowedError');
  const mine = { kind };
  const all = store.locks.get(path) ?? new Set();
  store.locks.set(path, all.add(mine));
  return () => {
    all.delete(mine);
    if (!all.size) store.locks.delete(path);
  };
}

export function namedRoot(store, step = async () => {}) {
  const join = (a, b) => (a === '/' ? `/${b}` : `${a}/${b}`);
  const valid = (name) => {
    if (!name || name === '.' || name === '..' || name.includes('/'))
      throw new TypeError(`invalid name ${name}`);
  };
  const fileAt = (path) => {
    const node = nodeAt(store, path);
    if (!node) fail('NotFoundError');
    if (node.kind !== 'file') fail('TypeMismatchError');
    return node;
  };
  const reader = (path, size, mtime, from, to, type) => {
    const read = async () => {
      await step(`read ${path}`);
      const node = nodeAt(store, path);
      if (node?.kind !== 'file' || node.mtime !== mtime) fail('NotReadableError');
      return node.bytes.slice(from, to).buffer;
    };
    const blob = new Blob([new Uint8Array(to - from)]);
    return Object.assign(blob, {
      arrayBuffer: read,
      bytes: async () => new Uint8Array(await read()),
      text: async () => new TextDecoder().decode(await read()),
      stream: () =>
        new ReadableStream({
          async start(c) {
            c.enqueue(new Uint8Array(await read()));
            c.close();
          },
        }),
      slice: (a = 0, b = to - from) =>
        reader(path, size, mtime, Math.min(from + a, to), Math.min(from + b, to), type),
    });
  };
  class Entry {
    constructor(path) {
      this.path = path;
    }
    get name() {
      return this.path.slice(this.path.lastIndexOf('/') + 1);
    }
    async isSameEntry(other) {
      return this.kind === other.kind && this.path === other.path;
    }
  }
  class FileHandle extends Entry {
    kind = 'file';
    async getFile() {
      await step(`getFile ${this.path}`);
      const { bytes, mtime } = fileAt(this.path);
      const file = reader(this.path, bytes.length, mtime, 0, bytes.length);
      Object.defineProperties(file, {
        name: { value: this.name },
        lastModified: { value: Math.floor(mtime) },
      });
      return file;
    }
    async createWritable({ keepExistingData = false } = {}) {
      const { path } = this;
      await step(`createWritable ${path}`);
      const free = lock(store, path, 'siloed');
      let bytes;
      try {
        bytes = keepExistingData ? fileAt(path).bytes : fileAt(path).bytes.slice(0, 0);
      } catch (e) {
        free();
        throw e;
      }
      let at = 0;
      const size = (n) => {
        const next = new Uint8Array(n);
        next.set(bytes.subarray(0, n));
        bytes = next;
      };
      const put = async (data) => {
        const add =
          typeof data === 'string'
            ? new TextEncoder().encode(data)
            : data instanceof Blob
              ? new Uint8Array(await data.arrayBuffer())
              : ArrayBuffer.isView(data)
                ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
                : new Uint8Array(data);
        if (at + add.length > bytes.length) size(at + add.length);
        bytes = bytes.slice();
        bytes.set(add, at);
        at += add.length;
      };
      return {
        async write(data) {
          await step(`stream.write ${path}`);
          if (!['write', 'seek', 'truncate'].includes(data?.type)) return put(data);
          if (data.type === 'truncate') return size(data.size);
          at = data.position ?? at;
          if (data.type === 'write') await put(data.data);
        },
        async seek(to) {
          at = to;
        },
        async truncate(n) {
          await step(`stream.truncate ${path}`);
          size(n);
        },
        async close() {
          await step(`stream.close ${path}`);
          free();
          putNode(store, path, { kind: 'file', bytes, mtime: stamp() });
        },
        async abort() {
          free();
        },
      };
    }
    async createSyncAccessHandle({ mode = 'readwrite' } = {}) {
      await step(`createSyncAccessHandle ${this.path}`);
      const free = lock(store, this.path, mode === 'readwrite' ? 'exclusive' : mode);
      let node;
      try {
        node = fileAt(this.path);
      } catch (e) {
        free();
        throw e;
      }
      let open = true;
      const live = () => {
        if (!open) fail('InvalidStateError');
      };
      const size = (n) => {
        const next = new Uint8Array(n);
        next.set(node.bytes.subarray(0, n));
        node.bytes = next;
        node.mtime = stamp();
      };
      return {
        getSize() {
          live();
          return node.bytes.length;
        },
        read(into, { at = 0 } = {}) {
          live();
          const from = node.bytes.subarray(at, at + into.length);
          into.set(from);
          return from.length;
        },
        write(data, { at = 0 } = {}) {
          live();
          if (at + data.length > node.bytes.length) size(at + data.length);
          node.bytes = node.bytes.slice();
          node.bytes.set(data, at);
          node.mtime = stamp();
          return data.length;
        },
        truncate(n) {
          live();
          size(n);
        },
        flush() {
          live();
        },
        close() {
          if (open) free();
          open = false;
        },
      };
    }
    async move(to, name) {
      const dest =
        typeof to === 'string'
          ? join(this.path.slice(0, this.path.lastIndexOf('/')) || '/', to)
          : join(to.path, name ?? this.name);
      await step(`move ${this.path} ${dest}`);
      const one = lock(store, this.path, 'exclusive');
      let two = () => {};
      try {
        if (dest !== this.path) two = lock(store, dest, 'exclusive');
        const node = fileAt(this.path);
        if (nodeAt(store, dest)?.kind === 'directory') fail('InvalidModificationError');
        const names = parts(this.path);
        nodeAt(store, names.slice(0, -1).join('/')).children.delete(names.at(-1));
        putNode(store, dest, node);
        this.path = dest;
      } finally {
        one();
        two();
      }
    }
  }
  class DirectoryHandle extends Entry {
    kind = 'directory';
    dir() {
      const node = nodeAt(store, this.path);
      if (node?.kind !== 'directory') fail('NotFoundError');
      return node;
    }
    async get(name, kind, create) {
      valid(name);
      const path = join(this.path, name);
      await step(
        `${kind === 'file' ? 'getFileHandle' : 'getDirectoryHandle'}${create ? '+create' : ''} ${path}`
      );
      const { children } = this.dir();
      const found = children.get(name);
      if (found && found.kind !== kind) fail('TypeMismatchError');
      if (!found && !create) fail('NotFoundError');
      if (!found) children.set(name, kind === 'file' ? { ...fileNode('') } : dirNode());
      return kind === 'file' ? new FileHandle(path) : new DirectoryHandle(path);
    }
    getFileHandle(name, { create = false } = {}) {
      return this.get(name, 'file', create);
    }
    getDirectoryHandle(name, { create = false } = {}) {
      return this.get(name, 'directory', create);
    }
    async removeEntry(name, { recursive = false } = {}) {
      const path = join(this.path, name);
      await step(`removeEntry ${path}`);
      const free = lock(store, path, 'exclusive');
      try {
        const { children } = this.dir();
        const found = children.get(name);
        if (!found) fail('NotFoundError');
        if (found.children?.size && !recursive) fail('InvalidModificationError');
        children.delete(name);
      } finally {
        free();
      }
    }
    async resolve(handle) {
      if (
        handle.path !== this.path &&
        this.path !== '/' &&
        !handle.path.startsWith(`${this.path}/`)
      )
        return null;
      return parts(handle.path).slice(parts(this.path).length);
    }
    async *entries() {
      await step(`entries ${this.path}`);
      for (const [name, { kind }] of [...this.dir().children]) {
        const path = join(this.path, name);
        yield [name, kind === 'file' ? new FileHandle(path) : new DirectoryHandle(path)];
      }
    }
    async *values() {
      for await (const [, handle] of this.entries()) yield handle;
    }
    async *keys() {
      for await (const [name] of this.entries()) yield name;
    }
    [Symbol.asyncIterator]() {
      return this.entries();
    }
  }
  return new DirectoryHandle('/');
}
