import { DRIVER_PROTOCOL } from '../../src/mount/protocol.ts';

const fail = (code, message = code) => Object.assign(new Error(message), { code });

const names = (path) => path.split('/').filter(Boolean);

export function memoryHost(
  serveHostfsPort,
  {
    checked = true,
    creates = false,
    binds = false,
    numbered = false,
    fields,
    folders = {},
    keepsModes = false,
    inodes = true,
    ranges = false,
  } = {}
) {
  let made = 0;
  const { takes = false, refuses = false, reports = false, umask = 0, chmods } = folders;
  const directory = (mode = 0o777) => ({
    key: `d${++made}`,
    ino: made,
    entries: new Map(),
    mode: mode & ~umask,
  });
  const file = (text = '', mode = 0o666) => ({ text, mode, ino: ++made });
  const refuseWrite = (node, path) => {
    if (keepsModes && node.text !== undefined && !(node.mode & 0o200)) throw fail('EACCES', path);
  };
  const handles = new Map();
  let nextFh = 0;
  const root = directory();
  const calls = [];
  const armed = new Map();
  let hook = () => {};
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
          mode: 0o40000 | node.mode,
          ...(checked ? { directoryKey: node.key } : {}),
          ...(numbered ? { ino: node.ino } : {}),
        }
      : {
          kind: 'file',
          size: node.text.length,
          mtime: 0,
          mode: 0o100000 | node.mode,
          ...(inodes ? { ino: node.ino } : {}),
          etag: `${node.ino}-${node.text.length}`,
        };
  const ops = {
    stat: ({ path }) => attrOf(at(path)),
    list: ({ path }) => ({
      entries: [...at(path).entries].map(([name, node]) => ({ name, attr: attrOf(node) })),
    }),
    mkdir({ path, parent, mode }) {
      if (refuses && mode !== undefined) throw fail('ENOTSUP', path);
      const [dir, name] = split(path);
      const into = at(dir);
      if (parent !== undefined && into.key !== parent) throw fail('ESTALE', path);
      if (into.entries.has(name)) throw fail('EEXIST', path);
      const node = directory(takes ? mode : undefined);
      node.mode |= into.mode & 0o2000;
      into.entries.set(name, node);
      return reports ? { attr: attrOf(node) } : {};
    },
    open({ path, create, exclusive, parent, mode, ...rest }) {
      const asked = Object.keys({ ...rest, ...(mode !== undefined && { mode }) });
      if (parent !== undefined && fields && asked.some((name) => !fields.includes(name)))
        throw fail('ENOTSUP', path);
      const [dir, name] = split(path);
      const into = at(dir);
      if (parent !== undefined && (!creates || into.key !== parent)) throw fail('ESTALE', path);
      let node = into.entries.get(name);
      if (node && create && exclusive) throw fail('EEXIST', path);
      const created = !node;
      if (!node) {
        if (!create) throw fail('ENOENT', path);
        node = file('', mode);
        into.entries.set(name, node);
      } else if (rest.write) refuseWrite(node, path);
      handles.set(++nextFh, node);
      return { fh: nextFh, attr: attrOf(node), created };
    },
    release({ fh }) {
      handles.delete(fh);
      return {};
    },
    setattr({ path, mode, size, directory }) {
      const node = at(path);
      if (directory !== undefined && node.key !== directory) throw fail('ESTALE', path);
      if (size !== undefined) {
        refuseWrite(node, path);
        node.text = node.text.padEnd(size, '\0').slice(0, size);
      }
      if (mode !== undefined) node.mode = mode & 0o7777;
      return {};
    },
    rename({ from, to }) {
      const node = at(from);
      const [dir, name] = split(from);
      const [toDir, toName] = split(to);
      const into = at(toDir);
      at(dir).entries.delete(name);
      into.entries.set(toName, node);
      return {};
    },
    rmdir({ path }) {
      if (at(path).entries.size > 0) throw fail('ENOTEMPTY', path);
      return ops.unlink({ path });
    },
    unlink({ path }) {
      at(path);
      host.remove(path);
      return {};
    },
    statfs: () => ({ bsize: 4096, blocks: 1024, bfree: 1024 }),
  };
  const host = {
    calls,
    keyOf: (path) => at(path).key,
    list: (path) => [...at(path).entries.keys()].sort(),
    text: (path) => at(path).text,
    mode: (path) => (at(path).mode & 0o7777).toString(8),
    held: () => handles.size,
    write(path, text) {
      const [dir, name] = split(path);
      at(dir).entries.set(name, file(text));
    },
    make(path) {
      ops.mkdir({ path });
    },
    remove(path) {
      const [dir, name] = split(path);
      at(dir).entries.delete(name);
    },
    remake(path) {
      if (path === '') return void Object.assign(root, { key: `d${++made}`, mode: 0o777 });
      const { ino } = at(path);
      const [dir, name] = split(path);
      at(dir).entries.set(name, { ...directory(), ino });
    },
    replace(path) {
      if (path === '') return void Object.assign(root, { ...directory(), entries: root.entries });
      const [dir, name] = split(path);
      const into = at(dir);
      into.entries.set(`${name}-old`, into.entries.get(name));
      into.entries.set(name, directory());
    },
    rekey(path) {
      at(path).key = `d${++made}`;
    },
    before(path, change) {
      armed.set(path, change);
    },
    chmod(path, mode) {
      at(path).mode = mode;
    },
    during(next) {
      hook = next;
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
        ...(binds ? { checkedChmod: true } : {}),
        ...(ranges ? { ranges: true } : {}),
        ...(chmods === undefined ? {} : { chmod: chmods }),
      };
      const transport = {
        capabilities,
        token: `memory-${number}`,
        maxIo: 1024 * 1024,
        async call(op, body = {}) {
          calls.push({ connection: number, op, ...body });
          await hook({ op, connection: number, ...body });
          if (!ops[op]) throw fail('ENOSYS', op);
          const change = (op === 'mkdir' || op === 'open') && armed.get(body.path);
          if (change) {
            armed.delete(body.path);
            change();
          }
          const answer = ops[op](body);
          await hook({ op: `${op} done`, ...body });
          return answer;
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
          await hook({ op: 'write' });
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

export function driverClient(port) {
  const waiting = new Map();
  const invalidated = [];
  let hello;
  let next = 0;
  port.addEventListener('message', ({ data }) => {
    if (data.hello) hello(data.hello);
    else if (data.invalidate) invalidated.push(data.invalidate);
    else waiting.get(data.id)?.(data);
  });
  port.start?.();
  return {
    invalidated,
    hello: () =>
      new Promise((resolve) => {
        hello = resolve;
        port.postMessage({
          hello: { protocol: DRIVER_PROTOCOL, mount: { source: 'project', options: {} } },
        });
      }),
    ask: (request) =>
      new Promise((resolve) => {
        const id = ++next;
        waiting.set(id, (reply) => {
          waiting.delete(id);
          resolve(reply);
        });
        port.postMessage({ id, ...request });
      }),
  };
}
