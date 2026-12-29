import '/dist/kernel-worker.js';

const asked = new URL(import.meta.url).searchParams;
const step = asked.get('step');
let through = Number(asked.get('after'));
const stopped = (name, at) => at === step && name.endsWith('.md') && through-- <= 0;
const forever = () => new Promise(() => {});

const { createWritable } = FileSystemFileHandle.prototype;
FileSystemFileHandle.prototype.createWritable = function (...args) {
  return stopped(this.name, 'write') ? forever() : createWritable.apply(this, args);
};
const { removeEntry } = FileSystemDirectoryHandle.prototype;
FileSystemDirectoryHandle.prototype.removeEntry = function (name, ...args) {
  return stopped(name, 'remove') ? forever() : removeEntry.call(this, name, ...args);
};
const { remove } = FileSystemHandle.prototype;
if (remove)
  FileSystemHandle.prototype.remove = function (...args) {
    return stopped(this.name, 'remove') ? forever() : remove.apply(this, args);
  };
