import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';
import { leavesCopies } from '../../src/fs/leaves-copies.ts';
import { NAP_MS, NAPS, napping, SLICE_MS } from '../../src/kernel/naps.ts';
import { install } from './cut-guests.mjs';

const TIMEOUT = { timeout: 120_000 };
const LIKE_WEBKIT = '--import=data:text/javascript,globalThis.FileSystemSyncAccessHandle=class{}';

function sleeper(events = {}) {
  let time = 0;
  const waits = [];
  const view = new Int32Array(4);
  const wait = (typed, index, value, timeout) => {
    if (typed[index] !== value) return 'not-equal';
    waits.push(timeout);
    const event = events[waits.length];
    if (event === 'wake') return 'ok';
    if (timeout === undefined || timeout === Number.POSITIVE_INFINITY) return 'ok';
    time += timeout;
    return 'timed-out';
  };
  let collected = 0;
  const collect = () => {
    collected++;
    if (events[waits.length] === 'changed meanwhile') view[0] = 1;
    if (events[waits.length] === 'slow') time += 1000;
  };
  const sleep = napping(wait, collect, () => time);
  return { sleep, view, waits, collected: () => collected, later: (ms) => (time += ms) };
}

const naps = (n) => Array(n).fill(NAP_MS);

test('a long sleep begins with naps, and garbage can be collected after each', () => {
  const { sleep, view, waits, collected } = sleeper();
  assert.equal(sleep(view, 0, 0), 'ok');
  assert.deepEqual(waits, [...naps(NAPS), Number.POSITIVE_INFINITY]);
  assert.equal(collected(), NAPS);
});

test('a wake during a nap ends the sleep', () => {
  const { sleep, view, waits } = sleeper({ 3: 'wake' });
  assert.equal(sleep(view, 0, 0), 'ok');
  assert.deepEqual(waits, naps(3));
});

test('a value that changes between two naps ends the sleep as a wake does', () => {
  const { sleep, view, waits } = sleeper({ 3: 'changed meanwhile' });
  assert.equal(sleep(view, 0, 0), 'ok');
  assert.deepEqual(waits, naps(3));
});

test('a value that is another one from the start is no wake', () => {
  const { sleep, view, waits } = sleeper();
  assert.equal(sleep(view, 0, 7), 'not-equal');
  assert.deepEqual(waits, []);
});

test('naps count towards the time limit', () => {
  const { sleep, view, waits } = sleeper();
  assert.equal(sleep(view, 0, 0, 1000), 'timed-out');
  assert.deepEqual(waits, [...naps(NAPS), 1000 - NAPS * NAP_MS]);
  const short = sleeper();
  assert.equal(short.sleep(short.view, 0, 0, 5), 'timed-out');
  assert.deepEqual(short.waits, [2, 2, 1]);
  const late = sleeper({ 2: 'slow' });
  assert.equal(late.sleep(late.view, 0, 0, 500), 'timed-out');
  assert.deepEqual(late.waits, [2, 2, 0]);
});

test('a sleep no longer than a nap stays as it is', () => {
  for (const ms of [0, 1, NAP_MS]) {
    const { sleep, view, waits, collected } = sleeper();
    assert.equal(sleep(view, 0, 0, ms), 'timed-out');
    assert.deepEqual([waits, collected()], [[ms], 0]);
  }
});

test('a sleep in slices naps once, not in every slice; the next long one naps again', () => {
  const { sleep, view, waits, later } = sleeper();
  for (let i = 0; i < 4; i++) assert.equal(sleep(view, 0, 0, 50), 'timed-out');
  assert.deepEqual(waits, [...naps(25), ...naps(16), 18, 50, 50]);
  waits.length = 0;
  assert.equal(sleep(view, 0, 0), 'ok');
  assert.equal(waits.length, NAPS + 1);
  sleep(view, 0, 0, SLICE_MS);
  waits.length = 0;
  later(1000);
  sleep(view, 0, 0, SLICE_MS);
  assert.deepEqual(waits, [...naps(NAPS), SLICE_MS - NAPS * NAP_MS]);
});

test('only a browser with the file handles of WebKit needs it', () => {
  const scope = (prototype) => ({ FileSystemSyncAccessHandle: { prototype } });
  const safari = 'Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0';
  const firefox = 'Mozilla/5.0 (Macintosh; rv:150.0) Gecko/20100101 Firefox/150.0';
  assert.equal(leavesCopies(scope({}), safari), true);
  assert.equal(leavesCopies(scope({ mode: 'readwrite' }), safari), false);
  assert.equal(leavesCopies(scope({}), firefox), false);
  assert.equal(leavesCopies({}, safari), false);
});

const JS = `export default async (ctx) => {
  await ctx.write(1, String(Atomics.wait).includes('[native code]') ? 'plain' : 'naps');
  return 0;
};`;

const PYTHON = {
  'a lock that another thread lets go': `
import threading, time
lock = threading.Lock(); lock.acquire()
threading.Timer(0.3, lock.release).start()
lock.acquire(); print('got it')`,
  'a lock with a time limit': `
import threading, time
lock = threading.Lock(); lock.acquire(); start = time.monotonic()
print(lock.acquire(timeout=0.3), time.monotonic() - start >= 0.3)`,
  'a condition that is notified': `
import threading, time
c = threading.Condition(); got = []
def wake():
    time.sleep(0.2)
    with c: got.append(1); c.notify()
threading.Thread(target=wake).start()
with c: print(c.wait_for(lambda: got, timeout=20))`,
  'a wait for a signal': `
import os, signal, threading
signal.pthread_sigmask(signal.SIG_BLOCK, [signal.SIGUSR1])
threading.Timer(0.2, lambda: os.kill(os.getpid(), signal.SIGUSR1)).start()
print(signal.sigtimedwait([signal.SIGUSR1], 20).si_signo == signal.SIGUSR1)
print(signal.sigtimedwait([signal.SIGUSR1], 0.2))`,
  'a sleep that takes no CPU time': `
import time
cpu = time.process_time(); start = time.monotonic()
time.sleep(1)
print(time.monotonic() - start >= 1, time.process_time() - cpu < 0.5)`,
};
const ANSWERS = ['got it', 'False True', '[1]', 'True\nNone', 'True True'];

const SHELL = {
  'a pipe that stays empty for a while': ['(sleep 0.3; echo late) | cat', 'late'],
  'a child': ['sleep 0.2; (exit 3); echo $?', '3'],
  'a stopped process that goes on': [
    `sh -c 'kill -STOP $$; echo went on' & p=$!; sleep 0.3; kill -CONT $p; wait $p`,
    'went on',
  ],
  'a stopped process that is killed': [
    `sh -c 'kill -STOP $$; echo went on' & p=$!; sleep 0.3; kill -KILL $p; wait $p 2>/dev/null; echo $?`,
    '137',
  ],
  'a sleeping process that a signal ends': [
    'sleep 60 & p=$!; sleep 0.3; kill $p; wait $p; echo $?',
    '143',
  ],
  'a trap during a sleep': [
    `sh -c 'trap "echo trapped; exit 0" USR1; while :; do sleep 0.1; done' & p=$!; sleep 0.5; kill -USR1 $p; wait $p`,
    'trapped',
  ],
};

let kernel;
const options = process.env.NODE_OPTIONS;

before(async () => {
  process.env.NODE_OPTIONS = LIKE_WEBKIT;
  kernel = await createNodeKernel({ users: 'off' });
  for (const name of ['wasm-bash', 'wasm-coreutils', 'wasix-python']) await install(kernel, name);
  await kernel.writeFile(
    '/node_modules/which/package.json',
    JSON.stringify({ slicc: { commands: { which: { abi: 'js', module: 'main.mjs' } } } })
  );
  await kernel.writeFile('/node_modules/which/main.mjs', JS);
}, TIMEOUT);

after(() => {
  kernel?.terminate();
  if (options === undefined) delete process.env.NODE_OPTIONS;
  else process.env.NODE_OPTIONS = options;
});

const run = async (argv) => {
  const { status, stdout, stderr } = await kernel.run(argv);
  assert.equal(stderr, '', stderr);
  assert.equal(status, 0);
  return stdout.trimEnd();
};

test('process workers take naps where the file handles are those of WebKit', TIMEOUT, async () => {
  assert.equal(await run(['which']), 'naps');
});

for (const [i, [what, program]] of Object.entries(PYTHON).entries())
  test(`with naps, Python waits as before for ${what}`, TIMEOUT, async () => {
    assert.equal(await run(['python3', '-c', program]), ANSWERS[i]);
  });

for (const [what, [script, answer]] of Object.entries(SHELL))
  test(`with naps, a shell waits as before for ${what}`, TIMEOUT, async () => {
    assert.equal(await run(['bash', '-c', script]), answer);
  });
