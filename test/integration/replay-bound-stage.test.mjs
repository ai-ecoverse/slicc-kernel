import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

async function write(d, n, text) {
  const file = await d.getFileHandle(n, { create: true }),
    w = await file.createWritable();
  await w.write(text);
  await w.close();
  return file;
}
for (const change of ['none', 'replacement', 'extra child'])
  test(
    'an interrupted bound replacement stage resumes only into the recorded directory: ' + change,
    async (t) => {
      let now = 1000;
      t.mock.method(Date, 'now', () => now);
      const root = memoryRoot(),
        m = new MemoryMeta(),
        fs = new OpfsFs(root, m, undefined, { locks: null }),
        name = '.dst.' + crypto.randomUUID(),
        src = await root.getDirectoryHandle(name, { create: true }),
        dst = await root.getDirectoryHandle('dst', { create: true });
      await write(src, 'a', 'A');
      const b = await write(src, 'b', 'B'),
        intent = '/.slicc-renames/' + crypto.randomUUID(),
        ino = 31,
        id = await dst.getUniqueId();
      await m.update('/' + name, () => ({ path: '/' + name, ino, mode: 0o751 }));
      await m.update('/' + name + '/b', () => ({ path: '/' + name + '/b', mode: 0o640 }));
      await m.update(intent, () => ({
        path: intent,
        rename: {
          at: 1,
          from: '/' + name,
          to: '/dst',
          root: { ino },
          replace: true,
          replaceId: id,
        },
      }));
      const cut = t.mock.method(b, 'getFile', async () => {
        throw Object.assign(Error('full'), { code: 'ENOSPC' });
      });
      await fs.reconcile();
      cut.mock.restore();
      const first = await dst.getFileHandle('a');
      assert.equal(await (await first.getFile()).text(), 'A');
      await assert.rejects(dst.getFileHandle('b'), { name: 'NotFoundError' });
      const row = (await m.under(intent))[0];
      assert.equal(row.rename.replaceId, id);
      assert.ok(row.rename.retry);
      now = row.rename.retry.until;
      if (change === 'replacement') {
        await dst.move(root, 'saved');
        await write(await root.getDirectoryHandle('dst', { create: true }), 'a', 'A');
      }
      if (change === 'extra child') await write(dst, 'peer', 'keep');
      const boot = new OpfsFs(root, m, undefined, { locks: null });
      await boot.reconcile();
      const current = await root.getDirectoryHandle('dst');
      if (change === 'none') {
        assert.equal(await current.getFileHandle('a'), first);
        assert.equal(await boot.readFile('/dst/b'), 'B');
        assert.equal((await boot.stat('/dst/b')).mode & 0o777, 0o640);
        assert.deepEqual(await m.under(intent), []);
        await assert.rejects(root.getDirectoryHandle(name), { name: 'NotFoundError' });
      } else {
        assert.equal((await m.under(intent)).length, 1);
        assert.equal(await root.getDirectoryHandle(name), src);
        await assert.rejects(current.getFileHandle('b'), { name: 'NotFoundError' });
        assert.equal(await (await (await src.getFileHandle('b')).getFile()).text(), 'B');
      }
    }
  );
