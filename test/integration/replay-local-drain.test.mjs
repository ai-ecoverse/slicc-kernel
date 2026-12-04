import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

test('a shared replay drains the already-running browser-style local write before claiming a file', {
  timeout: 10000,
}, async (t) => {
  const root = memoryRoot(),
    meta = new MemoryMeta(),
    channel = crypto.randomUUID(),
    fs = new OpfsFs(root, meta, channel),
    peer = new OpfsFs(root, meta, channel);
  assert.ok(await fs.peers().joined());
  assert.ok(await peer.peers().joined());
  const src = await root.getDirectoryHandle('src', { create: true }),
    dst = await root.getDirectoryHandle('dst', { create: true }),
    f = await src.getFileHandle('f', { create: true }),
    w = await f.createWritable();
  await w.write('source');
  await w.close();
  dst.createExclusiveChild = undefined;
  const path = '/.slicc-renames/u';
  await meta.update('/src', () => ({ path: '/src', ino: 7 }));
  await meta.update(path, () => ({
    path,
    rename: {
      at: 1,
      from: '/src',
      to: '/dst',
      root: { ino: 7 },
      lock: fs.renameLocks() + crypto.randomUUID(),
    },
  }));
  const k = 'rename-target:' + path,
    id = await dst.getUniqueId();
  await meta.update(k, () => ({ path: k, replayDirectory: id }));
  const writing = Promise.withResolvers(),
    resume = Promise.withResolvers(),
    draining = Promise.withResolvers(),
    copying = Promise.withResolvers(),
    proceed = Promise.withResolvers(),
    original = fs.fileFor,
    copy = fs.precommitCopy;
  t.mock.method(fs, 'fileFor', async function (...args) {
    if (args[0] === '/dst/f') {
      writing.resolve();
      await resume.promise;
    }
    return original.apply(this, args);
  });
  t.mock.method(fs, 'precommitCopy', async function (...args) {
    copying.resolve('copy');
    await proceed.promise;
    return copy.apply(this, args);
  });
  const create = fs.writeFile('/dst/f', 'local');
  await writing.promise;
  const op = [...fs.inflight].find((op) => op.paths.includes('/dst/f'));
  assert.ok(op);
  let waiter;
  Object.defineProperty(op, 'waiting', {
    get: () => waiter,
    set(value) {
      waiter = value;
      draining.resolve('draining');
    },
  });
  const replay = fs.reconcile();
  try {
    assert.equal(
      await Promise.race([draining.promise, copying.promise, replay.then(() => 'finished')]),
      'draining'
    );
    resume.resolve();
    await create;
    assert.equal(await Promise.race([copying.promise, replay.then(() => 'finished')]), 'copy');
    await assert.rejects(fs.writeFile('/dst/other', 'late'), { code: 'EBUSY' });
  } finally {
    resume.resolve();
    proceed.resolve();
    await Promise.all([create, replay]);
  }
  assert.equal(await (await (await dst.getFileHandle('f')).getFile()).text(), 'local');
  assert.equal(await (await f.getFile()).text(), 'source');
  assert.ok((await meta.under(path))[0].rename.retry);
});
