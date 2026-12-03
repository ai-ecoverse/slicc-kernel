import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { RenameManifest } from '../../src/fs/rename-manifest.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

test('a bound 400-file tree moves native children without opening a file for bytes', async (t) => {
  const root = memoryRoot(),
    meta = new MemoryMeta(),
    name = crypto.randomUUID(),
    fs = new OpfsFs(root, meta, name);
  root.createExclusiveChild = undefined;
  const src = await root.getDirectoryHandle('old', { create: true }),
    lib = await src.getDirectoryHandle('lib', { create: true });
  src.move = undefined;
  for (let i = 0; i < 400; i++) {
    const f = await lib.getFileHandle('f' + i, { create: true }),
      w = await f.createWritable();
    await w.write(String(i));
    await w.close();
  }
  t.mock.method(Object.getPrototypeOf(root), 'getUniqueId', async () => undefined);
  let checked = false;
  const fp = Object.getPrototypeOf(await lib.getFileHandle('f0')),
    native = fp.move,
    move = t.mock.method(fp, 'move', async function (...args) {
      if (!checked) {
        const [entry] = await meta.under('/.slicc-renames');
        assert.ok(entry.rename.rollForward);
        assert.equal(entry.rename.targetBound, true);
        const proof = new RenameManifest(meta, entry.path, '/new');
        assert.ok(await proof.markedDirectory('', true));
        assert.ok(await proof.markedDirectory('/lib', true));
        checked = true;
      }
      return native.apply(this, args);
    }),
    read = t.mock.method(fp, 'getFile'),
    write = t.mock.method(fp, 'createWritable');
  await fs.rename('/old', '/new');
  assert.equal(move.mock.callCount(), 400);
  assert.equal(read.mock.callCount(), 0);
  assert.equal(write.mock.callCount(), 0);
  assert.equal(await fs.readFile('/new/lib/f399'), '399');
  assert.equal(await fs.exists('/old'), false);
});

async function interrupted(t, point = 'child', replace = false) {
  const root = memoryRoot(),
    meta = new MemoryMeta(),
    name = crypto.randomUUID(),
    fs = new OpfsFs(root, meta, name),
    proto = Object.getPrototypeOf(root);
  const claim = Object.getOwnPropertyDescriptor(proto, 'createExclusiveChild');
  Object.defineProperty(proto, 'createExclusiveChild', { ...claim, value: undefined });
  t.after(() => Object.defineProperty(proto, 'createExclusiveChild', claim));
  t.mock.method(proto, 'getUniqueId', async () => undefined);
  await fs.mkdir('/old');
  await fs.mkdir('/dest');
  if (replace) {
    await fs.mkdir('/dest/new');
    await fs.chmod('/dest/new', 0o711);
  }
  await fs.writeFile('/old/a', 'A');
  await fs.writeFile('/old/b', 'B');
  const old = await root.getDirectoryHandle('old'),
    b = await old.getFileHandle('b');
  old.move = undefined;
  let now = Date.now(),
    faults = 0;
  t.mock.method(Date, 'now', () => now);
  const fault = () => {
    faults++;
    throw Object.assign(Error('interrupted ' + point), { code: 'EIO' });
  };
  const bad =
    point === 'child' ? t.mock.method(b, 'move', fault) : t.mock.method(meta, 'move', fault);
  await assert.rejects(fs.rename('/old', '/dest/new'), { code: 'EIO' });
  assert.equal(faults, 1);
  bad.mock.restore();
  const [entry] = await meta.under('/.slicc-renames');
  assert.ok(entry?.rename?.retry?.until > now);
  const dest = await (await root.getDirectoryHandle('dest')).getDirectoryHandle('new');
  assert.equal(await (await (await dest.getFileHandle('a')).getFile()).text(), 'A');
  await assert.rejects(old.getFileHandle('a'), { name: 'NotFoundError' });
  return {
    root,
    meta,
    name,
    fs,
    old,
    dest,
    intent: entry.path,
    resume: () => {
      now = entry.rename.retry.until;
    },
  };
}
for (const op of [
  'rename aside',
  'recursive removal',
  'ancestor removal',
  'ancestor rename',
  'aliased mutation',
  'plain write',
  'source write',
])
  test('native roll-forward reserves the split tree during backoff: ' + op, async (t) => {
    const { root, meta, name, fs, dest, intent, resume } = await interrupted(t);
    const peer = new OpfsFs(root, meta, name);
    await peer.reconcile();
    if (op === 'aliased mutation') await peer.symlink('/dest', '/alias');
    const run = (f) => {
      switch (op) {
        case 'rename aside':
          return f.rename('/dest/new', '/saved');
        case 'recursive removal':
          return f.rm('/dest/new', { recursive: true });
        case 'ancestor removal':
          return f.rm('/dest', { recursive: true });
        case 'ancestor rename':
          return f.rename('/dest', '/renamed');
        case 'aliased mutation':
          return f.writeFile('/alias/new/a', 'X');
        case 'plain write':
          return f.writeFile('/dest/new/a', 'X');
        default:
          return f.writeFile('/old/b', 'X');
      }
    };
    await assert.rejects(run(peer), { code: 'EBUSY' });
    await assert.rejects(run(fs), { code: 'EBUSY' });
    assert.equal(await (await (await dest.getFileHandle('a')).getFile()).text(), 'A');
    await peer.writeFile('/unrelated', 'ok');
    resume();
    await peer.reconcile();
    assert.deepEqual(await meta.under(intent), []);
    assert.equal(await peer.readFile('/dest/new/a'), 'A');
    assert.equal(await peer.readFile('/dest/new/b'), 'B');
    assert.equal(await peer.exists('/old'), false);
    await peer.writeFile('/dest/new/a', 'after');
    assert.equal(await peer.readFile('/dest/new/a'), 'after');
  });
for (const body of ['B', 'X', ''])
  test(
    'native replay never reopens an existing destination file: ' + JSON.stringify(body),
    async (t) => {
      const { root, meta, name, dest, old, intent, resume } = await interrupted(t),
        existing = await dest.getFileHandle('b', { create: true }),
        w = await existing.createWritable();
      await w.write(body);
      await w.close();
      const stream = t.mock.method(existing, 'createWritable');
      resume();
      const next = new OpfsFs(root, meta, name);
      await next.reconcile();
      assert.equal(stream.mock.callCount(), 0);
      assert.equal(await (await existing.getFile()).text(), body);
      assert.equal(await next.readFile('/dest/new/a'), 'A');
      if (body === 'B') {
        assert.deepEqual(await meta.under(intent), []);
        assert.equal(await next.exists('/old'), false);
      } else {
        assert.ok((await meta.under(intent))[0].rename.retry);
        assert.equal(await (await (await old.getFileHandle('b')).getFile()).text(), 'B');
        await assert.rejects(next.rm('/dest/new', { recursive: true }), { code: 'EBUSY' });
      }
    }
  );

test('a receipt-bound original empty destination rolls forward after interruption without a hidden second leg', async (t) => {
  const { root, meta, name, fs, intent, resume } = await interrupted(t, 'child', true);
  await assert.rejects(fs.rename('/dest/new', '/aside'), { code: 'EBUSY' });
  resume();
  const peer = new OpfsFs(root, meta, name);
  await peer.reconcile();
  assert.deepEqual(await meta.under(intent), []);
  assert.equal(await peer.readFile('/dest/new/a'), 'A');
  assert.equal(await peer.readFile('/dest/new/b'), 'B');
  assert.equal(await peer.exists('/old'), false);
  assert.deepEqual(await Array.fromAsync((await root.getDirectoryHandle('dest')).keys()), ['new']);
});

test('the failed mover and a last-peer survivor protect the destination before orphan discovery completes', async (t) => {
  const { root, meta, name, fs, intent } = await interrupted(t, 'metadata');
  await assert.rejects(fs.rm('/dest/new', { recursive: true }), { code: 'EBUSY' });
  const survivor = new OpfsFs(root, meta, name),
    start = Promise.withResolvers(),
    release = Promise.withResolvers(),
    read = meta.under;
  let delayed = false;
  t.mock.method(meta, 'under', async function (p) {
    if (p === '/.slicc-renames' && !delayed) {
      delayed = true;
      start.resolve();
      await release.promise;
    }
    return read.call(this, p);
  });
  t.mock.method(survivor.remote, 'crowded', () => false);
  survivor.remote.gone();
  await start.promise;
  let done = false;
  const remove = survivor
    .rm('/dest', { recursive: true })
    .then(
      () => 'removed',
      (e) => e.code
    )
    .finally(() => {
      done = true;
    });
  try {
    await new Promise((r) => setImmediate(r));
    assert.equal(done, false);
  } finally {
    release.resolve();
  }
  assert.equal(await remove, 'EBUSY');
  assert.ok((await meta.under(intent))[0].rename.retry);
  assert.equal(await survivor.readFile('/dest/new/a'), 'A');
});
test('a peer releases the destination from the committed source marker even before the cleanup phase is persisted', async (t) => {
  const { root, meta, name, fs, intent, resume } = await interrupted(t);
  const peer = new OpfsFs(root, meta, name);
  await peer.reconcile();
  const update = meta.update;
  let hit = false;
  t.mock.method(meta, 'update', async function (p, change) {
    return update.call(this, p, (old) => {
      const next = change(old);
      if (p === intent && next?.rename?.sourceCleanup !== undefined) {
        hit = true;
        throw Object.assign(Error('cleanup phase write'), { code: 'EIO' });
      }
      return next;
    });
  });
  resume();
  await fs.reconcile();
  assert.ok(hit);
  assert.equal((await meta.get(['/old']))[0].copyCommit.intent, intent);
  assert.equal((await meta.under(intent))[0].rename.sourceCleanup, undefined);
  await peer.writeFile('/dest/new/a', 'after commit');
  assert.equal(await peer.readFile('/dest/new/a'), 'after commit');
  await assert.rejects(peer.writeFile('/old/b', 'overwrite'), { code: 'EBUSY' });
});

test('the metadata commit releases the destination even if source cleanup remains pending', async (t) => {
  const { root, meta, name, fs, old, intent, resume } = await interrupted(t);
  const peer = new OpfsFs(root, meta, name);
  await peer.reconcile();
  const move = meta.move;
  t.mock.method(meta, 'move', async function (...args) {
    await move.apply(this, args);
    if (args[0] === '/old') await old.getFileHandle('not-in-manifest', { create: true });
  });
  resume();
  await fs.reconcile();
  assert.notEqual((await meta.under(intent))[0]?.rename?.sourceCleanup, undefined);
  await peer.writeFile('/dest/new/a', 'committed');
  assert.equal(await peer.readFile('/dest/new/a'), 'committed');
  await assert.rejects(peer.writeFile('/old/not-in-manifest', 'x'), { code: 'EBUSY' });
});
