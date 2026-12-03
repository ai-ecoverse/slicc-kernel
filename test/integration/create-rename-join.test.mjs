import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

for (const kind of ['file', 'directory', 'copy'])
  test('a joining exclusive ' +
    kind +
    ' creator does not hold up the rename acknowledgement needed by its peer flush', {
    timeout: 12000,
  }, async (t) => {
    const root = memoryRoot(),
      meta = new MemoryMeta(),
      name = crypto.randomUUID(),
      src = await root.getDirectoryHandle('source', { create: true });
    src.move = undefined;
    await src.getFileHandle('log', { create: true });
    const mover = new OpfsFs(root, meta, name);
    await mover.peers().joined();
    if (kind === 'copy') await mover.writeFile('/template', 'template bytes');
    const asked = Promise.withResolvers(),
      admitted = Promise.withResolvers(),
      joining = Promise.withResolvers(),
      breaker = Promise.withResolvers();
    let flushing;
    mover.onPeer(async () => {
      asked.resolve();
      await admitted.promise;
      flushing = mover
        .pwrite('/source/log', 0, Uint8Array.of(17), false, { create: false })
        .catch((e) => {
          if (e.code !== 'ENOENT') throw e;
          return mover.pwrite('/renamed/log', 0, Uint8Array.of(17), false, { create: false });
        });
      await Promise.race([flushing, breaker.promise]);
    });
    const creator = new OpfsFs(root, meta, name);
    await asked.promise;
    const join = creator.remote.peered,
      enter = mover.admitted,
      hear = creator.heardRename;
    t.mock.method(creator.remote, 'peered', function () {
      joining.resolve();
      return join.call(this);
    });
    t.mock.method(mover, 'admitted', function (...args) {
      admitted.resolve();
      return enter.apply(this, args);
    });
    let registered;
    t.mock.method(creator, 'heardRename', function (...args) {
      registered =
        [...this.inflight].some((op) => op.paths.includes('/source/new')) || this.aloneCalls > 0;
      if (registered) breaker.resolve();
      return hear.apply(this, args);
    });
    const create = (
      kind === 'file'
        ? creator.createExclusive('/source/new')
        : kind === 'copy'
          ? creator.copyFile('/template', '/source/new', { exclusive: true })
          : creator.mkdir('/source/new')
    ).then(
      () => 'created',
      (e) => e.code
    );
    try {
      await joining.promise;
      await mover.rename('/source', '/renamed');
      assert.equal(await create, 'ENOENT');
      await flushing;
      assert.equal(registered, false);
      assert.deepEqual(await mover.readFileBuffer('/renamed/log'), Uint8Array.of(17));
      assert.equal(await mover.exists('/renamed/new'), false);
      if (kind === 'copy') assert.equal(await mover.readFile('/template'), 'template bytes');
    } finally {
      breaker.resolve();
      admitted.resolve();
      await Promise.allSettled([create, flushing]);
    }
  });
