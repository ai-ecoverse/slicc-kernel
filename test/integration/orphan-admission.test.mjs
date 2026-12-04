import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OrphanPass } from '../../src/fs/orphan-pass.ts';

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
