import '/dist/kernel-worker.js';

const held = new URL(import.meta.url).searchParams.get('name');
const said = new BroadcastChannel('close-hold');
const { close } = FileSystemWritableFileStream.prototype;
const names = new WeakMap();
const { createWritable } = FileSystemFileHandle.prototype;
FileSystemFileHandle.prototype.createWritable = async function (...args) {
  const writable = await createWritable.apply(this, args);
  names.set(writable, this.name);
  return writable;
};
FileSystemWritableFileStream.prototype.close = function () {
  if (names.get(this) !== held) return close.call(this);
  said.postMessage('closing');
  return new Promise(() => {});
};
