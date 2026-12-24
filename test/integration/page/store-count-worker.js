import '/dist/kernel-worker.js';

const counts = new BroadcastChannel('store-count');
const stores = {};
const open = FileSystemFileHandle.prototype.createSyncAccessHandle;
FileSystemFileHandle.prototype.createSyncAccessHandle = async function (...args) {
  const handle = await open.apply(this, args);
  handle.stores = this.name;
  return handle;
};
const write = FileSystemSyncAccessHandle.prototype.write;
FileSystemSyncAccessHandle.prototype.write = function (...args) {
  stores[this.stores] = (stores[this.stores] ?? 0) + 1;
  return write.apply(this, args);
};
counts.onmessage = () => counts.postMessage(stores);
