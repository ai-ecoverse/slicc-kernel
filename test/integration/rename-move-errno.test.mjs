import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

async function source(kind, channel) {
  const root = memoryRoot();
  const fs = new OpfsFs(root, undefined, channel);
  const path = kind === 'file' ? '/src' : '/src/entry';
  if (kind === 'directory') await fs.mkdir('/src');
  await fs.writeFile(path, 'original');
  const handle =
    kind === 'file' ? await root.getFileHandle('src') : await root.getDirectoryHandle('src');
  return { root, fs, path, handle };
}

for (const kind of ['file', 'directory']) {
  for (const [name, code] of [
    ['NotFoundError', 'ENOENT'],
    ['TypeError', 'EINVAL'],
    ['NotAllowedError', 'EACCES'],
    ['QuotaExceededError', 'ENOSPC'],
    ['InvalidModificationError', kind === 'file' ? 'EISDIR' : 'ENOTEMPTY'],
  ]) {
    test(`native ${kind} rename reports ${code} and does not copy`, async (t) => {
      const { root, fs, handle, path } = await source(kind);
      t.mock.method(handle, 'move', async () => {
        if (name === 'NotFoundError') await root.removeEntry('src', { recursive: true });
        if (name === 'InvalidModificationError') {
          const dest = await root.getDirectoryHandle('dst', { create: true });
          await dest.getFileHandle('raced', { create: true });
        }
        throw name === 'TypeError'
          ? new TypeError('bad name')
          : new DOMException('move rejected', name);
      });
      await assert.rejects(fs.rename('/src', '/dst'), { code });
      if (name === 'NotFoundError')
        await assert.rejects(
          kind === 'file' ? root.getFileHandle('src') : root.getDirectoryHandle('src'),
          { name: 'NotFoundError' }
        );
      else assert.equal(await fs.readFile(path), 'original');
      if (name === 'InvalidModificationError')
        assert.deepEqual(await fs.readdir('/dst'), ['raced']);
      else assert.equal(await fs.exists('/dst'), false);
    });
  }
}

test('a coordinated directory rename copies a child whose native move rejects', async (t) => {
  const { fs, handle: dir } = await source('directory', crypto.randomUUID());
  dir.move = undefined;
  await fs.mkdir('/src/nested');
  const content = Uint8Array.of(0, 1, 254, 255, 10);
  await fs.writeFile('/src/nested/data', content);
  const nested = await dir.getDirectoryHandle('nested');
  const file = await nested.getFileHandle('data');
  const native = t.mock.method(file, 'move', async () => {
    throw new DOMException('child move rejected', 'AbortError');
  });
  await fs.rename('/src', '/dst');
  assert.equal(native.mock.callCount(), 1);
  assert.equal(await fs.exists('/src'), false);
  assert.equal(await fs.readFile('/dst/entry'), 'original');
  assert.deepEqual(await fs.readFileBuffer('/dst/nested/data'), content);
});

test('a failed byte copy restores moved children and leaves the uncopied source bytes alone', async (t) => {
  const { root, fs, handle: dir } = await source('directory', crypto.randomUUID());
  dir.move = undefined;
  const first = await dir.getFileHandle('entry');
  const native = first.move.bind(first);
  let moved = false;
  t.mock.method(first, 'move', (...args) => {
    if (moved) throw new TypeError('native rollback unavailable');
    moved = true;
    return native(...args);
  });
  await fs.writeFile('/src/next', 'still in source');
  const next = await dir.getFileHandle('next');
  next.move = undefined;
  const getDir = root.getDirectoryHandle.bind(root);
  t.mock.method(root, 'getDirectoryHandle', async (name, opts) => {
    const d = await getDir(name, opts);
    if (name === 'dst' && opts?.create) {
      const get = d.getFileHandle.bind(d);
      t.mock.method(d, 'getFileHandle', async (child, options) => {
        const f = await get(child, options);
        if (child === 'next' && options?.create) {
          const stream = await f.createWritable();
          t.mock.method(stream, 'write', async () => {
            throw new DOMException('copy failed', 'QuotaExceededError');
          });
          t.mock.method(f, 'createWritable', async () => stream);
        }
        return f;
      });
    }
    return d;
  });
  await assert.rejects(fs.rename('/src', '/dst'), { code: 'ENOSPC' });
  assert.equal(moved, true);
  assert.equal(await fs.readFile('/src/entry'), 'original');
  assert.equal(await fs.readFile('/src/next'), 'still in source');
  assert.equal(await fs.exists('/dst'), false);
});
