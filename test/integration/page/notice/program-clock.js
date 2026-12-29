const sab = new SharedArrayBuffer(24);
const state = new Float64Array(sab);
const clock = `(() => {
  const real = performance.now.bind(performance);
  let state;
  self.addEventListener('message', (e) => {
    if (!e.data?.programClock) return;
    state = new Float64Array(e.data.programClock);
    e.stopImmediatePropagation();
  });
  performance.now = () => {
    if (!state || state[0] === 0) return real();
    const [, at, rate] = state;
    return at + (performance.timeOrigin + real() - at) * rate - performance.timeOrigin;
  };
})();
`;
const open = XMLHttpRequest.prototype.open;
const text = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'responseText').get;
let pending = false;
let programs;
XMLHttpRequest.prototype.open = function (method, url, ...rest) {
  this.programClock = String(url).includes('/process-worker.js');
  return open.call(this, method, url, ...rest);
};
Object.defineProperty(XMLHttpRequest.prototype, 'responseText', {
  get() {
    const body = text.call(this);
    if (!this.programClock) return body;
    pending = true;
    return clock + body;
  },
});
const blob = URL.createObjectURL;
URL.createObjectURL = (object) => {
  const url = blob(object);
  if (pending) programs = url;
  pending = false;
  return url;
};
const Real = self.Worker;
self.Worker = class extends Real {
  constructor(url, options) {
    super(url, options);
    if (String(url) === programs) super.postMessage({ programClock: sab });
  }
};
const control = new BroadcastChannel('notice-caches-program-clock');
control.onmessage = ({ data }) => {
  if (data.freeze || data.slow) {
    state[1] = performance.timeOrigin + performance.now();
    state[2] = data.slow ?? 0;
    state[0] = 1;
  }
  if (data.advance) state[1] += data.advance;
  if (data.thaw) state[0] = 0;
  control.postMessage({ done: data.id });
};
