const params = new URL(self.location.href).searchParams,
  key = params.get('key'),
  role = params.get('role'),
  dir = params.get('dir'),
  channel = new BroadcastChannel('survivor-probes:' + key),
  ctx = role + ':' + crypto.randomUUID().slice(0, 8),
  clock = () => Math.round((performance.timeOrigin + performance.now()) * 100) / 100,
  exact = new Set([dir, dir + '/a', dir + '/b', dir + '/a/lib', dir + '/b/lib']),
  NAMES = new Set(['a', 'b', 'lib']);
let seq = 0;
const emit = (kind, fields) =>
  channel.postMessage({ ctx, role, seq: ++seq, t: clock(), kind, ...fields });

function processProbe({ key, role, dir, kernel }) {
  const channel = new BroadcastChannel('survivor-probes:' + key),
    ctx = role + '-proc:' + crypto.randomUUID().slice(0, 8),
    clock = () => Math.round((performance.timeOrigin + performance.now()) * 100) / 100,
    names = {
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
    wanted = (path) => path === dir || /(^|\/)[ab]$/.test(path);
  let seq = 0,
    pid;
  const emit = (kind, fields) =>
    channel.postMessage({ ctx, role, kernel, seq: ++seq, t: clock(), kind, pid, ...fields });
  self.addEventListener('message', ({ data }) => {
    if (pid !== undefined || data?.pid === undefined || !(data.sab instanceof SharedArrayBuffer))
      return;
    pid = data.pid;
    emit('proc', {
      cmd: [data.argv0, ...(data.args ?? [])].join(' ').slice(0, 160),
      ...(data.fork ? { fork: true } : {}),
    });
  });
  const text = (memory, at) => {
    const bytes = new Uint8Array(memory.buffer);
    let end = at;
    while (end < bytes.length && bytes[end] !== 0) end++;
    return new TextDecoder().decode(bytes.slice(at, end));
  };
  const instantiate = WebAssembly.instantiate;
  WebAssembly.instantiate = async function (source, imports, ...rest) {
    const env = imports?.env;
    if (!env || !Object.keys(calls).some((name) => typeof env[name] === 'function'))
      return instantiate.call(this, source, imports, ...rest);
    let memory = env.memory instanceof WebAssembly.Memory ? env.memory : undefined;
    const wrapped = { ...env };
    for (const [name, at] of Object.entries(calls)) {
      const inner = env[name];
      if (typeof inner !== 'function') continue;
      wrapped[name] = (...args) => {
        const path = memory && typeof args[at] === 'number' ? text(memory, args[at]) : undefined;
        const began = clock(),
          ret = inner(...args);
        if (path !== undefined && wanted(path))
          emit('sys', {
            call: name.slice(10),
            path,
            began,
            ret,
            ...(ret < 0 ? { errno: names[-ret] ?? -ret } : {}),
          });
        return ret;
      };
    }
    const made = await instantiate.call(this, source, { ...imports, env: wrapped }, ...rest);
    memory ??= Object.values(
      (made instanceof WebAssembly.Instance ? made : made.instance).exports
    ).find((value) => value instanceof WebAssembly.Memory);
    return made;
  };
}

const probeUrl = URL.createObjectURL(
  new Blob([`(${processProbe})(${JSON.stringify({ key, role, dir, kernel: ctx })});\n`], {
    type: 'text/javascript',
  })
);

const request = LockManager.prototype.request;
let locks = 0;
LockManager.prototype.request = function (name, ...rest) {
  if (typeof name !== 'string' || !(name.startsWith('slicc-rename') || name.includes(':watch:')))
    return request.call(this, name, ...rest);
  const callback = rest.pop(),
    id = ++locks,
    options = rest[0] ?? {};
  emit('lock', {
    phase: 'request',
    id,
    name,
    ...(options.ifAvailable ? { ifAvailable: true } : {}),
    ...(options.mode === 'shared' ? { shared: true } : {}),
  });
  const held = async (lock) => {
    emit('lock', { phase: lock ? 'granted' : 'unavailable', id, name });
    try {
      return await callback(lock);
    } finally {
      if (lock) emit('lock', { phase: 'released', id, name });
    }
  };
  return request.call(this, name, ...rest, held);
};

let moves = 0;
function watchMoves(proto) {
  const move = proto.move;
  proto.move = async function (...args) {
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
    try {
      const done = await move.apply(this, args);
      emit('move', { phase: 'ok', id });
      return done;
    } catch (e) {
      emit('move', { phase: 'error', id, error: e?.name ?? String(e) });
      throw e;
    }
  };
}
watchMoves(FileSystemHandle.prototype);
if (Object.hasOwn(FileSystemFileHandle.prototype, 'move'))
  watchMoves(FileSystemFileHandle.prototype);

const removeEntry = FileSystemDirectoryHandle.prototype.removeEntry;
FileSystemDirectoryHandle.prototype.removeEntry = async function (name, options) {
  if (!NAMES.has(name)) return removeEntry.call(this, name, options);
  const at = {
    op: 'remove',
    parent: this.name,
    name,
    ...(options?.recursive ? { recursive: true } : {}),
  };
  emit('dir', { ...at, phase: 'start' });
  try {
    const done = await removeEntry.call(this, name, options);
    emit('dir', { ...at, phase: 'ok' });
    return done;
  } catch (e) {
    emit('dir', { ...at, phase: 'error', error: e?.name ?? String(e) });
    throw e;
  }
};
const getDirectoryHandle = FileSystemDirectoryHandle.prototype.getDirectoryHandle;
FileSystemDirectoryHandle.prototype.getDirectoryHandle = function (name, options) {
  const made = getDirectoryHandle.call(this, name, options);
  if (options?.create && NAMES.has(name)) {
    const at = { op: 'create', parent: this.name, name };
    void made.then(
      () => emit('dir', at),
      (e) => emit('dir', { ...at, error: e?.name ?? String(e) })
    );
  }
  return made;
};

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
const put = IDBObjectStore.prototype.put;
IDBObjectStore.prototype.put = function (value, ...rest) {
  try {
    noted(this, { op: 'put', ...brief(value) }, value?.path ?? rest[0]);
  } catch {}
  return put.call(this, value, ...rest);
};
const remove = IDBObjectStore.prototype.delete;
IDBObjectStore.prototype.delete = function (query) {
  try {
    const range = query instanceof IDBKeyRange,
      path = range ? query.lower : query;
    noted(this, { op: range ? 'delete-below' : 'delete', path: String(path) }, path);
  } catch {}
  return remove.call(this, query);
};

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
const notify = Atomics.notify;
Atomics.notify = function (array, index, count) {
  if (index === 7 && array?.buffer) {
    const probe = sabs.get(array.buffer);
    if (probe?.pending.size) answered(probe, array);
  }
  return notify.call(Atomics, array, index, count);
};

const Native = self.Worker;
self.Worker = class extends Native {
  #probe = { pid: undefined, pending: new Map() };
  constructor(url, options) {
    const wrapped =
      options?.type === 'module'
        ? URL.createObjectURL(
            new Blob(
              [`import ${JSON.stringify(probeUrl)};\nimport ${JSON.stringify(String(url))};\n`],
              {
                type: 'text/javascript',
              }
            )
          )
        : url;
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

emit('boot', {});
