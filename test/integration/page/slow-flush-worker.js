import '/dist/kernel-worker.js';

const params = new URL(import.meta.url).searchParams;
const stamps = new BroadcastChannel(params.get('events') ?? 'slow-flush');

if (params.has('observe')) {
  const post = BroadcastChannel.prototype.postMessage;
  BroadcastChannel.prototype.postMessage = function (message) {
    if (this.name.endsWith(':watch') && typeof message?.hello === 'string') {
      const peer = message.hello;
      const observe = ({ data }) => {
        if (data?.to !== peer || typeof data.flushing !== 'string') return;
        this.removeEventListener('message', observe);
        stamps.postMessage({ flushing: true });
      };
      this.addEventListener('message', observe);
    }
    return post.call(this, message);
  };
} else {
  const delay = Number(params.get('ms') ?? 20000);
  const name = params.get('name');
  let armed = true;
  for (const via of ['createSyncAccessHandle', 'createWritable']) {
    const original = FileSystemFileHandle.prototype[via];
    if (!original) continue;
    FileSystemFileHandle.prototype[via] = async function (...args) {
      if (armed && this.name === name) {
        armed = false;
        stamps.postMessage({ start: Date.now(), via });
        await new Promise((resolve) => setTimeout(resolve, delay));
        stamps.postMessage({ end: Date.now(), via });
      }
      return original.apply(this, args);
    };
  }
}
