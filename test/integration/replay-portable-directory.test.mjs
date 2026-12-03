import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { RenameManifest } from '../../src/fs/rename-manifest.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

for (const state of [
  'owned',
  'unmarked root',
  'unmarked nested',
  'other intent',
  'wrong relative path',
  'missing receipt',
  'deleted nested',
  'unexpected child',
])
  test('previous retained-copy id-less replay: ' + state, async (t) => {
    const root = memoryRoot(),
      meta = new MemoryMeta(),
      channel = crypto.randomUUID(),
      fs = new OpfsFs(root, meta, channel);
    const proto = Object.getPrototypeOf(root);
    t.mock.method(proto, 'getUniqueId', async () => undefined);
    Object.defineProperty(root, 'createExclusiveChild', { value: undefined });
    await fs.mkdir('/src/n', { recursive: true });
    await fs.writeFile('/src/n/f', 'all bytes');
    await fs.chmod('/src/n/f', 0o640);
    const src = await root.getDirectoryHandle('src');
    const path = '/.slicc-renames/' + crypto.randomUUID();
    const log = new RenameManifest(meta, path, '/dst'),
      ino = (await fs.stat('/src')).ino;
    await meta.update(path, () => ({
      path,
      rename: {
        from: '/src',
        to: '/dst',
        root: { ino },
        retainedCopy: true,
        at: 1,
        lock: fs.renameLocks() + crypto.randomUUID(),
      },
    }));
    const originalTarget = await root.getDirectoryHandle('dst', { create: true });
    await log.bindDirectory('', originalTarget, true);
    const sub = await originalTarget.getDirectoryHandle('n', { create: true });
    await log.bindDirectory('/n', sub, true);
    const writer = await (await sub.getFileHandle('f', { create: true })).createWritable();
    await writer.write('all bytes');
    await writer.close();
    const [intent] = await meta.under('/.slicc-renames');
    assert.ok(intent.rename);
    assert.equal(
      await (await (await (await src.getDirectoryHandle('n')).getFileHandle('f')).getFile()).text(),
      'all bytes'
    );
    const dst = await root.getDirectoryHandle('dst'),
      nested = await dst.getDirectoryHandle('n');
    await nested.removeEntry('f');
    const peer = new OpfsFs(root, meta, channel);
    if (state.startsWith('unmarked')) {
      const path = state.endsWith('root') ? '/dst' : '/dst/n';
      await peer.rm(path, { recursive: true });
      await peer.mkdir(path);
      await peer.writeFile(path + '/other', 'peer');
    }
    if (state === 'unexpected child') await nested.getFileHandle('peer-extra', { create: true });
    if (state === 'missing receipt') await meta.remove(['rename-target:' + intent.path + '/n']);
    if (state === 'deleted nested') await peer.rm('/dst/n', { recursive: true });
    if (state === 'other intent' || state === 'wrong relative path')
      await meta.update('/dst/n', (old) => ({
        ...old,
        replayOwner: 'rename-target:' + intent.path + (state === 'other intent' ? '2/n' : '/x'),
      }));
    const again = new OpfsFs(root, meta, channel);
    await again.reconcile();
    if (state === 'owned') {
      assert.deepEqual(await meta.under(intent.path), []);
      assert.equal(await again.readFile('/dst/n/f'), 'all bytes');
      assert.equal((await again.stat('/dst')).ino, ino);
      assert.equal((await again.stat('/dst/n/f')).mode & 0o777, 0o640);
      assert.equal(await again.exists('/src'), false);
      assert.ok((await meta.under('/dst')).every((r) => r.replayOwner === undefined));
    } else {
      assert.ok((await meta.under(intent.path))[0].rename.retry);
      assert.equal(await again.readFile('/src/n/f'), 'all bytes');
      assert.equal(await again.exists('/dst/n/f'), false);
      await assert.rejects(again.writeFile('/src/n/f', 'overwrite'), { code: 'EBUSY' });
      if (state.startsWith('unmarked'))
        assert.equal(
          await again.readFile((state.endsWith('root') ? '/dst' : '/dst/n') + '/other'),
          'peer'
        );
    }
  });
