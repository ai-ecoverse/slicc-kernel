import '/dist/kernel-worker.js';

const params = new URL(import.meta.url).searchParams;
const name = params.get('name');
const head = Number(params.get('head') ?? 8);
const delay = Number(params.get('ms') ?? 60);
const slow = new WeakSet();
const open = FileSystemFileHandle.prototype.createSyncAccessHandle;
FileSystemFileHandle.prototype.createSyncAccessHandle = async function (...args) {
  const access = await open.apply(this, args);
  if (this.name === name) slow.add(access);
  return access;
};
const write = FileSystemSyncAccessHandle.prototype.write;
FileSystemSyncAccessHandle.prototype.write = function (bytes, options) {
  const written = write.call(this, bytes, options);
  if (slow.has(this) && (options?.at ?? 0) < head) {
    const until = performance.now() + delay;
    while (performance.now() < until);
  }
  return written;
};
