import assert from 'node:assert/strict';
import { test } from 'node:test';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { MemoryMeta, openMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { FdTable } from '../../src/kernel/fd-table.ts';
import { WasmProcess } from '../../src/kernel/process.ts';
import { Launcher } from '../../src/launcher.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { DEPARTED_PARENT } from '../../src/realm/sync-fs-wire.ts';

async function peers(t, options = { locks: null }, indexed = false) {
  const name = crypto.randomUUID();
  const channel = new BroadcastChannel(name);
  t.after(() => channel.close());
  const root = memoryRoot();
  const factory = indexed && new IDBFactory();
  const meta = factory ? await openMeta(name, factory) : new MemoryMeta();
  const visible = factory ? await openMeta(name, factory) : meta;
  const fs = new OpfsFs(root, meta, name, options);
  const other = new OpfsFs(root, visible, name, options);
  if (factory)
    t.after(async () => {
      await Promise.all([fs.flushing.dir, other.flushing.dir]);
      meta.close();
      visible.close();
    });
  await Promise.all(
    [fs, other].map((side) => {
      const ready = Promise.withResolvers();
      const peers = side.peers();
      peers.watch((crowded) => {
        if (crowded)
          void peers.joined().then((joined) => {
            if (joined) ready.resolve();
          });
      });
      return ready.promise;
    })
  );
  return { root, meta, fs, other };
}

for (const action of ['rename', 'remove']) {
  test(`a held-directory open excludes a peer ${action} until descriptor installation (#2356)`, {
    timeout: 12000,
  }, async (t) => {
    const queued = Promise.withResolvers();
    let armed = false;
    const locks = {
      query: () => navigator.locks.query(),
      request: (key, ...args) => {
        if (armed && key.startsWith('slicc-directory-namespace:')) queued.resolve();
        return navigator.locks.request(key, ...args);
      },
    };
    const { fs, other } = await peers(t, { locks }, true);
    await fs.mkdir('/held');
    const entered = Promise.withResolvers(),
      release = Promise.withResolvers();
    const open = fs.withoutDirectoryChanges(async () => {
      entered.resolve();
      await release.promise;
      return (await fs.stat('/held')).ino;
    });
    await entered.promise;
    const ino = (await other.stat('/held')).ino;
    armed = true;
    const change = action === 'rename' ? other.rename('/held', '/moved') : other.rm('/held');
    try {
      assert.equal(
        await Promise.race([queued.promise.then(() => true), change.then(() => false)]),
        true
      );
    } finally {
      release.resolve();
      await change;
    }
    assert.equal(await open, ino);
    assert.equal(await other.exists('/held'), false);
    if (action === 'rename') assert.equal((await other.stat('/moved')).ino, ino);
  });
}

test('peer removals can overlap while a held-directory open waits for both (#2356)', {
  timeout: 12000,
}, async (t) => {
  const requested = Promise.withResolvers();
  let watch = false;
  const locks = {
    query: () => navigator.locks.query(),
    request: (key, ...args) => {
      const result = navigator.locks.request(key, ...args);
      if (watch && key.startsWith('slicc-directory-namespace:')) requested.resolve(key);
      return result;
    },
  };
  const { fs, other, root } = await peers(t, { locks }, true);
  await fs.mkdir('/a');
  await fs.mkdir('/b');
  const entered = { a: Promise.withResolvers(), b: Promise.withResolvers() };
  const release = { a: Promise.withResolvers(), b: Promise.withResolvers() };
  const remove = root.removeEntry.bind(root);
  t.mock.method(root, 'removeEntry', async (name, options) => {
    if (name === 'a' || name === 'b') {
      entered[name].resolve();
      await release[name].promise;
    }
    return remove(name, options);
  });
  const a = fs.rm('/a');
  let b, open;
  try {
    await Promise.race([entered.a.promise, a]);
    watch = true;
    b = other.rm('/b');
    const key = await Promise.race([requested.promise, b]);
    const queued = async () => (await locks.query()).pending.some((lock) => lock.name === key);
    assert.equal(await queued(), false, 'the first removal must not block the second');
    await Promise.race([entered.b.promise, b]);
    open = fs.withoutDirectoryChanges(async () => 'installed');
    assert.equal(await queued(), true);
    release.a.resolve();
    await a;
    assert.equal(await queued(), true, 'the remaining removal still excludes the open');
    release.b.resolve();
    assert.equal(await open, 'installed');
    await b;
  } finally {
    release.a.resolve();
    release.b.resolve();
    await Promise.allSettled([a, b, open]);
  }
});

test('a peer can change the namespace during a held spawn FIFO wait and cancellation drops the end (#2423)', {
  timeout: 12000,
}, async (t) => {
  const { fs, other } = await peers(t, {}, true);
  await fs.mkdir('/held');
  await fs.createExclusive('/held/f', { uid: 0, gid: 0, mode: 0o600, fifo: true });
  await other.mkdir('/unrelated');
  const host = new Launcher({ fs, users: 'off', createWorker: assert.fail });
  t.after(() => host.unmountAll());
  const slot = await host.cwds.hold('/');
  t.after(() => host.cwds.release(slot));
  const parent = new WasmProcess(8, new FdTable(), {
    fs,
    fifos: host.fifos,
    reservePid: () => 9,
    ...host.heldFor(8, slot),
  });
  t.after(() => parent.fds.closeAll());
  const dir = parent.reserveDirectory(undefined, 3, { dir: '/held' }, await fs.stat('/held'));
  const frame = parent.spawnFrame({}, '/');
  t.after(() => frame.close());
  await frame.directory({ path: '/held', fd: dir });
  await frame.operand('f', 'open');
  const before = frame.child.fds.numbers();
  const waiting = Promise.withResolvers();
  const cancel = new AbortController();
  const deadline = AbortSignal.timeout(5000);
  const req = { op: 'fd-open-vfs', fifo: true, path: '/held/f', flags: 0, position: 0 };
  const result = frame.child.syscall(
    { ...req, spawnOperand: 'f' },
    AbortSignal.any([deadline, cancel.signal]),
    waiting.resolve
  );
  try {
    assert.equal(await Promise.race([waiting.promise.then(() => 'waiting'), result]), 'waiting');
    await other.rename('/unrelated', '/moved');
    await other.rm('/moved');
    assert.equal(deadline.aborted, false, 'namespace changes must not need cancellation');
    assert.equal(host.fifos.size(), 1);
  } finally {
    cancel.abort();
  }
  assert.equal((await result).errno, 'EINTR');
  assert.deepEqual(frame.child.fds.numbers(), before);
  assert.equal(host.fifos.size(), 0);
  assert.equal((await parent.syscall({ ...req, flags: 0o4001 })).errno, 'ENXIO');
});

function nextChange(fs, match) {
  const gate = Promise.withResolvers();
  const off = fs.remoteChanges((change) => {
    if (match(change)) {
      off();
      gate.resolve(change);
    }
  });
  return gate.promise;
}

test('peer directory watches receive the created names, not just their timestamp changes', {
  timeout: 10000,
}, async (t) => {
  const { fs, other } = await peers(t);
  await fs.mkdir('/watched');
  const names = [];
  const off = other.remoteChanges((c) => {
    if (!c.content) names.push(...c.paths.filter((p) => p.startsWith('/watched/')));
  });
  const end = nextChange(other, (c) => c.removed?.directoryPath === '/end');
  try {
    await fs.createExclusive('/watched/file');
    await fs.mkdir('/watched/dir');
    await fs.mkdir('/end');
    await fs.rm('/end');
    await end;
  } finally {
    off();
  }
  assert.deepEqual(names, ['/watched/file', '/watched/dir']);
});

test('one recursive remove snapshots only directories held by a peer, without listing the tree', {
  timeout: 10000,
}, async (t) => {
  const { fs, other, root } = await peers(t);
  const peer = new Launcher({ fs: other, users: 'off', createWorker: assert.fail });
  const deep = '/tree/held/deep';
  await fs.mkdir(deep, { recursive: true });
  await fs.mkdir('/tree/unheld/sub', { recursive: true });
  const before = await other.stat(deep);
  const slot = peer.cwds.holdKnown(deep, '0:' + before.ino);
  const meta = { dir: deep };
  let saved;
  peer.cwds.trackDirectory(
    meta,
    (st) => {
      saved = st;
    },
    '0:' + before.ino
  );
  const tree = await root.getDirectoryHandle('tree');
  tree.values = () => assert.fail('recursive rm must not enumerate children');
  const received = nextChange(other, (c) => c.removed?.directoryPath === '/tree');
  await fs.rm('/tree', { recursive: true });
  const notice = await received;
  assert.deepEqual(
    notice.descendants.map((st) => st.directoryPath),
    [deep]
  );
  assert.equal(peer.cwds.stateOf(slot).dead, true);
  assert.equal(meta.detached, true);
  assert.equal(saved.ino, before.ino);
  assert.equal(saved.nlink, 0);
  await fs.mkdir(deep, { recursive: true });
  assert.notEqual((await fs.stat(deep)).ino, before.ino);
  const second = nextChange(other, (c) => c.removed?.directoryPath === '/tree');
  await fs.rm('/tree', { recursive: true });
  assert.deepEqual((await second).descendants, []);
});

async function delayedParent(t) {
  const { fs, other } = await peers(t, { locks: null }, true);
  const removed = nextChange(other, (c) => c.removed?.directoryPath === '/p/d');
  const pending = Promise.withResolvers();
  const subscribe = other.remoteChanges.bind(other);
  t.mock.method(other, 'remoteChanges', (listener) =>
    subscribe((change) => {
      if (change.moved?.from === '/p') pending.resolve(() => listener(change));
      else listener(change);
    })
  );
  const peer = new Launcher({ fs: other, users: 'off', createWorker: assert.fail });
  t.after(() => peer.unmountAll());
  await fs.mkdir('/p/d', { recursive: true });
  const table = peer.cwds,
    slot = await table.hold('/p/d');
  const original = await other.lstat('/p');
  await fs.rm('/p/d');
  const notice = await removed;
  assert.equal(notice.parentId, '0:' + original.ino);
  await fs.rename('/p', '/real');
  const deliver = await pending.promise;
  await fs.mkdir('/p');
  other.refresh(['/p', '/real']);
  const wrong = await other.lstat('/p');
  assert.equal((await other.lstat('/real')).ino, original.ino);
  assert.notEqual(wrong.ino, original.ino);
  return { table, slot, other, deliver, wrong, peer };
}

for (const op of ['cwd-parent', 'cwd-chdir']) {
  for (const cancel of [false, true]) {
    test(`a ${op} peer rename wait ${cancel ? 'is interruptible' : 'times out without a notice'} (#2317)`, {
      timeout: 10000,
    }, async (t) => {
      const { peer, other, table, slot, deliver } = await delayedParent(t);
      const pid = 17;
      peer.cwdSlots.set(pid, slot);
      const proc = new WasmProcess(pid, new FdTable(), { fs: other, ...peer.heldFor(pid, slot) });
      const abort = new AbortController();
      const blocked = t.mock.fn(() => {
        if (cancel) queueMicrotask(() => abort.abort());
      });
      const request = op === 'cwd-parent' ? { op } : { op, path: '..', fd: DEPARTED_PARENT };
      try {
        const reply = await proc.syscall(request, abort.signal, blocked);
        assert.equal(reply.errno, cancel ? 'EINTR' : 'ENOENT');
        assert.equal(blocked.mock.callCount(), 1);
        assert.equal(table.stateOf(slot).dead, true);
        assert.equal(peer.cwdSlots.get(pid), slot);
        deliver();
        const later = await proc.syscall({ op: 'cwd-parent' });
        assert.equal(later.json.root, '/real');
      } finally {
        table.release(slot);
      }
    });
  }
}

test('a held parent lookup waits for a delayed peer rename notice instead of entering the replacement (#2288)', {
  timeout: 10000,
}, async (t) => {
  const { other, table, slot, deliver, wrong } = await delayedParent(t);
  const checked = Promise.withResolvers();
  const lookup = async (path) => {
    const st = await other.lstat(path);
    if (path === '/p') {
      assert.equal(st.ino, wrong.ino);
      checked.resolve();
    }
    return st;
  };
  const run = table.enterParent(
    () => slot,
    lookup,
    () => {},
    (next, path) => {
      try {
        return { path, ino: table.location(next).ino };
      } finally {
        table.release(next);
      }
    }
  );
  const outcome = run.then(
    (value) => ({ value }),
    (error) => ({ error: error.code })
  );
  try {
    await Promise.race([checked.promise, outcome]);
    await new Promise((resolve) => setImmediate(resolve));
    deliver();
    assert.deepEqual(await outcome, {
      value: { path: '/real', ino: '0:' + (await other.lstat('/real')).ino },
    });
  } finally {
    table.release(slot);
  }
});

test('racing mkdir -p calls cannot restamp the directory seen by the first holder', {
  timeout: 10000,
}, async (t) => {
  const { fs, other, meta, root } = await peers(t);
  await fs.mkdir('/w');
  let old;
  for (const recreated of [false, true]) {
    if (recreated) {
      await fs.rm('/w', { recursive: true });
      await fs.mkdir('/w');
      other.refresh(['/w']);
    }
    const dir = await root.getDirectoryHandle('w');
    const get = dir.getDirectoryHandle.bind(dir);
    const entered = Promise.withResolvers(),
      release = Promise.withResolvers();
    let pause = true;
    dir.getDirectoryHandle = async (name, options) => {
      if (name === 'n' && options?.create && pause) {
        pause = false;
        entered.resolve();
        await release.promise;
      }
      return get(name, options);
    };
    const late = other.mkdir('/w/n', { recursive: true });
    await entered.promise;
    await fs.mkdir('/w/n', { recursive: true });
    const first = (await fs.stat('/w/n')).ino;
    release.resolve();
    await late;
    assert.equal((await other.stat('/w/n')).ino, first);
    if (recreated) assert.notEqual(first, old);
    else
      assert.deepEqual(
        (await meta.get(['/w', '/w/n'])).map((entry) => entry?.ino),
        [undefined, undefined]
      );
    old = first;
  }
});

test('copying a directory during rename never publishes a removal for the source or its children', {
  timeout: 10000,
}, async (t) => {
  const { fs, other, root } = await peers(t, {});
  await fs.mkdir('/from/sub', { recursive: true });
  const before = await fs.stat('/from/sub');
  fs.heldBy(() => ['/from/sub']);
  const src = await root.getDirectoryHandle('from');
  src.move = undefined;
  const removed = [];
  const off = other.remoteChanges((c) => {
    if (c.removed) removed.push(c.removed.directoryPath);
  });
  const done = nextChange(other, (c) => c.paths.includes('/from') && c.paths.includes('/to'));
  try {
    await fs.rename('/from', '/to');
    await done;
  } finally {
    off();
  }
  assert.deepEqual(removed, []);
  assert.equal((await fs.stat('/to/sub')).ino, before.ino);
});
