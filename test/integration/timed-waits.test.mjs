import assert from 'node:assert/strict';
import { test } from 'node:test';
import wabtInit from 'wabt';
import { createNodeKernel } from '../../dist/node.js';
import { install } from './cut-guests.mjs';

const JSPI = typeof WebAssembly.Suspending === 'function';
const TIMEOUT = { timeout: 180_000 };

const outOfStep = `
const mono = performance.now.bind(performance);
const base = Date.now() - mono();
let phase = 0;
let last = -10;
Date.now = () => {
  const now = mono();
  if (now - last > 5) phase = 0.999 - ((base + now) % 1);
  last = now;
  return Math.floor(base + now + phase);
};`;
const runsAhead = `
const from = Date.now();
const mono = performance.now.bind(performance);
const start = mono();
Date.now = () => Math.floor(from + (mono() - start) * 100);`;
const likeWebKit = 'globalThis.FileSystemSyncAccessHandle = class {};';
const noted = `
const wait = Atomics.wait.bind(Atomics);
const waits = new BroadcastChannel('timed-waits');
waits.unref();
Atomics.wait = (...args) => {
  if (args[3] > 4 && args[3] < 10) waits.postMessage(args[3]);
  return wait(...args);
};`;

async function booted(t, { clock = '', ...options } = {}) {
  const before = process.env.NODE_OPTIONS;
  t.after(() => {
    if (before === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = before;
  });
  if (clock)
    process.env.NODE_OPTIONS = `--import=data:text/javascript,${encodeURIComponent(clock)}`;
  const kernel = await createNodeKernel({ users: 'off', ...options });
  t.after(() => kernel.terminate());
  return kernel;
}

async function python(t, options, program) {
  const kernel = await booted(t, options);
  await install(kernel, 'wasix-python');
  const { status, stdout, stderr } = await kernel.run(['python3', '-c', program]);
  assert.deepEqual({ status, stderr }, { status: 0, stderr: '' });
  return stdout.trim();
}

const PYTHON = `
import multiprocessing, queue, threading, time
lock = threading.Lock(); lock.acquire()
condition = threading.Condition()
event = threading.Event()
semaphore = multiprocessing.Semaphore(0)
def waits(ms):
    with condition: condition.wait(ms)
def gets(ms):
    try: queue.Queue().get(timeout=ms)
    except queue.Empty: pass
for name, wait in {
    'lock': lambda ms: lock.acquire(timeout=ms),
    'condition': waits,
    'event': event.wait,
    'queue': gets,
    'semaphore': lambda ms: semaphore.acquire(timeout=ms),
}.items():
    early = []
    for i in range(20):
        start = time.monotonic()
        wait(0.02)
        took = time.monotonic() - start
        if took < 0.02: early.append(round(took * 1000, 3))
    print(name, early)
`;

const WASI = `(module
  (import "wasi_snapshot_preview1" "clock_time_get"
    (func $clock (param i32 i64 i32) (result i32)))
  (import "wasi_snapshot_preview1" "poll_oneoff"
    (func $poll (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 1)
  (func $now (param $id i32) (result i64)
    (drop (call $clock (local.get $id) (i64.const 0) (i32.const 200)))
    (i64.load (i32.const 200)))
  (func (export "_start") (local $i i32) (local $early i32) (local $start i64)
    (loop $again
      (local.set $start (call $now (i32.const 1)))
      (i64.store (i32.const 24) (i64.add (call $now (i32.const 0)) (i64.const 20000000)))
      (i32.store16 (i32.const 40) (i32.const 1))
      (drop (call $poll (i32.const 0) (i32.const 100) (i32.const 1) (i32.const 208)))
      (if (i64.lt_u (i64.sub (call $now (i32.const 1)) (local.get $start)) (i64.const 20000000))
        (then (local.set $early (i32.add (local.get $early) (i32.const 1)))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $again (i32.lt_u (local.get $i) (i32.const 20))))
    (call $exit (local.get $early))))`;

const HOSTS = [
  ['as in Chrome', {}],
  ['with the naps for WebKit', { clock: likeWebKit }],
  ['on the async host', { blocking: 'async', emscripten: 'kernel' }],
];

for (const [host, { clock = '', ...options }] of HOSTS) {
  const skip = options.blocking === 'async' && !JSPI;

  test(`a timed wait of Python never ends early when a millisecond of the clock passes right after it has taken the time: ${host}`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const said = await python(t, { clock: outOfStep + clock, ...options }, PYTHON);
    const kinds = ['lock', 'condition', 'event', 'queue', 'semaphore'];
    assert.equal(said, kinds.map((kind) => `${kind} []`).join('\n'));
  });

  test(`a WASI program that sleeps until a time of day never wakes early: ${host}`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const kernel = await booted(t, { clock: outOfStep + clock, ...options });
    const wasm = (await wabtInit()).parseWat('until.wat', WASI).toBinary({}).buffer;
    const commands = { until: { abi: 'wasi', wasm: 'until.wasm' } };
    await kernel.writeFile(
      '/node_modules/until/package.json',
      JSON.stringify({ slicc: { commands } })
    );
    await kernel.writeFile('/node_modules/until/until.wasm', wasm);
    assert.deepEqual(await kernel.run(['until']), { status: 0, stdout: '', stderr: '' });
  });
}

test(
  'an Emscripten program that waits for a device of its own glue waits its time, also when the clock of the computer runs ahead',
  TIMEOUT,
  async (t) => {
    const kernel = await booted(t, { clock: runsAhead });
    for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
    const glue = '/node_modules/@ai-ecoverse/wasm-bash/bin/bash';
    const before = new TextDecoder().decode(await kernel.readFile(glue));
    const neverReady = before.replace(
      /(registerDevice\(dev, ops\) \{[^}]*stream_ops: )ops/,
      '$1{ ...ops, poll: () => 0 }'
    );
    assert.notEqual(neverReady, before);
    await kernel.writeFile(glue, neverReady);
    const start = performance.now();
    const read = await kernel.run(['bash', '-c', 'read -t 1 -u 5 5</dev/zero; echo $?']);
    const took = performance.now() - start;
    assert.deepEqual(read, { status: 0, stdout: '142\n', stderr: '' });
    assert.ok(took >= 1000, String(took));
  }
);

test(
  'Python threads still take turns after 5 ms, also when they look at the time of day',
  TIMEOUT,
  async (t) => {
    const waits = [];
    const channel = new BroadcastChannel('timed-waits');
    t.after(() => channel.close());
    channel.onmessage = ({ data }) => waits.push(data);
    const program = `
import threading, time
def busy():
    end = time.monotonic() + 0.3
    while time.monotonic() < end: time.time()
threads = [threading.Thread(target=busy) for _ in range(2)]
for each in threads: each.start()
for each in threads: each.join()`;
    await python(t, { clock: noted }, program);
    assert.ok(waits.length > 5, String(waits.length));
    assert.ok(Math.max(...waits) <= 5, String(Math.max(...waits)));
  }
);

for (const [host, options] of HOSTS.filter(([, { clock }]) => !clock))
  test(`a file is never older than the time that Python took before it wrote it, nor younger than the time after: ${host}`, {
    ...TIMEOUT,
    skip: options.blocking === 'async' && !JSPI,
  }, async (t) => {
    const program = `
import os, time
wrong = []
for i in range(200):
    before = time.time_ns()
    with open(f'/tmp/{i}', 'w') as f: f.write('x')
    at = os.stat(f'/tmp/{i}').st_mtime_ns
    if not before <= at <= time.time_ns(): wrong.append(at - before)
print(wrong)`;
    assert.equal(await python(t, options, program), '[]');
  });
