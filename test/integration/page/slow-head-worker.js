import '/dist/kernel-worker.js';

const params = new URL(import.meta.url).searchParams;
const name = params.get('name');
const head = Number(params.get('head') ?? 8);
const delay = Number(params.get('ms') ?? 60);
const halves = params.has('halves');
const slow = new WeakSet();
const open = FileSystemFileHandle.prototype.createSyncAccessHandle;
FileSystemFileHandle.prototype.createSyncAccessHandle = async function (...args) {
  const access = await open.apply(this, args);
  if (this.name === name) slow.add(access);
  return access;
};
const write = FileSystemSyncAccessHandle.prototype.write;
FileSystemSyncAccessHandle.prototype.write = function (bytes, options) {
  const at = options?.at ?? 0;
  if (!slow.has(this) || at >= head) return write.call(this, bytes, options);
  const first = halves ? Math.ceil(bytes.length / 2) : bytes.length;
  const written = write.call(this, bytes.subarray(0, first), { at });
  const until = performance.now() + delay;
  while (performance.now() < until);
  if (written < first || first === bytes.length) return written;
  return first + write.call(this, bytes.subarray(first), { at: at + first });
};
