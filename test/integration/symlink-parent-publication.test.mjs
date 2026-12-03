import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { directoryRef } from '../../src/fs/types.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

function beforeUpdate(meta, at, visit) {
  return new Proxy(meta, {
    get(target, key) {
      if (key === 'update')
        return async (path, ...args) => {
          if (path === at) await visit();
          return target.update(path, ...args);
        };
      return Reflect.get(target, key);
    },
  });
}

for (const checked of [true, false])
  test(
    'memory rechecks parent identity at symlink publication (' +
      (checked ? 'checked' : 'ordinary') +
      ')',
    async () => {
      const root = memoryRoot(),
        meta = new MemoryMeta(),
        dir = await root.getDirectoryHandle('docs', { create: true });
      const fs = new OpfsFs(
        root,
        beforeUpdate(meta, '/docs/manual', () => dir.move(root, 'archive'))
      );
      const into = checked ? { parent: (await fs.stat('/docs'))[directoryRef] } : undefined;
      await assert.rejects(fs.symlink('guide', '/docs/manual', undefined, into), {
        code: checked ? 'ESTALE' : 'ENOENT',
      });
      assert.deepEqual(await root.resolve(dir), ['archive']);
      assert.deepEqual(await meta.links('/docs'), []);
      assert.deepEqual(await meta.links('/archive'), []);
    }
  );

async function pair(visit = async () => {}) {
  const root = memoryRoot(),
    sidecar = new MemoryMeta(),
    scope = crypto.randomUUID(),
    records = [];
  root.directoryIdAt = undefined;
  root.createExclusiveChild = undefined;
  const wrap = (tag) => ({
    request: (name, ...args) => {
      records.push([tag, 'request', name]);
      return navigator.locks.request(name, ...args);
    },
    query: () => {
      records.push([tag, 'query']);
      return navigator.locks.query();
    },
  });
  const writer = new OpfsFs(root, beforeUpdate(sidecar, '/docs/manual', visit), scope, {
    locks: wrap('writer'),
  });
  await writer.peers().joined();
  const seen = Promise.withResolvers();
  writer.onPeer(() => {
    seen.resolve();
  });
  const peer = new OpfsFs(root, sidecar, scope, { locks: wrap('peer') });
  await Promise.all([seen.promise, peer.peers().joined()]);
  assert.ok(peer.peers().crowded());
  return { writer, peer, records, root };
}

test('a portable peer finishes checked publication before an overlapping directory rename', {
  timeout: 15000,
}, async (t) => {
  const paused = Promise.withResolvers(),
    release = Promise.withResolvers();
  const { writer, peer } = await pair(() => {
    paused.resolve();
    return release.promise;
  });
  await writer.mkdir('/docs');
  const into = { parent: (await writer.stat('/docs'))[directoryRef] };
  const publishing = writer.symlink('guide', '/docs/manual', undefined, into);
  const admitted = Promise.withResolvers();
  const change = peer.changingLinkParents;
  t.mock.method(peer, 'changingLinkParents', function (...args) {
    const result = change.apply(this, args);
    admitted.resolve();
    return result;
  });
  let moved = false;
  try {
    await paused.promise;
    const move = peer.rename('/docs', '/archive').then(() => {
      moved = true;
    });
    await admitted.promise;
    await peer.mkdir('/unrelated');
    assert.ok(!moved);
    release.resolve();
    await Promise.all([publishing, move]);
    assert.equal(await peer.readlink('/archive/manual'), 'guide');
    assert.equal(await peer.exists('/docs'), false);
  } finally {
    release.resolve();
    await publishing;
  }
});

test('a portable publication reports ENOENT or ESTALE when the peer is already moving its parent', {
  timeout: 15000,
}, async (t) => {
  const { root, writer, peer } = await pair();
  await peer.mkdir('/docs');
  const into = { parent: (await writer.stat('/docs'))[directoryRef] },
    dir = await root.getDirectoryHandle('docs');
  const began = Promise.withResolvers(),
    go = Promise.withResolvers(),
    move = dir.move;
  t.mock.method(dir, 'move', async function (...args) {
    began.resolve();
    await go.promise;
    return move.apply(this, args);
  });
  const moving = peer.rename('/docs', '/archive');
  try {
    await began.promise;
    await assert.rejects(writer.symlink('guide', '/docs/manual'), { code: 'ENOENT' });
    await assert.rejects(writer.symlink('guide', '/docs/manual', undefined, into), {
      code: 'ESTALE',
    });
  } finally {
    go.resolve();
    await moving;
  }
  assert.deepEqual(await peer.readdir('/archive'), []);
});

test('portable directory rename and recursive rm add no namespace Web Locks with an idle peer', async (t) => {
  const { peer, records, root } = await pair();
  await peer.mkdir('/docs');
  await peer.mkdir('/docs/sub');
  await peer.mkdir('/unrelated');
  const { mock } = t.mock.method(root, 'resolve');
  await peer.symlink('guide', '/docs/manual');
  assert.equal(mock.callCount(), 0, 'an ordinary symlink needs no parent resolve');
  for (const [op, run] of [
    ['rename', () => peer.rename('/docs', '/archive')],
    ['rm -r', () => peer.rm('/archive', { recursive: true })],
  ]) {
    records.length = 0;
    await run();
    const names = records
      .filter(([tag, kind]) => tag === 'peer' && kind === 'request')
      .map(([, , name]) => name);
    const queries = records.filter(([tag, kind]) => tag === 'peer' && kind === 'query').length;
    assert.deepEqual(names, [], op + ' Web Lock acquisitions');
    assert.ok(queries <= 1, op + ' Web Lock snapshots: ' + queries);
  }
});
