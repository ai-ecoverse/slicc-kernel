const fail = (code, message = code) => Object.assign(new Error(message), { code });

const names = (path) => path.split('/').filter(Boolean);

export function memoryHost(serveHostfsPort, { checked = true } = {}) {
  let made = 0;
  const directory = () => ({ key: `d${++made}`, entries: new Map() });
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
  const attrOf = (node) => ({
    kind: 'directory',
    size: 0,
    mtime: 0,
    mode: 0o40777,
    ...(checked ? { directoryKey: node.key } : {}),
  });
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
    statfs: () => ({ bsize: 4096, blocks: 1024, bfree: 1024 }),
  };
  const host = {
    calls,
    keyOf: (path) => at(path).key,
    list: (path) => [...at(path).entries.keys()].sort(),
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
      const capabilities = checked ? { checkedMkdir: true } : {};
      const transport = {
        capabilities,
        token: `memory-${number}`,
        maxIo: 1024 * 1024,
        async call(op, body = {}) {
          calls.push({ connection: number, op, ...body });
          if (!ops[op]) throw fail('ENOSYS', op);
          const change = op === 'mkdir' && armed.get(body.path);
          if (change) {
            armed.delete(body.path);
            change();
          }
          return ops[op](body);
        },
        read: async () => {
          throw fail('EIO', 'no files here');
        },
        write: async () => {
          throw fail('EIO', 'no files here');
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
