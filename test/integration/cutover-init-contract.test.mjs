import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MessageChannel } from 'node:worker_threads';
import { CUTOVER_PROTOCOL, checkCutover, cutoverHost, cutoverWorker } from '../../src/cutover.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { serveKernel } from '../../src/serve.ts';

for (const mode of ['cancel', 'retry', 'unknown', 'abort acquire', 'old reply'])
  test('cutover v0 callback bridge: ' + mode, async () => {
    const scope = { key: 'partition + root', label: 'fixture' },
      controller = new AbortController(),
      held = Promise.withResolvers(),
      late = Promise.withResolvers(),
      freed = Promise.withResolvers();
    let released = 0,
      attempts = 0;
    const notices = [];
    const lease = {
        status: 'held',
        release: async () => {
          released++;
          freed.resolve();
        },
      },
      hooks = {
        protocol: CUTOVER_PROTOCOL,
        signal: controller.signal,
        onBlocked: async (notice, signal) => {
          assert.equal(notice.scope.key, scope.key);
          assert.equal(signal.aborted, false);
          notices.push(notice.reason);
          return mode === 'cancel'
            ? 'cancel'
            : notice.reason === 'cutover-required'
              ? 'confirm'
              : notice.retryable
                ? 'retry'
                : 'cancel';
        },
        acquireManagedWriters: async () => {
          attempts++;
          if (mode === 'retry' && attempts === 1) return { status: 'busy' };
          if (mode === 'unknown') return { status: 'unknown' };
          if (mode === 'abort acquire') {
            held.resolve();
            return late.promise;
          }
          return lease;
        },
      };
    let host;
    const worker = cutoverWorker((m) => {
      void host.answer(m.cutoverAsk);
    });
    host = cutoverHost(hooks, 5, (m) => worker.reply(m.cutoverReply));
    checkCutover(hooks, false);
    const run = Promise.race([host.cancelled, worker.run(5, scope)]);
    if (mode === 'old reply') worker.reply({ attempt: 4, seq: 1, value: 'confirm' });
    if (mode === 'abort acquire') {
      await held.promise;
      controller.abort();
      await assert.rejects(run, { name: 'AbortError' });
      await host.close();
      late.resolve(lease);
      await freed.promise;
      assert.equal(released, 1);
      return;
    }
    try {
      await assert.rejects(
        run,
        mode === 'cancel' ? { name: 'AbortError' } : { code: 'ECUTOVERUNAVAILABLE' }
      );
    } finally {
      await host.close();
    }
    assert.equal(released, mode === 'unknown' || mode === 'cancel' ? 0 : 1);
    assert.deepEqual(
      notices,
      mode === 'cancel'
        ? ['cutover-required']
        : mode === 'retry'
          ? ['cutover-required', 'close-other-tabs', 'cutover-unavailable']
          : ['cutover-required', 'cutover-unavailable']
    );
  });
test('worker cutover entry cannot open writable stores, seed a registry, reconcile, or retry ordinary init', async (t) => {
  const root = memoryRoot(),
    name = 'cutover-fixture-' + crypto.randomUUID(),
    fixture = await root.getDirectoryHandle(name, { create: true }),
    { port1, port2 } = new MessageChannel();
  t.after(() => {
    port1.close();
    port2.close();
  });
  let writes = 0;
  const forbidden = () => {
    writes++;
    throw Error('writable init entered');
  };
  serveKernel(port1, {
    storage: async () => root,
    metadata: forbidden,
    media: forbidden,
    rootId: forbidden,
    createWorker: forbidden,
  });
  const asks = [];
  const next = () => new Promise((resolve) => port2.once('message', resolve));
  let pending = next();
  port2.postMessage({
    id: 71,
    op: 'cutover-init',
    protocol: CUTOVER_PROTOCOL,
    rootPath: [name],
    metadata: name,
  });
  for (const expected of ['notice', 'acquire', 'release', 'notice']) {
    const { cutoverAsk: q } = await pending;
    asks.push(q);
    assert.equal(q.ask.op, expected);
    pending = next();
    port2.postMessage({
      cutoverReply: {
        attempt: q.attempt,
        seq: q.seq,
        value:
          expected === 'acquire'
            ? 'held'
            : expected === 'release'
              ? 'released'
              : q.ask.value.reason === 'cutover-required'
                ? 'confirm'
                : 'cancel',
      },
    });
  }
  assert.equal((await pending).code, 'ECUTOVERUNAVAILABLE');
  assert.equal(asks.at(-1).ask.value.retryable, false);
  pending = next();
  port2.postMessage({ id: 72, op: 'init' });
  assert.equal((await pending).code, 'ECUTOVERUNAVAILABLE');
  assert.equal(writes, 0);
  assert.deepEqual(await Array.fromAsync(fixture.keys()), []);
});
