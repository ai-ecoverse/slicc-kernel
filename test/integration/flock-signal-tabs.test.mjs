import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { setup } from './locks-tabs.mjs';

const chrome = await launch();
after(() => chrome.close());

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function heldTab(page) {
  const other = await page.tab();
  await other.goto('/');
  await other.until(() => typeof window.boot === 'function');
  await other.evaluate(() => {
    window.heldReply = [];
    const events = new BroadcastChannel('held-reply');
    events.onmessage = ({ data }) => window.heldReply.push(data);
    window.releaseReply = () => events.postMessage({ release: true });
    return true;
  });
  await other.evaluate(() => window.boot({ worker: '/held-reply-worker.js' }));
  const sh = (script) =>
    other.evaluate((s) => window.kernel.run(['bash', '-c', s], { cwd: '/home' }), script);
  const seen = (field, after = 0) =>
    other.until(
      (f, n) => window.heldReply.filter((e) => e[f] !== undefined).length > n,
      field,
      after
    );
  return { page: other, sh, seen };
}

async function exists(sh, path) {
  for (let i = 0; i < 400; i++) {
    if ((await sh(`test -e ${path}`)).status === 0) return;
    await delay(50);
  }
  throw new Error(`${path} never appeared`);
}

test('a signal that reaches a tab blocked in flock() after the leader granted the lock leaves the process holding it, as on Linux, and not EINTR with the lock held for nobody', {
  timeout: 240_000,
}, async (t) => {
  const { first } = await setup(chrome, t);
  const second = await heldTab(first.page);
  await first.sh('rm -f h.* && : > h.lock');
  const holder = first.sh('flocktest open 0 rw h.lock flock 0 ex touch h.held await h.go close 0');
  await exists(first.sh, 'h.held');
  const waiter = second.sh(
    'flocktest trap open 0 rw h.lock flock 0 ex touch h.told await h.end close 0 & echo $! > h.pid; wait'
  );
  await second.seen('asked');
  await first.sh('touch h.go');
  assert.equal((await holder).stdout, 'flock ok\n');
  await second.seen('held');
  await second.sh('kill -USR1 $(cat h.pid)');
  await second.seen('cancelled');
  await delay(300);
  await second.page.evaluate(() => window.releaseReply());
  await exists(first.sh, 'h.told');
  const other = (await first.sh('flocktest open 0 rw h.lock flock 0 exnb')).stdout;
  await first.sh('touch h.end');
  assert.deepEqual(
    { told: (await waiter).stdout, other },
    { told: 'flock ok\n', other: 'flock EAGAIN\n' }
  );
  assert.equal((await first.sh('flocktest open 0 rw h.lock flock 0 exnb')).stdout, 'flock ok\n');

  await first.sh('rm -f i.* && : > i.lock');
  const keeper = first.sh('flocktest open 0 rw i.lock flock 0 ex touch i.held await i.go close 0');
  await exists(first.sh, 'i.held');
  const interrupted = second.sh(
    'flocktest trap open 0 rw i.lock flock 0 ex touch i.told await i.end close 0 & echo $! > i.pid; wait'
  );
  await second.seen('asked', 1);
  await second.sh('kill -USR1 $(cat i.pid)');
  await exists(first.sh, 'i.told');
  await first.sh('touch i.go');
  assert.equal((await keeper).stdout, 'flock ok\n');
  const free = (await first.sh('flocktest open 0 rw i.lock flock 0 exnb')).stdout;
  await first.sh('touch i.end');
  assert.deepEqual(
    { told: (await interrupted).stdout, free },
    { told: 'flock EINTR\n', free: 'flock ok\n' }
  );
});
