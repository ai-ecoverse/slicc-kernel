import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as entry from '../../dist/index.js';
import { serveKernel } from '../../src/serve.ts';

const { createKernel } = entry;
const FRAME = "frame-ancestors 'self'";
const WORKER_POLICY =
  "script-src 'self' 'unsafe-eval' blob: data:; connect-src 'self' blob: data:; font-src 'none'";
const NAME = 'connect-network-false';
const OFFERED = ['connect-sudo-false', NAME];
const every = (policy) => ({ kernel: policy, process: policy, driver: policy });

async function page(t, workerPolicy, capabilities = OFFERED) {
  const sent = [];
  class MockWorker extends EventTarget {
    postMessage(message) {
      sent.push(message);
      const body =
        message.op === 'connect' ? { result: { mock: 'port' } } : { result: true, capabilities };
      queueMicrotask(() =>
        this.dispatchEvent(new MessageEvent('message', { data: { id: message.id, ...body } }))
      );
    }
    terminate() {}
  }
  const before = [globalThis.Worker, globalThis.crossOriginIsolated, globalThis.fetch];
  Object.assign(globalThis, {
    Worker: MockWorker,
    crossOriginIsolated: true,
    fetch: () => assert.fail('the check made a request'),
  });
  t.after(() => {
    [globalThis.Worker, globalThis.crossOriginIsolated, globalThis.fetch] = before;
  });
  const kernel = await createKernel(workerPolicy === undefined ? {} : { workerPolicy });
  const connects = () => sent.filter((message) => message.op === 'connect').length;
  return { kernel, connects, init: sent.find((message) => message.op === 'init') };
}

const refusal = (missing) => (err) => {
  assert.equal(err.name, 'NetworkPolicyError');
  assert.ok(err instanceof entry.NetworkPolicyError);
  assert.equal(err.code, 'EPERM');
  assert.deepEqual(err.missing, missing);
  for (const { script, directive } of missing)
    assert.ok(err.message.includes(`${script}: ${directive}`));
  return true;
};

const ALL = ['script-src', 'connect-src', 'font-src'];
const inAll = (...directives) =>
  ['kernel', 'process', 'driver'].flatMap((script) =>
    directives.map((directive) => ({ script, directive }))
  );

test('network: false is refused before a port is made unless each worker script has a declared policy', async (t) => {
  for (const [given, missing] of [
    [undefined, inAll(...ALL)],
    [{}, inAll(...ALL)],
    [
      { kernel: WORKER_POLICY, process: WORKER_POLICY },
      ALL.map((directive) => ({ script: 'driver', directive })),
    ],
    [
      { ...every(WORKER_POLICY), process: true },
      ALL.map((directive) => ({ script: 'process', directive })),
    ],
    [every(FRAME), inAll(...ALL)],
    [every(WORKER_POLICY.replace("; font-src 'none'", '')), inAll('font-src')],
    [every(WORKER_POLICY.replace("'none'", '')), inAll('font-src')],
    [every(WORKER_POLICY.replace("'none'", "'self'")), inAll('font-src')],
    [every(WORKER_POLICY.replace('blob: data:;', 'blob: data: https:;')), inAll('script-src')],
    [every(`${WORKER_POLICY}; connect-src 'self'`), inAll('connect-src')],
    [every(WORKER_POLICY.replace("connect-src 'self'", 'connect-src *')), inAll('connect-src')],
    [every(`${WORKER_POLICY}; script-src-elem *`), inAll('script-src-elem')],
    [every(`${WORKER_POLICY}; worker-src https:`), inAll('worker-src')],
    [every(`${WORKER_POLICY}, ${FRAME}`), inAll(...ALL)],
    [every(`${WORKER_POLICY}\n`), inAll(...ALL)],
  ]) {
    await t.test(JSON.stringify(given?.kernel ?? given ?? 'none'), async (t) => {
      const { kernel, connects, init } = await page(t, given);
      assert.equal(kernel.supports(NAME), false);
      assert.equal('workerPolicy' in init, false);
      await assert.rejects(kernel.connect({ network: false }), refusal(missing));
      assert.equal(connects(), 0);
      await kernel.connect({ sudo: false });
      assert.equal(connects(), 1);
    });
  }
});

test('network: false takes the declared policy, also with frame-ancestors, a tighter source list or worker-src', async (t) => {
  assert.equal(entry.WORKER_POLICY, WORKER_POLICY);
  for (const policy of [
    WORKER_POLICY,
    `${WORKER_POLICY}; ${FRAME}`,
    `${FRAME}; ${WORKER_POLICY};`,
    WORKER_POLICY.replace("script-src 'self' ", 'Script-Src '),
    `${WORKER_POLICY}; worker-src 'self' blob:`,
  ]) {
    await t.test(policy, async (t) => {
      const { kernel, connects, init } = await page(t, every(policy));
      assert.equal(kernel.supports(NAME), true);
      assert.deepEqual(init.workerPolicy, every(policy));
      await kernel.connect({ network: false });
      assert.equal(connects(), 1);
      kernel.terminate();
      assert.equal(kernel.supports(NAME), false);
    });
  }
});

test('the policies are read once, when the kernel is made, and only by createKernel', async (t) => {
  const given = every(WORKER_POLICY);
  const { kernel } = await page(t, given);
  given.process = '';
  await kernel.connect({ network: false });
  const none = await page(t, undefined);
  await assert.rejects(
    none.kernel.connect({ network: false, workerPolicy: every(WORKER_POLICY) }),
    {
      name: 'NetworkPolicyError',
    }
  );
  for (const wrong of [null, 'yes', [], { ...every(WORKER_POLICY), other: WORKER_POLICY }])
    await assert.rejects(createKernel({ workerPolicy: wrong }), { name: 'TypeError' });
});

test('with a complete declaration, a worker that does not offer network: false is refused before connect is posted', async (t) => {
  for (const capabilities of [undefined, [], ['connect-sudo-false'], `${NAME}`]) {
    const { kernel, connects } = await page(t, every(WORKER_POLICY), capabilities ?? null);
    assert.equal(kernel.supports(NAME), false);
    await assert.rejects(kernel.connect({ network: false }), (err) => {
      assert.equal(err.code, 'ENOSYS');
      assert.deepEqual(err.unsupported, [NAME]);
      return true;
    });
    assert.equal(connects(), 0);
  }
});

test('the worker checks the declaration again: it offers and accepts network: false only with one', async (t) => {
  const { memoryRoot } = await import('../../dist/node.js');
  for (const [workerPolicy, holds] of [
    [undefined, false],
    [every(WORKER_POLICY), true],
    [{ kernel: WORKER_POLICY, process: WORKER_POLICY }, false],
    [every('default-src *'), false],
  ]) {
    const { port1, port2 } = new MessageChannel();
    t.after(() => port1.close());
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
    const init = { op: 'init', metadata: false, media: false, ca: false, capabilities: true };
    const { capabilities } = await ask({ ...init, ...(workerPolicy ? { workerPolicy } : {}) });
    assert.equal(capabilities.includes(NAME), holds);
    for (const more of [{}, { require: [NAME] }]) {
      const answer = await ask({ op: 'connect', network: false, ...more });
      assert.equal(answer.code, holds ? undefined : 'ENOSYS');
      assert.equal(answer.result instanceof MessagePort, holds);
      answer.result?.close();
    }
  }
});
