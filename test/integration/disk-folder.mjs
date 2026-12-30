const fail = (name) => {
  throw new DOMException(name, name);
};
const LONGEST = 1000;

const spelled = (name) => name.normalize('NFD').toLowerCase();

export function diskFolder({ ignoresCase = true, moves = true } = {}) {
  const key = ignoresCase ? spelled : (name) => name;
  const top = { kind: 'directory', name: '', children: new Map() };
  const calls = {};
  const count = (op) => {
    calls[op] = (calls[op] ?? 0) + 1;
  };

  const nodeAt = (path) =>
    path.reduce((node, name) => node?.children?.get(key(name)) ?? undefined, top);
  const folderAt = (path) => {
    const node = nodeAt(path);
    if (node?.kind !== 'directory') fail('NotFoundError');
    return node;
  };
  const put = (parent, name, node) => {
    parent.children.set(key(name), Object.assign(node, { name }));
  };

  class Handle {
    constructor(path) {
      this.path = path;
      this.name = path.at(-1) ?? '';
    }
    async isSameEntry(other) {
      return (
        other instanceof Handle &&
        this.kind === other.kind &&
        this.path.join('/') === other.path.join('/')
      );
    }
    async queryPermission() {
      return 'granted';
    }
  }

  class FileHandle extends Handle {
    kind = 'file';
    async getFile() {
      count('getFile');
      const node = nodeAt(this.path);
      if (node?.kind !== 'file') fail('NotFoundError');
      return new File([node.bytes], this.name, { lastModified: node.lastModified });
    }
    async createWritable({ keepExistingData = false } = {}) {
      count('createWritable');
      const node = nodeAt(this.path);
      if (node?.kind !== 'file') fail('NotFoundError');
      let bytes = keepExistingData ? node.bytes.slice() : new Uint8Array(0);
      let position = 0;
      const resize = (size) => {
        const next = new Uint8Array(size);
        next.set(bytes.subarray(0, size));
        bytes = next;
      };
      return {
        async write(data) {
          const params = data?.type ? data : { type: 'write', data };
          if (params.type === 'truncate') return resize(params.size);
          position = params.position ?? position;
          if (params.type === 'seek') return;
          const part = new Uint8Array(await new Blob([params.data]).arrayBuffer());
          if (position + part.length > bytes.length) resize(position + part.length);
          bytes.set(part, position);
          position += part.length;
        },
        seek: async (at) => {
          position = at;
        },
        truncate: async (size) => resize(size),
        close: async () => {
          const at = nodeAt(this.path);
          if (at?.kind !== 'file') fail('NotFoundError');
          Object.assign(at, { bytes, lastModified: Date.now() });
        },
        abort: async () => undefined,
      };
    }
  }

  if (moves)
    FileHandle.prototype.move = async function (...args) {
      count('move');
      const [dir, name] = typeof args[0] === 'string' ? [undefined, args[0]] : args;
      const path = [...(dir ? dir.path : this.path.slice(0, -1)), name ?? this.name];
      const from = folderAt(this.path.slice(0, -1));
      const to = folderAt(path.slice(0, -1));
      const node = nodeAt(this.path);
      if (node?.kind !== 'file') fail('NotFoundError');
      if (nodeAt(path)?.kind === 'directory') fail('InvalidModificationError');
      from.children.delete(key(this.name));
      put(to, path.at(-1), node);
      this.path = path;
      this.name = path.at(-1);
    };

  class DirectoryHandle extends Handle {
    kind = 'directory';
    entry(name, kind, create) {
      if (name === '' || name === '.' || name === '..' || name.includes('/'))
        throw new TypeError(`invalid name: ${name}`);
      const parent = folderAt(this.path);
      const found = parent.children.get(key(name));
      if (found && found.kind !== kind) fail('TypeMismatchError');
      if (!found && !create) fail('NotFoundError');
      if ([...this.path, name].join('/').length > LONGEST) fail('InvalidStateError');
      if (!found)
        put(
          parent,
          name,
          kind === 'directory'
            ? { kind, children: new Map() }
            : { kind, bytes: new Uint8Array(0), lastModified: Date.now() }
        );
      return new (kind === 'directory' ? DirectoryHandle : FileHandle)([...this.path, name]);
    }
    async getDirectoryHandle(name, { create = false } = {}) {
      count('getDirectoryHandle');
      return this.entry(name, 'directory', create);
    }
    async getFileHandle(name, { create = false } = {}) {
      count('getFileHandle');
      return this.entry(name, 'file', create);
    }
    async removeEntry(name, { recursive = false } = {}) {
      count('removeEntry');
      const parent = folderAt(this.path);
      const found = parent.children.get(key(name));
      if (!found) fail('NotFoundError');
      if (found.children?.size && !recursive) fail('InvalidModificationError');
      parent.children.delete(key(name));
    }
    async resolve(handle) {
      count('resolve');
      const inside =
        handle instanceof Handle && this.path.every((name, i) => handle.path[i] === name);
      return inside ? handle.path.slice(this.path.length) : null;
    }
    async *values() {
      count('values');
      for (const { kind, name } of [...folderAt(this.path).children.values()])
        yield new (kind === 'directory' ? DirectoryHandle : FileHandle)([...this.path, name]);
    }
    async *keys() {
      for await (const { name } of this.values()) yield name;
    }
    async *entries() {
      for await (const child of this.values()) yield [child.name, child];
    }
    [Symbol.asyncIterator]() {
      return this.entries();
    }
  }

  const tree = (node = top) =>
    node.kind === 'file'
      ? new TextDecoder().decode(node.bytes)
      : Object.fromEntries(
          [...node.children.values()]
            .sort((a, b) => (a.name < b.name ? -1 : 1))
            .map((child) => [child.name, tree(child)])
        );
  return {
    handle: new DirectoryHandle([]),
    tree,
    calls,
    forgetCalls: () => {
      for (const op of Object.keys(calls)) delete calls[op];
    },
  };
}
