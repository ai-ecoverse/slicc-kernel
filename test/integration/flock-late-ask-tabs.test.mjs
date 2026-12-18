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

async function heard(page, key) {
  for (let i = 0; i < 600; i++) {
    if (await page.evaluate((k) => window.pauseLog.some((m) => m[k] !== undefined), key)) return;
    await delay(20);
  }
  throw new Error(`the leader never reported ${key}`);
}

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

async function lateAsk(t, p) {
  const first = await leader(t);
  await first.sh(`rm -f ${p}.* && : > ${p}.lock && : > ${p}.seen.lock`);
  first
    .sh(`flocktest open 0 rw ${p}.lock flock 0 ex touch ${p}.held await ${p}.go close 0`)
    .catch(() => undefined);
  await until(first.sh, `${p}.held`);
  const follower = await tab(first.page);
  const run = follower
    .sh(
      `flocktest open 0 rw ${p}.seen.lock flock 0 ex touch ${p}.seen await ${p}.ask ` +
        `open 1 rw ${p}.lock flock 1 ex touch ${p}.got await ${p}.end close 1 close 0`
    )
    .catch(() => undefined);
  await until(follower.sh, `${p}.seen`);
  await delay(1500);
  await listen(first.page);
  await steer(first.page, { set: { freezeAsk: 'fwait' } });
  await follower.sh(`touch ${p}.ask`);
  await heard(first.page, 'frozenAsk');
  return { first, follower, run };
}

test("a closed tab's LOCK_EX that reaches the leader only after it saw the tab go does not take the lock: another tab does", {
  timeout: 240_000,
}, async (t) => {
  const { first, follower } = await lateAsk(t, 'f');
  await follower.page.close();
  const freed = await exclusiveOnce(first.sh, 'f.seen.lock');
  assert.equal(freed.at(-1), 'flock ok', "the leader never saw the closed tab's alive lock go");
  await steer(first.page, { thaw: true });
  await delay(500);
  await first.sh('touch f.go');
  const third = await tab(first.page);
  const seen = await exclusiveOnce(third.sh, 'f.lock');
  console.log(`after the closed tab's late ask and the holder let go: ${seen.join(', ')}`);
  assert.equal(seen.at(-1), 'flock ok', "the closed tab's late ask took the lock");
});

test('a live tab whose LOCK_EX reaches the leader late still gets the lock when its holder lets go', {
  timeout: 240_000,
}, async (t) => {
  const { first, follower, run } = await lateAsk(t, 'g');
  await delay(3500);
  await steer(first.page, { thaw: true });
  await delay(500);
  await first.sh('touch g.go');
  await until(follower.sh, 'g.got');
  const other = await tryEx(first.sh, 'g.lock');
  await follower.sh('touch g.end');
  const r = await run;
  console.log(
    `the live tab's late ask got the lock; the leader's tab then: ${other}; ${r?.stdout.trim()}`
  );
  assert.equal(other, 'flock EAGAIN');
});
