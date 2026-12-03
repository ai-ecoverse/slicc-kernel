const params = new URL(self.location.href).searchParams,
  role = params.get('role'),
  key = params.get('key'),
  channel = new BroadcastChannel('survivor-cut:' + key),
  move = FileSystemFileHandle.prototype.move;
let armed = role === 'mover',
  release;
channel.onmessage = ({ data }) => {
  if (role === 'survivor' && data === 'arm') {
    armed = true;
    channel.postMessage('armed');
  }
  if (data === 'release') release?.();
};
FileSystemFileHandle.prototype.move = async function (...args) {
  const [parent, name] = args;
  const relevant = armed && parent?.name === 'lib' && /^f[0-9]+$/.test(this.name);
  if (!relevant) return move.apply(this, args);
  armed = false;
  const leaf = this.name;
  if (role === 'mover') await move.call(this, parent, name);
  await new Promise((done) => {
    release = done;
    channel.postMessage({ role, leaf });
  });
  if (role !== 'mover') return move.call(this, parent, name);
};
if (role === 'survivor') {
  const add = MessagePort.prototype.addEventListener;
  const ports = new WeakSet();
  MessagePort.prototype.addEventListener = function (type, listener, ...args) {
    if (type === 'message' && !ports.has(this)) {
      ports.add(this);
      add.call(this, type, (event) => {
        const q = event.data,
          path = q?.args?.[0];
        if (release && q?.op === 'fs' && q.method === 'readdir' && path === '/root/replay-phase') {
          channel.postMessage({ role: 'listing', leaf: path });
        }
      });
    }
    return add.call(this, type, listener, ...args);
  };
}
