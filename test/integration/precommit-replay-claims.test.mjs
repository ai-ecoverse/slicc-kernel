import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

async function put(dir, name, text) {
  const f = await dir.getFileHandle(name, { create: true }),
    w = await f.createWritable();
  await w.write(text);
  await w.close();
  return f;
}
async function seed(protocol, options = {}) {
  const root = memoryRoot(),
    meta = new MemoryMeta(),
    src = await root.getDirectoryHandle('src', { create: true }),
    dst = await root.getDirectoryHandle('dst', { create: true });
  const f = await put(src, 'f', 'source'),
    intent = '/.slicc-renames/' + crypto.randomUUID(),
    r = {
      at: 1,
      from: '/src',
      to: '/dst',
      root: { ino: 17 },
      ...(protocol === 'private' ? { privateCopy: true } : {}),
      ...options,
    };
  await meta.update('/src', () => ({ path: '/src', ino: 17, mode: 0o750 }));
  await meta.update('/src/f', () => ({ path: '/src/f', ino: 32, mode: 0o600 }));
  await meta.update(intent, () => ({ path: intent, rename: r }));
  const targetKey = 'rename-target:' + intent,
    id = await dst.getUniqueId();
  await meta.update(targetKey, () => ({ path: targetKey, replayDirectory: id }));
  return {
    root,
    meta,
    src,
    dst,
    f,
    intent,
    r,
    fs: new OpfsFs(root, meta, undefined, { locks: null }),
  };
}
for (const protocol of ['private', 'coordinated'])
  for (const state of ['different', 'equal'])
    test(
      protocol + ' precommit replay leaves ' + state + ' destination file unopened for writing',
      async (t) => {
        const { fs, meta, intent, dst, src } = await seed(protocol),
          target = await put(dst, 'f', state === 'equal' ? 'source' : 'other!'),
          id = await target.getUniqueId(),
          stamp = (await target.getFile()).lastModified;
        const writable = t.mock.method(target, 'createWritable');
        await fs.reconcile();
        assert.equal(writable.mock.callCount(), 0);
        assert.equal(await (await dst.getFileHandle('f')).getUniqueId(), id);
        assert.equal((await target.getFile()).lastModified, stamp);
        if (state === 'equal') {
          assert.equal(await fs.readFile('/dst/f'), 'source');
          assert.equal((await fs.stat('/dst/f')).mode & 0o777, 0o600);
          assert.equal(await fs.exists('/src'), false);
          assert.deepEqual(await meta.under(intent), []);
        } else {
          assert.equal(await (await target.getFile()).text(), 'other!');
          assert.equal(await (await (await src.getFileHandle('f')).getFile()).text(), 'source');
          assert.ok((await meta.under(intent))[0].rename.retry);
        }
      }
    );
for (const state of ['unbound', 'nonempty', 'matching'])
  test('replacement-stage replay is nonrecursive for a ' + state + ' destination', async () => {
    const { fs, meta, intent, dst, src } = await seed('coordinated', { replace: true });
    const id = await dst.getUniqueId();
    if (state !== 'unbound')
      await meta.update(intent, (e) => ({ ...e, rename: { ...e.rename, replaceId: id } }));
    if (state === 'nonempty') await put(dst, 'peer', 'peer bytes');
    await fs.reconcile();
    assert.equal(await (await fs.root.getDirectoryHandle('dst')).getUniqueId(), id);
    if (state === 'matching') {
      assert.equal(await fs.readFile('/dst/f'), 'source');
      assert.deepEqual(await meta.under(intent), []);
      return;
    }
    assert.ok((await meta.under(intent))[0].rename.retry);
    assert.equal(await (await (await src.getFileHandle('f')).getFile()).text(), 'source');
    if (state === 'nonempty')
      assert.equal(await (await (await dst.getFileHandle('peer')).getFile()).text(), 'peer bytes');
  });
test('a portable replay never reopens a short file left by an interrupted write', async (t) => {
  const { fs, src, dst, meta, intent } = await seed('coordinated');
  fs.locks = { request: async (k, o, cb) => (cb ?? o)(), query: async () => ({}) };
  dst.createExclusiveChild = undefined;
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const get = dst.getFileHandle.bind(dst);
  const cut = t.mock.method(dst, 'getFileHandle', async (name, opts) => {
    const f = await get(name, opts);
    if (opts?.create)
      t.mock.method(f, 'createWritable', async () => ({
        write: async () => {
          throw new DOMException('full', 'QuotaExceededError');
        },
        abort: async () => {},
      }));
    return f;
  });
  await fs.reconcile();
  assert.equal(await (await (await src.getFileHandle('f')).getFile()).text(), 'source');
  assert.equal(await (await (await get('f')).getFile()).text(), '');
  now = (await meta.under(intent))[0].rename.retry.until;
  cut.mock.restore();
  await fs.reconcile();
  assert.equal(await (await (await get('f')).getFile()).text(), '');
  assert.equal(await (await (await src.getFileHandle('f')).getFile()).text(), 'source');
  assert.ok((await meta.under(intent))[0].rename.retry);
});

test('coordinated replay preserves a child already moved out of the source', async () => {
  const { fs, meta, intent, dst, src } = await seed('coordinated');
  const moved = await put(src, 'moved', 'only copy');
  await meta.update('/src/moved', () => ({ path: '/src/moved', mode: 0o640 }));
  await moved.move(dst, 'moved');
  await fs.reconcile();
  assert.deepEqual(await meta.under(intent), []);
  assert.equal(await dst.getFileHandle('moved'), moved);
  assert.equal(await fs.readFile('/dst/moved'), 'only copy');
  assert.equal((await fs.stat('/dst/moved')).mode & 0o777, 0o640);
  assert.equal(await fs.readFile('/dst/f'), 'source');
});
test('an orphan replay waits for the peer already creating its target', {
  timeout: 10000,
}, async (t) => {
  const { root, meta, intent, dst, src } = await seed('coordinated');
  const channel = crypto.randomUUID(),
    actor = new OpfsFs(root, meta, channel),
    peer = new OpfsFs(root, meta, channel);
  await meta.update(intent, (e) => ({
    ...e,
    rename: { ...e.rename, lock: actor.renameLocks() + crypto.randomUUID() },
  }));
  assert.ok(await actor.peers().joined());
  assert.ok(await peer.peers().joined());
  const gate = Promise.withResolvers(),
    proceed = Promise.withResolvers(),
    notice = Promise.withResolvers(),
    open = peer.handleExists.bind(peer),
    hear = peer.heardRename.bind(peer);
  t.mock.method(peer, 'handleExists', async (d, n) => {
    const exists = await open(d, n);
    if (n === 'f' && !exists) {
      gate.resolve();
      await proceed.promise;
    }
    return exists;
  });
  t.mock.method(peer, 'heardRename', async (m) => {
    notice.resolve();
    await hear(m);
  });
  const [orphan] = await meta.under(intent);
  actor.notePeer(orphan.rename.lock, ['/src', '/dst']);
  const creating = peer.createExclusive('/dst/f');
  await gate.promise;
  const replay = actor.reconcile();
  try {
    await Promise.race([
      notice.promise,
      replay.then(() => assert.fail('replay bypassed an admitted creator')),
    ]);
    await assert.rejects(dst.getFileHandle('f'), { name: 'NotFoundError' });
  } finally {
    proceed.resolve();
    await Promise.all([creating, replay]);
  }
  assert.equal(await (await (await dst.getFileHandle('f')).getFile()).text(), '');
  assert.equal(await (await (await src.getFileHandle('f')).getFile()).text(), 'source');
  assert.ok((await meta.under(intent))[0].rename.retry);
});
