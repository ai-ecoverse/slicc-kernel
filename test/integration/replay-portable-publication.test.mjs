import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { RenameManifest } from '../../src/fs/rename-manifest.ts';
import { keptLock, UNLINKED_DIR, UnlinkedKeeper, whenLast } from '../../src/fs/unlinked.ts';
import { VfsNode } from '../../src/kernel/vfs-file.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

function portable(t, root) {
  const proto = Object.getPrototypeOf(root),
    claim = Object.getOwnPropertyDescriptor(proto, 'createExclusiveChild');
  Object.defineProperty(proto, 'createExclusiveChild', { ...claim, value: undefined });
  t.after(() => Object.defineProperty(proto, 'createExclusiveChild', claim));
  t.mock.method(proto, 'getUniqueId', async () => undefined);
}

async function snapshot(dir, copy) {
  for await (const child of dir.values()) {
    if (child.kind === 'directory')
      await snapshot(child, await copy.getDirectoryHandle(child.name, { create: true }));
    else {
      const f = await copy.getFileHandle(child.name, { create: true }),
        w = await f.createWritable();
      await w.write(await child.getFile());
      await w.close();
    }
  }
}

test('a cold portable replay finishes a tree captured before a writable closed', async (t) => {
  const root = memoryRoot(),
    meta = new MemoryMeta(),
    channel = crypto.randomUUID(),
    fs = new OpfsFs(root, meta, channel);
  portable(t, root);
  await fs.mkdir('/src');
  await fs.writeFile('/src/f', 'data');
  await fs.chmod('/src/f', 0o640);
  const src = await root.getDirectoryHandle('src');
  src.move = undefined;
  (await src.getFileHandle('f')).move = undefined;
  const cold = memoryRoot(),
    records = new MemoryMeta(),
    write = fs.writeCopy;
  let stopped = false;
  t.mock.method(fs, 'writeCopy', async function (target, file) {
    if (!stopped) {
      await snapshot(root, cold);
      for (const row of await meta.all())
        await records.update(row.path, () => structuredClone(row));
      stopped = true;
    }
    return write.call(this, target, file);
  });
  await fs.rename('/src', '/dst');
  assert.ok(stopped);
  assert.equal(
    await (
      await (await (await cold.getDirectoryHandle('src')).getFileHandle('f')).getFile()
    ).text(),
    'data'
  );
  await assert.rejects((await cold.getDirectoryHandle('dst')).getFileHandle('f'), {
    name: 'NotFoundError',
  });
  const again = new OpfsFs(cold, records, channel);
  await again.reconcile();
  assert.equal(await again.readFile('/dst/f'), 'data');
  assert.equal((await again.stat('/dst/f')).mode & 0o777, 0o640);
  assert.deepEqual(await records.under('/.slicc-renames'), []);
  assert.equal(await again.exists('/src'), false);
});

test('a joining peer cannot remove the empty scratch directory before the first portable claim', {
  timeout: 10000,
}, async (t) => {
  const root = memoryRoot(),
    meta = new MemoryMeta(),
    channel = crypto.randomUUID(),
    mover = new OpfsFs(root, meta, channel);
  portable(t, root);
  await mover.mkdir('/src');
  await mover.writeFile('/src/f', 'original');
  await mover.chmod('/src/f', 0o640);
  const src = await root.getDirectoryHandle('src');
  src.move = undefined;
  (await src.getFileHandle('f')).move = undefined;
  const exists = mover.handleExists;
  let swept = false;
  let retained = false;
  let peer;
  let keeper;
  t.mock.method(mover, 'handleExists', async function (dir, name) {
    const found = await exists.call(this, dir, name);
    if (!swept && dir.name === UNLINKED_DIR && name.startsWith('shared.') && !found) {
      peer = new OpfsFs(root, meta, channel);
      assert.ok(await peer.peers().joined());
      keeper = new UnlinkedKeeper(peer, [], () => '/', { locks: navigator.locks });
      await keeper.sweep('/');
      retained = await root.getDirectoryHandle(UNLINKED_DIR).then(
        (d) => d === dir,
        () => false
      );
      swept = true;
    }
    return found;
  });
  await mover.rename('/src', '/dst');
  assert.ok(swept);
  assert.ok(retained);
  await keeper.sweep('/');
  await assert.rejects(root.getDirectoryHandle(UNLINKED_DIR), { name: 'NotFoundError' });
  assert.equal(await peer.readFile('/dst/f'), 'original');
  assert.equal((await peer.stat('/dst/f')).mode & 0o777, 0o640);
  assert.equal(await mover.exists('/src'), false);
  assert.deepEqual(await meta.under('/.slicc-renames'), []);
});

for (const mode of ['copy', 'replay'])
  test('portable ' +
    mode +
    ' publishes a closed scratch file without admitting a racing creator or buffered writer', {
    timeout: 10000,
  }, async (t) => {
    const root = memoryRoot(),
      meta = new MemoryMeta(),
      channel = crypto.randomUUID(),
      actor = new OpfsFs(root, meta, channel),
      peer = new OpfsFs(root, meta, channel);
    assert.ok(await actor.peers().joined());
    assert.ok(await peer.peers().joined());
    const src = await root.getDirectoryHandle('src', { create: true }),
      f = await src.getFileHandle('f', { create: true }),
      w = await f.createWritable();
    await w.write('source');
    await w.close();
    src.move = undefined;
    f.move = undefined;
    portable(t, root);
    if (mode === 'replay') {
      const path = '/.slicc-renames/' + crypto.randomUUID(),
        dst = await root.getDirectoryHandle('dst', { create: true });
      await meta.update(path, () => ({
        path,
        rename: {
          at: 1,
          from: '/src',
          to: '/dst',
          root: { ino: 33 },
          retainedCopy: true,
          lock: actor.renameLocks() + crypto.randomUUID(),
        },
      }));
      await new RenameManifest(meta, path, '/dst').bindDirectory('', dst, true);
    }
    const ready = Promise.withResolvers(),
      resume = Promise.withResolvers(),
      queued = Promise.withResolvers(),
      entered = Promise.withResolvers(),
      p = Object.getPrototypeOf(f),
      move = p.move,
      wait = peer.peerMoved,
      open = peer.fileFor;
    let published = false,
      earlyPeerWrite = false;
    t.mock.method(peer, 'peerMoved', function (...args) {
      queued.resolve();
      return wait.apply(this, args);
    });
    t.mock.method(peer, 'fileFor', function (...args) {
      if (args[0] === '/dst/f' && !published) earlyPeerWrite = true;
      entered.resolve();
      return open.apply(this, args);
    });
    t.mock.method(p, 'move', async function (dir, name) {
      if (this.name.startsWith('shared.') && name === 'f') {
        ready.resolve(this.name);
        await resume.promise;
        await move.call(this, dir, name);
        published = true;
        return;
      }
      return move.call(this, dir, name);
    });
    const manager = new UnlinkedKeeper(
      new OpfsFs(root, meta, undefined, { locks: null }),
      [],
      () => '/',
      { locks: navigator.locks }
    );
    const run = mode === 'copy' ? actor.rename('/src', '/dst') : actor.reconcile();
    let late, buffered;
    try {
      const token = await Promise.race([
        ready.promise,
        run.then(() => assert.fail('copy completed without staging')),
      ]);
      const scratch = await root.getDirectoryHandle(UNLINKED_DIR),
        dst = await root.getDirectoryHandle('dst');
      assert.equal(await (await (await scratch.getFileHandle(token)).getFile()).text(), 'source');
      await assert.rejects(dst.getFileHandle('f'), { name: 'NotFoundError' });
      assert.equal(
        await whenLast(navigator.locks, keptLock('/' + UNLINKED_DIR + '/' + token), async () =>
          assert.fail('sweeper could remove a live scratch')
        ),
        false
      );
      const abandoned = 'shared.' + crypto.randomUUID().replaceAll('-', '');
      await scratch.getFileHandle(abandoned, { create: true });
      await manager.sweep('/');
      assert.deepEqual(await Array.fromAsync(scratch.keys()), [token]);
      await assert.rejects(actor.writeFile('/dst/f', 'O_CREAT'), { code: 'EBUSY' });
      buffered = new VfsNode(actor, '/dst/f', new TextEncoder().encode('writeback'), false, true);
      await assert.rejects(buffered.flush(), { code: 'EBUSY' });
      buffered.revoke();
      late = peer.writeFile('/dst/f', 'after publication');
      await Promise.race([
        queued.promise,
        entered.promise.then(() => assert.fail('peer reached the target before publication')),
      ]);
      await assert.rejects(dst.getFileHandle('f'), { name: 'NotFoundError' });
    } finally {
      resume.resolve();
      await Promise.all([run, late]);
      buffered?.revoke();
    }
    assert.equal(earlyPeerWrite, false);
    assert.equal(await peer.readFile('/dst/f'), 'after publication');
    assert.deepEqual(
      await Array.fromAsync((await root.getDirectoryHandle(UNLINKED_DIR)).keys()),
      []
    );
  });
