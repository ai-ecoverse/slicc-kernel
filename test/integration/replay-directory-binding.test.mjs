import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

for (const mode of ['private', 'coordinated'])
  for (const replace of ['none', 'root', 'nested'])
    test(
      mode + ' pre-move replay checks the recorded ' + replace + ' directory before adding files',
      async (t) => {
        const root = memoryRoot(),
          meta = new MemoryMeta(),
          fs = new OpfsFs(root, meta, mode === 'private' ? undefined : crypto.randomUUID());
        await fs.mkdir('/src/n', { recursive: true });
        await fs.writeFile('/src/n/f', 'source');
        await fs.chmod('/src/n/f', 0o640);
        const src = await root.getDirectoryHandle('src');
        src.move = undefined;
        const nested = await src.getDirectoryHandle('n');
        (await nested.getFileHandle('f')).move = undefined;
        const move = meta.move.bind(meta);
        const cut = t.mock.method(meta, 'move', async (...args) => {
          if (args[0] === '/src')
            throw Object.assign(Error('before metadata commit'), { code: 'EIO' });
          return move(...args);
        });
        await assert.rejects(fs.rename('/src', '/dst'), { code: 'EIO' });
        cut.mock.restore();
        const [intent] = await meta.under('/.slicc-renames');
        const dst = await root.getDirectoryHandle('dst'),
          n = await dst.getDirectoryHandle('n');
        let victim;
        if (replace === 'root') {
          await dst.move(root, 'previous');
          victim = await root.getDirectoryHandle('dst', { create: true });
        } else if (replace === 'nested') {
          await n.move(root, 'previous');
          victim = await dst.getDirectoryHandle('n', { create: true });
        }
        if (victim) await victim.getFileHandle('peer', { create: true });
        const again = new OpfsFs(root, meta);
        await again.reconcile();
        if (replace === 'none') {
          assert.equal(await again.readFile('/dst/n/f'), 'source');
          assert.equal((await again.stat('/dst/n/f')).mode & 0o777, 0o640);
          assert.deepEqual(await meta.under('/.slicc-renames'), []);
          assert.deepEqual(await meta.under('rename-target:' + intent.path), []);
          return;
        }
        assert.deepEqual(await Array.fromAsync(victim.keys()), ['peer']);
        assert.equal(await (await (await nested.getFileHandle('f')).getFile()).text(), 'source');
        assert.ok((await meta.under(intent.path))[0].rename.retry);
        await assert.rejects(again.mkdir('/src'), { code: 'EBUSY' });
      }
    );
