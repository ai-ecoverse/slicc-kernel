import assert from 'node:assert/strict';
import { test } from 'node:test';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { openMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

const owner = { uid: 17, gid: 23, mode: 0o710 };

async function setup(t, match, shared = false) {
  const name = crypto.randomUUID(),
    factory = new IDBFactory();
  const meta = await openMeta(name, factory),
    visible = await openMeta(name, factory);
  const gate = gateBatch(t, meta, match);
  const root = memoryRoot();
  const open = (m) => new OpfsFs(root, m, shared ? name : undefined, { locks: null });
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
  return { fs, peer, gate };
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
