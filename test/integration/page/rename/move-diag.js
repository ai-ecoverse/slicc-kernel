const path = self.location.pathname;
const role = path.includes('mover') ? 'mover' : path.includes('writer') ? 'writer' : 'unknown';
const clock = () => performance.timeOrigin + performance.now();
const installed = clock();
const SIZE = 4096;
const CONTEXT = 24;
const SNAPSHOTS = 6;
const APART_MS = 250;
const ring = new Array(SIZE);
let written = 0;
let armed = false;
const counts = new Map();
const recent = [];
const snapshots = [];
const last = new Map();

const note = (...entry) => {
  ring[written % SIZE] = [clock(), ...entry];
  written += 1;
};
const bump = (key) => counts.set(key, (counts.get(key) ?? 0) + 1);
const safely = (run) => {
  try {
    run();
  } catch {
    bump('diag-error');
  }
};
const watched = (at) => typeof at === 'string' && /\/rc\/[fg]$/.test(at);
const named = (name) => name === 'f' || name === 'g';
const nameOf = (err) => err?.name ?? typeof err;
const failed = (...entry) => {
  note(...entry);
  const at = clock();
  const prior = snapshots.at(-1);
  if (!armed || snapshots.length >= SNAPSHOTS || (prior && at - prior.at < APART_MS)) return;
  snapshots.push({ at, kind: entry[0], name: entry[1], before: recent.slice(), after: [] });
};
const requested = (entry) => {
  for (const shot of snapshots) if (shot.after.length < CONTEXT) shot.after.push(entry);
  recent.push(entry);
  if (recent.length > CONTEXT) recent.shift();
};

const wrap = (proto, key, make) => {
  if (!proto || !Object.hasOwn(proto, key) || typeof proto[key] !== 'function') return;
  proto[key] = make(proto[key]);
};

const rcFiles = new WeakSet();
const accessNames = new WeakMap();
const ours = (file) => rcFiles.has(file) || named(file?.name);

wrap(
  globalThis.FileSystemDirectoryHandle?.prototype,
  'getFileHandle',
  (original) =>
    function (...args) {
      const found = original.apply(this, args);
      const [name, options] = args;
      if (this.name === 'rc' && named(name))
        found.then(
          (file) => safely(() => rcFiles.add(file)),
          (err) =>
            safely(() => {
              if (role === 'writer') failed('lookup', name, options?.create === true, nameOf(err));
              else bump(`lookup-miss:${name}`);
            })
        );
      return found;
    }
);

wrap(
  globalThis.FileSystemFileHandle?.prototype,
  'createSyncAccessHandle',
  (original) =>
    function (...args) {
      const opened = original.apply(this, args);
      if (ours(this))
        opened.then(
          (access) => safely(() => accessNames.set(access, this.name)),
          (err) => safely(() => failed('sah-open', this.name, rcFiles.has(this), nameOf(err)))
        );
      return opened;
    }
);

for (const key of ['getFile', 'createWritable'])
  wrap(
    globalThis.FileSystemFileHandle?.prototype,
    key,
    (original) =>
      function (...args) {
        const done = original.apply(this, args);
        if (ours(this))
          done.then(
            () => undefined,
            (err) => safely(() => failed(key, this.name, rcFiles.has(this), nameOf(err)))
          );
        return done;
      }
  );

for (const key of ['write', 'flush', 'truncate'])
  wrap(
    globalThis.FileSystemSyncAccessHandle?.prototype,
    key,
    (original) =>
      function (...args) {
        try {
          return original.apply(this, args);
        } catch (err) {
          safely(() => {
            const name = accessNames.get(this);
            if (name !== undefined) failed(`sah-${key}`, name, nameOf(err));
          });
          throw err;
        }
      }
  );

for (const proto of [
  globalThis.FileSystemHandle?.prototype,
  globalThis.FileSystemFileHandle?.prototype,
])
  wrap(
    proto,
    'move',
    (original) =>
      function (...args) {
        const from = this.name;
        const to = args.find((arg) => typeof arg === 'string');
        const begun = clock();
        const moved = original.apply(this, args);
        if (named(from) || named(to))
          moved.then(
            () => safely(() => note('move', from, to, 'ok', begun)),
            (err) => safely(() => note('move', from, to, nameOf(err), begun))
          );
        return moved;
      }
  );

const kindOf = (name) =>
  name.startsWith('slicc-kernel-meta:')
    ? 'meta'
    : name.endsWith(':watch')
      ? 'watch'
      : name.startsWith('slicc-kernel-dirs:')
        ? 'root'
        : 'other';

const seenMove = (data) => {
  const moved = data?.moved;
  return moved && (watched(moved.from) || watched(moved.to)) ? moved : undefined;
};

function classify(side, name, data, extra) {
  const of = kindOf(name);
  const moved = of === 'meta' ? seenMove(data) : undefined;
  if (moved) return note(`${side}-moved`, of, moved.from, moved.to, moved.order ?? null, ...extra);
  if (of === 'root' && Array.isArray(data) && data.some(watched))
    return note(`${side}-paths`, of, data.filter(watched).join(' '), ...extra);
  if (of === 'watch' && data?.renaming)
    return note(`${side}-renaming`, of, data.renaming.from, data.renaming.to, ...extra);
  if (of === 'watch' && data?.renamed) return note(`${side}-renamed`, of, data.renamed, ...extra);
  if (of === 'watch' && Array.isArray(data?.paths) && data.paths.some(watched))
    return note(`${side}-holds`, of, data.paths.filter(watched).join(' '), ...extra);
  bump(`${side}:${of}`);
}

const handler = Object.getOwnPropertyDescriptor(BroadcastChannel.prototype, 'onmessage');
Object.defineProperty(BroadcastChannel.prototype, 'onmessage', {
  ...handler,
  set(listener) {
    const name = this.name;
    if (typeof listener !== 'function' || !name.startsWith('slicc'))
      return handler.set.call(this, listener);
    return handler.set.call(this, function (event) {
      const begun = clock();
      try {
        return listener.call(this, event);
      } finally {
        const took = clock() - begun;
        safely(() => classify('heard', name, event.data, [begun, took]));
      }
    });
  },
});

wrap(
  BroadcastChannel.prototype,
  'postMessage',
  (original) =>
    function (...args) {
      const sent = original.apply(this, args);
      if (this.name.startsWith('slicc')) safely(() => classify('posted', this.name, args[0], []));
      return sent;
    }
);

function asked(data) {
  if (data?.type !== 'sync-sab-req') return;
  const req = data.req;
  const op = req?.op;
  const at = req?.path;
  if (typeof at !== 'string') return;
  if (op === 'renames') return note('req', op, at, req.offset ?? null, req.arg2 ?? null);
  if (at.endsWith('/rc/ready') || at.endsWith('/rc/stop')) {
    const key = `first:${op}:${at.slice(at.lastIndexOf('/') + 1)}`;
    if (!counts.has(key)) note('req-first', op, at);
    bump(key);
    if (at.endsWith('/rc/ready')) armed = true;
    return;
  }
  const to = typeof req.arg2 === 'string' ? req.arg2 : null;
  if (!watched(at) && !watched(to)) return;
  const handle = req.handle ?? null;
  requested([clock(), op, at, handle, to]);
  bump(`req:${op}`);
  const key = `${handle}:${op}`;
  if (op === 'rename' || last.get(key) !== at) {
    last.set(key, at);
    note('req', op, at, handle, to);
  }
}

if (globalThis.Worker) {
  const add = EventTarget.prototype.addEventListener;
  const remove = EventTarget.prototype.removeEventListener;
  const observed = new WeakMap();
  Worker.prototype.addEventListener = function (type, listener, options) {
    if (type !== 'message' || typeof listener !== 'function')
      return add.call(this, type, listener, options);
    let wrapped = observed.get(listener);
    if (!wrapped) {
      wrapped = function (event) {
        safely(() => asked(event.data));
        return listener.call(this, event);
      };
      observed.set(listener, wrapped);
    }
    return add.call(this, type, wrapped, options);
  };
  Worker.prototype.removeEventListener = function (type, listener, options) {
    const wrapped = type === 'message' ? observed.get(listener) : undefined;
    return remove.call(this, type, wrapped ?? listener, options);
  };
}

const warn = console.warn;
console.warn = function (...args) {
  safely(() => note('warn', String(args[0]).slice(0, 240)));
  return warn.apply(this, args);
};

const control = new BroadcastChannel('move-diag');
control.addEventListener('message', ({ data }) => {
  if (data?.dump !== role) return;
  const cut = written % SIZE;
  const events =
    written <= SIZE ? ring.slice(0, written) : [...ring.slice(cut), ...ring.slice(0, cut)];
  control.postMessage({
    seq: data.seq,
    role,
    url: path,
    timeOrigin: performance.timeOrigin,
    installed,
    dumped: clock(),
    dropped: Math.max(0, written - SIZE),
    armed,
    counts: Object.fromEntries(counts),
    snapshots,
    events,
  });
});
