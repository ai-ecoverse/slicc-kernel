import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted } from './kernel.mjs';

const chrome = await launch();
after(() => chrome.close());

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function tab(page, worker) {
  const other = await page.tab();
  await other.goto('/');
  await other.until(() => typeof window.boot === 'function');
  await other.evaluate((w) => window.boot(w ? { worker: w } : {}), worker ?? null);
  const sh = (script) =>
    other.evaluate((s) => window.kernel.run(['bash', '-c', s], { cwd: '/home' }), script);
  return { page: other, sh };
}

async function leader(t) {
  const first = await booted(chrome, t);
  await first.page.evaluate(
    (n) => window.copyTree('fixtures/flocktest/', 'node_modules/flocktest/', n),
    ['package.json', 'bin/flocktest.wasm']
  );
  return { page: first.page, sh: (script) => first.bash(script, { cwd: '/home' }) };
}

async function until(sh, path) {
  for (let i = 0; i < 600; i++) {
    if ((await sh(`test -e ${path}`)).status === 0) return;
    await delay(50);
  }
  throw new Error(`${path} never appeared`);
}

const tryEx = async (sh, path) =>
  (await sh(`flocktest open 0 rw ${path} flock 0 exnb`)).stdout.trim();

async function exclusiveOnce(sh, path) {
  const seen = [];
  for (let i = 0; i < 60; i++) {
    seen.push(await tryEx(sh, path));
    if (seen.at(-1) === 'flock ok') return seen;
    await delay(250);
  }
  return seen;
}

test("a tab whose alive lock is registered late keeps the LOCK_EX it took: the leader's prune does not hand it to another tab", {
  timeout: 240_000,
}, async (t) => {
  const first = await leader(t);
  await first.sh('rm -f a.* && : > a.lock');
  const late = await tab(
    first.page,
    '/rename/pause-worker.js?id=late&lockDelay=6000&lockName=slicc-locks-alive'
  );
  const holding = late
    .sh('flocktest open 0 rw a.lock flock 0 ex touch a.held await a.end close 0')
    .catch(() => undefined);
  await until(first.sh, 'a.held');
  await delay(1500);
  const during = await tryEx(first.sh, 'a.lock');
  await delay(6000);
  const after = await tryEx(first.sh, 'a.lock');
  await first.sh('touch a.end');
  await holding;
  console.log(`while the late tab holds LOCK_EX: ${during}, after its lock registered: ${after}`);
  assert.equal(during, 'flock EAGAIN', 'the leader pruned a live holder whose alive lock was late');
  assert.equal(after, 'flock EAGAIN');
});

test('a tab that closes before its alive lock is registered is granted nothing: another tab takes the same file', {
  timeout: 240_000,
}, async (t) => {
  const first = await leader(t);
  await first.sh('rm -f d.* && : > d.lock');
  const late = await tab(
    first.page,
    '/rename/pause-worker.js?id=gone&lockDelay=60000&lockName=slicc-locks-alive'
  );
  late
    .sh('touch d.asking; flocktest open 0 rw d.lock flock 0 ex touch d.held await d.end')
    .catch(() => undefined);
  await until(first.sh, 'd.asking');
  await delay(1500);
  await late.page.close();
  const soon = await exclusiveOnce(first.sh, 'd.lock');
  await first.sh('flocktest open 0 rw d.lock flock 0 un');
  await delay(3000);
  const later = await tryEx(first.sh, 'd.lock');
  const held = (await first.sh('test -e d.held && echo held || echo never')).stdout.trim();
  console.log(
    `after the unregistered tab closed: ${soon.join(', ')}; 3 s later: ${later}; it ${held}`
  );
  assert.equal(soon.at(-1), 'flock ok');
  assert.equal(later, 'flock ok');
  assert.equal(held, 'never');
});

test('a LOCK_EX of a tab that closes goes to another tab once the leader sees its alive lock gone', {
  timeout: 240_000,
}, async (t) => {
  const first = await leader(t);
  await first.sh('rm -f b.* && : > b.lock');
  const holder = await tab(first.page);
  holder
    .sh('flocktest open 0 rw b.lock flock 0 ex touch b.held await b.end')
    .catch(() => undefined);
  await until(first.sh, 'b.held');
  assert.equal(await tryEx(first.sh, 'b.lock'), 'flock EAGAIN');
  await holder.page.close();
  const seen = await exclusiveOnce(first.sh, 'b.lock');
  await first.sh('touch b.end');
  console.log(`after the holder closed: ${seen.join(', ')}`);
  assert.equal(seen.at(-1), 'flock ok');
});

test('a tab that closes while blocked in LOCK_EX does not get the lock once its holder lets go: a third tab does', {
  timeout: 240_000,
}, async (t) => {
  const first = await leader(t);
  await first.sh('rm -f c.* && : > c.lock');
  first
    .sh('flocktest open 0 rw c.lock flock 0 ex touch c.held await c.go close 0')
    .catch(() => undefined);
  await until(first.sh, 'c.held');
  const waiter = await tab(first.page);
  waiter
    .sh('touch c.waiting; flocktest open 0 rw c.lock flock 0 ex touch c.got')
    .catch(() => undefined);
  await until(first.sh, 'c.waiting');
  await delay(1000);
  await waiter.page.close();
  await delay(2500);
  await first.sh('touch c.go');
  const third = await tab(first.page);
  const seen = await exclusiveOnce(third.sh, 'c.lock');
  console.log(`after the waiter closed and the holder let go: ${seen.join(', ')}`);
  assert.equal(seen.at(-1), 'flock ok', 'the closed waiter was granted the lock');
});
