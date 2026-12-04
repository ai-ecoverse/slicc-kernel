import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const ROUNDS = 3000;

const watch = (tab, channel) =>
  tab.evaluate((name) => {
    window.seen = [];
    const ch = new BroadcastChannel(name);
    const state = async (lock) => {
      const { held = [], pending = [] } = await navigator.locks.query();
      const at = (list) => list.some((one) => one.name === lock);
      return at(held) ? 'held' : at(pending) ? 'pending' : 'missing';
    };
    ch.onmessage = async ({ data }) => {
      const first = await state(data.lock);
      const later = [];
      if (first !== 'held')
        for (const ms of [20, 200]) {
          await new Promise((resolve) => setTimeout(resolve, ms));
          later.push(await state(data.lock));
        }
      window.seen.push({ i: data.i, state: first, later });
    };
  }, channel);

const announce = (tab, channel, rounds, where, order) =>
  tab.evaluate(
    async (name, n, inWorker, granted) => {
      const run = async (post) => {
        const ch = new BroadcastChannel(name);
        for (let i = 0; i < n; i++) {
          const lock = `${name}:${i}`;
          navigator.locks.request(lock, () => {
            if (granted) ch.postMessage({ i, lock });
            return new Promise(() => {});
          });
          if (!granted) ch.postMessage({ i, lock });
          await new Promise((resolve) => setTimeout(resolve, 2));
        }
        post();
      };
      if (!inWorker) return run(() => undefined);
      const source = `const name = ${JSON.stringify(name)}; const n = ${n}; const granted = ${granted};
        onmessage = () => postMessage('stopped');
        (${run.toString()})(() => postMessage('done'));`;
      const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
      const w = new Worker(url);
      window.announcer = w;
      await new Promise((resolve) => {
        w.onmessage = resolve;
      });
    },
    channel,
    rounds,
    where === 'worker',
    order === 'granted'
  );

const stop = (tab) =>
  tab.evaluate(
    () =>
      new Promise((resolve) => {
        const w = window.announcer;
        window.announcer = undefined;
        if (!w) return resolve();
        w.onmessage = () => {
          w.terminate();
          resolve();
        };
        w.postMessage('stop');
      })
  );

async function observe(t, where, order) {
  const page = await chrome.page(t);
  await page.goto('/');
  const other = await page.tab();
  await other.goto('/');
  const channel = `alive-order-${Math.random()}`;
  await watch(other, channel);
  await announce(page, channel, ROUNDS, where, order);
  let seen = [];
  for (let i = 0; i < 6000 && seen.length < ROUNDS; i++) {
    seen = await other.evaluate(() => window.seen);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await stop(page);
  const counts = Object.groupBy(seen, (s) => s.state);
  const odd = seen
    .filter((s) => s.state !== 'held')
    .map((s) => `${s.i}:${s.state}, then ${s.later.join('/')} at +20/+220 ms`);
  console.log(
    `${where}, posted ${order === 'granted' ? 'from the grant callback' : 'right after the request'}: ${Object.entries(
      counts
    )
      .map(([k, v]) => `${k} ${v.length}`)
      .join(', ')} of ${seen.length}; not held: ${JSON.stringify(odd)}`
  );
  assert.equal(seen.length, ROUNDS);
  return seen;
}

for (const where of ['page', 'worker']) {
  test(`an alive lock whose holder in a ${where} posts its hello from the lock's callback is held by the time another tab that read the hello queries the locks (#2458)`, {
    timeout: 600_000,
  }, async (t) => {
    const seen = await observe(t, where, 'granted');
    assert.deepEqual(
      seen.filter((s) => s.state !== 'held'),
      [],
      'a query that followed a hello posted after the grant did not see the lock as held'
    );
  });

  test(`a hello posted from a ${where} right after its lock request, before the grant, is measured: Chrome does not promise its lock is held when another tab reads it (#2458)`, {
    timeout: 600_000,
  }, async (t) => {
    await observe(t, where, 'requested');
  });
}
