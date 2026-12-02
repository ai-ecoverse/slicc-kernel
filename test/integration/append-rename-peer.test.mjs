import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

function pauseAppend(t, file) {
  const writing = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const committed = Promise.withResolvers();
  const open = file.createWritable.bind(file);
  t.mock.method(file, 'createWritable', async (...args) => {
    const writable = await open(...args);
    const close = writable.close.bind(writable);
    writable.close = async () => {
      writing.resolve();
      await resume.promise;
      await close();
      committed.resolve();
    };
    return writable;
  });
  return { writing: writing.promise, resume: resume.resolve, committed: committed.promise };
}

test('a peer directory rename includes an append already writing the source file', {
  timeout: 10_000,
}, async (t) => {
  const root = memoryRoot();
  const dir = await root.getDirectoryHandle('a', { create: true });
  const file = await dir.getFileHandle('log', { create: true });
  Object.defineProperty(dir, 'move', { value: undefined });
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
  const read = file.getFile.bind(file);
  t.mock.method(file, 'getFile', async () => {
    const snapshot = await read();
    if (acknowledged) {
      append.resume();
      await append.committed;
    }
    return snapshot;
  });
  const bytes = new TextEncoder().encode('line\n');
  const written = writer.append('/a/log', bytes);
  await append.writing;
  const moved = mover.rename('/a', '/b');
  const [end] = await Promise.all([written, moved]);
  assert.equal(end, bytes.length);
  assert.deepEqual(await mover.readFileBuffer('/b/log'), bytes);
  assert.equal(await mover.exists('/a/log'), false);
});
