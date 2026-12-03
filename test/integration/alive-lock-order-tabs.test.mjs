import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const ROUNDS = 300;

const watch = (tab, channel) =>
  tab.evaluate((name) => {
    window.seen = [];
    const ch = new BroadcastChannel(name);
    ch.onmessage = async ({ data }) => {
      const { held = [], pending = [] } = await navigator.locks.query();
      const at = (list) => list.some((lock) => lock.name === data);
      window.seen.push(at(held) ? 'held' : at(pending) ? 'pending' : 'missing');
    };
  }, channel);

const announce = (tab, channel, rounds, worker) =>
  tab.evaluate(
    async (name, n, inWorker) => {
      const run = async (post) => {
        const ch = new BroadcastChannel(name);
        for (let i = 0; i < n; i++) {
          const lock = `${name}:${i}`;
          navigator.locks.request(lock, () => new Promise(() => {}));
          ch.postMessage(lock);
          await new Promise((resolve) => setTimeout(resolve, 2));
        }
        post();
      };
      if (!inWorker) return run(() => undefined);
      const source = `const name = ${JSON.stringify(name)}; const n = ${n};
        (${run.toString()})(() => postMessage('done'));`;
      const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
      const w = new Worker(url);
      await new Promise((resolve) => {
        w.onmessage = resolve;
      });
    },
    channel,
    rounds,
    worker
  );

for (const [where, worker] of [
  ['a page', false],
  ['a worker', true],
]) {
  test(`an alive lock requested in ${where} before its hello is posted is held by the time another tab that read the hello queries the locks`, {
    timeout: 300_000,
  }, async (t) => {
    const page = await chrome.page(t);
    await page.goto('/');
    const other = await page.tab();
    await other.goto('/');
    const channel = `alive-order-${Math.random()}`;
    await watch(other, channel);
    await announce(page, channel, ROUNDS, worker);
    let seen = [];
    for (let i = 0; i < 500 && seen.length < ROUNDS; i++) {
      seen = await other.evaluate(() => window.seen);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const counts = Object.groupBy(seen, (s) => s);
    console.log(
      `${where}: ${Object.entries(counts)
        .map(([k, v]) => `${k} ${v.length}`)
        .join(', ')} of ${seen.length}`
    );
    assert.equal(seen.length, ROUNDS);
    assert.deepEqual(
      seen.filter((s) => s !== 'held'),
      [],
      'a query that followed the hello did not see the lock as held'
    );
  });
}
