import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

async function peers() {
  const root = memoryRoot(),
    meta = new MemoryMeta(),
    channel = crypto.randomUUID(),
    copier = new OpfsFs(root, meta, channel);
  await copier.peers().joined();
  await copier.mkdir('/source');
  await copier.mkdir('/destination');
  await copier.writeFile('/source/template', 'source bytes');
  await copier.chmod('/source/template', 0o604);
  const peer = new OpfsFs(root, meta, channel);
  assert.ok(await peer.peers().joined());
  assert.ok(await copier.peers().joined());
  return {
    root,
    meta,
    copier,
    peer,
    src: await root.getDirectoryHandle('source'),
    dst: await root.getDirectoryHandle('destination'),
  };
}
const output = '/destination/copied',
  input = '/source/template';
const result = (p) =>
  p.then(
    () => ({}),
    (err) => ({ code: err.code, message: err.message })
  );
const reached = (phase, finished) =>
  Promise.race([
    phase,
    finished.then((r) => {
      throw Error('operation finished before barrier: ' + JSON.stringify(r));
    }),
  ]);
const content = async (dir, n) => await (await (await dir.getFileHandle(n)).getFile()).text();
for (const exclusive of [true, false])
  for (const side of ['source', 'destination'])
    test((exclusive ? 'exclusive' : 'ordinary') +
      ' copy keeps the ' +
      side +
      ' rename waiting through write failure, abort, unlink and metadata cleanup', {
      timeout: 18000,
    }, async (t) => {
      const { root, meta, copier, peer, src, dst } = await peers(),
        dir = side === 'source' ? src : dst;
      dir.move = undefined;
      const target = 'copied',
        events = [],
        staged = Promise.withResolvers(),
        fail = Promise.withResolvers(),
        noticed = Promise.withResolvers(),
        cleaning = Promise.withResolvers(),
        retire = Promise.withResolvers();
      const fp = Object.getPrototypeOf(await src.getFileHandle('template')),
        open = fp.createWritable,
        forget = meta.remove,
        hear = copier.heardRename;
      t.mock.method(fp, 'createWritable', async function (...args) {
        const stream = await open.apply(this, args);
        if (this.name !== target) return stream;
        const write = stream.write.bind(stream),
          abort = stream.abort.bind(stream);
        stream.write = async (value) => {
          await write(value);
          staged.resolve();
          await fail.promise;
          throw new DOMException('injected failed copy write', 'QuotaExceededError');
        };
        stream.abort = async () => {
          await abort();
          events.push('aborted');
        };
        return stream;
      });
      t.mock.method(meta, 'remove', async function (paths, ...args) {
        if (paths.length === 1 && paths[0] === output) {
          cleaning.resolve();
          await retire.promise;
          await forget.call(this, paths, ...args);
          events.push('metadata removed');
          return;
        }
        return forget.call(this, paths, ...args);
      });
      t.mock.method(copier, 'heardRename', async function (msg) {
        const wait = hear.call(this, msg);
        if (msg.from !== '/' + side) return wait;
        noticed.resolve();
        await wait;
        events.push('rename acknowledged');
      });
      const copy = result(
        copier.copyFile(input, output, { exclusive, owner: { uid: 0, gid: 0, mode: 0o640 } })
      );
      let moved;
      try {
        await reached(staged.promise, copy);
        assert.equal(await content(dst, target), '');
        assert.equal((await meta.get([output]))[0].mode, 0o640);
        moved = result(peer.rename('/' + side, '/moved'));
        await reached(noticed.promise, moved);
        fail.resolve();
        await reached(cleaning.promise, Promise.race([copy, moved]));
        assert.deepEqual(events, ['aborted']);
        assert.equal(await root.getDirectoryHandle(side), dir);
        await assert.rejects(dst.getFileHandle(target), { name: 'NotFoundError' });
        assert.equal((await meta.get([output]))[0].mode, 0o640);
        retire.resolve();
        const [error, move] = await Promise.all([copy, moved]);
        assert.equal(error.code, 'ENOSPC', JSON.stringify(error));
        assert.deepEqual(move, {});
        assert.deepEqual(events, ['aborted', 'metadata removed', 'rename acknowledged']);
      } finally {
        fail.resolve();
        retire.resolve();
        await Promise.all([copy, moved]);
      }
      const source = side === 'source' ? '/moved/template' : input;
      assert.equal(await peer.readFile(source), 'source bytes');
      assert.equal((await peer.stat(source)).mode & 0o777, 0o604);
      assert.equal(await peer.exists('/' + side), false);
      const finalDest = side === 'destination' ? '/moved/copied' : output;
      assert.equal(await peer.exists(finalDest), false);
      assert.deepEqual(await meta.get([output, finalDest]), [undefined, undefined]);
    });

test('a shared-root exclusive copy that loses the destination name to a peer leaves the winner intact', {
  timeout: 10000,
}, async (t) => {
  const { meta, copier, peer, src, dst } = await peers(),
    beforeLock = Promise.withResolvers(),
    proceed = Promise.withResolvers(),
    lock = copier.locked;
  t.mock.method(copier, 'locked', async function (at, ...args) {
    if (at === output) {
      beforeLock.resolve();
      await proceed.promise;
    }
    return lock.call(this, at, ...args);
  });
  const copy = result(copier.copyFile(input, output, { exclusive: true }));
  try {
    await reached(beforeLock.promise, copy);
    await peer.createExclusive(output, { uid: 0, gid: 0, mode: 0o605 });
    await peer.writeFile(output, 'won by peer');
    const winner = await dst.getFileHandle('copied'),
      id = await winner.getUniqueId(),
      rows = structuredClone(await meta.get([output]));
    const opens = t.mock.method(winner, 'createWritable'),
      remove = t.mock.method(dst, 'removeEntry');
    proceed.resolve();
    assert.equal((await copy).code, 'EEXIST');
    assert.equal(opens.mock.callCount(), 0);
    assert.equal(remove.mock.callCount(), 0);
    assert.equal(await (await dst.getFileHandle('copied')).getUniqueId(), id);
    assert.equal(await content(dst, 'copied'), 'won by peer');
    assert.deepEqual(await meta.get([output]), rows);
    assert.equal((await peer.stat(output)).mode & 0o777, 0o605);
    assert.equal(await content(src, 'template'), 'source bytes');
  } finally {
    proceed.resolve();
    await copy;
  }
});
