import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inProcessMount } from '../../dist/driver.js';
import { createNodeKernel, memoryRoot, serveHostfsPort } from '../../dist/node.js';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { serveFilesystem } from '../../src/mount/driver.ts';
import { FSA_CAPABILITIES, removableMedium } from '../../src/mount/fsa.ts';
import { PortTransport, timed } from '../../src/mount/hostfs.ts';
import { MountTable } from '../../src/mount/mount-fs.ts';
import { diskFolder } from './disk-folder.mjs';
import { memoryHost } from './hostfs-memory-host.mjs';

const { setTimeout: later } = globalThis;
const turn = () => new Promise(setImmediate);
const moment = () => new Promise((resolve) => later(resolve, 50));
const outcome = (p) =>
  p.then(
    () => 'ok',
    (err) => err.code
  );
const FOLDER = { kind: 'directory', size: 0, mtime: 0, mode: 0o40755 };
const FILE = { kind: 'file', size: 4, mtime: 0, mode: 0o100644 };
const TEXT = new TextEncoder().encode('text');
const MB = 1024 * 1024;

function gate() {
  const { promise, resolve } = Promise.withResolvers();
  return { closed: promise, open: resolve };
}

async function table(t, handlers, capabilities) {
  const base = new OpfsFs(memoryRoot());
  await base.mkdir('/kb');
  const mounts = new MountTable({
    async open() {
      const { port1, port2 } = new MessageChannel();
      t.after(() => port1.close());
      serveFilesystem(port2, handlers, capabilities);
      return { port: port1, dispose: () => port1.close() };
    },
    busy: () => false,
  });
  const mounted = () => mounts.mount({ type: 'some', source: 'none', target: '/kb' }, base);
  const state = () => mounts.list().find(({ target }) => target === '/kb')?.state;
  return { mounts, mounted, state, fs: mounts.wrap(base) };
}

const driver = (over) => ({
  getattr: async (path) => (path === '/' ? FOLDER : FILE),
  readdir: async () => [{ name: 'f', kind: 'file' }],
  open: async () => 1,
  read: async (_fh, at, size) => TEXT.slice(at, at + size),
  release: async () => {},
  ...over,
});

const CALLS = {
  'a call on a driver': {
    seconds: 30,
    late: 'EIO',
    left: 'failed',
    async start(t) {
      const answer = gate();
      const { mounted, fs, state } = await table(
        t,
        driver({ read: () => answer.closed.then(() => TEXT) })
      );
      await mounted();
      return { answer: answer.open, state, said: outcome(fs.readFileBuffer('/kb/f')) };
    },
  },
  'the first answer of a driver when it is mounted': {
    seconds: 30,
    late: 'EIO',
    async start(t) {
      const answer = gate();
      const { mounted, state } = await table(t, driver({ mount: () => answer.closed }));
      return { answer: answer.open, state, said: outcome(mounted()) };
    },
  },
  'a save of 40 MB in a picked folder': {
    seconds: 40,
    late: 'EIO',
    left: 'failed',
    async start(t) {
      const answer = gate();
      const disk = diskFolder();
      const medium = removableMedium(() => {});
      medium.insert(disk.handle);
      const { mounts, mounted, fs, state } = await table(t, medium.handlers, FSA_CAPABILITIES);
      await mounted();
      await fs.writeFile('/kb/film', new Uint8Array(40 * MB));
      const file = Object.getPrototypeOf(await disk.handle.getFileHandle('film'));
      const { createWritable } = file;
      file.createWritable = async function (...args) {
        const writable = await createWritable.apply(this, args);
        return { ...writable, close: () => answer.closed.then(() => writable.close()) };
      };
      await fs.pwrite('/kb/film', 0, TEXT);
      return { answer: answer.open, state, said: outcome(mounts.commitUnder('/kb')) };
    },
  },
  'a call on a linked folder': {
    seconds: 20,
    late: 'ENOTCONN',
    async start() {
      const answer = gate();
      const transport = timed({ capabilities: {}, call: () => answer.closed }, 20_000);
      return { answer: answer.open, said: outcome(transport.call('getattr', {})) };
    },
  },
  "a call on a linked folder's port that knows no ping": {
    seconds: 60,
    late: 'ETIMEDOUT',
    start: (t) => port(t, () => {}),
  },
  "the ping of a linked folder's port": {
    seconds: 10,
    late: 'ENOTCONN',
    async start(t) {
      let pings = 0;
      const pong = gate();
      const started = await port(t, async (reply) => {
        if (pings++ > 0) await pong.closed;
        reply({ pong: true });
      });
      const answer = () => {
        pong.open();
        started.answer();
      };
      return { ...started, answer };
    },
  },
};

async function port(t, ping) {
  const { port1, port2 } = new MessageChannel();
  t.after(() => port1.close());
  let answer;
  port2.addEventListener('message', ({ data: { id, op } }) => {
    const reply = (said) => port2.postMessage({ id, ...said });
    if (op === 'ping') ping(reply);
    if (op === 'call') answer = () => reply({ result: null });
  });
  port2.start();
  const said = outcome(new PortTransport({ port: port1 }).call('getattr', {}));
  await moment();
  return { said, answer: () => answer() };
}

function clock(t) {
  let now = 0;
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  t.mock.method(performance, 'now', () => now);
  return async (seconds, step = 1) => {
    for (let left = seconds; left > 0; left -= step) {
      now += step * 1000;
      t.mock.timers.tick(step * 1000);
      await turn();
      await turn();
    }
    await moment();
  };
}

function background(t) {
  const front = gate();
  t.mock.getter(navigator, 'locks', () => ({
    query: () => front.closed.then(() => ({ held: [], pending: [] })),
  }));
  return front.open;
}

const WAYS = {
  'while the kernel was asleep for two minutes': async (_t, pass) => {
    await pass(5);
    await pass(120, 120);
    await pass(5);
  },
  'while the app was in the background for two minutes': async (t, pass) => {
    const back = background(t);
    await pass(120);
    back();
    await pass(5);
  },
};

for (const [name, { seconds, late, left, start }] of Object.entries(CALLS)) {
  for (const [way, run] of Object.entries(WAYS))
    test(`${name} waits ${way} and gets its answer (#3142)`, async (t) => {
      const pass = clock(t);
      const { said, answer, state } = await start(t);
      let ended;
      said.then((how) => {
        ended = how;
      });
      await moment();
      await run(t, pass);
      assert.equal(ended, undefined);
      answer();
      await pass(3);
      assert.equal(ended, 'ok');
      if (state) assert.equal(state(), 'ok');
    });

  test(`${name} still fails after ${seconds} seconds of silence in front, a sleep before them doesn't count (#3142)`, async (t) => {
    const pass = clock(t);
    const { said, state } = await start(t);
    let ended;
    said.then((how) => {
      ended = how;
    });
    await moment();
    await pass(5);
    await pass(120, 120);
    await pass(seconds - 4);
    assert.equal(ended, undefined);
    await pass(8);
    assert.equal(ended, late);
    if (state) assert.equal(state(), left);
  });
}

test("a silent driver fails its mount although the timers of another mount were lost with that one's Durable Object (#3142)", async (t) => {
  const pass = clock(t);
  const { start } = CALLS['a call on a driver'];
  const { setTimeout: mocked } = globalThis;
  globalThis.setTimeout = () => ({});
  const gone = await start(t);
  await moment();
  globalThis.setTimeout = mocked;
  const { state } = await start(t);
  await moment();
  await pass(33);
  assert.equal(state(), 'failed');
  assert.equal(gone.state(), 'ok');
});

test('a driver mount and a linked folder go on after the kernel was asleep for 31 seconds with a read under way (#3142)', {
  timeout: 120_000,
}, async (t) => {
  let silence;
  const host = memoryHost(serveHostfsPort);
  host.write('/f', 'text');
  host.during(() => silence?.closed);
  const kernel = await createNodeKernel({ root: memoryRoot(), hostfs: async () => host.grant() });
  t.after(async () => {
    await kernel.terminate();
    host.close();
  });
  const handlers = driver({
    read: async (_fh, at, size) => {
      await silence?.closed;
      return TEXT.slice(at, at + size);
    },
  });
  for (const name of ['driver', 'linked']) await kernel.writeFile(`/mnt/${name}/.keep`, '');
  await kernel.mount(
    inProcessMount({ type: 'some', source: 'none', target: '/mnt/driver' }, { handlers })
  );
  await kernel.mount({ type: 'hostfs', source: 'project', target: '/mnt/linked' });
  const read = (name) =>
    kernel.readFile(`/mnt/${name}/f`).then((bytes) => new TextDecoder().decode(bytes), String);
  silence = gate();
  const reading = [read('driver'), read('linked')];
  await new Promise((resolve) => later(resolve, 1500));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 31_000);
  later(silence.open, 5);
  assert.deepEqual(await Promise.all(reading), ['text', 'text']);
  silence = undefined;
  assert.deepEqual([await read('driver'), await read('linked')], ['text', 'text']);
  assert.deepEqual(
    (await kernel.mounts())
      .filter(({ target }) => target.startsWith('/mnt/'))
      .map(({ state }) => state),
    ['ok', 'ok']
  );
});
