import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

async function reservations(t, names) {
  const root = memoryRoot(),
    meta = new MemoryMeta(),
    fs = new OpfsFs(root, meta);
  await fs.mkdir('/a');
  const dir = await root.getDirectoryHandle('a'),
    remove = dir.removeEntry.bind(dir);
  const allowed = new Set(),
    calls = [];
  t.mock.method(dir, 'removeEntry', async (name, opts) => {
    calls.push(name);
    if (!allowed.has(name)) throw new DOMException('in use', 'NotAllowedError');
    return remove(name, opts);
  });
  for (const name of names) {
    await fs.mkdir('/a/' + name);
    await fs.writeFile('/a/' + name + '/data', name);
    (await dir.getDirectoryHandle(name)).move = undefined;
    await fs.rename('/a/' + name, '/moved-' + name);
  }
  assert.equal((await meta.under('/.slicc-renames')).length, names.length);
  return { root, meta, fs, allowed, calls };
}

for (const cleared of ['x', 'y', 'neither'])
  test(
    'ancestor removal with ' +
      cleared +
      ' already cleared rechecks both reservations but retries only once',
    async (t) => {
      const { fs, meta, root, allowed, calls } = await reservations(t, ['x', 'y']);
      if (cleared !== 'neither') {
        allowed.add(cleared);
        await new OpfsFs(root, meta).reconcile();
      }
      calls.length = 0;
      allowed.add('x');
      allowed.add('y');
      if (cleared === 'neither') {
        await assert.rejects(fs.rm('/a', { recursive: true }), { code: 'EBUSY' });
        assert.deepEqual(calls, ['x']);
        calls.length = 0;
      }
      await fs.rm('/a', { recursive: true });
      assert.deepEqual(calls, [cleared === 'y' ? 'x' : 'y']);
      assert.equal(await fs.exists('/a'), false);
      for (const name of ['x', 'y'])
        assert.equal(await fs.readFile('/moved-' + name + '/data'), name);
      assert.deepEqual(await meta.under('/.slicc-renames'), []);
    }
  );

test('another conflicting caller sees a peer release while the first reservation read is paused', {
  timeout: 5000,
}, async (t) => {
  const { fs, meta, root, allowed, calls } = await reservations(t, ['x']);
  const waiting = Promise.withResolvers(),
    resume = Promise.withResolvers(),
    under = fs.meta.under.bind(fs.meta);
  const [intent] = await meta.under('/.slicc-renames');
  let reads = 0;
  t.mock.method(fs.meta, 'under', async (p) => {
    if (p === intent.path && ++reads === 1) {
      waiting.resolve();
      await resume.promise;
    }
    return under(p);
  });
  let now = performance.now();
  t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = fs.mkdir('/a/x', { recursive: true });
  try {
    await waiting.promise;
    now += 249;
    t.mock.timers.tick(249);
    allowed.add('x');
    await new OpfsFs(root, meta).reconcile();
    const done = calls.length;
    await fs.mkdir('/a/x');
    assert.equal(reads, 2);
    assert.equal(calls.length, done);
  } finally {
    resume.resolve();
    await first;
  }
  assert.deepEqual(await fs.readdir('/a/x'), []);
  assert.equal(await fs.readFile('/moved-x/data'), 'x');
});
