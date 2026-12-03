import assert from 'node:assert/strict';
import { test } from 'node:test';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { openMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

const owner = { uid: 17, gid: 23, mode: 0o710 };

async function setup(t, match, shared = false, LocalFs = OpfsFs) {
  const name = crypto.randomUUID(),
    factory = new IDBFactory();
  const meta = await openMeta(name, factory),
    visible = await openMeta(name, factory);
  const gate = gateBatch(t, meta, match);
  const root = memoryRoot();
  const open = (m) => new LocalFs(root, m, shared ? name : undefined, { locks: null });
  const fs = open(meta),
    peer = open(visible);
  for (const f of [fs, peer]) f.trackOwners();
  t.after(async () => {
    await Promise.all([fs.flushing.dir, peer.flushing.dir]);
    meta.close();
    visible.close();
  });
  await fs.mkdir('/p');
  await fs.rm('/p');
  await fs.mkdir('/p');
  await fs.flushing.dir;
  t.after(gate.resume);
  return { fs, peer, gate, meta, visible, root };
}

function gateBatch(t, meta, selected) {
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  const update = meta.updateMany.bind(meta);
  let armed = true;
  t.mock.method(meta, 'updateMany', async (changes) => {
    if (armed && selected(changes)) {
      armed = false;
      entered.resolve();
      await release.promise;
    }
    return update(changes);
  });
  return { entered: entered.promise, resume: release.resolve };
}

function times(st) {
  return [+st.mtime, +st.ctime];
}

test('a directory timestamp uses the new wall time after the clock moves backwards', async (t) => {
  let now = 3000;
  t.mock.method(Date, 'now', () => now);
  const { fs, peer } = await setup(t, () => false);
  await fs.utimes('/p', new Date(71), new Date(12));
  now = 1000;
  await fs.writeFile('/p/child', 'new');
  await fs.flushing.dir;
  const st = await peer.stat('/p');
  assert.deepEqual([+st.atime, ...times(st)], [71, 1000, 1000]);
});

test('a legacy tab can update a new directory stamp and its newer write survives an outstanding flush', {
  timeout: 10000,
}, async (t) => {
  const elapsed = performance.now();
  let now = Math.ceil(performance.timeOrigin + elapsed);
  t.mock.method(performance, 'now', () => elapsed);
  t.mock.method(Date, 'now', () => now);
  const { fs, peer, gate, meta, visible } = await setup(
    t,
    (changes) => changes.length === 1 && changes[0].path === '/p'
  );
  now += 100;
  await fs.utimes('/p', new Date(10), new Date(20));
  assert.equal((await visible.fresh(['/p']))[0].timesAt, now);
  now += 100;
  await fs.writeFile('/p/new', 'data');
  await gate.entered;
  now += 100;
  try {
    await visible.update('/p', (entry) =>
      (entry.timesAt ?? -1) >= now
        ? entry
        : { ...entry, mtimeMs: now, mtimeFor: 0, ctimeMs: now, timesAt: now }
    );
    meta.forgetTrees(['/p']);
    assert.deepEqual(times(await fs.stat('/p')), [now, now]);
  } finally {
    gate.resume();
  }
  await fs.flushing.dir;
  visible.forgetTrees(['/p']);
  assert.deepEqual(times(await peer.stat('/p')), [now, now]);
});

test('a legacy directory row remains writable on both sides of a wall-clock rollback', async (t) => {
  let now = 3000;
  t.mock.method(Date, 'now', () => now);
  const name = crypto.randomUUID(),
    factory = new IDBFactory(),
    root = memoryRoot();
  await root.getDirectoryHandle('p', { create: true });
  const legacy = await openMeta(name, factory),
    writer = await openMeta(name, factory);
  t.after(() => {
    legacy.close();
    writer.close();
  });
  await legacy.update('/p', () => ({
    path: '/p',
    mtimeFor: 0,
    mtimeMs: 23,
    ctimeMs: 9000,
    timesAt: 9000,
  }));
  const gate = gateBatch(t, writer, (changes) => changes.length === 1 && changes[0].path === '/p');
  const { OpfsFs: FreshTab } = await import('../../src/fs/opfs.ts?legacy-rollback');
  const fs = new FreshTab(root, writer, undefined, { locks: null });
  await fs.utimes('/p', new Date(1), new Date(2));
  const initial = await fs.stat('/p');
  assert.deepEqual([+initial.atime, ...times(initial)], [1, 2, 3000]);
  now = 3100;
  await fs.writeFile('/p/child', 'held');
  await gate.entered;
  try {
    now = 3200;
    await legacy.update('/p', (e) =>
      e.timesAt < now ? { ...e, timesAt: now, mtimeMs: now, ctimeMs: now } : e
    );
    writer.forgetTrees(['/p']);
    assert.deepEqual(times(await fs.stat('/p')), [3200, 3200]);
  } finally {
    gate.resume();
    await fs.flushing.dir;
  }
  await fs.chmod('/p', 0o710);
  now++;
  await fs.writeFile('/p/after', 'keep');
  await fs.flushing.dir;
  const final = await fs.stat('/p');
  assert.deepEqual([+final.atime, ...times(final)], [1, 3201, 3201]);
});

test('a suspended tab can update a directory after a fresh tab even if its performance clock stopped', async (t) => {
  const { OpfsFs: OtherTab } = await import('../../src/fs/opfs.ts?independent-clock');
  let elapsed = 100,
    now = Math.ceil(performance.timeOrigin) + elapsed;
  t.mock.method(performance, 'now', () => elapsed);
  t.mock.method(Date, 'now', () => now);
  const { fs, root, visible, meta } = await setup(t, () => false);
  const peer = new OtherTab(root, visible, undefined, { locks: null });
  now += 3600000;
  elapsed += 3600000;
  await peer.writeFile('/p/first', 'first');
  await peer.flushing.dir;
  elapsed = 101;
  now += 100;
  meta.forgetTrees(['/p']);
  await fs.writeFile('/p/second', 'second');
  await fs.flushing.dir;
  assert.deepEqual(times(await fs.stat('/p')), [now, now]);
});

for (const operation of ['create', 'chmod']) {
  test(`a reloaded tab orders ${operation} after a pending save across wall-clock rollback`, {
    timeout: 10000,
  }, async (t) => {
    const { OpfsFs: OldTab } = await import(`../../src/fs/opfs.ts?before-rollback-${operation}`);
    const { OpfsFs: NewTab } = await import(`../../src/fs/opfs.ts?after-rollback-${operation}`);
    const factory = new IDBFactory(),
      name = crypto.randomUUID(),
      root = memoryRoot();
    let now = 9000;
    t.mock.method(Date, 'now', () => now);
    const a = await openMeta(name, factory);
    t.after(() => a.close());
    const gate = gateBatch(t, a, (changes) => changes.length === 1 && changes[0].path === '/p');
    const old = new OldTab(root, a, undefined, { locks: null });
    await old.mkdir('/p');
    await old.flushing.dir;
    await old.utimes('/p', new Date(17), new Date(23));
    now = 12000;
    await old.writeFile('/p/first', 'old');
    await gate.entered;
    now = 3000;
    const b = await openMeta(name, factory);
    t.after(() => b.close());
    const fresh = new NewTab(root, b, undefined, { locks: null });
    try {
      if (operation === 'create') await fresh.writeFile('/p/second', 'new');
      else await fresh.chmod('/p', 0o700);
      await fresh.flushing.dir;
      const before = await fresh.stat('/p');
      assert.deepEqual(
        [+before.atime, ...times(before)],
        [17, operation === 'create' ? 3000 : 23, 3000]
      );
    } finally {
      gate.resume();
      await old.flushing.dir;
    }
    b.forgetTrees(['/p']);
    const after = await fresh.stat('/p');
    assert.deepEqual(
      [+after.atime, ...times(after)],
      [17, operation === 'create' ? 3000 : 12000, 3000]
    );
    now++;
    await old.writeFile('/p/third', 'resumed');
    await old.flushing.dir;
    b.forgetTrees(['/p']);
    assert.deepEqual(times(await fresh.stat('/p')), [3001, 3001]);
  });
}

test('a writer that already joined after rollback keeps its later explicit time ahead of unseen peer writes', {
  timeout: 10000,
}, async (t) => {
  let now = 12000;
  t.mock.method(Date, 'now', () => now);
  const factory = new IDBFactory(),
    name = crypto.randomUUID(),
    root = memoryRoot();
  const a = await openMeta(name, factory);
  const gate = gateBatch(t, a, (cs) => cs.length === 1 && cs[0].path === '/p');
  const { OpfsFs: A } = await import('../../src/fs/opfs.ts?joined-a');
  const old = new A(root, a, undefined, { locks: null });
  await old.mkdir('/p');
  await old.flushing.dir;
  await old.utimes('/p', new Date(70), new Date(19));
  now = 3000;
  const b = await openMeta(name, factory);
  const { OpfsFs: B } = await import('../../src/fs/opfs.ts?joined-b');
  const later = new B(root, b, undefined, { locks: null });
  try {
    now = 3001;
    await old.writeFile('/p/first', '1');
    await gate.entered;
    now = 3002;
    await old.writeFile('/p/second', '2');
    now = 3003;
    await later.utimes('/p', new Date(71), new Date(23));
    assert.deepEqual(times(await later.stat('/p')), [23, 3003]);
    gate.resume();
    await old.flushing.dir;
    b.forgetTrees(['/p']);
    const st = await later.stat('/p');
    assert.deepEqual([+st.atime, ...times(st)], [71, 23, 3003]);
  } finally {
    gate.resume();
    await old.flushing.dir;
    a.close();
    b.close();
  }
});

test('an earlier queued batch does not take a newer order when its save resumes', {
  timeout: 10000,
}, async (t) => {
  let now = 12000;
  t.mock.method(Date, 'now', () => now);
  const factory = new IDBFactory(),
    name = crypto.randomUUID(),
    root = memoryRoot();
  const a = await openMeta(name, factory);
  const gate = gateBatch(t, a, (c) => c.some((row) => row.path === '/gate'));
  const { OpfsFs: Writer } = await import('../../src/fs/opfs.ts?batch-writer');
  const first = new Writer(root, a, undefined, { locks: null });
  await first.mkdir('/p');
  await first.flushing.dir;
  const blocked = first.mkdir('/gate');
  await gate.entered;
  let b;
  try {
    now = 13000;
    await first.writeFile('/p/before', 'old');
    now = 3000;
    b = await openMeta(name, factory);
    const { OpfsFs: Reloaded } = await import('../../src/fs/opfs.ts?batch-reloaded');
    const second = new Reloaded(root, b, undefined, { locks: null });
    await second.writeFile('/p/after', 'new');
    await second.flushing.dir;
    gate.resume();
    await blocked;
    await first.flushing.dir;
    a.forgetTrees(['/p']);
    assert.deepEqual(times(await first.stat('/p')), [3000, 3000]);
    now = 2000;
    await first.writeFile('/p/resumed', 'latest');
    await first.flushing.dir;
    b.forgetTrees(['/p']);
    assert.deepEqual(times(await second.stat('/p')), [2000, 2000]);
  } finally {
    gate.resume();
    await blocked;
    await first.flushing.dir;
    a.close();
    b?.close();
  }
});

for (const delayed of [false, true]) {
  test(`a peer’s drifting performance clock does not override later directory writes (delayed save: ${delayed})`, {
    timeout: 10000,
  }, async (t) => {
    const { OpfsFs: FreshTab } = await import(`../../src/fs/opfs.ts?fresh-drift-${delayed}`);
    const { OpfsFs: OldTab } = await import(`../../src/fs/opfs.ts?old-drift-${delayed}`);
    let elapsed = performance.now() + 5000;
    let now = Math.floor(performance.timeOrigin + elapsed) - 5000;
    t.mock.method(performance, 'now', () => elapsed);
    t.mock.method(Date, 'now', () => now);
    const { fs, root, meta, visible, gate } = await setup(
      t,
      (changes) => delayed && changes.length === 1 && changes[0].path === '/p',
      false,
      OldTab
    );
    const fresh = new FreshTab(root, visible, undefined, { locks: null });
    await fs.writeFile('/p/a', 'old');
    if (delayed) await gate.entered;
    else await fs.flushing.dir;
    try {
      elapsed -= 5000;
      now += 2;
      await fresh.writeFile('/p/b', 'new');
      await fresh.flushing.dir;
      const made = times(await fresh.stat('/p'));
      now++;
      await fresh.chmod('/p', 0o711);
      const changed = times(await fresh.stat('/p'));
      now++;
      await fresh.utimes('/p', new Date(37), new Date(19));
      assert.deepEqual(
        [made, changed],
        [
          [now - 2, now - 2],
          [now - 2, now - 1],
        ]
      );
    } finally {
      gate.resume();
    }
    await fs.flushing.dir;
    meta.forgetTrees(['/p']);
    assert.deepEqual(times(await fs.stat('/p')), [19, now]);
  });
}

for (const op of ['chmod', 'chown']) {
  test(`a delayed directory mtime survives a later ${op} without replacing its ctime`, async (t) => {
    let now = 1000;
    t.mock.method(Date, 'now', () => now);
    const { fs, peer, gate, meta, visible } = await setup(t, (changes) =>
      changes.some((c) => c.path === '/p' && changes.length === 1)
    );
    visible.forgetTrees(['/p']);
    now = 2000;
    await fs.writeFile('/p/child', 'new');
    await gate.entered;
    let during;
    try {
      now = 3000;
      if (op === 'chmod') await peer.chmod('/p', 0o750);
      else await peer.chown('/p', { uid: 44, gid: 55 });
      meta.forgetTrees(['/p']);
      during = times(await fs.stat('/p'));
    } finally {
      gate.resume();
    }
    await fs.flushing.dir;
    visible.forgetTrees(['/p']);
    const st = await peer.stat('/p');
    assert.deepEqual(
      [during, times(st)],
      [
        [2000, 3000],
        [2000, 3000],
      ]
    );
    if (op === 'chmod') assert.equal(st.mode & 0o7777, 0o750);
    else assert.deepEqual([st.uid, st.gid], [44, 55]);
  });
}

for (const copy of [false, true]) {
  test(`pending directory times follow a ${copy ? 'copy' : 'native'} rename without touching the old name`, async (t) => {
    let now = 1000;
    t.mock.method(Date, 'now', () => now);
    const { fs, peer, root, meta, gate } = await setup(t, (changes) =>
      changes.some((c) => c.path === '/p/sub' && changes.length === 1)
    );
    await fs.mkdir('/p/sub');
    await fs.flushing.dir;
    if (copy)
      Object.defineProperty(await root.getDirectoryHandle('p'), 'move', { value: undefined });
    now = 2000;
    await fs.writeFile('/p/sub/f', 'kept');
    await gate.entered;
    let during;
    try {
      now = 2200;
      await fs.writeFile('/p/g', 'also kept');
      now = 3000;
      await fs.rename('/p', '/moved');
      during = [times(await fs.stat('/moved')), times(await fs.stat('/moved/sub'))];
    } finally {
      gate.resume();
    }
    await fs.flushing.dir;
    const expected = [
      [2200, 3000],
      [2000, 2000],
    ];
    assert.deepEqual(during, expected);
    assert.deepEqual(
      [times(await peer.stat('/moved')), times(await peer.stat('/moved/sub'))],
      expected
    );
    const [old, sub] = await meta.fresh(['/p', '/p/sub']);
    assert.equal(old?.vacated, true);
    assert.equal(old.mtimeMs, undefined);
    assert.equal(sub, undefined);
    assert.equal(await peer.readFile('/moved/sub/f'), 'kept');
  });
}

test('an observed peer rename carries the writer’s outstanding directory update', {
  timeout: 10000,
}, async (t) => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const { fs, peer, gate, visible } = await setup(
    t,
    (changes) => changes.length === 1 && changes[0].path === '/p',
    true
  );
  const moved = Promise.withResolvers();
  t.after(
    fs.remoteChanges((change) => {
      if (change.moved?.from === '/p' && change.moved.to === '/moved') moved.resolve();
    })
  );
  now = 2000;
  await fs.writeFile('/p/child', 'new');
  await gate.entered;
  try {
    now = 3000;
    await peer.rename('/p', '/moved');
    await moved.promise;
  } finally {
    gate.resume();
  }
  await fs.flushing.dir;
  visible.forgetTrees(['/moved']);
  assert.deepEqual(times(await peer.stat('/moved')), [2000, 3000]);
  assert.equal((await visible.fresh(['/p']))[0]?.mtimeMs, undefined);
});

async function beforeMoveNotice(t, op) {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const root = memoryRoot(),
    db = new IDBFactory(),
    name = crypto.randomUUID();
  const local = await openMeta(name, db),
    other = await openMeta(name, db);
  const listen = local.listen.bind(local),
    received = Promise.withResolvers();
  t.mock.method(local, 'listen', (fn) =>
    listen((c) => {
      if (c.moved) received.resolve(() => fn(c));
      else fn(c);
    })
  );
  const gate = gateBatch(t, local, (c) => c.some((i) => i.path === '/gate'));
  const mine = new OpfsFs(root, local, name, { locks: null });
  const peer = new OpfsFs(root, other, name, { locks: null });
  try {
    await mine.mkdir('/d');
    await mine.mkdir('/d/sub');
    await mine.flushing.dir;
    await op({
      mine,
      peer,
      gate,
      other,
      received: received.promise,
      tick: (ms) => {
        now = ms;
      },
    });
  } finally {
    await Promise.all([mine.flushing.dir, peer.flushing.dir]);
    local.close();
    other.close();
  }
}

test('a flush before the peer move notice leaves the vacated tree untouched and eventually saves the source times at the destination', {
  timeout: 10000,
}, async (t) => {
  await beforeMoveNotice(t, async ({ mine, peer, gate, other, received, tick }) => {
    await mine.mkdir('/gate');
    await gate.entered;
    try {
      tick(2000);
      await mine.writeFile('/d/f', 'root');
      tick(2100);
      await mine.writeFile('/d/sub/f', 'sub');
      tick(3000);
      await peer.rename('/d', '/e');
      const deliver = await received;
      gate.resume();
      await mine.flushing.dir;
      const [left, child] = await other.fresh(['/d', '/d/sub']);
      assert.equal(left.vacated, true);
      assert.equal(left.mtimeMs, undefined);
      assert.equal(child, undefined);
      deliver();
      await mine.flushing.dir;
      other.forgetTrees(['/e']);
      assert.deepEqual(times(await peer.stat('/e')), [2000, 3000]);
      assert.deepEqual(times(await peer.stat('/e/sub')), [2100, 2100]);
    } finally {
      gate.resume();
    }
  });
});

test('a peer move notice preserves new destination writes queued after the move', {
  timeout: 10000,
}, async (t) => {
  await beforeMoveNotice(t, async ({ mine, peer, gate, other, received, tick }) => {
    await mine.mkdir('/gate');
    await gate.entered;
    try {
      tick(2000);
      await mine.writeFile('/d/f', 'source');
      tick(3000);
      await peer.rename('/d', '/e');
      const deliver = await received;
      tick(4000);
      await mine.writeFile('/e/sub/later', 'later');
      await mine.writeFile('/e/last', 'last');
      deliver();
    } finally {
      gate.resume();
    }
    await mine.flushing.dir;
    other.forgetTrees(['/e']);
    assert.deepEqual(times(await peer.stat('/e')), [4000, 4000]);
    assert.deepEqual(times(await peer.stat('/e/sub')), [4000, 4000]);
  });
});

test('a private copy commits pending directory times before releasing its physical source', {
  timeout: 10000,
}, async (t) => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const { fs, root, meta, gate } = await setup(t, (c) => c.some((i) => i.path === '/gate'));
  await fs.mkdir('/gate');
  await gate.entered;
  const entered = Promise.withResolvers(),
    resume = Promise.withResolvers();
  const release = fs.releaseSource.bind(fs);
  t.mock.method(fs, 'releaseSource', async (...args) => {
    entered.resolve();
    await resume.promise;
    return release(...args);
  });
  let moving;
  try {
    now = 2000;
    await fs.writeFile('/p/f', 'new');
    Object.defineProperty(await root.getDirectoryHandle('p'), 'move', { value: undefined });
    now = 3000;
    moving = fs.rename('/p', '/dest');
    await Promise.race([
      entered.promise,
      moving.then(() => assert.fail('private source cleanup not observed')),
    ]);
    gate.resume();
    await fs.flushing.dir;
    const [left, placed] = await meta.fresh(['/p', '/dest']);
    assert.equal(left.mtimeMs, undefined);
    assert.deepEqual([placed.mtimeMs, placed.ctimeMs], [2000, 3000]);
  } finally {
    gate.resume();
    resume.resolve();
    await moving;
  }
});

for (const target of ['parent', 'child']) {
  test(`a held-back directory-time flush cannot overwrite an owned mkdir's ${target} timestamp`, {
    timeout: 10000,
  }, async (t) => {
    let now = 1000;
    t.mock.method(Date, 'now', () => now);
    const { fs, peer, gate } = await setup(t, (changes) =>
      changes.some((c) => c.path === '/unrelated')
    );
    const path = target === 'parent' ? '/p' : '/p/new';
    await fs.mkdir('/unrelated');
    await gate.entered;
    let during;
    try {
      now = 2000;
      if (target === 'child') {
        await fs.mkdir('/p/new');
        await fs.rm('/p/new');
      } else await fs.writeFile('/p/older', 'data');
      now = 3000;
      await fs.mkdir('/p/new', { recursive: true, owner });
      during = times(await fs.stat(path));
    } finally {
      gate.resume();
    }
    await fs.flushing.dir;
    assert.deepEqual(
      { during, persisted: times(await peer.stat(path)) },
      { during: [3000, 3000], persisted: [3000, 3000] }
    );
  });
}

test('a delayed flush in the writing tab cannot undo a newer peer mkdir batch', {
  timeout: 10000,
}, async (t) => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const { fs, peer, gate } = await setup(
    t,
    (changes) => changes.some((c) => c.path === '/p/older'),
    true
  );
  now = 2000;
  await fs.mkdir('/p/older');
  await gate.entered;
  try {
    now = 3000;
    await peer.mkdir('/p/new', { recursive: true, owner });
  } finally {
    gate.resume();
  }
  await fs.flushing.dir;
  assert.deepEqual(times(await fs.stat('/p')), [3000, 3000]);
  assert.deepEqual(times(await fs.stat('/p/new')), [3000, 3000]);
});

for (const replace of [false, true]) {
  test(`an owned recursive mkdir does not restore the handle or metadata of a directory ${replace ? 'replaced' : 'removed'} by a peer during its batch`, {
    timeout: 10000,
  }, async (t) => {
    const { fs, peer, gate } = await setup(
      t,
      (changes) => changes.some((c) => c.path === '/p/new'),
      true
    );
    t.mock.method(performance, 'now', () => 100);
    const notice = Promise.withResolvers();
    t.after(
      fs.remoteChanges((c) => {
        if (c.removed?.directoryPath === '/p/new') notice.resolve();
      })
    );
    const making = fs.mkdir('/p/new', { recursive: true, owner });
    await gate.entered;
    const old = (await peer.stat('/p/new')).ino;
    let replacement;
    try {
      await peer.rm('/p/new');
      await notice.promise;
      if (replace) {
        await peer.mkdir('/p/new', { owner: { uid: 44, gid: 55, mode: 0o751 } });
        replacement = (await peer.stat('/p/new')).ino;
      }
    } finally {
      gate.resume();
    }
    await making;
    if (replace) {
      const st = await fs.stat('/p/new');
      assert.notEqual(replacement, old);
      assert.deepEqual([st.ino, st.uid, st.gid, st.mode & 0o7777], [replacement, 44, 55, 0o751]);
    } else {
      await assert.rejects(fs.stat('/p/new'), { code: 'ENOENT' });
      await fs.mkdir('/p/new', { recursive: true, owner });
      assert.notEqual((await peer.stat('/p/new')).ino, old);
    }
  });
}
