import assert from 'node:assert/strict';
import { test } from 'node:test';
import 'fake-indexeddb/auto';
import { openMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { keepingOpen, VfsNodes, vfsFile } from '../../src/kernel/vfs-file.ts';
import { HeldPaths } from '../../src/mount/mount-fs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { dispatchSyncFs } from '../../src/realm/sync-fs-dispatch.ts';
import { mintSyncFsToken, revokeSyncFsToken } from '../../src/realm/sync-fs-token-registry.ts';
import { HOLD_WRITE } from '../../src/realm/sync-fs-wire.ts';

const from = '/a/log',
  to = '/b/log',
  byte = Uint8Array.of(33);

async function shared(t) {
  const channel = crypto.randomUUID(),
    root = memoryRoot();
  const [m1, m2] = await Promise.all([openMeta(channel, indexedDB), openMeta(channel, indexedDB)]);
  t.after(() => {
    m1.close();
    m2.close();
  });
  const writer = new OpfsFs(root, m1, channel),
    peer = new OpfsFs(root, m2, channel);
  assert.ok(await peer.peers().joined());
  assert.ok(await writer.peers().joined());
  await peer.mkdir('/a');
  await peer.writeFile(from, 'original');
  const original = await root.getDirectoryHandle('a');
  original.move = undefined;
  const fid = await writer.fileId(from);
  const raw = async (dir) => {
    const file = await (await root.getDirectoryHandle(dir)).getFileHandle('log');
    return (await file.getFile()).text();
  };
  const id = async (path) => (await m2.fresh([path]))[0]?.fid;
  return { root, writer, peer, raw, id, fid };
}

function pause(t, target, method) {
  const entered = Promise.withResolvers(),
    resume = Promise.withResolvers();
  const next = target[method];
  t.mock.method(
    target,
    method,
    async function (...args) {
      entered.resolve();
      await resume.promise;
      return next.apply(this, args);
    },
    { times: 1 }
  );
  return { entered: entered.promise, resume: resume.resolve };
}

async function open(t, writer, fid, route) {
  const nodes = new VfsNodes(writer);
  nodes.crowded = () => true;
  const handles = new HeldPaths();
  let heldPath = from;
  const moved = Promise.withResolvers();
  t.after(
    writer.remoteChanges((change) => {
      if (change.moved?.from !== '/a') return;
      nodes.renamed(change.moved.from, change.moved.to);
      handles.renamed(change.moved.from, change.moved.to);
      heldPath = to;
      moved.resolve();
    })
  );
  writer.heldBy((dir) => (heldPath.startsWith(dir + '/') ? [heldPath] : []));
  const { ino } = await writer.stat(from);
  if (route === 'vfs') {
    const fd = vfsFile(writer, { path: from, flags: 0o2001, position: 0, ino, dev: 0 }, nodes);
    t.after(() => fd.release());
    await nodes.bindIds(writer.bindId.bind(writer));
    const node = nodes.holding(from);
    assert.equal(node.fid, fid);
    return { moved: moved.promise, path: () => node.path, write: () => fd.file.write(byte) };
  }
  const token = mintSyncFsToken({
    cwd: '/',
    fs: { ...keepingOpen(writer, nodes), resolvePath: writer.resolvePath.bind(writer) },
    fileId: writer.bindId.bind(writer),
    hold: handles.hold.bind(handles),
    heldAt: handles.pathOf.bind(handles),
    heldIdentity: handles.heldIdentity.bind(handles),
    accessOf: handles.accessOf.bind(handles),
  });
  t.after(() => revokeSyncFsToken(token));
  const reply = await dispatchSyncFs({ token, op: 'hold', path: from, mode: HOLD_WRITE | 3, ino });
  assert.equal(reply.ok, true, reply.message);
  const handle = reply.json;
  assert.equal(handles.heldIdentity(handle).fid, fid);
  const write = async () => {
    const reply = await dispatchSyncFs({ token, op: 'append', path: from, handle, body: byte });
    if (!reply.ok) throw Object.assign(new Error(reply.message), { code: reply.errno });
    return reply.json;
  };
  return { moved: moved.promise, path: () => handles.pathOf(handle), write };
}

for (const route of ['vfs', 'sync handle']) {
  for (const point of ['peered', 'peerSettled']) {
    test(route + ' append with the old name reused during ' + point, {
      timeout: 15000,
    }, async (t) => {
      const { writer, peer, raw, id, fid } = await shared(t);
      const fd = await open(t, writer, fid, route);
      const ready = Promise.withResolvers();
      const inner = writer.append;
      t.mock.method(
        writer,
        'append',
        function (...args) {
          const gate = pause(t, point === 'peered' ? writer.remote : writer, point);
          ready.resolve(gate);
          return inner.apply(this, args);
        },
        { times: 1 }
      );
      const write = fd.write().then(
        (value) => ({ value }),
        (err) => ({ code: err.code })
      );
      const gate = await Promise.race([
        ready.promise,
        write.then((r) => assert.fail(JSON.stringify(r))),
      ]);
      try {
        await gate.entered;
        await peer.rename('/a', '/b');
        await fd.moved;
        assert.equal(fd.path(), to);
        await peer.mkdir('/a');
        await peer.writeFile(from, 'replacement');
        const other = await peer.fileId(from);
        assert.notEqual(other, fid);
        gate.resume();
        const result = await write;
        assert.deepEqual(
          {
            result,
            oldName: [await id(from), await raw('a')],
            openFile: [await id(to), await raw('b')],
          },
          {
            result: { code: 'ESTALE' },
            oldName: [other, 'replacement'],
            openFile: [fid, 'original'],
          }
        );
        assert.equal(await fd.write(), route === 'vfs' ? 1 : 9);
        assert.deepEqual([await raw('a'), await raw('b')], ['replacement', 'original!']);
        assert.equal(await writer.append(from, byte), 12);
        assert.deepEqual([await raw('a'), await raw('b')], ['replacement!', 'original!']);
      } finally {
        gate.resume();
        await write;
      }
    });
  }
}

test('when the old name is absent the same descriptor can follow its notification and append once', {
  timeout: 15000,
}, async (t) => {
  const { writer, peer, id, fid, raw } = await shared(t);
  const fd = await open(t, writer, fid, 'vfs');
  const gate = pause(t, writer.remote, 'peered');
  const write = fd.write();
  try {
    await gate.entered;
    await peer.rename('/a', '/b');
    await fd.moved;
    assert.equal(fd.path(), to);
  } finally {
    gate.resume();
  }
  assert.equal(await write, 1);
  assert.equal(await peer.exists(from), false);
  assert.deepEqual([await id(to), await raw('b')], [fid, 'original!']);
});

test('an interrupted native replacement cannot borrow the held descriptor’s surviving sidecar', {
  timeout: 15000,
}, async (t) => {
  const { writer, peer, id, fid, raw } = await shared(t);
  const fd = await open(t, writer, fid, 'vfs');
  await peer.writeFile('/incoming', 'new');
  t.mock.method(peer.meta, 'move', async () => {
    throw Object.assign(new Error('commit interrupted'), { code: 'EIO' });
  });
  await assert.rejects(peer.rename('/incoming', from), { code: 'EIO' });
  writer.refresh([from]);
  assert.deepEqual([await id(from), await raw('a')], [fid, 'new']);
  await assert.rejects(fd.write(), { code: 'ESTALE' });
  assert.deepEqual([await id(from), await raw('a')], [fid, 'new']);
});

test('a copied directory rename waits for the verified append to close', {
  timeout: 15000,
}, async (t) => {
  const { writer, peer, raw, id, fid } = await shared(t);
  const fd = await open(t, writer, fid, 'vfs');
  const close = pause(t, writer, 'writeAt');
  const write = fd.write();
  await close.entered;
  const requested = Promise.withResolvers();
  const request = peer.locks.request.bind(peer.locks);
  t.mock.method(peer.locks, 'request', (key, ...args) => {
    const result = request(key, ...args);
    if (key.startsWith('slicc-directory-namespace:') && args[0].mode === 'shared')
      requested.resolve(key);
    return result;
  });
  const move = peer.rename('/a', '/b');
  try {
    const name = await requested.promise;
    const census = await peer.locks.query();
    assert.ok(census.held.some((lock) => lock.name === name && lock.mode === 'exclusive'));
    assert.ok(census.pending.some((lock) => lock.name === name && lock.mode === 'shared'));
  } finally {
    close.resume();
    await Promise.all([write, move]);
  }
  assert.equal(await write, 1);
  assert.deepEqual([await id(to), await raw('b')], [fid, 'original!']);
  assert.equal(await peer.exists(from), false);
});
