import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { keepingOpen, VfsNodes, vfsFile } from '../../src/kernel/vfs-file.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

const O_RDWR = 0o2;

async function opened(t) {
  const root = memoryRoot();
  const fs = new OpfsFs(root, undefined, undefined, { locks: null });
  await fs.mkdir('/e/real', { recursive: true });
  await fs.symlink('/e/real', '/e/alias');
  await fs.writeFile('/e/src', new TextEncoder().encode('src'));
  await fs.writeFile('/e/real/t', new TextEncoder().encode('kept'));
  const nodes = new VfsNodes(fs);
  const kept = keepingOpen(fs, nodes);
  const { file } = vfsFile(fs, { path: '/e/real/t', flags: O_RDWR, position: 0 }, nodes);
  await file.pwrite(new TextEncoder().encode('DIRTY'), 0);
  const frozen = performance.now();
  t.mock.method(performance, 'now', () => frozen);
  const gone = async () => {
    const real = await (await root.getDirectoryHandle('e')).getDirectoryHandle('real');
    await real.removeEntry('t');
  };
  const read = async (path) => new TextDecoder().decode(await fs.readFileBuffer(path));
  const settled = async () => {
    await file.close();
    return read('/e/real/t');
  };
  return { kept, gone, settled, read };
}

for (const [how, to] of [
  ['by its own name', '/e/real/t'],
  ['through a symlinked parent', '/e/alias/t'],
]) {
  test(`an exclusive copy ${how} onto a file this kernel holds open with unwritten bytes, whose name was removed from storage outside the kernel while the kernel still sees it, fails with EEXIST and keeps those bytes (#2668)`, async (t) => {
    const { kept, gone, settled } = await opened(t);
    await kept.stat(to);
    await gone();
    await assert.rejects(kept.copyFile('/e/src', to, { exclusive: true }), { code: 'EEXIST' });
    assert.equal(await settled(), 'DIRTY');
  });
}

test('an exclusive copy through that symlinked parent to a name no open file has still makes the copy, and the open file keeps its unwritten bytes (#2668)', async (t) => {
  const { kept, gone, settled, read } = await opened(t);
  await kept.stat('/e/alias/t');
  await gone();
  await kept.copyFile('/e/src', '/e/alias/u', { exclusive: true });
  assert.equal(await read('/e/real/u'), 'src');
  assert.equal(await settled(), 'DIRTY');
});
