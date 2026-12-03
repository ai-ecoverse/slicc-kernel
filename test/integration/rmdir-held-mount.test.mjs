import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inProcessMount } from '../../dist/driver.js';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { PAGE, READAHEAD } from '../../src/fs/pages.ts';
import { VfsNodes } from '../../src/kernel/vfs-file.ts';
import { kernelFsHandlers } from '../../src/mount/fsa.ts';
import { tmpfs } from '../../src/mount/tmpfs.ts';
import { install } from './cf/sqlite-root-helpers.mjs';

for (const ranged of [false, true]) {
  test(`a detached ${ranged ? 'ranged' : 'whole-file'} description never fabricates unread contents`, async () => {
    const path = '/log';
    let ino = 1,
      reads = 0;
    const size = READAHEAD + PAGE;
    const nodes = new VfsNodes({
      stat: async () => ({ ino, dev: 4, size, ranged }),
      readFileBuffer: async () => assert.fail('late named read'),
      pread: async (_, offset, n) => {
        assert.equal(ino, 1);
        reads++;
        return new Uint8Array(n).fill(65);
      },
      pwrite: async () => assert.fail('named write'),
      truncate: async () => assert.fail('named truncate'),
    });
    const original = nodes.open(path, undefined, true, undefined, ino, 4);
    if (ranged) assert.deepEqual(await original.pread(1, 0), Uint8Array.of(65));
    nodes.open(path, undefined, false, undefined, ++ino, 4);
    await assert.rejects(original.pread(1, READAHEAD), { code: 'ESTALE' });
    assert.equal(await original.pwrite(Uint8Array.of(42), READAHEAD + 3), 1);
    assert.deepEqual(await original.pread(1, READAHEAD + 3), Uint8Array.of(42));
    await assert.rejects(original.pread(2, READAHEAD + 2), { code: 'ESTALE' });
    await assert.rejects(original.pread(2, READAHEAD + 3), { code: 'ESTALE' });
    if (ranged) {
      assert.deepEqual(await original.pread(1, 0), Uint8Array.of(65));
      await original.pwrite(new Uint8Array(PAGE).fill(42), READAHEAD);
      assert.deepEqual(await original.pread(1, READAHEAD + 3), Uint8Array.of(42));
      assert.equal((await original.pread(1, size)).length, 0);
    }
    await original.truncate(0);
    await original.pwrite(Uint8Array.of(66), 3);
    assert.deepEqual(await original.pread(4, 0), Uint8Array.of(0, 0, 0, 66));
    await original.flush();
    assert.equal(reads, ranged ? 1 : 0);
  });
}

test('a promoted, unread mounted fd keeps its verified size across an outside replacement', async () => {
  let ino = 1;
  const size = 3;
  const nodes = new VfsNodes({
    stat: async () => ({ ino, dev: 7, size: 6, ranged: true }),
    pread: async () => assert.fail('read through replacement'),
    pwrite: async () => assert.fail('write through replacement'),
    truncate: async () => assert.fail('truncate replacement'),
  });
  const old = nodes.open('/held', undefined, true, undefined, ino, 7, size);
  ino++;
  assert.equal(await old.statSize(), size);
  await assert.rejects(old.pread(1, 0), { code: 'ESTALE' });
  assert.equal(await old.pwrite(Uint8Array.of(88), 5), 1);
  assert.deepEqual(await old.pread(3, 3), Uint8Array.of(0, 0, 88));
  assert.equal(await old.append(Uint8Array.of(90)), 7);
  assert.equal(await old.statSize(), 7);
  await old.flush();
});

test('an in-flight whole-file read can supply the untouched neighbors of later detached writes', async () => {
  const issued = Promise.withResolvers();
  const captured = Promise.withResolvers();
  const nodes = new VfsNodes({
    readFileBuffer: () => {
      issued.resolve();
      return captured.promise;
    },
  });
  const held = nodes.open('/log', undefined, true, undefined, 1, 4);
  const originalRead = held.pread(4, 0);
  await issued.promise;
  nodes.open('/log', undefined, false, undefined, 2, 4);
  assert.equal(await held.pwrite(Uint8Array.of(90), 1), 1);
  await assert.rejects(held.pread(1, 0), { code: 'ESTALE' });
  captured.resolve(Uint8Array.of(65, 66, 67, 68));
  await originalRead;
  assert.deepEqual(await held.pread(4, 0), Uint8Array.of(65, 90, 67, 68));
  assert.equal(await held.size(), 4);
});

for (const medium of ['no driver inode', 'local-folder']) {
  test(`a mounted ${medium} log remains readable and writable through its original descriptor after rotation`, async (t) => {
    const kernel = await createNodeKernel({ users: 'enforce' });
    t.after(() => kernel.terminate());
    await install(kernel);
    await kernel.root.getDirectoryHandle('logs', { create: true });
    const store = medium === 'local-folder' ? kernelFsHandlers(new OpfsFs(memoryRoot())) : tmpfs();
    const handlers = {
      ...store,
      getattr: async (path) => {
        const attr = await store.getattr(path);
        if (medium === 'local-folder') return attr;
        const { ino: _, ...other } = attr;
        return other;
      },
    };
    await kernel.mount(
      inProcessMount(
        { type: 'log-store', source: 'log', target: '/logs' },
        { handlers, capabilities: { ranges: true, sessions: true, attrTtl: 0 } }
      )
    );
    const run = await kernel.run(
      [
        'bash',
        '-c',
        'set -e; mkdir dir; printf "first\\n" > dir/log; exec 3<>dir/log; mv dir rotated; exec 4<rotated/log; IFS= read -r line <&3; printf "%s\\n" "$line"; printf "second\\n" >&3; exec 3>&- 4<&-; cat rotated/log',
      ],
      { cwd: '/logs' }
    );
    assert.deepEqual([run.status, run.stdout, run.stderr], [0, 'first\nfirst\nsecond\n', '']);
  });
}
