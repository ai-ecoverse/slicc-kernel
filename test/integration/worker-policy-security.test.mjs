import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as entry from '../../dist/index.js';
import { scriptUrls } from '../../src/pin.ts';
import { serveKernel } from '../../src/serve.ts';

const { createKernel } = entry;
const FRAME = "frame-ancestors 'self'";
const WORKER_POLICY =
  "default-src 'none'; script-src 'unsafe-eval' blob: data:; worker-src blob:; connect-src blob: data:";
const NAME = 'connect-network-false';
const OFFERED = ['connect-sudo-false', NAME];
const every = (policy) => ({ kernel: policy, process: policy, driver: policy });

async function page(t, workerPolicy, capabilities = OFFERED, { status = 200, ...options } = {}) {
  const sent = [];
  const read = [];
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
  const names = ['Worker', 'crossOriginIsolated', 'fetch', 'location'];
  const before = names.map((name) => globalThis[name]);
  Object.assign(globalThis, {
    Worker: MockWorker,
    crossOriginIsolated: true,
    location: { href: 'https://page.test/app/' },
    fetch: async (url) => {
      read.push(url.href);
      return new Response(`script ${url.pathname.split('/').at(-1)}`, { status });
    },
  });
  t.after(() => {
    for (const [i, name] of names.entries()) globalThis[name] = before[i];
  });
  const kernel = await createKernel({
    ...(workerPolicy === undefined ? {} : { workerPolicy }),
    ...options,
  });
  const connects = () => sent.filter((message) => message.op === 'connect').length;
  return { kernel, connects, read, init: sent.find((message) => message.op === 'init') };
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

const ALL = ['default-src', 'script-src', 'worker-src', 'connect-src'];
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
    [every(WORKER_POLICY.replace("default-src 'none'; ", '')), inAll('default-src')],
    [every(WORKER_POLICY.replace("'none'", '')), inAll('default-src')],
    [every(WORKER_POLICY.replace("'none'", "'self'")), inAll('default-src')],
    [
      every(WORKER_POLICY.replace("script-src 'unsafe", "script-src 'self' 'unsafe")),
      inAll('script-src'),
    ],
    [
      every(
        WORKER_POLICY.replace("script-src 'unsafe", "script-src https://page.test/dist/ 'unsafe")
      ),
      inAll('script-src'),
    ],
    [every(WORKER_POLICY.replace('data:; worker', 'data: https:; worker')), inAll('script-src')],
    [
      every(WORKER_POLICY.replace('connect-src blob:', "connect-src 'self' blob:")),
      inAll('connect-src'),
    ],
    [
      every(WORKER_POLICY.replace('connect-src blob:', 'connect-src https://page.test blob:')),
      inAll('connect-src'),
    ],
    [every(WORKER_POLICY.replace('connect-src blob:', 'connect-src *')), inAll('connect-src')],
    [
      every(WORKER_POLICY.replace('worker-src blob:', "worker-src 'self' blob:")),
      inAll('worker-src'),
    ],
    [every(`${WORKER_POLICY}; connect-src blob:`), inAll('connect-src')],
    [every(`${WORKER_POLICY}; script-src-elem 'self'`), inAll('script-src-elem')],
    [every(`${WORKER_POLICY}; font-src 'self'`), inAll('font-src')],
    [every(`${WORKER_POLICY}; img-src data:`), inAll('img-src')],
    [every(`${WORKER_POLICY}; report-uri /reports`), inAll('report-uri')],
    [every(`${WORKER_POLICY}; later-src x`), inAll('later-src')],
    [every(`${WORKER_POLICY}, ${FRAME}`), inAll(...ALL)],
    [every(`${WORKER_POLICY}\n`), inAll(...ALL)],
  ]) {
    await t.test(JSON.stringify(given?.kernel ?? given ?? 'none'), async (t) => {
      const { kernel, connects, init, read } = await page(t, given);
      assert.equal(kernel.supports(NAME), false);
      assert.deepEqual(['workerPolicy' in init, 'workerScripts' in init], [false, false]);
      assert.deepEqual(read, []);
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
    WORKER_POLICY.replace("script-src 'unsafe-eval' blob:", "Script-Src 'wasm-unsafe-eval'"),
    WORKER_POLICY.replace('connect-src blob: data:', "connect-src 'none'"),
    `${WORKER_POLICY}; font-src 'none'; upgrade-insecure-requests`,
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

test('with a complete declaration, the page reads the process and driver scripts beside the kernel worker and hands them over', async (t) => {
  for (const [options, beside] of [
    [{}, new URL('../../dist/', import.meta.url).href],
    [{ worker: '/k/kernel-worker.js?v=1' }, 'https://page.test/k/'],
    [{ worker: new URL('https://page.test/other/worker.js') }, 'https://page.test/other/'],
  ]) {
    const { init, read } = await page(t, every(WORKER_POLICY), OFFERED, options);
    const urls = ['process', 'driver'].map((name) => `${beside}${name}-worker.js`);
    assert.deepEqual(read, urls);
    const { process, driver } = init.workerScripts;
    for (const [script, url] of [
      [process, urls[0]],
      [driver, urls[1]],
    ]) {
      assert.equal(script.type, 'text/javascript');
      const name = url.split('/').at(-1);
      assert.equal(await script.text(), `script ${name}\n//# sourceURL=${url}\n`);
    }
  }
  await assert.rejects(page(t, every(WORKER_POLICY), OFFERED, { status: 404 }), {
    message: /process-worker\.js answered 404$/,
  });
});

test('the kernel worker takes the scripts it is handed without a request, and reads them itself only when it gets none', (t) => {
  const asked = [];
  const before = globalThis.XMLHttpRequest;
  globalThis.XMLHttpRequest = class {
    open(_, url) {
      asked.push(url);
      this.status = url.endsWith('driver.js') ? 503 : 200;
      this.responseText = 'read';
    }
    send() {}
  };
  t.after(() => {
    globalThis.XMLHttpRequest = before;
  });
  const at = {
    process: new URL('https://page.test/process.js'),
    driver: new URL('https://page.test/driver.js'),
  };
  const given = { process: new Blob(['a']), driver: new Blob(['b']) };
  for (const url of Object.values(scriptUrls(given, at))) assert.match(url, /^blob:/);
  assert.deepEqual(asked, []);
  const own = scriptUrls(undefined, at);
  assert.match(own.process, /^blob:/);
  assert.equal(own.driver, at.driver.href);
  assert.deepEqual(asked, [at.process.href, at.driver.href]);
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
  const workerScripts = { process: new Blob(['a']), driver: new Blob(['b']) };
  for (const [declared, holds] of [
    [{}, false],
    [{ workerPolicy: every(WORKER_POLICY), workerScripts }, true],
    [{ workerPolicy: every(WORKER_POLICY) }, false],
    [{ workerPolicy: { kernel: WORKER_POLICY, process: WORKER_POLICY }, workerScripts }, false],
    [{ workerPolicy: every('default-src *'), workerScripts }, false],
  ]) {
    const pins = [];
    const { port1, port2 } = new MessageChannel();
    t.after(() => port1.close());
    serveKernel(port2, {
      storage: async () => memoryRoot(),
      createWorker: () => assert.fail('no program may start'),
      pin: (scripts) => pins.push(scripts),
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
    const { capabilities } = await ask({ ...init, ...declared });
    assert.equal(capabilities.includes(NAME), holds);
    assert.equal(pins.length, 1);
    if (declared.workerScripts) assert.equal(await pins[0].process.text(), 'a');
    else assert.equal(pins[0], undefined);
    for (const more of [{}, { require: [NAME] }]) {
      const answer = await ask({ op: 'connect', network: false, ...more });
      assert.equal(answer.code, holds ? undefined : 'ENOSYS');
      assert.equal(answer.result instanceof MessagePort, holds);
      answer.result?.close();
    }
  }
});
