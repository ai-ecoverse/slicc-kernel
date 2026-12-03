import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CUTOVER_PROTOCOL, cutoverHost, cutoverWorker } from '../../src/cutover.ts';
import { fixtureWriterVeto } from '../../src/cutover-veto.ts';

test('retry after an independent kernel veto drops both holds before UI and reacquires the host before rechecking', async () => {
  const metadata = 'cutover-fixture-' + crypto.randomUUID(),
    scope = { key: metadata },
    events = [],
    key = 'slicc-cutover-fixture:' + metadata;
  let managed = false,
    turn = 0,
    closed = false;
  const entered = Promise.withResolvers(),
    releaseOld = Promise.withResolvers();
  const old = navigator.locks.request('slicc-kernel-dirs:' + metadata + ':watch:old', async () => {
    entered.resolve();
    await releaseOld.promise;
  });
  await entered.promise;
  const guardHeld = async () =>
    ((await navigator.locks.query()).held ?? []).some((l) => l.name === key);
  const hooks = {
    protocol: CUTOVER_PROTOCOL,
    onBlocked: async (n) => {
      assert.equal(managed, false);
      assert.equal(await guardHeld(), false);
      events.push(n.reason);
      if (n.reason === 'close-other-tabs') {
        releaseOld.resolve();
        await old;
        closed = true;
        return 'retry';
      }
      return n.reason === 'cutover-required' ? 'confirm' : 'cancel';
    },
    acquireManagedWriters: async () => {
      assert.equal(await guardHeld(), false);
      assert.equal(managed, false);
      managed = true;
      events.push('acquire-host');
      return {
        status: 'held',
        release: async () => {
          assert.equal(managed, true);
          assert.equal(await guardHeld(), false);
          managed = false;
          events.push('release-host');
        },
      };
    },
  };
  let host;
  const worker = cutoverWorker((m) => {
    void host.answer(m.cutoverAsk);
  });
  host = cutoverHost(hooks, 3, (m) => worker.reply(m.cutoverReply));
  try {
    await assert.rejects(
      worker.run(3, scope, () =>
        fixtureWriterVeto(
          metadata,
          async () => {
            assert.ok(managed);
            assert.ok(await guardHeld());
            if (++turn === 2) assert.ok(closed);
            events.push('recheck-kernel');
            return true;
          },
          navigator.locks
        )
      ),
      { code: 'ECUTOVERUNAVAILABLE' }
    );
  } finally {
    releaseOld.resolve();
    await old;
    await host.close();
  }
  assert.deepEqual(events, [
    'cutover-required',
    'acquire-host',
    'recheck-kernel',
    'release-host',
    'close-other-tabs',
    'acquire-host',
    'recheck-kernel',
    'release-host',
    'cutover-unavailable',
  ]);
});
