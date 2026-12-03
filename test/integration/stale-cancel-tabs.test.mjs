import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted } from './kernel.mjs';

const chrome = await launch();
after(() => chrome.close());

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function first(t) {
  const { page, bash } = await booted(chrome, t);
  await page.evaluate(
    (n) => window.copyTree('fixtures/flocktest/', 'node_modules/flocktest/', n),
    ['package.json', 'bin/flocktest.wasm']
  );
  return { page, sh: (script) => bash(script, { cwd: '/home' }) };
}

async function tab(page, channel, worker) {
  const other = await page.tab();
  await other.goto('/');
  await other.until(() => typeof window.boot === 'function');
  await other.evaluate((name) => {
    window.events = [];
    window.control = new BroadcastChannel(name);
    window.control.onmessage = ({ data }) => window.events.push(data);
    return true;
  }, channel);
  await other.evaluate((w) => window.boot({ worker: w }), worker);
  const sh = (script) =>
    other.evaluate((s) => window.kernel.run(['bash', '-c', s], { cwd: '/home' }), script);
  const seen = (field, n = 0) =>
    other.until((f, m) => window.events.filter((e) => e[f] !== undefined).length > m, field, n);
  const send = (message) => other.evaluate((m) => window.control.postMessage(m) || true, message);
  return { page: other, sh, seen, send };
}

async function kept(next) {
  const before = await next.page.evaluate(
    () => window.events.filter((e) => e.kept !== undefined).length
  );
  await next.send({ count: true });
  await next.seen('kept', before);
  return next.page.evaluate(() => window.events.filter((e) => e.kept !== undefined).at(-1).kept);
}

async function exists(sh, path) {
  for (let i = 0; i < 400; i++) {
    if ((await sh(`test -e ${path}`)).status === 0) return;
    await delay(50);
  }
  throw new Error(`${path} never appeared`);
}

test('a cancel that crossed the old leader’s grant and reaches the next leader leaves it nothing to keep (#2398)', {
  timeout: 240_000,
}, async (t) => {
  const leader = await first(t);
  await leader.sh('rm -f s.* && : > s.lock');
  const next = await tab(leader.page, 'late-cancel', '/late-cancel-worker.js');
  const waiter = await tab(leader.page, 'held-reply', '/held-reply-worker.js');
  const holder = leader.sh('flocktest open 0 rw s.lock flock 0 ex touch s.held await s.go close 0');
  await exists(leader.sh, 's.held');
  const blocked = waiter.sh(
    'flocktest trap open 0 rw s.lock flock 0 ex touch s.told await s.end close 0 & echo $! > s.pid; wait'
  );
  await waiter.seen('asked');
  await leader.sh('touch s.go');
  assert.equal((await holder).stdout, 'flock ok\n');
  await waiter.seen('held');
  await waiter.sh('kill -USR1 $(cat s.pid)');
  await waiter.seen('cancelled');
  await next.seen('held');
  await delay(300);
  await waiter.send({ release: true });
  await exists(next.sh, 's.told');
  await leader.page.close();
  await next.seen('led');
  await delay(1500);
  const left = await kept(next);
  const other = (await next.sh('flocktest open 0 rw s.lock flock 0 exnb')).stdout;
  await next.sh('touch s.end');
  assert.deepEqual(
    { told: (await blocked).stdout, other, kept: left },
    { told: 'flock ok\n', other: 'flock EAGAIN\n', kept: 0 }
  );
});

test('a signal to a tab blocked in flock() while the next leader settles still ends the wait with EINTR (#2398)', {
  timeout: 240_000,
}, async (t) => {
  const leader = await first(t);
  await leader.sh('rm -f u.* && : > u.lock');
  const next = await tab(leader.page, 'late-cancel', '/late-cancel-worker.js');
  const waiter = await tab(leader.page, 'held-reply', '/held-reply-worker.js');
  void next.sh('flocktest open 0 rw u.lock flock 0 ex touch u.held await u.go close 0');
  await exists(next.sh, 'u.held');
  const blocked = waiter.sh(
    'flocktest trap open 0 rw u.lock flock 0 ex touch u.told await u.end close 0 & echo $! > u.pid; wait'
  );
  await waiter.seen('asked');
  await delay(300);
  await leader.page.close();
  await next.seen('led');
  await waiter.sh('kill -USR1 $(cat u.pid)');
  await exists(next.sh, 'u.told');
  await delay(1500);
  const left = await kept(next);
  await next.sh('touch u.go');
  await exists(next.sh, 'u.go');
  await delay(300);
  const free = (await next.sh('flocktest open 0 rw u.lock flock 0 exnb')).stdout;
  await next.sh('touch u.end');
  assert.deepEqual(
    { told: (await blocked).stdout, kept: left, free },
    { told: 'flock EINTR\n', kept: 0, free: 'flock ok\n' }
  );
});
