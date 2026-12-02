import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

async function setup() {
  const root = memoryRoot();
  const meta = new MemoryMeta();
  const fs = new OpfsFs(root, meta);
  await fs.mkdir('/from');
  await fs.mkdir('/to');
  await fs.writeFile('/from/log', 'a');
  const source = await root.getDirectoryHandle('from'),
    target = await root.getDirectoryHandle('to');
  return { root, fs, meta, source, target };
}

const error = (name) => new DOMException('injected', name);

test('native private directory replacement preserves the file handle and its open session', {
  timeout: 5000,
}, async () => {
  const { root, fs, source } = await setup();
  const handle = await source.getFileHandle('log');
  const session = await fs.writeSession('/from/log', false);
  try {
    await session.write(1, Uint8Array.of(98));
    await fs.rename('/from', '/to');
    assert.equal(await root.getDirectoryHandle('to'), source);
    assert.equal(await source.getFileHandle('log'), handle);
    await session.write(2, Uint8Array.of(99));
  } finally {
    await session.close();
  }
  assert.equal(await fs.readFile('/to/log'), 'abc');
  assert.deepEqual(await fs.readdir('/'), ['to']);
});

for (const part of ['stage', 'place']) {
  test(
    'a private native ' + part + ' failure restores both names and does not copy children',
    async (t) => {
      const { fs, root, source, target } = await setup();
      const handle = await source.getFileHandle('log');
      t.mock.method(part === 'stage' ? target : source, 'move', async () => {
        throw error('NotAllowedError');
      });
      await assert.rejects(fs.rename('/from', '/to'), { code: 'EACCES' });
      assert.equal(await root.getDirectoryHandle('from'), source);
      assert.equal(await root.getDirectoryHandle('to'), target);
      assert.equal(await source.getFileHandle('log'), handle);
      assert.equal(await fs.readFile('/from/log'), 'a');
      assert.deepEqual(await fs.readdir('/to'), []);
      assert.deepEqual(await fs.readdir('/'), ['from', 'to']);
    }
  );
  test(
    'an unsupported native ' + part + ' falls back without moving the source during copy',
    async (t) => {
      const { fs, source, target } = await setup();
      t.mock.method(part === 'stage' ? target : source, 'move', async () => {
        throw error('NotSupportedError');
      });
      await fs.rename('/from', '/to');
      assert.equal(await fs.exists('/from'), false);
      assert.equal(await fs.readFile('/to/log'), 'a');
      assert.deepEqual(await fs.readdir('/'), ['to']);
    }
  );
}

test('a queued writer cannot observe the gap between staging and final placement', {
  timeout: 5000,
}, async (t) => {
  const { fs, source } = await setup();
  const move = source.move.bind(source);
  const entered = Promise.withResolvers(),
    resume = Promise.withResolvers();
  t.mock.method(source, 'move', async (...args) => {
    entered.resolve();
    await resume.promise;
    return move(...args);
  });
  const rename = fs.rename('/from', '/to');
  await Promise.race([entered.promise, rename.then(() => assert.fail('no native placement'))]);
  let wrote = false;
  const append = fs.append('/to/log', Uint8Array.of(98), { alone: true }).then(() => {
    wrote = true;
  });
  try {
    await fs.writeFile('/unrelated', 'ok');
    assert.equal(wrote, false);
  } finally {
    resume.resolve();
  }
  await Promise.all([rename, append]);
  assert.equal(await fs.readFile('/to/log'), 'ab');
});

test('a private copy fallback waits for native sessions and leaves both trees intact on timeout', async (t) => {
  const { root, fs, source, target } = await setup();
  t.mock.method(source, 'move', async () => {
    throw error('NotSupportedError');
  });
  const session = await fs.writeSession('/from/log', false);
  try {
    await session.write(1, Uint8Array.of(98));
    await assert.rejects(fs.rename('/from', '/to'), { code: 'EBUSY' });
    assert.equal(await root.getDirectoryHandle('from'), source);
    assert.equal(await root.getDirectoryHandle('to'), target);
  } finally {
    await session.close();
  }
  await fs.rename('/from', '/to');
  assert.equal(await fs.readFile('/to/log'), 'ab');
});

test('a failed post-commit backup cleanup replays without touching a reused source name', async (t) => {
  const { root, fs, meta } = await setup();
  const remove = root.removeEntry.bind(root);
  let failed = false;
  t.mock.method(root, 'removeEntry', async (name, opts) => {
    if (!failed && name.startsWith('.slicc-empty-')) {
      failed = true;
      throw error('NotAllowedError');
    }
    return remove(name, opts);
  });
  await fs.rename('/from', '/to');
  await fs.mkdir('/from');
  await fs.writeFile('/from/new', 'new');
  await fs.writeFile('/to/log', 'updated');
  await fs.rename('/to', '/moved');
  await fs.mkdir('/to');
  await fs.writeFile('/to/reused', 'safe');
  const again = new OpfsFs(root, meta);
  await again.reconcile();
  assert.equal(await again.readFile('/from/new'), 'new');
  assert.equal(await again.readFile('/moved/log'), 'updated');
  assert.equal(await again.readFile('/to/reused'), 'safe');
  assert.deepEqual(await again.readdir('/'), ['from', 'moved', 'to']);
});

for (const phase of ['prepared', 'staged', 'placed', 'cleaned']) {
  test(
    'private swap replay after ' + phase + ' preserves complete trees and metadata',
    async () => {
      const { root, meta, fs, source, target } = await setup();
      const intent = '/.slicc-renames/probe';
      const ino = (await fs.stat('/from')).ino;
      await fs.chmod('/from/log', 0o640);
      await meta.update(intent, () => ({
        path: intent,
        rename: { from: '/from', to: '/to', emptyBackup: '/backup', root: { ino }, at: 1 },
      }));
      if (phase !== 'prepared') await target.move(root, 'backup');
      const placed = phase === 'placed' || phase === 'cleaned';
      if (placed) await source.move(root, 'to');
      if (phase === 'cleaned') await root.removeEntry('backup');
      const again = new OpfsFs(root, meta);
      await again.reconcile();
      const at = placed ? '/to' : '/from';
      assert.equal(await again.readFile(at + '/log'), 'a');
      assert.equal((await again.stat(at + '/log')).mode & 0o777, 0o640);
      assert.deepEqual(await again.readdir('/'), placed ? ['to'] : ['from', 'to']);
      assert.deepEqual(await meta.under(intent), []);
    }
  );
}
