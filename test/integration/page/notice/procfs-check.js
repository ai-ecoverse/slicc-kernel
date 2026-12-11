const real = performance.now.bind(performance);
let skipped = 0;
performance.now = () => real() + skipped;
let tops = 0;
let heard = 0;
globalThis[Symbol.for('slicc-kernel.test.syscall')] = ({ op, request }) => {
  if (op === 'path-request' && request === 'tops') tops++;
};
const invalidates = (name, data) =>
  name.endsWith(':watch')
    ? data?.changed !== undefined || data?.hello !== undefined
    : name.startsWith('slicc-kernel-dirs:') || name.startsWith('slicc-kernel-meta:');
const Channel = self.BroadcastChannel;
self.BroadcastChannel = class extends Channel {
  constructor(name) {
    super(name);
    this.addEventListener('message', ({ data }) => {
      if (invalidates(String(name), data)) heard++;
    });
  }
};
const control = new Channel('procfs-check');
control.onmessage = ({ data }) => {
  if (data.skip) skipped += data.skip;
  control.postMessage({ done: data.id, tops, heard });
};
