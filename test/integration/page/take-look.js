const said = new BroadcastChannel(`take-${new URL(self.location.href).searchParams.get('id')}`);
const { getFileHandle } = FileSystemDirectoryHandle.prototype;
let first = true;
FileSystemDirectoryHandle.prototype.getFileHandle = function (name, ...args) {
  if (first && /^[ns]\d+$/.test(name)) {
    first = false;
    said.postMessage({ look: performance.timeOrigin + performance.now() });
  }
  return getFileHandle.call(this, name, ...args);
};
