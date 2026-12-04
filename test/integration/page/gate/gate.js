import { createKernel } from '/dist/index.js';

const WRITERS = 'slicc-storage-writers';
const LAST = '/dist/driver-worker.js';
const QUEUE = 20000;
const packages = {
  'node_modules/@ai-ecoverse/wasm-bash/': ['package.json', 'bin/bash', 'bin/bash.wasm'],
  'node_modules/@ai-ecoverse/wasm-coreutils/': [
    'package.json',
    'bin/coreutils',
    'bin/coreutils.wasm',
  ],
  'node_modules/jstest/': [
    'package.json',
    'bin/jstest.mjs',
    'bin/nomain.mjs',
    'bin/broken.mjs',
    'bin/echo.mjs',
  ],
};

const log = [];
const asked = [];
const kernels = new Map();
const tracked = new Map();
const channel = new BroadcastChannel('writer-gate');
let armed = false;
let hold = null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

channel.onmessage = ({ data }) => {
  if (!data?.path) return;
  log.push(data);
  const last = data.path === LAST && data.destination === '' && data.state === 'held';
  if (armed && last) {
    armed = false;
    void queue();
  }
};

function take() {
  const granted = Promise.withResolvers();
  const done = Promise.withResolvers();
  const state = { granted: false, released: false };
  log.push({ lock: 'queued' });
  state.request = navigator.locks.request(WRITERS, { mode: 'exclusive' }, () => {
    state.granted = true;
    log.push({ lock: 'granted' });
    granted.resolve();
    return done.promise;
  });
  state.whenGranted = granted.promise;
  state.release = async () => {
    state.released = true;
    log.push({ lock: 'released' });
    done.resolve();
    await state.request;
  };
  hold = state;
  return state;
}

async function waiting() {
  const { pending = [] } = await navigator.locks.query();
  return pending.some((lock) => lock.name === WRITERS && lock.mode === 'exclusive');
}

async function queue() {
  const state = take();
  const until = Date.now() + QUEUE;
  while (!state.granted && !(await waiting()) && Date.now() < until) await sleep(5);
  channel.postMessage({ queued: true });
}

async function place(root, path, bytes) {
  const parts = path.split('/');
  const base = parts.pop();
  let dir = root;
  for (const part of parts) dir = await dir.getDirectoryHandle(part, { create: true });
  const writable = await (await dir.getFileHandle(base, { create: true })).createWritable();
  await writable.write(bytes);
  await writable.close();
}

async function rooted(name) {
  const top = await navigator.storage.getDirectory();
  const root = await top.getDirectoryHandle(name, { create: true });
  for (const [dir, names] of Object.entries(packages)) {
    const source = dir.replace(/^node_modules\/(?!@)/, 'fixtures/');
    for (const file of names) {
      const response = await fetch(`/${source}${file}`);
      if (!response.ok) throw new Error(`${source}${file}: ${response.status}`);
      await place(root, `${dir}${file}`, await response.arrayBuffer());
    }
  }
  return root;
}

function protection(hashes) {
  const lookup = async (path) => {
    asked.push(path);
    await fetch('/dist/gate-status', { cache: 'no-store' });
    return hashes[path];
  };
  return { protect: { paths: ['/node_modules/jstest'], integrity: { lookup } } };
}

const ops = {
  async boot(name, { gate, hashes } = {}) {
    const root = await rooted(name);
    const worker = gate
      ? { worker: new URL(`/dist/kernel-worker.js?gate=${gate}`, location.href) }
      : {};
    armed = gate === 'hold-after-pins';
    const kernel = await createKernel({
      root,
      metadata: name,
      media: false,
      ...worker,
      ...(hashes ? protection(hashes) : {}),
    });
    kernels.set(name, kernel);
    return { held: hold?.granted === true && !hold.released };
  },
  run: (name, argv) => kernels.get(name).run(argv, { cwd: '/' }),
  async probe() {
    return (await fetch('/dist/index.js?gate-probe', { cache: 'no-store' })).status;
  },
};

function begin(key, op, ...args) {
  const entry = { settled: false };
  entry.done = Promise.resolve()
    .then(() => ops[op](...args))
    .then(
      (value) => Object.assign(entry, { settled: true, value }),
      (error) => Object.assign(entry, { settled: true, error: String(error?.message ?? error) })
    );
  tracked.set(key, entry);
  return true;
}

function state(key) {
  const { settled, value, error } = tracked.get(key);
  return { settled, ...(value === undefined ? {} : { value }), ...(error ? { error } : {}) };
}

async function wait(key, ms) {
  await Promise.race([tracked.get(key).done, sleep(ms)]);
  return state(key);
}

async function start() {
  await navigator.serviceWorker.register('/gate-sw.js', { scope: '/' });
  await navigator.serviceWorker.ready;
  if (!navigator.serviceWorker.controller) {
    await new Promise((resolve) =>
      navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true })
    );
  }
  return crossOriginIsolated;
}

async function writers() {
  const { held = [], pending = [] } = await navigator.locks.query();
  const modes = (list) => list.filter((lock) => lock.name === WRITERS).map((lock) => lock.mode);
  return { held: modes(held), pending: modes(pending) };
}

window.gate = {
  start,
  begin,
  state,
  wait,
  writers,
  log: () => log.slice(),
  asked: () => asked.slice(),
  async take() {
    await take().whenGranted;
    return true;
  },
  async release() {
    await hold.release();
    return true;
  },
};
