import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';
import { attachSyncSabResponder } from '../../src/realm/sync-sab-responder.ts';
import {
  SAB_HEADER_BYTES,
  SAB_I_REQ,
  SAB_I_SEQ,
  SAB_I_STATE,
  SAB_I_STATUS,
  SAB_STATE_READY,
  SAB_STATUS_BYTES,
  SAB_STATUS_ERRNO,
  SYNC_SAB_NEXT_MSG,
  SYNC_SAB_REQ_MSG,
  sabViews,
} from '../../src/realm/sync-sab-wire.ts';
import { install } from './packages.mjs';

const SILENT_MS = 30_000;
const LIMIT_MS = 25_000;
const PAST_LIMIT_MS = 40_000;
const TIMEOUT = { timeout: 180_000 };
const TEXT = 'what the file holds';
const JSPI = typeof WebAssembly.Suspending === 'function';

const JS = `
const read = (ctx) => ctx.sync.fs.readFile('/tmp/silent/jsync').length;
export default async function main(ctx) {
  let said;
  try {
    said = String(read(ctx));
  } catch (err) {
    said = err.code;
  }
  await ctx.write(1, new TextEncoder().encode(said));
  return said.startsWith('E') ? 1 : 0;
}`;
const PYTHON = (name) => `print(open('/tmp/silent/${name}').read(), end='')`;
const THREAD = `
import threading
said = []
def work():
    try: said.append(open('/tmp/silent/thread').read())
    except OSError as err: said.append(str(err))
t = threading.Thread(target=work); t.start(); t.join()
print(said[0], end='')
raise SystemExit(said[0].startswith('['))
`;

const ROUTES = [
  ['Emscripten in its glue', 'plain', 'glue', ['cat', '/tmp/silent/glue']],
  ["emscripten: 'kernel'", 'kernel', 'emkernel', ['cat', '/tmp/silent/emkernel']],
  ['WASI', 'plain', 'wasi', ['rg', '--no-line-number', 'file', '/tmp/silent/wasi']],
  ['WASIX', 'plain', 'wasix', ['python3', '-c', PYTHON('wasix')]],
  ['a WASIX thread', 'plain', 'thread', ['python3', '-c', THREAD]],
  ['ctx.sync in a JS program', 'plain', 'jsync', ['jw'], String(TEXT.length)],
  ...(JSPI
    ? [
        ['Emscripten on the async host', 'async', 'asyncem', ['cat', '/tmp/silent/asyncem']],
        ['WASIX on the async host', 'async', 'asyncwasix', ['python3', '-c', PYTHON('asyncwasix')]],
      ]
    : []),
];
const OPTIONS = {
  plain: {},
  kernel: { emscripten: 'kernel' },
  async: { blocking: 'async', emscripten: 'kernel' },
};

const GOES_ON_WITHOUT_STAT = new Set([
  "emscripten: 'kernel'",
  'WASI',
  'Emscripten on the async host',
]);

const kernels = {};
let silence;

before(async () => {
  for (const [how, options] of Object.entries(OPTIONS)) {
    if (how === 'async' && !JSPI) continue;
    const root = memoryRoot();
    const kernel = await createNodeKernel({ root, ...options });
    kernels[how] = kernel;
    await install(kernel, 'wasm-bash', 'wasm-coreutils', 'wasix-python', 'wasi-ripgrep');
    const slicc = { commands: { jw: { abi: 'js', module: 'm.mjs' } } };
    await kernel.writeFile('/node_modules/jw/package.json', JSON.stringify({ name: 'jw', slicc }));
    await kernel.writeFile('/node_modules/jw/m.mjs', JS);
    for (const [, on, name] of ROUTES)
      if (on === how) await kernel.writeFile(`/tmp/silent/${name}`, TEXT);
    const dir = await (await root.getDirectoryHandle('tmp')).getDirectoryHandle('silent');
    const file = Object.getPrototypeOf(
      await dir.getFileHandle(ROUTES.find(([, on]) => on === how)[2])
    );
    const { getFile } = file;
    file.getFile = async function () {
      if (ROUTES.some(([, , name]) => name === this.name)) await silence?.promise;
      return getFile.call(this);
    };
  }
}, TIMEOUT);

after(() => Promise.all(Object.values(kernels).map((kernel) => kernel.terminate())));

const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function all(run) {
  silence = Promise.withResolvers();
  const began = performance.now();
  const running = ROUTES.map(async ([route, how, , argv, wanted = TEXT]) => {
    const { status, stdout, stderr } = await kernels[how].run(argv, { cwd: '/' });
    return { route, wanted, status, stdout: stdout.trim(), stderr, ms: performance.now() - began };
  });
  await run();
  silence.resolve();
  return Promise.all(running);
}

function read(results) {
  for (const { route, wanted, status, stdout, stderr } of results)
    assert.deepEqual(
      { route, status, stdout, stderr },
      { route, status: 0, stdout: wanted, stderr: '' }
    );
}

test(
  'a read of every kind of program waits while the app is in the background, however long the storage is silent',
  TIMEOUT,
  async (t) => {
    const { locks } = navigator;
    const front = Promise.withResolvers();
    t.mock.getter(navigator, 'locks', () => ({
      request: locks.request.bind(locks),
      query: async () => {
        await front.promise;
        return locks.query();
      },
    }));
    read(
      await all(async () => {
        await later(SILENT_MS);
        front.resolve();
        await later(200);
      })
    );
  }
);

test('a read of every kind of program goes on after the kernel was asleep', TIMEOUT, async () => {
  read(
    await all(async () => {
      await later(2000);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LIMIT_MS + 1000);
      await later(3000);
    })
  );
});

test(
  'if the storage is silent for 25 seconds in front, a read fails with EIO, or goes on if only its stat failed',
  TIMEOUT,
  async () => {
    const results = await all(() => later(PAST_LIMIT_MS));
    const went = ({ route, status }) => GOES_ON_WITHOUT_STAT.has(route) && status === 0;
    read(results.filter(went));
    for (const { route, wanted, status, stdout, stderr, ms } of results.filter((r) => !went(r))) {
      assert.notEqual(status, 0, route);
      assert.doesNotMatch(stdout, new RegExp(wanted), route);
      assert.match(stdout + stderr, /EIO|I\/O error/, route);
      assert.ok(ms > LIMIT_MS && ms < PAST_LIMIT_MS - 1000, `${route}: ${ms} ms`);
    }
  }
);

function wire(t) {
  let now = 0;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(performance, 'now', () => now);
  const sab = new SharedArrayBuffer(SAB_HEADER_BYTES + 4096);
  const { header, window } = sabViews(sab);
  const port = new EventTarget();
  const answers = [];
  const responder = attachSyncSabResponder(port, sab, 'token', {
    dispatch: () => new Promise((resolve) => answers.push(resolve)),
  });
  t.after(() => responder.dispose());
  const say = (data) => port.dispatchEvent(new MessageEvent('message', { data }));
  return {
    answers,
    ask(id, limit) {
      Atomics.store(header, SAB_I_REQ, id);
      Atomics.store(header, SAB_I_STATE, 0);
      say({ type: SYNC_SAB_REQ_MSG, id, req: { op: 'read' }, limit });
    },
    next: (id, offset) => say({ type: SYNC_SAB_NEXT_MSG, id, offset }),
    pass: async (ms, step = 1000) => {
      for (let left = ms; left > 0; left -= step) {
        now += step;
        t.mock.timers.tick(step);
        await new Promise(setImmediate);
      }
    },
    said: () => ({
      id: Atomics.load(header, SAB_I_SEQ),
      ready: Atomics.load(header, SAB_I_STATE) === SAB_STATE_READY,
      status: Atomics.load(header, SAB_I_STATUS),
      part: window[0],
    }),
  };
}

test('an answer that comes after the limit is dropped, and the next call gets its own', async (t) => {
  const { ask, answers, pass, said } = wire(t);
  ask(1, LIMIT_MS);
  await pass(LIMIT_MS - 1000);
  assert.equal(said().ready, false);
  await pass(2000);
  assert.deepEqual(said(), { id: 1, ready: true, status: SAB_STATUS_ERRNO, part: 123 });
  ask(2, LIMIT_MS);
  answers[0]({ ok: true, kind: 'bytes', bytes: new Uint8Array([1]) });
  await pass(1000);
  assert.equal(said().ready, false);
  answers[1]({ ok: true, kind: 'bytes', bytes: new Uint8Array([2]) });
  await pass(1000);
  assert.deepEqual(said(), { id: 2, ready: true, status: SAB_STATUS_BYTES, part: 2 });
  await pass(LIMIT_MS * 2);
  assert.deepEqual(said(), { id: 2, ready: true, status: SAB_STATUS_BYTES, part: 2 });
});

test('the rest of a long answer is still there after a sleep of a minute', async (t) => {
  const { ask, answers, next, pass, said } = wire(t);
  ask(1, LIMIT_MS);
  const bytes = new Uint8Array(10_000).fill(7, 0, 4096).fill(8, 4096);
  answers[0]({ ok: true, kind: 'bytes', bytes });
  await pass(1000);
  assert.equal(said().part, 7);
  await pass(60_000, 60_000);
  next(1, 4096);
  assert.deepEqual(said(), { id: 1, ready: true, status: SAB_STATUS_BYTES, part: 8 });
});
