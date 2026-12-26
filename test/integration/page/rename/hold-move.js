const channel = new BroadcastChannel('hold-move');
let held;
let full = false;
channel.onmessage = ({ data }) => {
  if (data === 'hold') {
    held = Promise.withResolvers();
    channel.postMessage('holding');
  }
  if (data === 'fill') {
    full = true;
    held?.resolve();
  }
};
const move = FileSystemFileHandle.prototype.move;
FileSystemFileHandle.prototype.move = async function (...args) {
  if (held) {
    channel.postMessage('moving');
    await held.promise;
  }
  return move.apply(this, args);
};
const transaction = IDBDatabase.prototype.transaction;
IDBDatabase.prototype.transaction = function (stores, mode, ...rest) {
  if (full && mode === 'readwrite')
    throw new DOMException('no room for metadata', 'QuotaExceededError');
  return transaction.call(this, stores, mode, ...rest);
};
