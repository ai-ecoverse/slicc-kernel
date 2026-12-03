const params = new URL(self.location.href).searchParams,
  scope = params.get('scope'),
  mode = params.get('mode');
const control = new BroadcastChannel('cutover-control:' + scope);
let release;
const gate = new Promise((resolve) => {
  release = resolve;
});
control.onmessage = ({ data }) => {
  if (data === 'release') release();
};
const hold = async (point) => {
  control.postMessage({ held: point });
  await gate;
};
if (mode === 'pre-lock') {
  const request = LockManager.prototype.request;
  LockManager.prototype.request = async function (name, ...args) {
    if (name.startsWith('slicc-kernel-dirs:' + scope + ':watch:'))
      await hold('before-lifetime-lock');
    return request.call(this, name, ...args);
  };
}
if (mode === 'close') {
  const open = FileSystemFileHandle.prototype.createWritable;
  FileSystemFileHandle.prototype.createWritable = async function (...args) {
    const stream = await open.apply(this, args);
    if (this.name !== 'probe') return stream;
    const close = stream.close.bind(stream);
    stream.close = async () => {
      await hold('write-issued-close-pending');
      return close();
    };
    return stream;
  };
}
control.postMessage({ phase: 'worker-hooks-installed' });
