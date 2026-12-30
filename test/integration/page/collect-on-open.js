const native = FileSystemFileHandle.prototype.createSyncAccessHandle;
const waiting = new Map();
const opens = {};
let next = 0;

function from(file, options) {
  const trial = file.name.startsWith('.slicc-room-');
  if (options?.mode === undefined) return trial ? 'free space' : 'elsewhere';
  return trial ? 'kept while open' : 'files';
}

FileSystemFileHandle.prototype.createSyncAccessHandle = function (options) {
  const id = ++next;
  const place = from(this, options);
  opens[place] = (opens[place] ?? 0) + 1;
  waiting.set(id, { place, at: performance.now() });
  const opening = native.call(this, options);
  const done = () => waiting.delete(id);
  opening.then(done, done);
  queueMicrotask(() => self.gc());
  return opening;
};

const channel = new BroadcastChannel('collect-on-open');
channel.onmessage = ({ data }) => {
  if (!data.ask) return;
  const now = performance.now();
  const lost = [...waiting.values()].filter(({ at }) => now - at > data.ask).map((w) => w.place);
  channel.postMessage({ opens, lost });
};
