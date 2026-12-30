const counts = new BroadcastChannel('webkit-streams');
let streams = 0;
counts.onmessage = ({ data }) => {
  if (data === 'ask') counts.postMessage({ streams });
};
delete FileSystemSyncAccessHandle.prototype.mode;
const open = FileSystemFileHandle.prototype.createSyncAccessHandle;
FileSystemFileHandle.prototype.createSyncAccessHandle = function () {
  return open.call(this);
};
const stream = FileSystemFileHandle.prototype.createWritable;
FileSystemFileHandle.prototype.createWritable = function (...args) {
  streams++;
  return stream.apply(this, args);
};
