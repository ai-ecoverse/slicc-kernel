import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { directoryRef } from '../../src/fs/types.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

const CREATES = {
  file: (fs, path, into) => fs.createExclusive(path, undefined, into),
  FIFO: (fs, path, into) => fs.createExclusive(path, { uid: 0, gid: 0, fifo: true }, into),
  directory: (fs, path, into) => fs.mkdir(path, into),
};

async function setup(portable) {
  const root = memoryRoot(),
    fs = new OpfsFs(root, new MemoryMeta(), undefined, { locks: null });
  const dir = await root.getDirectoryHandle('docs', { create: true });
  if (portable) dir.createExclusiveChild = undefined;
  await fs.writeFile('/docs/held', 'kept');
  const into = { parent: (await fs.stat('/docs'))[directoryRef] };
  return { root, fs, dir, into };
}

async function contents(dir) {
  const found = {};
  for await (const [name, handle] of dir.entries())
    found[name] = handle.kind === 'file' ? await (await handle.getFile()).text() : handle.kind;
  return found;
}

for (const kind of ['portable', 'claiming'])
  for (const [made, create] of Object.entries(CREATES)) {
    test(`a checked ${made} create whose parent moved away holding the name is ESTALE, not EEXIST, and changes neither directory, on a ${kind} root (#2310)`, async () => {
      const { root, fs, dir, into } = await setup(kind === 'portable');
      await dir.move(root, 'archive');
      const replacement = await root.getDirectoryHandle('docs', { create: true });
      await assert.rejects(create(fs, '/docs/held', into), { code: 'ESTALE' });
      assert.deepEqual(await contents(dir), { held: 'kept' });
      assert.deepEqual(await contents(replacement), {});
    });

    test(`a checked ${made} create of a name its parent still holds is EEXIST and leaves the entry, on a ${kind} root (#2310)`, async () => {
      const { fs, dir, into } = await setup(kind === 'portable');
      await assert.rejects(create(fs, '/docs/held', into), { code: 'EEXIST' });
      assert.deepEqual(await contents(dir), { held: 'kept' });
    });
  }
