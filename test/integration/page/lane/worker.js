const asked = new URLSearchParams(location.search);
globalThis.sliccLanePort = asked.has('port');
if (asked.has('count')) {
  const counts = { channels: 0, port: 0, worker: 0 };
  const Channel = MessageChannel;
  globalThis.MessageChannel = class extends Channel {
    constructor() {
      super();
      counts.channels++;
      this.port1.addEventListener('message', () => counts.port++);
    }
  };
  const Real = Worker;
  globalThis.Worker = class extends Real {
    constructor(...args) {
      super(...args);
      this.addEventListener('message', () => counts.worker++);
    }
  };
  const orders = new BroadcastChannel(`lane-count-${asked.get('count')}`);
  orders.onmessage = ({ data }) => {
    if (data !== 'ask') return;
    orders.postMessage({ ...counts });
    Object.assign(counts, { channels: 0, port: 0, worker: 0 });
  };
}
await import('/dist/kernel-worker.js');
