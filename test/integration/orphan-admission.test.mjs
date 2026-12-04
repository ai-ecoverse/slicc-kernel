import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OrphanPass } from '../../src/fs/orphan-pass.ts';

const move = (path, from, to) => ({ path, rename: { lock: path, from, to } });
const a = move('first', '/a', '/b'),
  c = move('second', '/c', '/d');

test('an indexed create waits only for the individual orphan intent, not for the rest of the pass', async () => {
  const pass = new OrphanPass();
  const unknown = pass.blocked(['/outside']);
  pass.start();
  await unknown;
  const indexing = pass.blocked(['/outside']);
  pass.index([a, c, { path: 'unrelated-sidecar' }]);
  await indexing;
  assert.equal(pass.blocked(['/ab', '/bc']), undefined);
  const onFirst = pass.blocked(['/b/file']);
  assert.ok(onFirst);
  pass.finished(a.path);
  await onFirst;
  assert.equal(pass.blocked(['/b/file']), undefined);
  const onSecond = pass.blocked(['/c/f']);
  assert.ok(onSecond);
  pass.finished(c.path);
  await onSecond;
});

for (const late of ['scope', 'error'])
  test('a late queued ' + late + ' does not decide what the actual scan found', async () => {
    const preview = Promise.withResolvers(),
      pass = new OrphanPass(() => preview.promise);
    const reading = pass.blocked(['/outside']);
    pass.start();
    await reading;
    if (late === 'scope') preview.resolve([a]);
    else preview.reject(Error('preview failed'));
    await preview.promise.catch(() => {});
    const unknown = pass.blocked(['/outside']);
    assert.ok(unknown);
    pass.index([c]);
    await unknown;
    assert.equal(pass.blocked(['/b/file']), undefined);
    const actual = pass.blocked(['/d/file']);
    assert.ok(actual);
    pass.finished(c.path);
    await actual;
  });

test('a queued pass reads its scheduling hint once and does not authorize replay or retain an excluded lock', async () => {
  let reads = 0;
  const pass = new OrphanPass(async () => {
    reads++;
    return [a, c];
  });
  await Promise.all([pass.blocked(['/outside']), pass.blocked(['/elsewhere'])]);
  assert.equal(pass.blocked(['/outside']), undefined);
  assert.equal(reads, 1);
  const hinted = pass.blocked(['/b']);
  assert.ok(hinted);
  pass.start();
  await hinted;
  pass.index([c]);
  assert.equal(pass.blocked(['/b']), undefined);
  pass.finished(c.path);
});

test('an unreadable orphan index fails the waiting create instead of supplying a vacant scope', async () => {
  const fault = Object.assign(Error('index unavailable'), { code: 'EIO' });
  const pass = new OrphanPass(async () => {
    throw fault;
  });
  await assert.rejects(pass.blocked(['/name']), { code: 'EIO' });
  assert.throws(() => pass.blocked(['/name']), { code: 'EIO' });
  pass.start();
  const reading = pass.blocked(['/name']);
  pass.fail(fault);
  await assert.rejects(reading, { code: 'EIO' });
});
