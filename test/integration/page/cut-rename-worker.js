import '/dist/kernel-worker.js';

const asked = new URL(import.meta.url).searchParams;
const [step, name] = [asked.get('step'), asked.get('name')];
const forever = () => new Promise(() => {});

if (step === 'write') {
  const { createWritable } = FileSystemFileHandle.prototype;
  FileSystemFileHandle.prototype.createWritable = function (...args) {
    return this.name === name ? forever() : createWritable.apply(this, args);
  };
}
if (step === 'remove') {
  const { removeEntry } = FileSystemDirectoryHandle.prototype;
  FileSystemDirectoryHandle.prototype.removeEntry = function (child, ...args) {
    return child === name ? forever() : removeEntry.call(this, child, ...args);
  };
  const { remove } = FileSystemHandle.prototype;
  if (remove)
    FileSystemHandle.prototype.remove = function (...args) {
      return this.name === name ? forever() : remove.apply(this, args);
    };
}
