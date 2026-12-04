import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { launch } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const WITHIN = 60000;
const BLOCKED = 1500;
const ok = (stdout) => ({ status: 0, stdout, stderr: '' });

async function gated(t) {
  const page = await chrome.page(t);
  await page.goto('/gate/');
  await page.until(() => typeof window.gate?.start === 'function');
  assert.equal(await page.evaluate(() => window.gate.start()), true);
  const name = `writer-gate-${randomUUID()}`;
  const call = (method, ...args) => page.evaluate((m, a) => window.gate[m](...a), method, args);
  return {
    page,
    name,
    begin: (key, op, ...args) => call('begin', key, op, ...args),
    wait: (key) => call('wait', key, WITHIN),
    state: (key) => call('state', key),
    log: () => call('log'),
    asked: () => call('asked'),
    writers: () => call('writers'),
    take: () => call('take'),
    release: () => call('release'),
    async done(key, op, ...args) {
      await call('begin', key, op, ...args);
      return call('wait', key, WITHIN);
    },
    seen: (path, destination, wanted) =>
      page.within(
        WITHIN,
        (p, d, w) =>
          window.gate.log().some((e) => e.path === p && e.destination === d && e.state === w),
        path,
        destination,
        wanted
      ),
  };
}

function requests(log) {
  const order = [];
  const states = new Map();
  for (const entry of log) {
    if (!entry.path) continue;
    const key = `${entry.destination} ${entry.path}`;
    if (!states.has(key)) {
      states.set(key, []);
      order.push([entry.path, entry.destination, states.get(key)]);
    }
    states.get(key).push(entry.state);
  }
  return order;
}

const SERVED = ['waiting', 'held', 'served'];

function lookups(log) {
  const counts = { waiting: 0, held: 0, served: 0 };
  for (const entry of log) if (entry.path === '/dist/gate-status') counts[entry.state] += 1;
  return counts;
}

test('a kernel started before the exclusive writer hold initializes, spawns and runs a JS program under it without a gated request', async (t) => {
  const g = await gated(t);
  await g.begin('boot', 'boot', g.name, { gate: 'hold-after-pins' });
  assert.deepEqual(await g.wait('boot'), { settled: true, value: { held: true } });
  const booted = await g.log();
  assert.deepEqual(requests(booted), [
    ['/dist/kernel-worker.js?gate=hold-after-pins', 'worker', SERVED],
    ['/dist/process-worker.js', '', SERVED],
    ['/dist/driver-worker.js', '', SERVED],
  ]);
  const queued = booted.findIndex((e) => e.lock === 'queued');
  const pinned = booted.findIndex((e) => e.path === '/dist/driver-worker.js' && e.state === 'held');
  const last = booted.find((e) => e.path === '/dist/driver-worker.js' && e.state === 'served');
  assert.ok(pinned >= 0 && queued > pinned, JSON.stringify(booted));
  assert.equal(last.told, true);
  assert.equal(last.status, 200);
  assert.ok(booted.some((e) => e.lock === 'granted'));
  assert.ok(!booted.some((e) => e.lock === 'released'));

  assert.deepEqual(await g.done('pipe', 'run', g.name, ['bash', '-c', 'echo gate | cat']), {
    settled: true,
    value: ok('gate\n'),
  });
  assert.deepEqual(await g.done('js', 'run', g.name, ['jsecho', 'held']), {
    settled: true,
    value: ok('jsecho|held\n'),
  });
  assert.deepEqual(requests(await g.log()), requests(booted));
  assert.deepEqual(await g.writers(), { held: ['exclusive'], pending: [] });

  await g.begin('probe', 'probe');
  await g.seen('/dist/index.js?gate-probe', '', 'waiting');
  await g.page.within(WITHIN, async () => (await window.gate.writers()).pending.length === 1);
  await sleep(BLOCKED);
  assert.deepEqual(await g.state('probe'), { settled: false });
  assert.deepEqual(await g.writers(), { held: ['exclusive'], pending: ['shared'] });
  assert.deepEqual(requests(await g.log()).at(-1), ['/dist/index.js?gate-probe', '', ['waiting']]);

  await g.release();
  assert.deepEqual(await g.wait('probe'), { settled: true, value: 200 });
  const final = await g.log();
  assert.deepEqual(requests(final), [
    ...requests(booted),
    ['/dist/index.js?gate-probe', '', SERVED],
  ]);
  const released = final.findIndex((e) => e.lock === 'released');
  const probed = final.findIndex(
    (e) => e.path === '/dist/index.js?gate-probe' && e.state === 'held'
  );
  assert.ok(released >= 0 && probed > released, JSON.stringify(final));
});

test('a kernel started after the exclusive writer hold waits at the gate for its worker script until release', async (t) => {
  const g = await gated(t);
  assert.equal(await g.take(), true);
  await g.begin('boot', 'boot', g.name);
  await g.seen('/dist/kernel-worker.js', 'worker', 'waiting');
  await sleep(BLOCKED);
  assert.deepEqual(await g.state('boot'), { settled: false });
  assert.deepEqual(requests(await g.log()), [['/dist/kernel-worker.js', 'worker', ['waiting']]]);
  assert.deepEqual(await g.writers(), { held: ['exclusive'], pending: ['shared'] });

  await g.release();
  assert.deepEqual(await g.wait('boot'), { settled: true, value: { held: false } });
  assert.deepEqual(await g.done('js', 'run', g.name, ['jsecho', 'after']), {
    settled: true,
    value: ok('jsecho|after\n'),
  });
  assert.deepEqual(requests(await g.log()), [
    ['/dist/kernel-worker.js', 'worker', SERVED],
    ['/dist/process-worker.js', '', SERVED],
    ['/dist/driver-worker.js', '', SERVED],
  ]);
});

test('a kernel whose start-time script reads were refused requests the process worker at the gate for a spawn under the hold', async (t) => {
  const g = await gated(t);
  await g.begin('boot', 'boot', g.name, { gate: 'refuse-pins' });
  assert.deepEqual(await g.wait('boot'), { settled: true, value: { held: false } });
  const booted = requests(await g.log());
  assert.deepEqual(booted, [
    ['/dist/kernel-worker.js?gate=refuse-pins', 'worker', SERVED],
    ['/dist/process-worker.js', '', ['refused']],
    ['/dist/driver-worker.js', '', ['refused']],
  ]);

  assert.equal(await g.take(), true);
  await g.begin('spawn', 'run', g.name, ['jsecho', 'late']);
  await g.seen('/dist/process-worker.js', 'worker', 'waiting');
  await sleep(BLOCKED);
  assert.deepEqual(await g.state('spawn'), { settled: false });
  assert.deepEqual(requests(await g.log()), [
    ...booted,
    ['/dist/process-worker.js', 'worker', ['waiting']],
  ]);

  await g.release();
  assert.deepEqual(await g.wait('spawn'), { settled: true, value: ok('jsecho|late\n') });
  assert.deepEqual(requests(await g.log()).at(-1), ['/dist/process-worker.js', 'worker', SERVED]);
});

test('an integrity answer the kernel cached before the hold needs no gated lookup under it, and an unverified program waits for its lookup', async (t) => {
  const g = await gated(t);
  const at = new URL('./fixtures/jstest/', import.meta.url);
  const digest = async (file) =>
    createHash('sha256')
      .update(await readFile(new URL(file, at)))
      .digest('hex');
  const echo = '/node_modules/jstest/bin/echo.mjs';
  const manifest = '/node_modules/jstest/package.json';
  const fresh = '/node_modules/jstest/bin/jstest.mjs';
  const hashes = {
    [echo]: await digest('bin/echo.mjs'),
    [manifest]: await digest('package.json'),
    [fresh]: await digest('bin/jstest.mjs'),
  };
  await g.begin('boot', 'boot', g.name, { hashes });
  assert.deepEqual(await g.wait('boot'), { settled: true, value: { held: false } });
  assert.deepEqual(await g.done('before', 'run', g.name, ['jsecho', 'before']), {
    settled: true,
    value: ok('jsecho|before\n'),
  });
  assert.deepEqual((await g.asked()).sort(), [echo, manifest]);
  const before = requests(await g.log());
  assert.deepEqual(lookups(await g.log()), { waiting: 2, held: 2, served: 2 });

  assert.equal(await g.take(), true);
  assert.deepEqual(await g.done('cached', 'run', g.name, ['jsecho', 'cached']), {
    settled: true,
    value: ok('jsecho|cached\n'),
  });
  assert.deepEqual((await g.asked()).sort(), [echo, manifest]);
  assert.deepEqual(requests(await g.log()), before);

  await g.begin('fresh', 'run', g.name, ['jstest']);
  await g.page.within(WITHIN, (p) => window.gate.asked().includes(p), fresh);
  await g.page.within(
    WITHIN,
    () =>
      window.gate.log().filter((e) => e.path === '/dist/gate-status' && e.state === 'waiting')
        .length === 3
  );
  await sleep(BLOCKED);
  assert.deepEqual(await g.state('fresh'), { settled: false });
  assert.deepEqual(lookups(await g.log()), { waiting: 3, held: 2, served: 2 });

  await g.release();
  const ran = await g.wait('fresh');
  assert.equal(ran.settled, true);
  assert.equal(ran.value.status, 2);
  assert.match(ran.value.stderr, /^usage: jstest </);
  assert.deepEqual((await g.asked()).sort(), [echo, fresh, manifest]);
  assert.deepEqual(lookups(await g.log()), { waiting: 3, held: 3, served: 3 });
});
