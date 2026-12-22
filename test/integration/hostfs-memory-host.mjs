const fail = (code, message = code) => Object.assign(new Error(message), { code });

const names = (path) => path.split('/').filter(Boolean);

export function memoryHost(serveHostfsPort, { checked = true, creates = false } = {}) {
  let made = 0;
  const directory = () => ({ key: `d${++made}`, entries: new Map() });
  const file = (text = '') => ({ text, ino: ++made });
  const handles = new Map();
  let nextFh = 0;
  const root = directory();
  const calls = [];
  const armed = new Map();
  const connections = [];
  const at = (path) => {
    let node = root;
    for (const name of names(path)) {
      node = node.entries.get(name);
      if (!node) throw fail('ENOENT', path);
    }
    return node;
  };
  const split = (path) => {
    const all = names(path);
    return [all.slice(0, -1).join('/'), all.at(-1)];
  };
  const attrOf = (node) =>
    node.entries
      ? {
          kind: 'directory',
          size: 0,
          mtime: 0,
          mode: 0o40777,
          ...(checked ? { directoryKey: node.key } : {}),
        }
      : {
          kind: 'file',
          size: node.text.length,
          mtime: 0,
          mode: 0o100666,
          ino: node.ino,
          etag: `${node.ino}-${node.text.length}`,
        };
  const ops = {
    stat: ({ path }) => attrOf(at(path)),
    list: ({ path }) => ({
      entries: [...at(path).entries].map(([name, node]) => ({ name, attr: attrOf(node) })),
    }),
    mkdir({ path, parent }) {
      const [dir, name] = split(path);
      const into = at(dir);
      if (parent !== undefined && into.key !== parent) throw fail('ESTALE', path);
      if (into.entries.has(name)) throw fail('EEXIST', path);
      into.entries.set(name, directory());
      return {};
    },
    open({ path, create, exclusive, parent }) {
      const [dir, name] = split(path);
      const into = at(dir);
      if (parent !== undefined && (!creates || into.key !== parent)) throw fail('ESTALE', path);
      let node = into.entries.get(name);
      if (node && create && exclusive) throw fail('EEXIST', path);
      const created = !node;
      if (!node) {
        if (!create) throw fail('ENOENT', path);
        node = file();
        into.entries.set(name, node);
      }
      handles.set(++nextFh, node);
      return { fh: nextFh, attr: attrOf(node), created };
    },
    release({ fh }) {
      handles.delete(fh);
      return {};
    },
    setattr: () => ({}),
    statfs: () => ({ bsize: 4096, blocks: 1024, bfree: 1024 }),
  };
  const host = {
    calls,
    keyOf: (path) => at(path).key,
    list: (path) => [...at(path).entries.keys()].sort(),
    text: (path) => at(path).text,
    held: () => handles.size,
    write(path, text) {
      const [dir, name] = split(path);
      at(dir).entries.set(name, file(text));
    },
    make(path) {
      ops.mkdir({ path });
    },
    replace(path) {
      const [dir, name] = split(path);
      const into = at(dir);
      into.entries.set(`${name}-old`, into.entries.get(name));
      into.entries.set(name, directory());
    },
    before(path, change) {
      armed.set(path, change);
    },
    connection(number) {
      return connections[number];
    },
    grant() {
      const number = connections.length;
      const { port1, port2 } = new MessageChannel();
      const opened = Promise.withResolvers();
      let end = () => {};
      const capabilities = {
        ...(checked ? { checkedMkdir: true } : {}),
        ...(creates ? { checkedCreate: true } : {}),
      };
      const transport = {
        capabilities,
        token: `memory-${number}`,
        maxIo: 1024 * 1024,
        async call(op, body = {}) {
          calls.push({ connection: number, op, ...body });
          if (!ops[op]) throw fail('ENOSYS', op);
          const change = (op === 'mkdir' || op === 'open') && armed.get(body.path);
          if (change) {
            armed.delete(body.path);
            change();
          }
          return ops[op](body);
        },
        read: async (fh, offset, size) => {
          const node = handles.get(fh);
          if (!node) throw fail('EBADF', String(fh));
          return new TextEncoder().encode(node.text).slice(offset, offset + size);
        },
        write: async (fh, offset, bytes) => {
          const node = handles.get(fh);
          if (!node) throw fail('EBADF', String(fh));
          const text = node.text.padEnd(offset, '\0');
          const added = new TextDecoder().decode(bytes);
          node.text = text.slice(0, offset) + added + text.slice(offset + added.length);
        },
        watch: (signal, _onEvent, onOpen) =>
          new Promise((resolve) => {
            end = resolve;
            signal.addEventListener('abort', resolve, { once: true });
            onOpen();
            opened.resolve();
          }),
      };
      const stop = serveHostfsPort(port2, transport);
      connections.push({ opened: opened.promise, drop: () => end(), stop });
      return { port: port1, token: transport.token, capabilities };
    },
    close() {
      for (const { stop } of connections) stop();
    },
  };
  return host;
}
