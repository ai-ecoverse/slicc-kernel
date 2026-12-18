import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted } from './kernel.mjs';

const chrome = await launch();
after(() => chrome.close());

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

const steer = (page, msg) =>
  page.evaluate(
    (m) =>
      new Promise((resolve) => {
        const channel = new BroadcastChannel('pause-control');
        const seq = Math.random();
        channel.onmessage = ({ data }) => {
          if (data?.done !== seq) return;
          channel.close();
          resolve();
        };
        channel.postMessage({ id: 'lead', seq, ...m });
      }),
    msg
  );

const listen = (page) =>
  page.evaluate(() => {
    window.pauseLog = [];
    const channel = new BroadcastChannel('pause-control');
    channel.onmessage = ({ data }) => window.pauseLog.push(data);
  });

const answers = async (page) =>
  (await page.evaluate(() => window.pauseLog))
    .filter((m) => m.id === 'lead' && m.alive !== undefined)
    .map((m) => m.alive);

async function tab(page) {
  const other = await page.tab();
  await other.goto('/');
  await other.until(() => typeof window.boot === 'function');
  await other.evaluate(() => window.boot({}));
  const sh = (script) =>
    other.evaluate((s) => window.kernel.run(['bash', '-c', s], { cwd: '/home' }), script);
  return { page: other, sh };
}

async function leader(t) {
  const first = await booted(chrome, t, { worker: '/rename/pause-worker.js?id=lead' });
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

async function takeOnce(sh, path, op, ok) {
  const seen = [];
  for (let i = 0; i < 60; i++) {
    seen.push((await sh(`flocktest open 0 rw ${path} ${op}`)).stdout.trim());
    if (seen.at(-1) === ok) return seen;
    await delay(250);
  }
  return seen;
}

async function closeTogether(t, p, hold, wait, take, ok) {
  const first = await leader(t);
  await listen(first.page);
  await steer(first.page, { set: { watchQueries: 'LockService.prune' } });
  await first.sh(`rm -f ${p}.* && : > ${p}.lock`);
  const holder = await tab(first.page);
  holder
    .sh(`flocktest open 0 rw ${p}.lock ${hold} touch ${p}.held await ${p}.end`)
    .catch(() => undefined);
  await until(first.sh, `${p}.held`);
  const waiter = await tab(first.page);
  waiter
    .sh(`touch ${p}.waiting; flocktest open 0 rw ${p}.lock ${wait} touch ${p}.got`)
    .catch(() => undefined);
  await until(first.sh, `${p}.waiting`);
  assert.notEqual((await first.sh(`flocktest open 0 rw ${p}.lock ${take}`)).stdout.trim(), ok);
  await delay(2500);
  const before = await answers(first.page);
  await Promise.all([waiter.page.close(), holder.page.close()]);
  const seen = await takeOnce(first.sh, `${p}.lock`, take, ok);
  const after = (await answers(first.page)).slice(before.length);
  const all = before.at(-1);
  const drop = after.find((n) => n < all);
  const order =
    all === undefined || all < 3 || drop === undefined
      ? 'not observed'
      : drop <= all - 2
        ? 'both gone in one answer'
        : 'gone in separate answers';
  t.diagnostic(`ordering: ${order}`);
  return { seen, order, all, after };
}

test('a LOCK_EX holder and a tab blocked on it that close together leave the file to the next tab', {
  timeout: 240_000,
}, async (t) => {
  const r = await closeTogether(t, 'x', 'flock 0 ex', 'flock 0 ex', 'flock 0 exnb', 'flock ok');
  console.log(
    `after the holder and its waiter closed: ${r.seen.join(', ')}; ordering: ${r.order} (alive locks the leader's prune saw: ${r.all} before, then ${r.after.join(' ')})`
  );
  assert.equal(r.seen.at(-1), 'flock ok', "the closed waiter's wait took the lock for nobody");
});

test('an F_SETLK write holder and a tab blocked in F_SETLKW on it that close together leave the file to the next tab', {
  timeout: 240_000,
}, async (t) => {
  const r = await closeTogether(t, 'y', 'fcntl 0 w', 'fcntlw 0 w', 'fcntl 0 w', 'fcntl ok');
  console.log(
    `after the holder and its waiter closed: ${r.seen.join(', ')}; ordering: ${r.order} (alive locks the leader's prune saw: ${r.all} before, then ${r.after.join(' ')})`
  );
  assert.equal(r.seen.at(-1), 'fcntl ok', "the closed waiter's wait took the lock for nobody");
});
