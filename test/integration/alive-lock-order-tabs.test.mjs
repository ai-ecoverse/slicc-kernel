import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';

const chrome = await launch(['--js-flags=--expose-gc']);
after(() => chrome.close());

const ROUNDS = 3000;

const watch = (tab, channel) =>
  tab.evaluate((name) => {
    window.seen = [];
    let arrived = 0;
    const ch = new BroadcastChannel(name);
    const state = async (lock) => {
      const { held = [], pending = [] } = await navigator.locks.query();
      const at = (list) => list.some((one) => one.name === lock);
      return at(held) ? 'held' : at(pending) ? 'pending' : 'missing';
    };
    ch.onmessage = async ({ data }) => {
      const order = arrived++;
      const asked = performance.timeOrigin + performance.now();
      const first = await state(data.lock);
      const later = [];
      if (first !== 'held')
        for (const ms of [20, 200, 1000]) {
          await new Promise((resolve) => setTimeout(resolve, ms));
          later.push(await state(data.lock));
        }
      window.seen.push({ i: data.i, order, sent: data.at, asked, state: first, later });
    };
  }, channel);

const announce = (tab, channel, rounds, kind) =>
  tab.evaluate(
    async (name, n, how) => {
      const run = async (post) => {
        const ch = new BroadcastChannel(name);
        const at = () => performance.timeOrigin + performance.now();
        const flags = how.split('+');
        const kept = [];
        globalThis.keptLocks = kept;
        for (let i = 0; i < n; i++) {
          const lock = `${name}:${i}`;
          navigator.locks.request(lock, () => {
            const held = new Promise((resolve) => {
              if (flags.includes('strong')) kept.push(resolve);
            });
            if (flags.includes('strong')) kept.push(held);
            return held;
          });
          if (flags.includes('gc') && i % 100 === 99) {
            new Array(1_000_000).fill(i);
            globalThis.gc?.();
          }
          ch.postMessage({ i, lock, at: at() });
          if (i < n - 1) await new Promise((resolve) => setTimeout(resolve, 2));
        }
        post(at());
      };
      if (how.startsWith('page')) {
        let end;
        await run((t) => {
          end = t;
        });
        return end;
      }
      const ending = {
        kept: 'postMessage({ done: end }); onmessage = () => postMessage({ stopped: true });',
        closed: 'postMessage({ done: end }); close();',
        unreferenced: 'postMessage({ done: end });',
      }[how.split('+')[0]];
      const source = `const name = ${JSON.stringify(name)}; const n = ${n}; const how = ${JSON.stringify(how)};
        (${run.toString()})((end) => { ${ending} });`;
      const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
      const w = new Worker(url);
      if (how.startsWith('kept')) window.announcer = w;
      return new Promise((resolve) => {
        w.onmessage = ({ data }) => resolve(data.done);
      });
    },
    channel,
    rounds,
    kind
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

async function observe(t, kind, wait = 6000) {
  const page = await chrome.page(t);
  await page.goto('/');
  const other = await page.tab();
  await other.goto('/');
  const channel = `alive-order-${Math.random()}`;
  await watch(other, channel);
  const ended = await announce(page, channel, ROUNDS, kind);
  let seen = [];
  for (let i = 0; i < wait && seen.length < ROUNDS; i++) {
    seen = await other.evaluate(() => window.seen);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await stop(page);
  const counts = Object.groupBy(seen, (s) => s.state);
  const odd = seen
    .filter((s) => s.state !== 'held')
    .map(
      (s) =>
        `${s.i}(arrived ${s.order}):${s.state}, ${Math.round(s.asked - s.sent)} ms after its hello, ${ended === undefined ? '' : `${Math.round(s.asked - ended)} ms after the last, `}then ${s.later.join('/')} at +20/+220/+1220 ms`
    );
  const lag = seen.map((s) => s.asked - s.sent);
  const inOrder = seen.every((s) => s.i === s.order);
  console.log(
    `${kind}: ${Object.entries(counts)
      .map(([k, v]) => `${k} ${v.length}`)
      .join(
        ', '
      )} of ${seen.length}, read in order ${inOrder}, hello-to-query lag max ${Math.round(Math.max(...lag))} ms; not held: ${JSON.stringify(odd)}`
  );
  return seen;
}

const tailOnly = (seen) => {
  assert.deepEqual(
    seen.filter((s) => s.state === 'pending').map((s) => s.i),
    [],
    'a lock was pending'
  );
  const gone = seen.filter((s) => s.state !== 'held').map((s) => s.i);
  if (gone.length === 0) return;
  const first = Math.min(...gone);
  assert.deepEqual(
    seen.filter((s) => s.state === 'held' && s.i > first).map((s) => s.i),
    [],
    'a lock was held after an earlier one was already missing'
  );
};

const describe = {
  page: 'a page',
  kept: 'a worker kept alive',
  'page+gc+strong': 'a page that collects garbage and keeps every lock callback promise',
  'kept+gc+strong':
    'a worker kept alive that collects garbage and keeps every lock callback promise',
};

for (const kind of ['page', 'kept', 'page+gc+strong', 'kept+gc+strong']) {
  test(`an alive lock requested in ${describe[kind]} before its hello is posted is held by the time another tab that read the hello queries the locks`, {
    timeout: 600_000,
  }, async (t) => {
    const seen = await observe(t, kind);
    assert.equal(seen.length, ROUNDS);
    assert.deepEqual(
      seen.filter((s) => s.state !== 'held'),
      [],
      'a query that followed the hello did not see the lock as held'
    );
  });
}

for (const kind of ['closed', 'unreferenced']) {
  test(`a worker ${kind === 'closed' ? 'that closes itself right after its last hello' : 'nothing references after its last hello'} leaves at most a tail of missing locks, never pending, and none held after one is missing`, {
    timeout: 600_000,
  }, async (t) => {
    const seen = await observe(t, kind, 1500);
    tailOnly(seen);
  });
}

for (const kind of ['page+gc', 'kept+gc']) {
  test(`${kind === 'page+gc' ? 'a page' : 'a worker kept alive'} that collects garbage and drops its lock callback promises shows whether a lock it still holds goes missing`, {
    timeout: 600_000,
  }, async (t) => {
    const seen = await observe(t, kind);
    assert.equal(seen.length, ROUNDS);
    assert.deepEqual(
      seen.filter((s) => s.state === 'pending').map((s) => s.i),
      [],
      'a lock was pending'
    );
  });
}
