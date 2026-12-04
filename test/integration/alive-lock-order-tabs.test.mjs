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
    ch.onmessage = async ({ data }) => {
      const { held = [], pending = [] } = await navigator.locks.query();
      const at = (list) => list.some((lock) => lock.name === data.lock);
      window.seen.push({
        i: data.i,
        state: at(held) ? 'held' : at(pending) ? 'pending' : 'missing',
      });
    };
  }, channel);

const announce = (tab, channel, rounds, where) =>
  tab.evaluate(
    async (name, n, kind) => {
      const run = async (post) => {
        const ch = new BroadcastChannel(name);
        for (let i = 0; i < n; i++) {
          const lock = `${name}:${i}`;
          navigator.locks.request(lock, () => new Promise(() => {}));
          ch.postMessage({ i, lock });
          await new Promise((resolve) => setTimeout(resolve, 2));
        }
        post();
      };
      if (kind === 'page') return run(() => undefined);
      const source = `const name = ${JSON.stringify(name)}; const n = ${n};
        onmessage = () => postMessage('stopped');
        (${run.toString()})(() => postMessage('done'));`;
      const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
      const w = new Worker(url);
      window.announcer = w;
      await new Promise((resolve) => {
        w.onmessage = resolve;
      });
      if (kind === 'terminated') w.terminate();
    },
    channel,
    rounds,
    where
  );

const stop = (tab) =>
  tab.evaluate(
    () =>
      new Promise((resolve) => {
        const w = window.announcer;
        if (!w) return resolve();
        w.onmessage = () => {
          w.terminate();
          resolve();
        };
        w.postMessage('stop');
      })
  );

async function observe(t, where) {
  const page = await chrome.page(t);
  await page.goto('/');
  const other = await page.tab();
  await other.goto('/');
  const channel = `alive-order-${Math.random()}`;
  await watch(other, channel);
  await announce(page, channel, ROUNDS, where);
  let seen = [];
  for (let i = 0; i < 6000 && seen.length < ROUNDS; i++) {
    seen = await other.evaluate(() => window.seen);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await stop(page);
  const counts = Object.groupBy(seen, (s) => s.state);
  const odd = seen.filter((s) => s.state !== 'held').map((s) => s.i);
  console.log(
    `${where}: ${Object.entries(counts)
      .map(([k, v]) => `${k} ${v.length}`)
      .join(', ')} of ${seen.length}; not held at ${JSON.stringify(odd)}`
  );
  assert.equal(seen.length, ROUNDS);
  return seen;
}

for (const where of ['page', 'worker']) {
  test(`an alive lock requested in a ${where} before its hello is posted is held by the time another tab that read the hello queries the locks`, {
    timeout: 600_000,
  }, async (t) => {
    const seen = await observe(t, where);
    assert.deepEqual(
      seen.filter((s) => s.state !== 'held'),
      [],
      'a query that followed the hello did not see the lock as held'
    );
  });
}

test('a worker that ends while another tab still reads its hellos leaves the later ones missing, never pending, and none before the end', {
  timeout: 600_000,
}, async (t) => {
  const seen = await observe(t, 'terminated');
  const gone = seen.filter((s) => s.state !== 'held').map((s) => s.i);
  const first = gone.length > 0 ? Math.min(...gone) : undefined;
  assert.deepEqual(
    seen.filter((s) => s.state === 'pending'),
    [],
    'a lock of a live worker was pending'
  );
  if (first !== undefined)
    assert.deepEqual(
      seen.filter((s) => s.state === 'held' && s.i > first).map((s) => s.i),
      [],
      'a lock was held after an earlier one was already gone'
    );
});
