import '/dist/kernel-worker.js';

const control = new BroadcastChannel('held-reply');
const waits = new Set();
const held = [];
let armed = true;

const post = BroadcastChannel.prototype.postMessage;
BroadcastChannel.prototype.postMessage = function (message) {
  if (this.name.startsWith('slicc-locks:') && message?.ask?.op === 'fwait') {
    waits.add(message.id);
    control.postMessage({ asked: message.id });
  }
  if (this.name.startsWith('slicc-locks:') && message?.cancel !== undefined)
    control.postMessage({ cancelled: message.cancel });
  return post.call(this, message);
};

const { get, set } = Object.getOwnPropertyDescriptor(BroadcastChannel.prototype, 'onmessage');
Object.defineProperty(BroadcastChannel.prototype, 'onmessage', {
  configurable: true,
  get() {
    return get.call(this);
  },
  set(listener) {
    if (typeof listener !== 'function' || !this.name.startsWith('slicc-locks:'))
      return set.call(this, listener);
    return set.call(this, (event) => {
      const { data } = event;
      if (armed && waits.has(data?.id) && data.ok !== undefined) {
        armed = false;
        held.push(() => listener.call(this, event));
        control.postMessage({ held: data.id });
        return;
      }
      listener.call(this, event);
    });
  },
});

control.onmessage = ({ data }) => {
  if (data?.release) for (const deliver of held.splice(0)) deliver();
};
