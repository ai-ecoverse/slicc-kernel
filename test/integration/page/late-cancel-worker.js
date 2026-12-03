import '/dist/kernel-worker.js';

const control = new BroadcastChannel('late-cancel');
const ASK_ID = /^[0-9a-f-]{36}:\d+$/;
const kept = new Set();
const held = [];
let led = false;

const mapSet = Map.prototype.set;
Map.prototype.set = function (key, value) {
  if (value instanceof AbortController && typeof key === 'string' && ASK_ID.test(key))
    kept.add(key);
  return mapSet.call(this, key, value);
};
const mapDelete = Map.prototype.delete;
Map.prototype.delete = function (key) {
  const had = mapDelete.call(this, key);
  if (had && kept.has(key)) kept.delete(key);
  return had;
};

const post = BroadcastChannel.prototype.postMessage;
BroadcastChannel.prototype.postMessage = function (message) {
  const sent = post.call(this, message);
  if (this.name.startsWith('slicc-locks:') && message?.reassert && !led) {
    led = true;
    control.postMessage({ led: true });
    setTimeout(() => {
      for (const deliver of held.splice(0)) deliver();
    }, 0);
  }
  return sent;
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
      if (!led && event.data?.cancel !== undefined) {
        held.push(() => listener.call(this, event));
        control.postMessage({ held: event.data.cancel });
        return;
      }
      listener.call(this, event);
    });
  },
});

control.onmessage = ({ data }) => {
  if (data?.count) control.postMessage({ kept: kept.size });
};
