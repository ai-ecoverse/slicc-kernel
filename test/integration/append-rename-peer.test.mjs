import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

function pauseAppend(t, file) {
  const writing = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const open = file.createWritable.bind(file);
  t.mock.method(file, 'createWritable', async (...args) => {
    const writable = await open(...args);
    const close = writable.close.bind(writable);
    writable.close = async () => {
      writing.resolve();
      await resume.promise;
      await close();
    };
    return writable;
  });
  return { writing: writing.promise, resume: resume.resolve };
}

async function appendAcrossMove(t, kind) {
  const root = memoryRoot();
  const dir = await root.getDirectoryHandle('a', { create: true });
  const file = await dir.getFileHandle('log', { create: true });
  Object.defineProperty(dir, 'move', {
    value:
      kind === 'failed directory'
        ? async () => {
            throw new DOMException('unsupported', 'NotSupportedError');
          }
        : undefined,
  });
  Object.defineProperty(file, 'move', { value: undefined });
  const meta = new MemoryMeta();
  const channel = crypto.randomUUID();
  const writer = new OpfsFs(root, meta, channel);
  const mover = new OpfsFs(root, meta, channel);
  assert.ok(await mover.peers().joined());
  assert.ok(await writer.peers().joined());
  const append = pauseAppend(t, file);
  t.after(append.resume);
  let acknowledged = false;
  const receive = writer.heardRename.bind(writer);
  t.mock.method(writer, 'heardRename', (notice) => {
    const accepted = receive(notice);
    void accepted.then(() => {
      acknowledged = true;
    });
    setImmediate(() => {
      if (!acknowledged) append.resume();
    });
    return accepted;
  });
  const bytes = new TextEncoder().encode('line\n');
  const written = writer.append('/a/log', bytes);
  await append.writing;
  const single = kind === 'file';
  const moved = await mover
    .rename(single ? '/a/log' : '/a', '/b')
    .then(
      () => true,
      (e) => {
        if (kind === 'directory' || e.code !== 'EBUSY') throw e;
        return false;
      }
    )
    .finally(append.resume);
  assert.equal(await written, bytes.length);
  const destination = single ? '/b' : '/b/log';
  assert.deepEqual(await mover.readFileBuffer(moved ? destination : '/a/log'), bytes);
  assert.equal(await mover.exists(moved ? '/a/log' : '/b'), false);
}

for (const kind of ['directory', 'file', 'failed directory']) {
  test(
    'a peer rename preserves a pending append when copying may be needed: ' + kind,
    { timeout: 10_000 },
    (t) => appendAcrossMove(t, kind)
  );
}

test('a joining appender waits for the peer flush without blocking its rename acknowledgement', {
  timeout: 15_000,
}, async (t) => {
  const root = memoryRoot();
  const dir = await root.getDirectoryHandle('source', { create: true });
  Object.defineProperty(dir, 'move', { value: undefined });
  await dir.getFileHandle('log', { create: true });
  const name = crypto.randomUUID(),
    meta = new MemoryMeta();
  const mover = new OpfsFs(root, meta, name);
  await mover.peers().joined();
  const asked = Promise.withResolvers(),
    entered = Promise.withResolvers();
  let flushing;
  mover.onPeer(async () => {
    asked.resolve();
    await entered.promise;
    flushing = mover
      .pwrite('/source/log', 0, Uint8Array.of(1), false, { create: false })
      .catch((e) => {
        if (e.code !== 'ENOENT') throw e;
        return mover.pwrite('/renamed/log', 0, Uint8Array.of(1), false, { create: false });
      });
    await flushing;
  });
  const writer = new OpfsFs(root, meta, name);
  await asked.promise;
  const join = writer.remote.peered.bind(writer.remote);
  const joining = Promise.withResolvers();
  t.mock.method(writer.remote, 'peered', () => {
    joining.resolve();
    return join();
  });
  const start = mover.admitted.bind(mover);
  t.mock.method(mover, 'admitted', (...args) => {
    entered.resolve();
    return start(...args);
  });
  const write = writer.append('/source/log', Uint8Array.of(2)).then(
    () => null,
    (e) => e.code
  );
  await joining.promise;
  const move = mover.rename('/source', '/renamed');
  try {
    await move;
    assert.equal(await write, 'ENOENT');
    assert.equal(await writer.append('/renamed/log', Uint8Array.of(2)), 2);
    assert.deepEqual(await mover.readFileBuffer('/renamed/log'), Uint8Array.of(1, 2));
  } finally {
    entered.resolve();
    await Promise.allSettled([write, flushing]);
  }
});
