import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

async function source(kind) {
  const root = memoryRoot();
  const fs = new OpfsFs(root);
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
    ['InvalidModificationError', 'ENOTEMPTY'],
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
