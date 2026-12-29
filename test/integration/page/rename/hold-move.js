const channel = new BroadcastChannel('hold-move');
let held;
let after;
let full = false;
let tight = false;
let unplaced = false;
let fullFrom;
channel.onmessage = ({ data }) => {
  if (data === 'hold') {
    held = Promise.withResolvers();
    channel.postMessage('holding');
  }
  if (data === 'hold after') {
    after = Promise.withResolvers();
    channel.postMessage('holding after');
  }
  if (data === 'go on') after?.resolve();
  if (data === 'tighten') {
    tight = true;
    channel.postMessage('tight');
  }
  if (data === 'fill') {
    full = true;
    held?.resolve();
  }
  if (data === 'unplaced') {
    unplaced = true;
    channel.postMessage('refusing');
  }
  if (data.fullFrom) {
    fullFrom = data.fullFrom;
    channel.postMessage('waiting');
  }
  if (data === 'empty') {
    full = false;
    fullFrom = undefined;
    channel.postMessage('emptied');
  }
};
const fullAfter = Number(new URL(self.location.href).searchParams.get('moves') ?? Infinity);
let moves = 0;
const move = FileSystemFileHandle.prototype.move;
FileSystemFileHandle.prototype.move = async function (...args) {
  if (held) {
    channel.postMessage('moving');
    await held.promise;
  }
  await move.apply(this, args);
  if (after) {
    channel.postMessage('moved');
    await after.promise;
    after = undefined;
  }
  if (++moves >= fullAfter) full = true;
};
const transaction = IDBDatabase.prototype.transaction;
IDBDatabase.prototype.transaction = function (stores, mode, ...rest) {
  if (full && mode === 'readwrite')
    throw new DOMException('no room for metadata', 'QuotaExceededError');
  return transaction.call(this, stores, mode, ...rest);
};
const ROWS = 8;
const puts = new WeakMap();
const put = IDBObjectStore.prototype.put;
IDBObjectStore.prototype.put = function (...args) {
  const count = (puts.get(this.transaction) ?? 0) + 1;
  puts.set(this.transaction, count);
  const path = args[0]?.path;
  if (fullFrom !== undefined && path === fullFrom) full = true;
  if (unplaced && typeof path === 'string' && path.includes('/.new.')) {
    this.transaction.abort();
    return undefined;
  }
  if (!tight || count <= ROWS) return put.apply(this, args);
  if (count === ROWS + 1) this.transaction.abort();
  return undefined;
};
