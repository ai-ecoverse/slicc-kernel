import '/dist/kernel-worker.js';

const name = new URL(import.meta.url).searchParams.get('name');
const control = new BroadcastChannel('create-race');
let armed = true;
const request = LockManager.prototype.request;
LockManager.prototype.request = async function (lock, ...rest) {
  if (armed && lock.startsWith('slicc-excl:') && lock.endsWith(`/${name}`)) {
    armed = false;
    const { promise, resolve } = Promise.withResolvers();
    control.onmessage = ({ data }) => data.go && resolve();
    control.postMessage({ stopped: true });
    await promise;
  }
  return request.call(this, lock, ...rest);
};
