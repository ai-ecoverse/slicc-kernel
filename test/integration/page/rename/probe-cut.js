const params = new URL(self.location.href).searchParams,
  role = params.get('role'),
  cut = Number(params.get('cut') ?? 0),
  channel = new BroadcastChannel('survivor-cut:' + params.get('key')),
  move = FileSystemFileHandle.prototype.move;
let armed = false,
  moved = 0,
  release;
channel.onmessage = ({ data }) => {
  if (role === 'survivor' && data === 'arm') {
    armed = true;
    channel.postMessage('armed');
  }
  if (data === 'release') release?.();
};
const cutMove = async function (...args) {
  const child = args[0]?.name === 'lib' && /^f[0-9]+$/.test(this.name);
  if (!child) return move.apply(this, args);
  if (role === 'mover' && cut > 0) {
    const done = await move.apply(this, args);
    moved++;
    if (moved === cut) {
      channel.postMessage({ role, leaf: this.name, count: moved });
      await new Promise(() => undefined);
    }
    return done;
  }
  if (role === 'survivor' && armed) {
    armed = false;
    await new Promise((resolve) => {
      release = resolve;
      channel.postMessage({ role, leaf: this.name });
    });
  }
  return move.apply(this, args);
};
const held = Object.getOwnPropertyDescriptor(FileSystemFileHandle.prototype, 'move');
if (typeof held?.value === 'function') {
  for (const prop of ['length', 'name'])
    Object.defineProperty(cutMove, prop, Object.getOwnPropertyDescriptor(held.value, prop));
  Object.defineProperty(FileSystemFileHandle.prototype, 'move', { ...held, value: cutMove });
}
