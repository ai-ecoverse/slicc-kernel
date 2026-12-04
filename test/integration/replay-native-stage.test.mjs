import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

for (const replace of [false, true])
  test(
    'a native move interrupted in staging ' +
      (replace ? 'does not adopt a substituted stage' : 'finishes both rename phases'),
    async (t) => {
      const root = memoryRoot(),
        meta = new MemoryMeta(),
        channel = crypto.randomUUID(),
        fs = new OpfsFs(root, meta, channel);
      await fs.mkdir('/src');
      await fs.mkdir('/dst');
      await fs.writeFile('/src/f', 'original');
      await fs.chmod('/src', 0o750);
      await fs.chmod('/src/f', 0o640);
      const before = await fs.stat('/src'),
        source = await root.getDirectoryHandle('src'),
        target = await root.getDirectoryHandle('dst'),
        id = await source.getUniqueId();
      const remove = root.removeEntry.bind(root);
      const cut = t.mock.method(root, 'removeEntry', async (name, opts) => {
        if (name === 'dst') throw Object.assign(Error('stop after native stage'), { code: 'EIO' });
        return remove(name, opts);
      });
      await assert.rejects(fs.rename('/src', '/dst'), { code: 'EIO' });
      cut.mock.restore();
      await assert.rejects(root.getDirectoryHandle('src'), { name: 'NotFoundError' });
      const records = await meta.under('/.slicc-renames'),
        first = records.find((e) => e.rename.from === '/src'),
        second = records.find((e) => e.rename.to === '/dst'),
        name = first.rename.to.slice(1);
      assert.equal(records.length, 2);
      assert.equal(second.rename.from, first.rename.to);
      assert.equal(await root.getDirectoryHandle(name), source);
      if (replace) {
        await source.move(root, 'saved');
        const other = await root.getDirectoryHandle(name, { create: true });
        await other.getFileHandle('peer', { create: true });
      }
      const again = new OpfsFs(root, meta);
      await again.reconcile();
      if (replace) {
        assert.equal(await root.getDirectoryHandle('dst'), target);
        assert.deepEqual(await Array.fromAsync(target.keys()), []);
        assert.equal(await root.getDirectoryHandle('saved'), source);
        assert.equal((await meta.get(['/src']))[0].ino ?? before.ino, before.ino);
        assert.equal((await meta.under('/.slicc-renames')).length, 2);
        assert.ok((await meta.under(first.path))[0].rename.retry);
        assert.deepEqual(await Array.fromAsync((await root.getDirectoryHandle(name)).keys()), [
          'peer',
        ]);
        return;
      }
      assert.deepEqual(await again.readdir('/'), ['dst']);
      assert.equal(await again.readFile('/dst/f'), 'original');
      assert.equal((await again.stat('/dst')).ino, before.ino);
      assert.equal((await again.stat('/dst')).mode & 0o777, 0o750);
      assert.equal((await again.stat('/dst/f')).mode & 0o777, 0o640);
      assert.deepEqual(await meta.under('/.slicc-renames'), []);
      assert.equal(first.rename.nativeSource, id);
    }
  );
