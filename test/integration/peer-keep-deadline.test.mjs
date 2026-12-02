import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { RemoteWatch } from '../../src/fs/remote.ts';
import { PEER_RM_MS, UnlinkedKeeper } from '../../src/fs/unlinked.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

test('rm waits for a silent holder until the peer rm deadline, then keeps the unlinked bytes', async (t) => {
  const fs = new OpfsFs(memoryRoot()),
    remote = new RemoteWatch(crypto.randomUUID(), { locks: null });
  t.after(() => remote.channel.close());
  await fs.writeFile('/f', 'old\n');
  const armed = Promise.withResolvers();
  let heard, hidden;
  const keeper = new UnlinkedKeeper(fs, [], () => '/', {
    peers: {
      shared: () => true,
      heldWithin: (path) => [{ path, tab: 'silent', instance: 'holder' }],
      ask: async (tab, body, cap) => {
        const ack = remote.ask(tab, body, cap);
        if (body.keeping) {
          armed.resolve(cap);
          heard = await ack;
          return heard;
        }
        hidden = body.kept.items[0].hidden;
        return ack;
      },
    },
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const removed = keeper.wrap().rm('/f');
  assert.equal(await armed.promise, PEER_RM_MS);
  t.mock.timers.tick(PEER_RM_MS - 1);
  await Promise.resolve();
  assert.equal(heard, undefined);
  assert.equal(await fs.exists('/f'), true);
  t.mock.timers.tick(1);
  await removed;
  assert.equal(heard, false);
  assert.equal(await fs.exists('/f'), false);
  assert.equal(await fs.readFile(hidden), 'old\n');
  t.mock.timers.tick(PEER_RM_MS);
});
