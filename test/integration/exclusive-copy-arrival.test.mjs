import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

for (const side of ['source', 'destination'])
  test('a peer arriving after exclusive copy admission drains the ' +
    side +
    ' tree before renaming it', { timeout: 10000 }, async (t) => {
    const root = memoryRoot(),
      meta = new MemoryMeta(),
      channel = crypto.randomUUID(),
      creator = new OpfsFs(root, meta, channel);
    await creator.peers().joined();
    await creator.mkdir('/source');
    await creator.mkdir('/destination');
    await creator.writeFile('/source/f', 'copy bytes');
    const dir = await root.getDirectoryHandle(side);
    dir.move = undefined;
    const captured = Promise.withResolvers(),
      release = Promise.withResolvers(),
      noticed = Promise.withResolvers(),
      copyInto = creator.copyInto,
      hear = creator.heardRename,
      join = creator.remote.peered;
    let nested = false;
    t.mock.method(creator, 'copyInto', async function (...args) {
      captured.resolve();
      await release.promise;
      return copyInto.apply(this, args);
    });
    t.mock.method(creator, 'heardRename', function (...args) {
      const drained = hear.apply(this, args);
      noticed.resolve();
      return drained;
    });
    const copy = creator.copyFile('/source/f', '/destination/f', { exclusive: true });
    await captured.promise;
    const peer = new OpfsFs(root, meta, channel);
    assert.ok(await peer.peers().joined());
    t.mock.method(creator.remote, 'peered', function () {
      nested = true;
      return join.call(this);
    });
    const move = peer.rename('/' + side, '/moved');
    try {
      await Promise.race([noticed.promise, move.then(() => assert.fail('rename bypassed copy'))]);
      assert.ok(creator.aloneCalls || creator.inflight.size);
      assert.equal(await root.getDirectoryHandle(side), dir);
    } finally {
      release.resolve();
      await Promise.all([copy, move]);
    }
    assert.equal(
      nested,
      false,
      'copy must not join again while its rename acknowledgement is pending'
    );
    assert.equal(
      await peer.readFile((side === 'source' ? '/moved' : '/source') + '/f'),
      'copy bytes'
    );
    assert.equal(
      await peer.readFile((side === 'destination' ? '/moved' : '/destination') + '/f'),
      'copy bytes'
    );
    assert.equal(await peer.exists('/' + side), false);
  });
