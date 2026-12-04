const params = new URL(self.location.href).searchParams,
  key = params.get('key'),
  role = params.get('role'),
  dir = params.get('dir'),
  shell = `cd ${dir} && for x in a b`,
  channel = new BroadcastChannel('survivor-probes:' + key),
  ctx = role + ':' + crypto.randomUUID().slice(0, 8),
  clock = () => Math.round((performance.timeOrigin + performance.now()) * 100) / 100,
  exact = new Set([dir, dir + '/a', dir + '/b', dir + '/a/lib', dir + '/b/lib']),
  NAMES = new Set(['a', 'b', 'lib']);
let seq = 0;
const emit = (kind, fields) =>
  channel.postMessage({ ctx, role, seq: ++seq, t: clock(), kind, ...fields });

function like(wrapper, original) {
  for (const prop of ['length', 'name'])
    Object.defineProperty(wrapper, prop, Object.getOwnPropertyDescriptor(original, prop));
  return wrapper;
}

function install(holder, prop, wrap) {
  const was = Object.getOwnPropertyDescriptor(holder, prop);
  if (typeof was?.value !== 'function') return false;
  Object.defineProperty(holder, prop, { ...was, value: like(wrap(was.value), was.value) });
  return true;
}

function processProbe({ key, role, dir, shell, kernel }) {
  const names = {
      2: 'EACCES',
      6: 'EAGAIN',
      8: 'EBADF',
      10: 'EBUSY',
      20: 'EEXIST',
      27: 'EINTR',
      28: 'EINVAL',
      29: 'EIO',
      31: 'EISDIR',
      32: 'ELOOP',
      44: 'ENOENT',
      54: 'ENOTDIR',
      63: 'EPERM',
      73: 'ETIMEDOUT',
    },
    calls = {
      __syscall_stat64: 0,
      __syscall_lstat64: 0,
      __syscall_newfstatat: 1,
      __syscall_faccessat: 1,
      __syscall_chdir: 0,
    },
    clock = () => Math.round((performance.timeOrigin + performance.now()) * 100) / 100;
  const scope = self;
  let pid;
  const onInit = ({ data }) => {
    if (pid !== undefined || data?.pid === undefined || !(data.sab instanceof SharedArrayBuffer))
      return;
    pid = data.pid;
    scope.removeEventListener('message', onInit);
    const cmd = [data.argv0, ...(data.args ?? [])].join(' ');
    if (data.fork || !cmd.includes(shell)) return;
    const channel = new BroadcastChannel('survivor-probes:' + key),
      ctx = role + '-proc:' + crypto.randomUUID().slice(0, 8);
    let seq = 0;
    const emit = (fields) =>
      channel.postMessage({
        ctx,
        role,
        kernel,
        seq: ++seq,
        t: clock(),
        kind: 'sys',
        pid,
        ...fields,
      });
    const wanted = (path) => path === dir || /(^|\/)[ab]$/.test(path);
    const text = (memory, at) => {
      const bytes = new Uint8Array(memory.buffer);
      let end = at;
      while (end < bytes.length && bytes[end] !== 0) end++;
      return new TextDecoder().decode(bytes.slice(at, end));
    };
    const ns = WebAssembly,
      held = Object.getOwnPropertyDescriptor(ns, 'instantiate'),
      instantiate = held.value;
    let done = false;
    const wrapper = function (source, imports, ...rest) {
      const env = imports?.env;
      if (
        done ||
        !env ||
        Object.isFrozen(env) ||
        !Object.keys(calls).some((name) => typeof env[name] === 'function')
      )
        return instantiate.call(this, source, imports, ...rest);
      done = true;
      Object.defineProperty(ns, 'instantiate', held);
      let memory = env.memory instanceof WebAssembly.Memory ? env.memory : undefined;
      for (const [name, at] of Object.entries(calls)) {
        const inner = env[name];
        if (typeof inner !== 'function') continue;
        env[name] = like((...args) => {
          const path = memory && typeof args[at] === 'number' ? text(memory, args[at]) : undefined,
            began = clock(),
            ret = inner(...args);
          if (path !== undefined && wanted(path))
            emit({
              call: name.slice(10),
              path,
              began,
              ret,
              ...(ret < 0 ? { errno: names[-ret] ?? -ret } : {}),
            });
          return ret;
        }, inner);
      }
      return instantiate.call(this, source, imports, ...rest).then((made) => {
        memory ??= Object.values(
          (made instanceof WebAssembly.Instance ? made : made.instance).exports
        ).find((value) => value instanceof WebAssembly.Memory);
        return made;
      });
    };
    Object.defineProperty(ns, 'instantiate', { ...held, value: like(wrapper, instantiate) });
  };
  scope.addEventListener('message', onInit);
}

const shapeOf = () => {
  const out = {};
  const describe = (label, holder, prop) => {
    const d = holder && Object.getOwnPropertyDescriptor(holder, prop);
    out[label] = {
      in: holder ? prop in holder : false,
      type: typeof holder?.[prop],
      ...(d
        ? {
            own: true,
            enumerable: d.enumerable,
            writable: d.writable,
            configurable: d.configurable,
            length: d.value?.length,
            name: d.value?.name,
          }
        : {}),
    };
  };
  for (const name of ['FileSystemHandle', 'FileSystemFileHandle', 'FileSystemDirectoryHandle'])
    describe(name + '.move', self[name]?.prototype, 'move');
  describe('removeEntry', FileSystemDirectoryHandle.prototype, 'removeEntry');
  describe('getDirectoryHandle', FileSystemDirectoryHandle.prototype, 'getDirectoryHandle');
  describe('locks.request', LockManager.prototype, 'request');
  describe('idb.put', IDBObjectStore.prototype, 'put');
  describe('idb.delete', IDBObjectStore.prototype, 'delete');
  describe('Atomics.notify', Atomics, 'notify');
  describe('Worker', self, 'Worker');
  out.workerName = self.Worker.name;
  out.workerLength = self.Worker.length;
  return out;
};
const before = shapeOf();

install(
  LockManager.prototype,
  'request',
  (request) =>
    function (name, ...rest) {
      if (
        typeof name !== 'string' ||
        !(name.startsWith('slicc-rename') || name.includes(':watch:')) ||
        typeof rest.at(-1) !== 'function'
      )
        return request.call(this, name, ...rest);
      const callback = rest.pop(),
        id = Math.random().toString(36).slice(2, 8),
        options = rest[0] ?? {};
      emit('lock', {
        phase: 'request',
        id,
        name,
        ...(options.ifAvailable ? { ifAvailable: true } : {}),
        ...(options.mode === 'shared' ? { shared: true } : {}),
      });
      return request.call(this, name, ...rest, (lock) => {
        emit('lock', { phase: lock ? 'granted' : 'unavailable', id, name });
        const result = callback(lock);
        if (lock)
          Promise.resolve(result).then(
            () => emit('lock', { phase: 'released', id, name }),
            () => emit('lock', { phase: 'released', id, name })
          );
        return result;
      });
    }
);

let moves = 0;
for (const name of ['FileSystemHandle', 'FileSystemFileHandle', 'FileSystemDirectoryHandle'])
  install(
    self[name].prototype,
    'move',
    (move) =>
      function (...args) {
        const id = ++moves,
          [first, second] = args;
        emit('move', {
          phase: 'start',
          id,
          name: this.name,
          handle: this.kind,
          into: typeof first === 'object' ? first?.name : undefined,
          to: typeof first === 'string' ? first : second,
        });
        const made = move.apply(this, args);
        Promise.resolve(made).then(
          () => emit('move', { phase: 'ok', id }),
          (e) => emit('move', { phase: 'error', id, error: e?.name ?? String(e) })
        );
        return made;
      }
  );

install(
  FileSystemDirectoryHandle.prototype,
  'removeEntry',
  (removeEntry) =>
    function (name, ...rest) {
      const made = removeEntry.call(this, name, ...rest);
      if (NAMES.has(name)) {
        const at = {
          op: 'remove',
          parent: this.name,
          name,
          ...(rest[0]?.recursive ? { recursive: true } : {}),
        };
        emit('dir', { ...at, phase: 'start' });
        Promise.resolve(made).then(
          () => emit('dir', { ...at, phase: 'ok' }),
          (e) => emit('dir', { ...at, phase: 'error', error: e?.name ?? String(e) })
        );
      }
      return made;
    }
);
install(
  FileSystemDirectoryHandle.prototype,
  'getDirectoryHandle',
  (getDirectoryHandle) =>
    function (name, ...rest) {
      const made = getDirectoryHandle.call(this, name, ...rest);
      if (rest[0]?.create && NAMES.has(name)) {
        const at = { op: 'create', parent: this.name, name };
        Promise.resolve(made).then(
          () => emit('dir', at),
          (e) => emit('dir', { ...at, error: e?.name ?? String(e) })
        );
      }
      return made;
    }
);

const txs = new WeakMap();
let metas = 0;
const relevant = (path) =>
  typeof path === 'string' && (exact.has(path) || path.startsWith('/.slicc-renames/'));
const below = (path) => typeof path === 'string' && path.startsWith(dir + '/');
const brief = (v) => ({
  path: v?.path,
  ...(v?.vacated ? { vacated: true } : {}),
  ...(v?.ino !== undefined ? { ino: v.ino } : {}),
  ...(v?.replayOwner ? { owner: v.replayOwner } : {}),
  ...(v?.copyCommit ? { commit: v.copyCommit.intent } : {}),
  ...(v?.rename
    ? {
        rename: {
          from: v.rename.from,
          to: v.rename.to,
          lock: v.rename.lock,
          roll: v.rename.rollForward,
          bound: v.rename.targetBound,
          cleanup: v.rename.sourceCleanup,
        },
      }
    : {}),
});
function noted(store, write, path) {
  if (store.name !== 'entries' || !(relevant(path) || below(path))) return;
  const tx = store.transaction;
  let open = txs.get(tx);
  if (!open) {
    open = { id: ++metas, writes: [], below: 0 };
    txs.set(tx, open);
    const end = (phase) => () => {
      if (open.writes.length) emit('meta', { phase, ...open });
    };
    tx.addEventListener('complete', end('complete'));
    tx.addEventListener('abort', end('abort'));
  }
  if (relevant(path)) open.writes.push(write);
  else open.below++;
}
install(
  IDBObjectStore.prototype,
  'put',
  (put) =>
    function (value, ...rest) {
      try {
        noted(this, { op: 'put', ...brief(value) }, value?.path ?? rest[0]);
      } catch {}
      return put.call(this, value, ...rest);
    }
);
install(
  IDBObjectStore.prototype,
  'delete',
  (remove) =>
    function (query, ...rest) {
      try {
        const range = query instanceof IDBKeyRange,
          path = range ? query.lower : query;
        noted(this, { op: range ? 'delete-below' : 'delete', path: String(path) }, path);
      } catch {}
      return remove.call(this, query, ...rest);
    }
);

const sabs = new WeakMap();
const asked = (path) => typeof path === 'string' && exact.has(path);
function reply(header) {
  const status = Atomics.load(header, 2),
    chunk = Atomics.load(header, 4),
    bytes = new Uint8Array(chunk);
  bytes.set(new Uint8Array(header.buffer, 96, chunk));
  if (status !== 2 && status !== 4) return { ok: true, status };
  const value = JSON.parse(new TextDecoder().decode(bytes));
  if (status === 4) return { errno: value.errno, message: value.message };
  if (Array.isArray(value))
    return { ok: true, entries: value.map((e) => (Array.isArray(e) ? e[0] : e)).slice(0, 8) };
  return {
    ok: true,
    dir: value?.isDirectory === true,
    ...(value?.ino !== undefined ? { ino: value.ino } : {}),
    ...(value?.pendingIdentity ? { pending: true } : {}),
  };
}
function answered(probe, header) {
  const id = Atomics.load(header, 1),
    req = probe.pending.get(id);
  if (!req) return;
  probe.pending.delete(id);
  try {
    emit('rep', { pid: probe.pid, id, ...req, ...reply(header) });
  } catch (e) {
    emit('rep', { pid: probe.pid, id, ...req, undecoded: String(e) });
  }
}

if (role !== 'mover') {
  install(
    Atomics,
    'notify',
    (notify) =>
      function (array, index, ...rest) {
        if (index === 7 && array?.buffer) {
          const probe = sabs.get(array.buffer);
          if (probe?.pending.size) answered(probe, array);
        }
        return notify.call(this, array, index, ...rest);
      }
  );
  const probeUrl = URL.createObjectURL(
    new Blob(
      [
        `const like = ${like};\n(${processProbe})(${JSON.stringify({ key, role, dir, shell, kernel: ctx })});\n`,
      ],
      {
        type: 'text/javascript',
      }
    )
  );
  const wrappedUrls = new Map();
  const Native = self.Worker;
  const Probed = class extends Native {
    #probe = { pid: undefined, pending: new Map() };
    constructor(url, options) {
      let wrapped = url;
      if (options?.type === 'module') {
        const source = String(url);
        wrapped = wrappedUrls.get(source);
        if (!wrapped) {
          wrapped = URL.createObjectURL(
            new Blob([`import ${JSON.stringify(probeUrl)};\nimport ${JSON.stringify(source)};\n`], {
              type: 'text/javascript',
            })
          );
          wrappedUrls.set(source, wrapped);
        }
      }
      super(wrapped, options);
      const probe = this.#probe;
      super.addEventListener('message', ({ data }) => {
        if (data?.type !== 'sync-sab-req' || !asked(data.req?.path)) return;
        probe.pending.set(data.id, { op: data.req.op, path: data.req.path });
        emit('req', { pid: probe.pid, id: data.id, op: data.req.op, path: data.req.path });
      });
    }
    postMessage(message, ...rest) {
      const probe = this.#probe;
      if (
        probe.pid === undefined &&
        message?.sab instanceof SharedArrayBuffer &&
        message.pid !== undefined &&
        !sabs.has(message.sab)
      ) {
        probe.pid = message.pid;
        sabs.set(message.sab, probe);
        emit('spawn', {
          pid: message.pid,
          cmd: [message.argv0, ...(message.args ?? [])].join(' ').slice(0, 160),
          ...(message.fork ? { fork: true } : {}),
        });
      }
      return super.postMessage(message, ...rest);
    }
    terminate() {
      if (this.#probe.pid !== undefined) emit('end', { pid: this.#probe.pid });
      return super.terminate();
    }
  };
  self.Worker = like(Probed, Native);
}

setTimeout(() => emit('boot', { before, after: shapeOf() }), 0);
const asks = new BroadcastChannel('survivor-probes-ask:' + key);
asks.onmessage = () => emit('boot', { before, after: shapeOf(), asked: true });
