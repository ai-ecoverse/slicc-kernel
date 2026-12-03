import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { directoryRef } from '../../src/fs/types.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

async function setup(t) {
  let time = 100;
  t.mock.method(performance, 'now', () => time);
  const tick = () => {
    time += 2000;
  };
  const root = memoryRoot(),
    fs = new OpfsFs(root, new MemoryMeta(), undefined, { locks: null });
  const dir = await root.getDirectoryHandle('docs', { create: true });
  dir.createExclusiveChild = undefined;
  const into = { parent: (await fs.stat('/docs'))[directoryRef] };
  const observe = t.mock.method(root, 'resolve').mock;
  return { root, fs, dir, into, tick, observe };
}

test('a checked create refreshes only its exact ordinary parent lookup; the next checked create still resolves', async (t) => {
  const { fs, root, dir, into, tick, observe } = await setup(t);
  const sibling = await root.getDirectoryHandle('other', { create: true });
  await fs.stat('/other');
  tick();
  await fs.createExclusive('/docs/one', undefined, into);
  assert.deepEqual(
    observe.calls.map((c) => c.arguments[0]),
    [dir]
  );
  const before = fs.opfsCalls();
  assert.ok((await fs.stat('/docs')).isDirectory);
  assert.equal(fs.opfsCalls() - before, 0, 'redundant ordinary parent lookup');
  assert.ok((await fs.stat('/other')).isDirectory);
  assert.deepEqual(
    observe.calls.map((c) => c.arguments[0]),
    [dir, sibling]
  );
  await fs.createExclusive('/docs/two', undefined, into);
  assert.deepEqual(
    observe.calls.map((c) => c.arguments[0]),
    [dir, sibling, dir]
  );
  await dir.move(root, 'archive');
  const replacement = await root.getDirectoryHandle('docs', { create: true });
  await assert.rejects(fs.createExclusive('/docs/three', undefined, into), { code: 'ESTALE' });
  assert.equal(observe.calls.at(-1).arguments[0], dir);
  assert.deepEqual((await Array.fromAsync(dir.keys())).sort(), ['one', 'two']);
  assert.deepEqual(await Array.fromAsync(replacement.keys()), []);
});

test('unmount drops the covered directory observation even before its lookup TTL expires', async (t) => {
  t.mock.method(performance, 'now', () => 100);
  const root = memoryRoot(),
    kernel = await createNodeKernel({ root, warmWorker: false });
  t.after(() => kernel.terminate());
  await kernel.writeFile('/mnt/docs/item', 'before');
  const mnt = await root.getDirectoryHandle('mnt'),
    original = await mnt.getDirectoryHandle('docs');
  await kernel.mount({ type: 'tmpfs', source: 'none', target: '/mnt/docs' });
  await original.move(mnt, 'archive');
  const replacement = await mnt.getDirectoryHandle('docs', { create: true });
  const file = await replacement.getFileHandle('item', { create: true }),
    stream = await file.createWritable();
  await stream.write('after');
  await stream.close();
  await kernel.umount('/mnt/docs');
  assert.equal(new TextDecoder().decode(await kernel.readFile('/mnt/docs/item')), 'after');
});

function pause(t, root, dir) {
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers(),
    resolve = root.resolve.bind(root);
  let armed = true;
  const observed = t.mock.method(root, 'resolve', async (handle) => {
    const where = await resolve(handle);
    if (armed && handle === dir) {
      armed = false;
      entered.resolve();
      await release.promise;
    }
    return where;
  }).mock;
  return { entered: entered.promise, release: release.resolve, observed };
}

test('a delayed exact observation cannot extend the ordinary cache past its original lifetime', async (t) => {
  const { fs, root, dir, into, tick } = await setup(t);
  tick();
  const wait = pause(t, root, dir);
  const create = fs.createExclusive('/docs/draft', undefined, into);
  try {
    await wait.entered;
    tick();
  } finally {
    wait.release();
    await create;
  }
  const before = fs.opfsCalls();
  assert.ok((await fs.stat('/docs')).isDirectory);
  assert.equal(fs.opfsCalls() - before, 1);
  assert.equal(wait.observed.callCount(), 2);
});

for (const invalidate of ['removed', 'replaced', 'same handle reinserted'])
  test(
    'in-flight checked observation does not refresh a cache entry that was ' + invalidate,
    async (t) => {
      const { fs, root, dir, into, tick } = await setup(t);
      tick();
      const wait = pause(t, root, dir);
      const create = fs.createExclusive('/docs/draft', undefined, into);
      let current = dir;
      try {
        await wait.entered;
        fs.refresh(['/docs']);
        if (invalidate === 'replaced') {
          await dir.move(root, 'archive');
          current = await root.getDirectoryHandle('docs', { create: true });
        }
        if (invalidate !== 'removed') await fs.stat('/docs');
        tick();
      } finally {
        wait.release();
        await create;
      }
      const before = fs.opfsCalls(),
        observations = wait.observed.callCount();
      assert.ok((await fs.stat('/docs')).isDirectory);
      if (invalidate === 'removed') {
        assert.equal(wait.observed.callCount(), observations);
        assert.ok(fs.opfsCalls() - before > 0, 'directory was not reinserted');
      } else {
        assert.equal(fs.opfsCalls() - before, 1);
        assert.equal(wait.observed.callCount() - observations, 1);
        assert.equal(wait.observed.calls.at(-1).arguments[0], current);
      }
      if (current !== dir) assert.deepEqual(await Array.fromAsync(current.keys()), []);
    }
  );
