import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

async function setup(t, channel, existing, options, copyKept = false) {
  const root = memoryRoot(),
    meta = new MemoryMeta();
  const fs = new OpfsFs(root, meta, channel, options);
  await fs.mkdir('/old');
  await fs.writeFile('/old/log', 'first');
  await fs.writeFile('/old/keep', 'second');
  if (existing) await fs.mkdir('/new');
  const old = await root.getDirectoryHandle('old');
  Object.defineProperty(old, 'move', { value: undefined });
  for (const name of ['log', 'keep'])
    Object.defineProperty(await old.getFileHandle(name), 'move', { value: undefined });
  const remove = root.removeEntry.bind(root);
  if (copyKept) {
    const rm = old.removeEntry.bind(old);
    t.mock.method(old, 'removeEntry', (name, ...args) => {
      if (denied && name === 'keep') throw new DOMException('locked', 'NotAllowedError');
      return rm(name, ...args);
    });
  }
  let denied = true,
    calls = 0;
  t.mock.method(root, 'removeEntry', async (name, options) => {
    if (name === 'old') calls++;
    if (denied && name === 'old') {
      if (options?.recursive && calls === 1) await old.removeEntry('log');
      throw new DOMException('cleanup paused', 'NotAllowedError');
    }
    return remove(name, options);
  });
  return {
    fs,
    root,
    meta,
    attempts: () => calls,
    allow: () => {
      denied = false;
    },
  };
}

for (const [kind, channel, existing] of [
  ['private', undefined, false],
  ['coordinated', crypto.randomUUID(), false],
  ['coordinated replacement', crypto.randomUUID(), true],
]) {
  test(
    'a ' + kind + ' rename with partial source removal commits once and reserves its former name',
    async (t) => {
      const { fs, root, meta, attempts, allow } = await setup(t, channel, existing);
      await fs.rename('/old', '/new');
      assert.ok(attempts() > 0);
      const [pending] = await meta.under('/.slicc-renames');
      assert.equal(typeof pending.rename.sourceCleanup, 'number');
      assert.deepEqual(await fs.readdir('/'), ['new']);
      assert.equal(await fs.exists('/old/keep'), false);
      await assert.rejects(fs.mkdir('/old'), { code: 'EBUSY' });
      await assert.rejects(fs.writeFile('/old/late', 'no'), { code: 'EBUSY' });
      assert.equal(await fs.readFile('/new/log'), 'first');
      assert.equal(await fs.readFile('/new/keep'), 'second');
      await fs.writeFile('/new/keep', 'edited');
      await fs.rm('/new/log');
      await fs.rename('/new', '/moved');
      await fs.mkdir('/new');
      await fs.writeFile('/new/user', 'replacement');
      const restarted = new OpfsFs(root, meta);
      await restarted.reconcile();
      await assert.rejects(restarted.createExclusive('/old'), { code: 'EBUSY' });
      assert.deepEqual(await restarted.readdir('/'), ['moved', 'new']);
      assert.equal(await restarted.readFile('/moved/keep'), 'edited');
      assert.equal(await restarted.exists('/moved/log'), false);
      assert.deepEqual(await restarted.readdir('/new'), ['user']);
      allow();
      await restarted.reconcile();
      await restarted.mkdir('/old');
      await restarted.writeFile('/old/reused', 'mine');
      await restarted.reconcile();
      assert.equal(await restarted.readFile('/old/reused'), 'mine');
      assert.equal(await restarted.readFile('/moved/keep'), 'edited');
      assert.deepEqual(await meta.under('/.slicc-renames'), []);
    }
  );
}

test('source creation retries transient rename cleanup without restarting', async (t) => {
  const { fs, allow, meta } = await setup(t);
  await fs.rename('/old', '/new');
  await fs.writeFile('/new/keep', 'edited');
  allow();
  await fs.mkdir('/old');
  await fs.writeFile('/old/fresh', 'fresh');
  assert.equal(await fs.readFile('/new/keep'), 'edited');
  assert.equal(await fs.readFile('/old/fresh'), 'fresh');
  assert.deepEqual(await meta.under('/.slicc-renames'), []);
});

test('an ancestor rename retries cleanup once and backs off while removal keeps failing', async (t) => {
  let clock = 1000;
  t.mock.method(performance, 'now', () => clock);
  const root = memoryRoot(),
    fs = new OpfsFs(root);
  await fs.mkdir('/parent/old', { recursive: true });
  await fs.writeFile('/parent/old/data', 'a');
  const parent = await root.getDirectoryHandle('parent'),
    old = await parent.getDirectoryHandle('old');
  old.move = undefined;
  let deny = true,
    count = 0;
  const remove = parent.removeEntry.bind(parent);
  t.mock.method(parent, 'removeEntry', async (...args) => {
    if (args[0] === 'old') {
      count++;
      if (deny) throw new DOMException('wait', 'NotAllowedError');
    }
    return remove(...args);
  });
  await fs.rename('/parent/old', '/new');
  await assert.rejects(fs.rename('/parent', '/renamed'), { code: 'EBUSY' });
  const attempted = count;
  assert.equal(attempted, 2);
  await assert.rejects(fs.rename('/parent', '/renamed'), { code: 'EBUSY' });
  assert.equal(count, attempted);
  await fs.writeFile('/new/data', 'updated');
  assert.equal(count, attempted);
  deny = false;
  clock += 1001;
  await fs.rename('/parent', '/renamed');
  assert.deepEqual(await fs.readdir('/renamed'), []);
  assert.equal(await fs.readFile('/new/data'), 'updated');
});

test('a held cleanup lock bounds the conflicting call and does not queue duplicate cleanup work', {
  timeout: 5000,
}, async (t) => {
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers(),
    finished = Promise.withResolvers();
  let clock = 1000;
  t.mock.method(performance, 'now', () => clock);
  let cancelled = false;
  let hold = false,
    attempts = 0;
  const locks = {
    request: async (key, options, callback) => {
      const run = callback ?? options;
      if (hold && key.includes('/.slicc-renames/')) {
        attempts++;
        entered.resolve();
        try {
          if (options.signal)
            await Promise.race([
              release.promise,
              new Promise((_, reject) =>
                options.signal.addEventListener(
                  'abort',
                  () => {
                    cancelled = true;
                    reject(options.signal.reason);
                  },
                  { once: true }
                )
              ),
            ]);
          else await release.promise;
          await run();
        } finally {
          finished.resolve();
        }
      } else await run();
    },
    query: async () => ({}),
  };
  const { fs, allow, root, meta } = await setup(t, undefined, false, { locks });
  await fs.rename('/old', '/new');
  hold = true;
  allow();
  const pending = fs.mkdir('/old');
  try {
    await Promise.race([entered.promise, pending]);
    await assert.rejects(fs.mkdir('/old'), { code: 'EBUSY' });
    assert.equal(attempts, 1);
    await assert.rejects(pending, { code: 'EBUSY' });
    assert.equal(cancelled, true);
    await fs.writeFile('/new/keep', 'after timeout');
  } finally {
    release.resolve();
  }
  await finished.promise;
  assert.equal((await root.getDirectoryHandle('old')).kind, 'directory');
  assert.equal((await meta.under('/.slicc-renames')).length, 1);
  assert.equal(await fs.readFile('/new/keep'), 'after timeout');
  hold = false;
  clock += 1001;
  await fs.mkdir('/old');
  assert.equal((await meta.under('/.slicc-renames')).length, 0);
});

test('metadata I/O failures during a conflicting retry leave the name busy and do not hide unrelated errors', async (t) => {
  let clock = 1000;
  t.mock.method(performance, 'now', () => clock);
  const { fs, meta, root, allow } = await setup(t);
  await fs.rename('/old', '/new');
  allow();
  const fail = () => {
    throw Object.assign(new Error('unavailable'), { code: 'EIO' });
  };
  const under = meta.under.bind(meta);
  let count = 0;
  const mock = t.mock.method(meta, 'under', async (path) => {
    if (path.startsWith('/.slicc-renames/')) {
      count++;
      fail();
    }
    return under(path);
  });
  await assert.rejects(fs.mkdir('/old'), { code: 'EBUSY' });
  await assert.rejects(fs.mkdir('/old'), { code: 'EBUSY' });
  assert.equal(count, 2);
  await assert.rejects(fs.readFile('/new/keep'), { code: 'EIO' });
  mock.mock.restore();
  const dest = await root.getDirectoryHandle('new');
  const file = await dest.getFileHandle('keep');
  const io = t.mock.method(file, 'getFile', fail);
  await assert.rejects(fs.readFile('/new/keep'), { code: 'EIO' });
  assert.ok(io.mock.callCount() > 0);
  io.mock.restore();
  clock += 1001;
  const stale = t.mock.method(meta, 'fresh', fail);
  await assert.rejects(fs.mkdir('/old'), { code: 'EBUSY' });
  stale.mock.restore();
  await fs.writeFile('/new/keep', 'updated');
  clock += 1001;
  await fs.mkdir('/old');
  assert.equal(await fs.readFile('/new/keep'), 'updated');
});

test('a peer rename waits for an overlapping operation paused in cleanup admission', {
  timeout: 6000,
}, async (t) => {
  const channel = crypto.randomUUID();
  const { root, fs, meta, allow } = await setup(t, channel);
  const peer = new OpfsFs(root, meta, channel);
  assert.ok(await peer.peers().joined());
  assert.ok(await fs.peers().joined());
  await fs.mkdir('/source');
  await fs.writeFile('/source/peer', 'bytes');
  (await root.getDirectoryHandle('source')).move = undefined;
  await fs.rename('/old', '/new');
  allow();
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers(),
    notice = Promise.withResolvers();
  const under = fs.meta.under.bind(fs.meta);
  let paused = false;
  t.mock.method(fs.meta, 'under', async (path) => {
    if (!paused && path.startsWith('/.slicc-renames/')) {
      paused = true;
      entered.resolve();
      await release.promise;
    }
    return under(path);
  });
  const hear = fs.heardRename.bind(fs);
  let acknowledged = false;
  t.mock.method(fs, 'heardRename', async (msg) => {
    notice.resolve();
    await hear(msg);
    acknowledged = true;
  });
  const local = fs.rename('/old', '/target');
  const refused = assert.rejects(local, { code: 'ENOENT' });
  await entered.promise;
  const other = peer.rename('/source', '/target');
  try {
    await notice.promise;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(acknowledged, false);
  } finally {
    release.resolve();
  }
  await Promise.all([other, refused]);
  assert.equal(await fs.readFile('/target/peer'), 'bytes');
});

for (const opener of ['local', 'peer'])
  test(`a ${opener} held open queued behind a namespace change in cleanup runs before a later peer rename (#2429)`, {
    timeout: 6000,
  }, async (t) => {
    const channel = crypto.randomUUID();
    const { root, fs, meta, allow } = await setup(t, channel);
    const peer = new OpfsFs(root, meta, channel);
    assert.ok(await peer.peers().joined());
    assert.ok(await fs.peers().joined());
    await fs.mkdir('/source');
    await fs.writeFile('/source/peer', 'bytes');
    (await root.getDirectoryHandle('source')).move = undefined;
    await fs.rename('/old', '/new');
    allow();
    const key = 'slicc-directory-namespace:' + channel;
    const namespace = async () => {
      const { held = [], pending = [] } = await navigator.locks.query();
      const modes = (locks) => locks.filter((lock) => lock.name === key).map((lock) => lock.mode);
      return { held: modes(held), pending: modes(pending) };
    };
    const events = [];
    const entered = Promise.withResolvers(),
      release = Promise.withResolvers();
    const reserved = fs.reservedOp;
    let paused = false;
    t.mock.method(fs, 'reservedOp', async function (name, args) {
      if (!paused && name === 'rename' && args[0] === '/old') {
        paused = true;
        entered.resolve();
        await release.promise;
      }
      return reserved.call(this, name, args);
    });
    const clean = fs.cleanSource;
    let cleaning;
    t.mock.method(fs, 'cleanSource', async function (...args) {
      cleaning = await namespace();
      await clean.apply(this, args);
      events.push('cleaned');
    });
    const hear = fs.heardRename;
    t.mock.method(fs, 'heardRename', function (notice) {
      events.push('notice');
      return hear.call(this, notice);
    });
    const holder = opener === 'local' ? fs : peer;
    const ino = (await holder.stat('/source')).ino;
    const local = fs.rename('/old', '/target');
    const refused = assert.rejects(local, { code: 'ENOENT' });
    let open, later;
    try {
      await Promise.race([entered.promise, local]);
      assert.deepEqual(await namespace(), { held: ['shared'], pending: [] });
      open = holder.withoutDirectoryChanges(async () => {
        events.push('open');
        return {
          locks: await namespace(),
          ino: (await holder.stat('/source')).ino,
          marker: await holder.readFile('/source/peer'),
        };
      });
      later = peer.rename('/source', '/target').then(() => events.push('renamed'));
      assert.deepEqual(await namespace(), { held: ['shared'], pending: ['exclusive', 'shared'] });
      assert.deepEqual(events, []);
    } finally {
      release.resolve();
    }
    await refused;
    assert.deepEqual(cleaning, { held: ['shared'], pending: ['exclusive', 'shared'] });
    assert.deepEqual(await open, {
      locks: { held: ['exclusive'], pending: ['shared'] },
      ino,
      marker: 'bytes',
    });
    await later;
    assert.deepEqual(events, ['cleaned', 'open', 'notice', 'renamed']);
    assert.deepEqual(await namespace(), { held: [], pending: [] });
    assert.equal(await fs.readFile('/target/peer'), 'bytes');
    assert.equal(await peer.exists('/source'), false);
    await assert.rejects(root.getDirectoryHandle('old'), { name: 'NotFoundError' });
    assert.deepEqual(await meta.under('/.slicc-renames'), []);
  });

for (const change of ['replaced', 'modified'])
  test('in-session cleanup on a shared root preserves a ' + change + ' source', async (t) => {
    const channel = crypto.randomUUID();
    const { fs, meta, root, allow, attempts } = await setup(t, channel, false, undefined, true);
    const peer = new OpfsFs(root, meta, channel);
    assert.ok(await peer.peers().joined());
    assert.ok(await fs.peers().joined());
    await fs.rename('/old', '/new');
    allow();
    const raw = await root.getDirectoryHandle('old');
    const kept = await raw.getFileHandle('keep');
    const original = await kept.getFile();
    if (change === 'replaced') await raw.removeEntry('keep');
    const file = await raw.getFileHandle('keep', { create: true });
    const w = await file.createWritable();
    const bytes = change === 'replaced' ? 'latest' : 'peer bytes';
    await w.write(bytes);
    await w.close();
    if (change === 'replaced') file.lastModified = original.lastModified;
    const clean = peer.cleanSource.bind(peer);
    let retryRemovals = 0;
    t.mock.method(peer, 'cleanSource', async (intent, source, id, signal) => {
      const before = attempts();
      await clean(intent, source, id, signal);
      if (signal) retryRemovals += attempts() - before;
    });
    await assert.rejects(peer.mkdir('/old'), { code: 'EBUSY' });
    assert.ok(retryRemovals > 0);
    assert.equal(await (await file.getFile()).text(), bytes);
    assert.equal(await fs.readFile('/new/keep'), 'second');
    assert.equal((await meta.under('/.slicc-renames')).length, 1);
  });

test('an admitted peer cannot reuse the source while the coordinated copy is waiting for cleanup', async (t) => {
  const channel = crypto.randomUUID();
  const { fs, root, meta, allow } = await setup(t, channel);
  const peer = new OpfsFs(root, meta, channel);
  assert.equal(await peer.peers().joined(), true);
  assert.equal(await fs.peers().joined(), true);
  await fs.rename('/old', '/new');
  await assert.rejects(peer.createExclusive('/old/log'), { code: 'EBUSY' });
  await peer.writeFile('/new/keep', 'after');
  allow();
  await fs.reconcile();
  await peer.mkdir('/old');
  await peer.writeFile('/old/log', 'reused');
  assert.equal(await peer.readFile('/old/log'), 'reused');
  assert.equal(await fs.readFile('/new/keep'), 'after');
});

test('restart never removes a different physical entry at the reserved name', async (t) => {
  const { root, fs, meta, allow } = await setup(t);
  await fs.rename('/old', '/new');
  allow();
  await root.removeEntry('old', { recursive: true });
  const replacement = await root.getDirectoryHandle('old', { create: true });
  await replacement.getFileHandle('fresh', { create: true });
  const again = new OpfsFs(root, meta);
  await again.reconcile();
  assert.equal(await root.getDirectoryHandle('old'), replacement);
  assert.deepEqual(await again.readdir('/old'), ['fresh']);
  assert.equal(await again.readFile('/new/keep'), 'second');
});

for (const [kind, channel] of [
  ['private', undefined],
  ['coordinated', crypto.randomUUID()],
]) {
  test(
    'a ' +
      kind +
      ' copy interrupted at metadata commit replays its original manifest, not the current tree',
    async (t) => {
      const { root, meta, fs, allow } = await setup(t, channel);
      allow();
      const move = meta.move.bind(meta);
      t.mock.method(meta, 'move', async (...args) => {
        await move(...args);
        if (args[0] === '/old')
          throw Object.assign(new Error('interrupted after commit'), { code: 'EIO' });
      });
      await assert.rejects(fs.rename('/old', '/new'), { code: 'EIO' });
      const peer = new OpfsFs(root, meta);
      await peer.writeFile('/new/keep', 'edited destination');
      await peer.rm('/new/log');
      await peer.rename('/new', '/moved');
      await peer.mkdir('/new');
      await peer.writeFile('/new/reused', 'replacement');
      const after = new OpfsFs(root, meta);
      await after.reconcile();
      assert.equal(await after.exists('/old'), false);
      assert.deepEqual(await meta.under('/.slicc-renames'), []);
      assert.equal(await after.readFile('/moved/keep'), 'edited destination');
      assert.equal(await after.exists('/moved/log'), false);
      assert.deepEqual(await after.readdir('/new'), ['reused']);
      await after.mkdir('/old');
      await after.writeFile('/old/new', 'fresh');
      await after.reconcile();
      assert.equal(await after.readFile('/old/new'), 'fresh');
    }
  );
}

test('the manifest committed with metadata does not include later arrivals or replacement files', async (t) => {
  const { root, meta, fs, allow } = await setup(t);
  allow();
  t.mock.method(fs, 'releaseSource', async () => {
    throw new Error('process stopped');
  });
  await assert.rejects(fs.rename('/old', '/new'));
  const old = await root.getDirectoryHandle('old');
  await old.removeEntry('keep');
  const late = new OpfsFs(root, meta);
  await late.writeFile('/old/keep', 'different inode');
  await late.writeFile('/old/new', 'late');
  const again = new OpfsFs(root, meta);
  await again.reconcile();
  assert.equal(await late.readFile('/old/keep'), 'different inode');
  assert.equal(await late.readFile('/old/new'), 'late');
  await assert.rejects(old.getFileHandle('log'), { name: 'NotFoundError' });
  const [pending] = await meta.under('/.slicc-renames');
  assert.equal(typeof pending.rename.sourceCleanup, 'number');
  assert.equal(pending.rename.copiedEntries, undefined);
  const [oldMark] = await meta.get(['/old']);
  assert.equal(oldMark.copyCommit.intent, pending.path);
  assert.deepEqual(oldMark.copyCommit.entries.map((e) => e.path).sort(), ['', '/keep', '/log']);
  assert.equal(await again.readFile('/new/keep'), 'second');
});

test('the cleanup-only record reserves the source before destination restamping can fail', async (t) => {
  const { fs, meta, root, allow } = await setup(t);
  t.mock.method(fs, 'restamp', async () => {
    throw new DOMException('revoked', 'NotAllowedError');
  });
  await assert.rejects(fs.rename('/old', '/new'));
  assert.equal(typeof (await meta.under('/.slicc-renames'))[0].rename.sourceCleanup, 'number');
  await assert.rejects(fs.writeFile('/old/x', 'new user data'), { code: 'EBUSY' });
  await fs.writeFile('/new/keep', 'edited');
  allow();
  const restarted = new OpfsFs(root, meta);
  await restarted.reconcile();
  assert.equal(await restarted.readFile('/new/keep'), 'edited');
});

test('cleanup does not remove a late peer file absent from the copied tree', async (t) => {
  const channel = crypto.randomUUID();
  const { root, fs, meta, allow } = await setup(t, channel);
  let late;
  const move = meta.move.bind(meta);
  t.mock.method(meta, 'move', async (...args) => {
    await move(...args);
    if (!late) {
      late = new OpfsFs(root, meta, channel);
      assert.equal(await late.peers().joined(), true);
      await late.reconcile();
    }
  });
  await fs.rename('/old', '/new');
  await late.writeFile('/old/late', 'created after commit');
  allow();
  const restarted = new OpfsFs(root, meta);
  await restarted.reconcile();
  assert.equal(await late.readFile('/old/late'), 'created after commit');
  await assert.rejects(restarted.mkdir('/old'), { code: 'EBUSY' });
  assert.deepEqual(await restarted.readdir('/'), ['new']);
  const dir = await root.getDirectoryHandle('old');
  await dir.removeEntry('late');
  await restarted.reconcile();
  await restarted.mkdir('/old');
});

test('a peer releases a resolved source reservation without a direct access to the old path', async (t) => {
  const { root, fs, meta, allow } = await setup(t);
  await fs.symlink('/old', '/alias');
  await fs.rename('/old', '/new');
  await assert.rejects(fs.rm('/', { recursive: true }), { code: 'EBUSY' });
  await assert.rejects(fs.rename('/old', '/moved'), { code: 'EBUSY' });
  const restarted = new OpfsFs(root, meta);
  allow();
  await restarted.reconcile();
  await restarted.mkdir('/old');
  await restarted.writeFile('/old/file', 'new owner');
  assert.equal(await fs.readFile('/alias/file'), 'new owner');
  await fs.writeFile('/alias/file', 'edited');
  assert.equal(await restarted.readFile('/old/file'), 'edited');
});

test('a stale cleanup record cannot remove a recreated source with a new inode generation', async (t) => {
  const { fs, root, meta, allow } = await setup(t);
  await fs.rename('/old', '/new');
  const [record] = await meta.under('/.slicc-renames');
  allow();
  await fs.reconcile();
  await fs.mkdir('/old');
  await fs.writeFile('/old/keep', 'new source');
  await meta.update(record.path, () => record);
  const restarted = new OpfsFs(root, meta);
  await restarted.reconcile();
  assert.equal(await restarted.readFile('/old/keep'), 'new source');
  assert.equal(await restarted.readFile('/new/keep'), 'second');
  assert.deepEqual(await meta.under('/.slicc-renames'), []);
});
