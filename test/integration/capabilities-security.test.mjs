import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attachKernel, createKernel } from '../../dist/index.js';
import { createNodeKernel } from '../../dist/node.js';
import { serveKernel } from '../../src/serve.ts';

const ALL = [
  'connect-sudo-false',
  'connect-spawn-false',
  'connect-readonly',
  'connect-folders',
  'connect-folders-checked',
  'connect-folders-renames',
  'mount-noother',
  'users-remove',
  'user-quota',
  'user-nproc',
  'users-home',
  'users-set-home',
];
const RESTRICTED = [
  [{ sudo: false }, ['connect-sudo-false']],
  [{ spawn: false }, ['connect-spawn-false']],
  [{ readonly: true }, ['connect-readonly']],
  [{ folders: ['/srv'] }, ['connect-folders']],
  [{ sudo: false, spawn: false }, ['connect-sudo-false', 'connect-spawn-false']],
];
const UNKNOWN = [
  [{ sudo: 'ask' }, ['connect-sudo-ask']],
  [{ sudo: 'ask', spawn: false }, ['connect-sudo-ask', 'connect-spawn-false']],
];
const PLAIN = [
  undefined,
  {},
  { user: 'cone', tag: 'a' },
  { sudo: true, spawn: true, readonly: false },
];

async function page(t, answers) {
  const workers = [];
  class MockWorker extends EventTarget {
    constructor() {
      super();
      this.sent = [];
      this.answer = answers[workers.length] ?? {};
      workers.push(this);
    }
    postMessage(message) {
      this.sent.push(message);
      const body =
        message.op === 'init' ? { result: true, ...this.answer } : { result: { mock: 'port' } };
      queueMicrotask(() =>
        this.dispatchEvent(new MessageEvent('message', { data: { id: message.id, ...body } }))
      );
    }
    terminate() {}
  }
  const before = [globalThis.Worker, globalThis.crossOriginIsolated];
  Object.assign(globalThis, { Worker: MockWorker, crossOriginIsolated: true });
  t.after(() => {
    [globalThis.Worker, globalThis.crossOriginIsolated] = before;
  });
  return workers;
}

const connects = (worker) => worker.sent.filter((message) => message.op === 'connect');
const unsupported = (names) => (err) => {
  assert.equal(err.code, 'ENOSYS');
  assert.deepEqual(err.unsupported, names);
  return true;
};

test('a page refuses a restriction its worker did not offer, and posts no connect', async (t) => {
  for (const [label, answer, offered] of [
    ['an older worker', {}, []],
    ['an empty list', { capabilities: [] }, []],
    ['a list with a value that is no name', { capabilities: [...ALL, 1] }, []],
    ['a text', { capabilities: ALL.join() }, []],
    ['an object', { capabilities: { 0: ALL[0], length: 1 } }, []],
    [
      'a part of the names',
      { capabilities: ['connect-spawn-false', 'later'] },
      ['connect-spawn-false'],
    ],
    ['every name', { capabilities: ALL }, ALL],
  ]) {
    await t.test(label, async (t) => {
      const workers = await page(t, [answer]);
      const kernel = await createKernel();
      assert.equal(workers[0].sent[0].capabilities, true);
      for (const name of [...ALL, 'connect-sudo-ask', 'sudo-ask', '', 'toString'])
        assert.equal(kernel.supports(name), offered.includes(name), name);
      let posted = 0;
      for (const [options, names] of [...RESTRICTED, ...UNKNOWN]) {
        const missing = names.filter((name) => !offered.includes(name));
        if (missing.length > 0) {
          await assert.rejects(
            kernel.connect(options),
            unsupported(missing),
            JSON.stringify(options)
          );
        } else {
          await kernel.connect(options);
          posted++;
          assert.deepEqual(connects(workers[0]).at(-1).require, names);
        }
        assert.equal(connects(workers[0]).length, posted);
      }
      for (const options of PLAIN) {
        await kernel.connect(options);
        assert.equal(connects(workers[0]).length, ++posted);
        assert.equal('require' in connects(workers[0]).at(-1), false);
      }
    });
  }
});

test('support belongs to one worker: a second kernel asks its own, and a dead one supports nothing', async (t) => {
  const workers = await page(t, [{ capabilities: ALL }, {}]);
  const first = await createKernel();
  const second = await createKernel();
  assert.equal(first.supports('connect-sudo-false'), true);
  assert.equal(second.supports('connect-sudo-false'), false);
  await assert.rejects(second.connect({ sudo: false }), { code: 'ENOSYS' });
  assert.equal(connects(workers[1]).length, 0);
  first.terminate();
  assert.equal(first.supports('connect-sudo-false'), false);
  await assert.rejects(first.connect({ sudo: false }), { code: 'ENOSYS' });
  assert.equal(connects(workers[0]).length, 0);
});

test('a worker answers an older page as before, and checks what a page requires', async (t) => {
  const { port1, port2 } = new MessageChannel();
  t.after(() => port1.close());
  const { memoryRoot } = await import('../../dist/node.js');
  serveKernel(port2, {
    storage: async () => memoryRoot(),
    createWorker: () => assert.fail('no program may start'),
    locks: null,
  });
  port2.start();
  const waiting = new Map();
  port1.on('message', (data) => waiting.get(data.id)?.(data));
  let ids = 0;
  const ask = (message) => {
    const { promise, resolve } = Promise.withResolvers();
    waiting.set(++ids, resolve);
    port1.postMessage({ ...message, id: ids });
    return promise;
  };
  const init = { op: 'init', metadata: false, media: false, ca: false, users: 'enforce' };
  assert.deepEqual(await ask(init), { id: 1, result: true });
  const again = await ask({ ...init, capabilities: true });
  assert.deepEqual(again, { id: 2, result: true, capabilities: ALL });
  for (const message of [
    { sudo: 'ask' },
    { network: false },
    { require: ['connect-sudo-false'] },
    { sudo: false, require: ['connect-sudo-false', 'connect-readonly'] },
    { sudo: false, spawn: false, require: ['connect-sudo-false'] },
    { sudo: false, require: ['connect-sudo-false', 'connect-sudo-false'] },
    { sudo: false, require: 'connect-sudo-false' },
    { sudo: false, require: ['later'] },
    { folders: ['/srv'], require: ['connect-sudo-false'] },
    { require: ['connect-folders'] },
  ]) {
    const answer = await ask({ op: 'connect', ...message });
    assert.deepEqual([answer.code, answer.result], ['ENOSYS', undefined], JSON.stringify(message));
  }
  assert.equal((await ask({ op: 'connect', network: 'no' })).result, undefined);
  for (const message of [{}, { sudo: false }, { sudo: false, require: ['connect-sudo-false'] }]) {
    const { result } = await ask({ op: 'connect', ...message });
    assert.ok(result instanceof MessagePort);
    result.close();
  }
});

test('a lease worker keeps its exact acknowledgement, with the names beside it only for a page that asks', async (t) => {
  const lease = {
    tag: 'job',
    adapter: { request: () => assert.fail('no request'), action: () => assert.fail('no action') },
  };
  const options = { cdpLease: lease, metadata: false, media: false, ca: false };
  for (const [answer, offered] of [
    [{ result: 'cdp-lease-v1' }, false],
    [{ result: 'cdp-lease-v1', capabilities: ALL }, true],
  ]) {
    const workers = await page(t, [answer]);
    const kernel = await createKernel(options);
    assert.equal(kernel.supports('connect-sudo-false'), offered);
    if (!offered) await assert.rejects(kernel.connect({ sudo: false }), { code: 'ENOSYS' });
    assert.equal(connects(workers[0]).length, 0);
    await kernel.connect({ tag: 'job' });
    assert.equal(connects(workers[0]).length, 1);
  }
  await page(t, [{ result: true, capabilities: ALL }]);
  await assert.rejects(createKernel(options), /lease-only/);
});

test('a client learns what its own port supports, and older sides see no change', async (t) => {
  for (const [answer, offered] of [
    [undefined, []],
    [['start-mock'], ['start-mock']],
    [['start-mock', null], []],
    ['start-mock', []],
  ]) {
    const { port1, port2 } = new MessageChannel();
    port2.on('message', ({ hello }) => {
      if (!hello) return;
      assert.equal(hello.capabilities, true);
      port2.postMessage({
        hello: { protocol: [1, 18], ...(answer === undefined ? {} : { capabilities: answer }) },
      });
    });
    const client = await attachKernel(port1, { locks: null });
    assert.equal(client.supports('start-mock'), offered.includes('start-mock'));
    assert.equal(client.supports('connect-sudo-false'), false);
    void client.close();
    port2.close();
    await client.closed;
    assert.equal(client.supports('start-mock'), false);
  }
  const kernel = await createNodeKernel();
  t.after(() => kernel.terminate());
  const hello = async (message) => {
    const port = await kernel.connect();
    const answered = new Promise((resolve) => port.on('message', resolve));
    port.postMessage({ hello: { protocol: [1, 18], ...message } });
    const answer = await answered;
    port.close();
    return answer.hello;
  };
  assert.equal('capabilities' in (await hello({})), false);
  assert.deepEqual((await hello({ capabilities: true })).capabilities, []);
});

test('the Node kernel supports exactly the options it enforces', async (t) => {
  const kernel = await createNodeKernel();
  t.after(() => kernel.terminate());
  for (const name of [...ALL, 'connect-network-false']) assert.equal(kernel.supports(name), true);
  assert.equal(kernel.supports('sudo-ask'), false);
  assert.equal(kernel.supports('connect-sudo-ask'), false);
  for (const [options, names] of UNKNOWN)
    await assert.rejects(
      kernel.connect(options),
      unsupported(names.filter((n) => !ALL.includes(n)))
    );
  for (const [options] of [...RESTRICTED, [{ network: false }]])
    (await kernel.connect(options)).close();
});
