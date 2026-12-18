const CONTROL = 'copy-cost';
const post = BroadcastChannel.prototype.postMessage;
const clock = () => performance.timeOrigin + performance.now();
let ops = [];
let open = 0;
let last = 0;

function noted(kind, from, failed = '') {
  const to = clock();
  ops.push([kind, from, to, failed]);
  last = to;
}

function timed(kind, start) {
  const from = clock();
  open++;
  let pending;
  try {
    pending = Promise.resolve(start());
  } catch (err) {
    open--;
    noted(kind, from, err?.name ?? 'Error');
    throw err;
  }
  return pending.then(
    (value) => {
      open--;
      noted(kind, from);
      return value;
    },
    (err) => {
      open--;
      noted(kind, from, err?.name ?? 'Error');
      throw err;
    }
  );
}

function wrapAsync(proto, label, names) {
  for (const name of names) {
    const real = proto?.[name];
    if (typeof real !== 'function') continue;
    proto[name] = function (...args) {
      const kind = `${label}.${name}${args[1]?.create ? '+create' : ''}`;
      return timed(kind, () => real.apply(this, args));
    };
  }
}

function wrapSync(proto, label, names) {
  for (const name of names) {
    const real = proto?.[name];
    if (typeof real !== 'function') continue;
    proto[name] = function (...args) {
      const from = clock();
      try {
        return real.apply(this, args);
      } finally {
        noted(`${label}.${name}`, from);
      }
    };
  }
}

function counted(proto, label, names) {
  for (const name of names) {
    const real = proto?.[name];
    if (typeof real !== 'function') continue;
    proto[name] = function (...args) {
      const at = clock();
      ops.push([`${label}.${name}`, at, at, '']);
      return real.apply(this, args);
    };
  }
}

const directory = self.FileSystemDirectoryHandle?.prototype;
wrapAsync(directory, 'dir', ['getFileHandle', 'getDirectoryHandle', 'removeEntry', 'resolve']);
counted(directory, 'dir', ['values', 'keys', 'entries']);
wrapAsync(self.FileSystemFileHandle?.prototype, 'file', [
  'getFile',
  'createWritable',
  'createSyncAccessHandle',
]);
wrapAsync(self.FileSystemHandle?.prototype, 'handle', [
  'move',
  'remove',
  'isSameEntry',
  'getUniqueId',
]);
wrapAsync(self.FileSystemWritableFileStream?.prototype, 'writable', [
  'write',
  'close',
  'abort',
  'truncate',
  'seek',
]);
wrapSync(self.FileSystemSyncAccessHandle?.prototype, 'sync', [
  'read',
  'write',
  'flush',
  'getSize',
  'truncate',
  'close',
]);

const transaction = IDBDatabase.prototype.transaction;
IDBDatabase.prototype.transaction = function (...args) {
  const kind = `idb ${this.name} ${args[1] ?? 'readonly'}`;
  const from = clock();
  const tx = transaction.apply(this, args);
  open++;
  let ended = false;
  const end = (failed) => () => {
    if (ended) return;
    ended = true;
    open--;
    noted(kind, from, failed);
  };
  tx.addEventListener('complete', end(''));
  tx.addEventListener('abort', end('AbortError'));
  return tx;
};

const request = self.LockManager?.prototype.request;
if (request) {
  LockManager.prototype.request = function (name, ...rest) {
    const callback = rest.at(-1);
    if (typeof callback !== 'function') return request.call(this, name, ...rest);
    const kind = `lock ${String(name).split(/[:/]/)[0]}`;
    const from = clock();
    return request.call(this, name, ...rest.slice(0, -1), (lock) => {
      noted(kind, from, lock ? '' : 'unavailable');
      return callback(lock);
    });
  };
}

BroadcastChannel.prototype.postMessage = function (data) {
  if (this.name !== CONTROL) {
    const at = clock();
    ops.push([`post ${String(this.name).split(':')[0]}`, at, at, '']);
  }
  return post.call(this, data);
};

function sum(from, to) {
  const table = {};
  for (const [kind, a, b, failed] of ops) {
    if (a < from || a >= to) continue;
    const row = (table[failed ? `${kind} ${failed}` : kind] ??= [0, 0]);
    row[0]++;
    row[1] += b - a;
  }
  return table;
}

function quiet({ ms, cap }) {
  const began = clock();
  return new Promise((resolve) => {
    const check = () => {
      const now = clock();
      const still = open === 0 && now - last >= ms;
      if (still || now - began >= cap)
        resolve({ at: now, quiet: still, waited: now - began, open });
      else setTimeout(check, 10);
    };
    check();
  });
}

async function calibrate(n) {
  const bare = () => Promise.resolve();
  let t0 = performance.now();
  for (let i = 0; i < n; i++) await bare();
  const plain = performance.now() - t0;
  t0 = performance.now();
  for (let i = 0; i < n; i++) await timed('calibrate', bare);
  const wrapped = performance.now() - t0;
  ops = [];
  return { n, plainUs: (plain / n) * 1000, wrappedUs: (wrapped / n) * 1000 };
}

let proxied;
const database = () => {
  proxied ??= new Promise((resolve, reject) => {
    const opening = indexedDB.open('copy-cost-proxy', 1);
    opening.onupgradeneeded = () =>
      opening.result.createObjectStore('entries', { keyPath: 'path' }).createIndex('dir', 'dir');
    opening.onsuccess = () => resolve(opening.result);
    opening.onerror = () => reject(opening.error);
  });
  return proxied;
};

const finished = (tx) =>
  new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('the proxy transaction aborted'));
  });

const entry = (path, extra) => {
  const now = Date.now();
  const dir = path.slice(0, path.lastIndexOf('/')) || '/';
  return { path, dir, mode: 0o644, uid: 1000, gid: 1000, mtimeMs: now, ctimeMs: now, ...extra };
};

async function seed({ paths }) {
  const db = await database();
  const tx = db.transaction('entries', 'readwrite');
  const store = tx.objectStore('entries');
  for (const [i, path] of paths.entries()) store.put(entry(path, { ino: i + 1, refs: 1 }));
  await finished(tx);
  return { seeded: paths.length };
}

async function proxy({ from, to, first, n }) {
  const db = await database();
  let dir = await navigator.storage.getDirectory();
  for (const part of to.split('/').filter(Boolean)) dir = await dir.getDirectoryHandle(part);
  const times = [];
  const start = clock();
  for (let i = first; i < first + n; i++) {
    const name = `f${i}`;
    const path = `${to}/${name}`;
    const source = `${from}/s${i}`;
    const t0 = performance.now();
    const absent = await dir.getDirectoryHandle(name).then(
      () => false,
      (err) => {
        if (err?.name !== 'NotFoundError') throw err;
        return true;
      }
    );
    if (!absent) throw new Error(`${path} exists`);
    const t1 = performance.now();
    const read = db.transaction('entries', 'readonly');
    const looked = read.objectStore('entries').get(path);
    read.objectStore('entries').get(to);
    await finished(read);
    if (looked.result !== undefined) throw new Error(`${path} has an entry`);
    const t2 = performance.now();
    const write = db.transaction('entries', 'readwrite');
    const store = write.objectStore('entries');
    const mine = store.get(path);
    const theirs = store.get(source);
    theirs.onsuccess = () => {
      if (mine.result !== undefined || !theirs.result) return write.abort();
      store.put({ ...theirs.result, refs: theirs.result.refs + 1 });
      store.put(entry(path, { ino: 1_000_000 + i, content: theirs.result.ino }));
    };
    await finished(write);
    times.push([t1 - t0, t2 - t1, performance.now() - t2]);
  }
  return { start, end: clock(), times };
}

const answers = {
  take: ({ from, to, upto }) => ({ loop: sum(from, to), after: sum(to, upto) }),
  quiet,
  calibrate,
  seed,
  proxy,
  clear: () => {
    ops = [];
    return {};
  },
};

const control = new BroadcastChannel(CONTROL);
control.onmessage = async ({ data }) => {
  if (!data || data.reply) return;
  const what = Object.keys(answers).find((key) => data[key] !== undefined);
  if (!what) return;
  let body;
  try {
    body = await answers[what](data[what]);
  } catch (err) {
    body = { error: String(err?.stack ?? err) };
  }
  post.call(control, { ...body, reply: true, id: data.id });
};
