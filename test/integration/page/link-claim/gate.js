const id = new URL(self.location.href).searchParams.get('id');
const ch = new BroadcastChannel('slicc-link-claim-test');
const request = navigator.locks.request.bind(navigator.locks);
const held = new Map();
ch.onmessage = ({ data }) => held.get(data)?.();
navigator.locks.request = function (name, ...args) {
  const path =
    typeof name === 'string' && name.match(/^slicc-excl:.*:(\/tmp\/link-claim-(file|dir))$/);
  if (!path) return request(name, ...args);
  const at = path[1];
  const callback = args.pop();
  const asked = request(name, ...args, async (lock) => {
    if (id === 'link') {
      const { promise, resolve } = Promise.withResolvers();
      held.set(at, resolve);
      ch.postMessage({ at, phase: 'held' });
      try {
        await promise;
      } finally {
        held.delete(at);
      }
    }
    return callback(lock);
  });
  if (id === 'peer') ch.postMessage({ at, phase: 'queued' });
  return asked;
};
