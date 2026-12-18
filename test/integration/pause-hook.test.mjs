import assert from 'node:assert/strict';
import { after, test } from 'node:test';

globalThis.self = { location: { href: 'https://kernel.test/?id=h' } };
globalThis.LockManager = class {
  request() {}
  query() {}
};
globalThis.IDBObjectStore = class {
  get() {}
};
globalThis.IDBTransaction = class {};
Object.defineProperty(IDBTransaction.prototype, 'oncomplete', {
  configurable: true,
  get() {},
  set() {},
});
const Channel = globalThis.BroadcastChannel;
globalThis.BroadcastChannel = class extends Channel {
  constructor(name) {
    super(name);
    this.unref();
  }
};
Object.defineProperty(
  BroadcastChannel.prototype,
  'onmessage',
  Object.getOwnPropertyDescriptor(Channel.prototype, 'onmessage')
);
await import('./page/rename/pause.js');

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const control = new BroadcastChannel('pause-control');
const log = [];
control.onmessage = ({ data }) => log.push(data);
const lock = new BroadcastChannel('slicc-locks:v1:root');
const received = [];
lock.onmessage = ({ data }) => received.push(data);
const peer = new BroadcastChannel('slicc-locks:v1:root');
after(() => {
  for (const c of [control, lock, peer]) c.close();
});

const steer = async (m) => {
  const seq = Math.random();
  control.postMessage({ id: 'h', seq, ...m });
  for (let i = 0; i < 100 && !log.some((d) => d.done === seq); i++) await delay(10);
};

test('a generic freeze holds messages back without reporting a frozen ask', async () => {
  await steer({ set: { freeze: true } });
  peer.postMessage({ from: 'k', reassert: true });
  peer.postMessage({ from: 'k', id: '1', ask: { op: 'fwait' } });
  await delay(100);
  const held = received.length;
  const reported = log.some((d) => 'frozenAsk' in d);
  await steer({ thaw: true });
  await delay(50);
  assert.equal(held, 0);
  assert.equal(reported, false);
  assert.equal(received.length, 2);
});

test('freezeAsk holds back and reports only asks of its op', async () => {
  received.length = 0;
  log.length = 0;
  await steer({ set: { freezeAsk: 'fwait' } });
  peer.postMessage({ from: 'k', reassert: true });
  peer.postMessage({ from: 'k', id: '2', ask: { op: 'fset' } });
  peer.postMessage({ from: 'k', id: '3', ask: { op: 'fwait' } });
  await delay(100);
  assert.deepEqual(
    received.map((d) => d.id),
    [undefined, '2']
  );
  assert.deepEqual(
    log.filter((d) => 'frozenAsk' in d),
    [{ id: 'h', frozenAsk: 'fwait' }]
  );
  await steer({ thaw: true });
  await delay(50);
  assert.deepEqual(
    received.map((d) => d.id),
    [undefined, '2', '3']
  );
});
