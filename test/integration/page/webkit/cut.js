const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const lost = () => new DOMException('Connection is lost', 'UnknownError');
const closed = () => new DOMException('AccessHandle is closed', 'InvalidStateError');
const fresh = () => ({ dead: false, databases: new Set(), running: new Set(), open: new Set() });
const VOID = new Set(['move', 'removeEntry']);
const links = new WeakMap();
const urls = new Set();
let link = fresh();
let cuts = 0;

async function call(at, name, op) {
  if (at.dead) throw lost();
  const result = at.ending ? await at.ending : await op();
  if (!at.dead) return result;
  if (VOID.has(name)) return undefined;
  throw lost();
}

const kept = (at, handle) => {
  if (handle instanceof FileSystemHandle) links.set(handle, at);
  return handle;
};

function wrap(proto, names) {
  for (const name of names) {
    const own = proto[name];
    proto[name] = function (...args) {
      const at = links.get(this) ?? link;
      const run = () => own.apply(this, args);
      return call(at, name, run).then((result) => kept(at, result));
    };
  }
}

const top = StorageManager.prototype.getDirectory;
StorageManager.prototype.getDirectory = async function () {
  return kept(link, await top.call(this));
};
wrap(FileSystemHandle.prototype, ['move']);
wrap(FileSystemFileHandle.prototype, ['getFile']);
wrap(FileSystemDirectoryHandle.prototype, [
  'getFileHandle',
  'getDirectoryHandle',
  'removeEntry',
  'resolve',
]);
const values = FileSystemDirectoryHandle.prototype.values;
FileSystemDirectoryHandle.prototype.values = async function* () {
  const at = links.get(this) ?? link;
  if (at.dead) throw lost();
  for await (const child of values.call(this)) yield kept(at, child);
};
const open = FileSystemFileHandle.prototype.createSyncAccessHandle;
FileSystemFileHandle.prototype.createSyncAccessHandle = async function () {
  const at = links.get(this) ?? link;
  const access = await call(at, 'open', () => open.call(this));
  links.set(access, at);
  at.open.add(access);
  return access;
};
for (const name of ['read', 'write', 'truncate', 'flush', 'getSize']) {
  const own = FileSystemSyncAccessHandle.prototype[name];
  FileSystemSyncAccessHandle.prototype[name] = function (...args) {
    if (links.get(this)?.dead) throw closed();
    return own.apply(this, args);
  };
}
const { close } = FileSystemSyncAccessHandle.prototype;
FileSystemSyncAccessHandle.prototype.close = function () {
  links.get(this)?.open.delete(this);
  close.call(this);
};

const openDb = IDBFactory.prototype.open;
IDBFactory.prototype.open = function (...args) {
  const request = openDb.apply(this, args);
  request.addEventListener('success', () => link.databases.add(request.result));
  return request;
};
const { transaction } = IDBDatabase.prototype;
IDBDatabase.prototype.transaction = function (...args) {
  const made = transaction.apply(this, args);
  link.running.add(made);
  const over = () => link.running.delete(made);
  made.addEventListener('complete', over);
  made.addEventListener('abort', over);
  return made;
};
const makeUrl = URL.createObjectURL;
URL.createObjectURL = (blob) => {
  const url = makeUrl.call(URL, blob);
  urls.add(url);
  return url;
};

async function cut() {
  const old = link;
  cuts++;
  for (const url of urls) URL.revokeObjectURL(url);
  urls.clear();
  old.ending = later(20).then(() => {
    old.dead = true;
  });
  await old.ending;
  link = fresh();
  for (const access of [...old.open]) access.close();
  for (const db of old.databases) db.close();
  for (const each of [...old.running]) {
    try {
      each.abort();
    } catch {}
  }
  for (const db of old.databases) db.dispatchEvent(new Event('close'));
}

const orders = new BroadcastChannel('webkit-cut');
let timer;
orders.onmessage = ({ data }) => {
  if (data.every === undefined) return;
  clearInterval(timer);
  if (data.every > 0) timer = setInterval(cut, data.every);
  orders.postMessage({ cuts });
};
