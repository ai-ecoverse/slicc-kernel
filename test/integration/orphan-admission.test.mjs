import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { OrphanPass } from '../../src/fs/orphan-pass.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

const a = { from: '/a', to: '/b' },
  c = { from: '/c', to: '/d' };
test('only the currently dispatched orphan attempt blocks after classification', async () => {
  const pass = new OrphanPass();
  const scan = pass.blocked(['/outside']);
  assert.ok(scan);
  pass.dispatch(a);
  await scan;
  assert.equal(pass.blocked(['/ab', '/bc']), undefined);
  assert.equal(pass.blocked(['/c/f']), undefined);
  const first = pass.blocked(['/b/file']);
  assert.ok(first);
  pass.dispatch(c);
  await first;
  assert.equal(pass.blocked(['/b/file']), undefined);
  const second = pass.blocked(['/d/file']);
  assert.ok(second);
  pass.end();
  await second;
});

test('an unreadable running scan fails its waiter, rather than reporting an empty index', async () => {
  const pass = new OrphanPass(),
    reading = pass.blocked(['/name']);
  pass.end({ error: Object.assign(Error('unavailable'), { code: 'EIO' }) });
  await assert.rejects(reading, { code: 'EIO' });
});

async function failureRoot() {
  const root = memoryRoot(),
    meta = new MemoryMeta();
  const fs = new OpfsFs(root, meta, crypto.randomUUID());
  await fs.peers().joined();
  return { root, fs, meta };
}

function admittedWait(t, fs, notify) {
  const blocked = fs.creationBlocked;
  t.mock.method(fs, 'creationBlocked', function (paths) {
    const wait = blocked.call(this, paths);
    if (wait !== undefined) notify();
    return wait;
  });
}

test('a create waiting on a failed orphan scan receives the scan error and never claims the name', {
  timeout: 10000,
}, async (t) => {
  const { root, fs, meta } = await failureRoot();
  const reading = Promise.withResolvers(),
    finish = Promise.withResolvers(),
    waiting = Promise.withResolvers();
  const under = meta.under.bind(meta);
  t.mock.method(meta, 'under', async (at) => {
    if (at === '/.slicc-renames') {
      reading.resolve();
      await finish.promise;
      throw Object.assign(Error('scan unavailable'), { code: 'EIO' });
    }
    return under(at);
  });
  const pass = fs.orphans();
  try {
    await reading.promise;
    admittedWait(t, fs, waiting.resolve);
    const result = fs.createExclusive('/new').then(
      () => 'created',
      (e) => e.code
    );
    await Promise.race([
      waiting.promise,
      result.then((r) => assert.fail('create returned before the scan failed: ' + r)),
    ]);
    finish.resolve();
    await pass;
    assert.equal(await result, 'EIO');
    assert.equal(fs.orphanWork(), false);
    await assert.rejects(root.getFileHandle('new'), { name: 'NotFoundError' });
    assert.deepEqual(await meta.fresh(['/new']), [undefined]);
    await fs.createExclusive('/independent');
    assert.equal((await (await root.getFileHandle('independent')).getFile()).size, 0);
  } finally {
    finish.resolve();
    await pass;
  }
});

test('a failed replay releases its move wait but creation still waits for deferral and respects the source reservation', {
  timeout: 10000,
}, async (t) => {
  const { root, fs, meta } = await failureRoot();
  const from = '/source',
    to = '/target',
    intent = '/.slicc-renames/' + crypto.randomUUID();
  await fs.mkdir(from);
  await fs.writeFile(from + '/f', 'intact');
  await meta.update(intent, () => ({
    path: intent,
    rename: { from, to, at: 1, root: { ino: 31 }, lock: 'slicc-rename:' + crypto.randomUUID() },
  }));
  const entered = Promise.withResolvers(),
    fail = Promise.withResolvers(),
    moveWait = Promise.withResolvers(),
    passWait = Promise.withResolvers(),
    deferring = Promise.withResolvers(),
    finish = Promise.withResolvers();
  t.mock.method(fs, 'resumeCopiedTree', async () => {
    entered.resolve();
    await fail.promise;
    throw Object.assign(Error('replay failed'), { code: 'EIO' });
  });
  const defer = fs.deferReplay;
  t.mock.method(fs, 'deferReplay', async function (...args) {
    deferring.resolve();
    await finish.promise;
    return defer.apply(this, args);
  });
  admittedWait(t, fs, () => {
    (fs.replayMoves.size ? moveWait : passWait).resolve();
  });
  const pass = fs.orphans();
  try {
    await entered.promise;
    const result = fs.createExclusive(from + '/new').then(
      () => 'created',
      (e) => e.code
    );
    await Promise.race([
      moveWait.promise,
      result.then((r) => assert.fail('before replay error: ' + r)),
    ]);
    fail.resolve();
    await deferring.promise;
    await Promise.race([
      passWait.promise,
      result.then((r) => assert.fail('before deferral: ' + r)),
    ]);
    await fs.createExclusive('/independent');
    const source = await root.getDirectoryHandle('source');
    assert.deepEqual(await Array.fromAsync(source.keys()), ['f']);
    finish.resolve();
    await pass;
    assert.equal(await result, 'EBUSY');
    assert.equal(fs.orphanWork(), false);
    assert.ok((await meta.fresh([intent]))[0]?.rename?.retry);
    assert.equal(await (await (await source.getFileHandle('f')).getFile()).text(), 'intact');
    assert.deepEqual(await Array.fromAsync(source.keys()), ['f']);
  } finally {
    fail.resolve();
    finish.resolve();
    await pass;
  }
});
