const counts = new Map();
const control = new BroadcastChannel('agent-install-resolves');
const resolve = FileSystemDirectoryHandle.prototype.resolve;
let recording = false;
FileSystemDirectoryHandle.prototype.resolve = function (handle) {
  if (recording) {
    const frame =
      new Error().stack
        ?.split('\n')
        .find((line) => line.includes('/dist/kernel-worker.js:'))
        ?.trim() ?? 'unattributed';
    counts.set(frame, (counts.get(frame) ?? 0) + 1);
  }
  return resolve.call(this, handle);
};
control.onmessage = ({ data }) => {
  if (data !== 'start' && data !== 'stop') return;
  if (data === 'start') counts.clear();
  recording = data === 'start';
  control.postMessage({ phase: data, counts: Object.fromEntries(counts) });
};
