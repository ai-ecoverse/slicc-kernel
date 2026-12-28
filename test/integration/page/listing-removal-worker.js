import '/dist/kernel-worker.js';

const name = new URL(import.meta.url).searchParams.get('name');
const control = new BroadcastChannel('listing-removal');
let armed = false;
let release = () => {};
control.onmessage = ({ data }) => {
  if (data.go) return release();
  armed = true;
  control.postMessage({ armed: true });
};
const getFile = FileSystemFileHandle.prototype.getFile;
FileSystemFileHandle.prototype.getFile = async function () {
  if (armed && this.name === name) {
    armed = false;
    const { promise, resolve } = Promise.withResolvers();
    release = resolve;
    control.postMessage({ stopped: true });
    await promise;
  }
  return getFile.call(this);
};
