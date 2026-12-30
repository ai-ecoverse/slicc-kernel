import { isMainThread } from 'node:worker_threads';

const own = Object.getOwnPropertyDescriptor(WebAssembly.Memory.prototype, 'buffer').get;
const { grow } = WebAssembly.Memory.prototype;
const seen = new WeakMap();

if (!isMainThread) {
  Object.defineProperty(WebAssembly.Memory.prototype, 'buffer', {
    configurable: true,
    get() {
      const now = own.call(this);
      if (now instanceof ArrayBuffer) return now;
      if (!seen.has(this)) seen.set(this, now);
      return seen.get(this);
    },
  });
  WebAssembly.Memory.prototype.grow = function (pages) {
    seen.delete(this);
    return grow.call(this, pages);
  };
}
