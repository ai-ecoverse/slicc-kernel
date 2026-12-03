import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted } from './kernel.mjs';
import { tab } from './locks-tabs.mjs';

const chrome = await launch();
after(() => chrome.close());

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function tabs(t) {
  const first = await booted(chrome, t);
  await first.page.evaluate(
    (n) => window.copyTree('fixtures/flocktest/', 'node_modules/flocktest/', n),
    ['package.json', 'bin/flocktest.wasm']
  );
  const sh = (script) => first.bash(script, { cwd: '/home' });
  const second = await tab(first.page);
  const third = await tab(second.page);
  return { first: { page: first.page, sh }, second, third };
}

async function until(sh, path) {
  for (let i = 0; i < 400; i++) {
    if ((await sh(`test -e ${path}`)).status === 0) return;
    await delay(50);
  }
  throw new Error(`${path} never appeared`);
}

async function exclusiveOnce(sh, path) {
  const seen = [];
  for (let i = 0; i < 40; i++) {
    seen.push((await sh(`flocktest open 0 rw ${path} flock 0 exnb`)).stdout.trim());
    if (seen.at(-1) === 'flock ok') return seen;
    await delay(250);
  }
  return seen;
}

async function phantom(t, convert) {
  const { first, second, third } = await tabs(t);
  await first.sh('rm -f m.* && : > m.lock');
  first
    .sh('flocktest open 0 rw m.lock flock 0 sh touch m.first await m.end')
    .catch(() => undefined);
  await until(first.sh, 'm.first');
  const follower = second.sh(convert);
  await until(second.sh, 'm.second');
  await first.page.close();
  const seen = await exclusiveOnce(third.sh, 'm.lock');
  await third.sh('touch m.end');
  return { seen, follower: (await follower).stdout };
}

test('a tab whose LOCK_EX | LOCK_NB over its LOCK_SH fails holds nothing, also once the leader tab closes', {
  timeout: 180_000,
}, async (t) => {
  const { seen, follower } = await phantom(
    t,
    'flocktest open 0 rw m.lock flock 0 sh flock 0 exnb touch m.second await m.end close 0'
  );
  assert.equal(follower, 'flock ok\nflock EAGAIN\n');
  assert.equal(seen.at(-1), 'flock ok', `the third tab's LOCK_EX | LOCK_NB: ${seen.join(', ')}`);
});

test('a tab whose blocking LOCK_EX over its LOCK_SH ends in EINTR holds nothing, also once the leader tab closes', {
  timeout: 180_000,
}, async (t) => {
  const { seen, follower } = await phantom(
    t,
    'flocktest trap open 0 rw m.lock flock 0 sh touch m.shared flock 0 ex touch m.second await m.end close 0 & b=$!; flocktest await m.shared; sleep 0.5; kill -USR1 $b; wait $b'
  );
  assert.equal(follower, 'flock ok\nflock EINTR\n');
  assert.equal(seen.at(-1), 'flock ok', `the third tab's LOCK_EX | LOCK_NB: ${seen.join(', ')}`);
});
