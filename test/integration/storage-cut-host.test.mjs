import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import 'fake-indexeddb/auto';
import { attachKernel } from '../../src/client/attach.ts';
import { lastingRoot } from '../../src/fs/lasting-meta.ts';
import { IN_PLACE_BYTES } from '../../src/fs/write-aside.ts';
import { createKernel } from '../../src/index.ts';
import { LockService } from '../../src/kernel/lock-service.ts';
import { indexedDbCaStore } from '../../src/kernel/net/realm-ca.ts';
import { lastingWorker, TELLS_LOADED } from '../../src/lasting-worker.ts';
import { dataModuleUrl } from '../../src/launcher.ts';
import { openRecords } from '../../src/mount/hostfs-records.ts';
import { openMedia } from '../../src/mount/media.ts';
import { scriptsAgain, scriptUrls } from '../../src/pin.ts';
import { lastingImport } from '../../src/process/js/lasting-import.ts';
import { serveKernel } from '../../src/serve.ts';
import { cutStorage } from './cut-storage.mjs';
import { webkitDisk } from './webkit-opfs.mjs';

const entry = process.env.SLICC_PROCESS_WORKER
  ? new URL(process.env.SLICC_PROCESS_WORKER)
  : new URL('../../dist/node-process-worker.js', import.meta.url);
const LARGE = 'l'.repeat(IN_PLACE_BYTES + 1);
const bytes = (text) => new TextEncoder().encode(text);
const MAIN = `export default async function main(ctx) {
  if (ctx.thread.tid) { ctx.thread.port.postMessage('thread'); return 0; }
  await ctx.fs.writeFile('/tmp/ready', new Uint8Array(1));
  while (!(await ctx.fs.exists('/tmp/go'))) await new Promise((resolve) => setTimeout(resolve, 10));
  const thread = await ctx.thread.spawn();
  const said = await new Promise((resolve) => { thread.port.onmessage = (e) => resolve(e.data); });
  await thread.exited;
  await ctx.write(1, new TextEncoder().encode(said));
  return 0;
}`;

async function served(t, { fsa = false } = {}) {
  const disk = webkitDisk();
  const tab = disk.tab();
  const storage = cutStorage(tab.root, { streams: fsa });
  const started = [];
  const says = [];
  const urls = [];
  const shown = [];
  const name = `host-${crypto.randomUUID()}`;
  let lasting;
  const { port1, port2 } = new MessageChannel();
  serveKernel(port2, {
    storage: storage.top,
    leavesCopies: true,
    syncAccess: true,
    shown: (it) => shown.push(it),
    lasting: async (metadata) => {
      lasting = await lastingRoot(
        { top: storage.top, locks: navigator.locks, factory: storage.factory },
        metadata
      );
      return lasting;
    },
    media: (at, kept) => openMedia(at, storage.factory, storage.top, kept),
    moduleUrl: (source) => {
      const made = dataModuleUrl(source);
      urls.push(`${made.url}#${urls.length}`);
      return { ...made, url: urls.at(-1), source };
    },
    createWorker: () => {
      const worker = new Worker(entry);
      t.after(() => worker.terminate());
      return {
        postMessage: (message, transfer) => {
          const plain = message.program ? { ...message, program: { ...message.program } } : message;
          if (plain.program) started.push(plain.program.url);
          worker.postMessage(plain, transfer);
        },
        addEventListener: (type, handler) =>
          worker.on(type, (data) =>
            handler(type === 'message' ? { data } : { message: String(data), preventDefault() {} })
          ),
        removeEventListener: () => undefined,
        terminate: () => void worker.terminate(),
      };
    },
  });
  port2.start();
  t.after(() => port1.close());
  let ids = 0;
  const waiting = new Map();
  port1.on('message', (data) => {
    if (data.id === undefined) says.push(data);
    else if (data.fd === undefined) waiting.get(data.id)?.(data);
  });
  const ask = (message) =>
    new Promise((resolve) => {
      waiting.set(++ids, resolve);
      port1.postMessage({ ...message, id: ids });
    });
  const init = { op: 'init', metadata: name, media: fsa ? undefined : false, ca: false };
  assert.equal((await ask(init)).error, undefined);
  const post = (message) => port1.postMessage(message);
  return { disk, storage, ask, post, shown, started, says, urls, lasting: () => lasting };
}

const until = async (holds) => {
  while (!holds()) await new Promise((resolve) => setTimeout(resolve, 5));
};

test('a JS program that runs on gets module addresses that work for its new threads', {
  timeout: 60_000,
}, async (t) => {
  const { disk, storage, ask, started } = await served(t);
  const run = (argv) => ask({ op: 'run', argv, options: { cwd: '/' } });
  const attested = await ask({ op: 'chmod', path: '/tmp', mode: 0o1777 });
  assert.equal(attested.error, undefined);
  const root = await storage.top();
  const write = async (path, text) => {
    const parts = path.split('/').filter(Boolean);
    const name = parts.pop();
    let dir = root;
    for (const part of parts) dir = await dir.getDirectoryHandle(part, { create: true });
    const access = await (await dir.getFileHandle(name, { create: true })).createSyncAccessHandle();
    access.write(bytes(text), { at: 0 });
    access.close();
  };
  const manifest = { name: 'w', slicc: { commands: { w: { abi: 'js', module: 'm.mjs' } } } };
  await write('/node_modules/w/package.json', JSON.stringify(manifest));
  await write('/node_modules/w/m.mjs', MAIN);
  const running = run(['w']);
  await until(() => disk.text('/tmp/ready') !== undefined);
  storage.cut();
  const again = await storage.top();
  await (await again.getDirectoryHandle('tmp')).getFileHandle('go', { create: true });
  const { result, error } = await running;
  assert.equal(error, undefined);
  assert.equal(new TextDecoder().decode(result.stderr), '');
  assert.equal(new TextDecoder().decode(result.stdout), 'thread');
  assert.equal(started.length, 2);
  assert.notEqual(started[0], started[1]);
});

test('an OPFS folder that is mounted as a drive goes on after the loss, and a save that was cut fails with EIO', {
  timeout: 60_000,
}, async (t) => {
  const ports = [];
  const Channel = globalThis.MessageChannel;
  t.after(() => {
    globalThis.MessageChannel = Channel;
  });
  const { disk, storage, ask } = await served(t, { fsa: true });
  globalThis.MessageChannel = class extends Channel {
    constructor() {
      super();
      ports.push(this.port1);
    }
  };
  const root = await storage.top();
  await root.getDirectoryHandle('drive', { create: true });
  const mnt = await root.getDirectoryHandle('mnt', { create: true });
  await mnt.getDirectoryHandle('drive', { create: true });
  const mounted = await ask({
    op: 'mount',
    spec: { type: 'fsa', source: 'fsa:drive', target: '/mnt/drive', options: {} },
  });
  assert.equal(mounted.error, undefined);
  const inserted = await ask({
    op: 'insert',
    target: '/mnt/drive',
    source: 'fsa:drive',
    path: ['drive'],
  });
  assert.equal(inserted.error, undefined);
  const attached = async () => {
    const client = await attachKernel((await ask({ op: 'connect' })).result);
    t.after(() => client.close());
    return client;
  };
  const before = await attached();
  await before.fs.writeFile('/mnt/drive/f', 'one');
  await before.fs.writeFile('/dev/shm/m', 'memory');
  storage.cut();
  for (const port of ports) port.close();
  const client = await attached();
  assert.equal(await client.fs.readText('/dev/shm/m'), 'memory');
  assert.equal(await client.fs.readText('/mnt/drive/f'), 'one');
  await client.fs.writeFile('/mnt/drive/f', 'two');
  assert.equal(disk.text('/drive/f'), 'two');
  await client.fs.mkdir('/node_modules/save');
  const command = { abi: 'js', module: 'm.mjs' };
  const manifest = { name: 'save', slicc: { commands: { save: command } } };
  await client.fs.writeFile('/node_modules/save/package.json', JSON.stringify(manifest));
  await client.fs.writeFile(
    '/node_modules/save/m.mjs',
    `export default async function main(ctx) {
      const said = await ctx.fs.writeFile('/mnt/drive/f', 'x'.repeat(Number(ctx.argv[1]))).then(
        () => 'saved',
        (err) => err.code
      );
      await ctx.write(1, new TextEncoder().encode(said));
      return 0;
    }`
  );
  const save = async (size) => {
    const { result } = await ask({ op: 'run', argv: ['save', String(size)], options: {} });
    return new TextDecoder().decode(result.stdout);
  };
  assert.equal(await save(LARGE.length), 'saved');
  storage.plan({ on: 'close', done: false, late: 5 });
  assert.equal(await save(5), 'EIO');
  assert.equal(storage.state.cuts, 1);
  assert.ok(['', 'x'.repeat(LARGE.length)].includes(disk.text('/drive/f')));
  const again = await attached();
  await again.fs.writeFile('/mnt/drive/f', 'four');
  assert.equal(disk.text('/drive/f'), 'four');
  assert.equal((await ask({ op: 'umount', target: '/mnt/drive' })).error, undefined);
});

test('a client dials a port, though the mounts use no MessageChannel', {
  timeout: 60_000,
}, async (t) => {
  const { ask } = await served(t);
  const client = await attachKernel((await ask({ op: 'connect' })).result);
  t.after(() => client.close());
  await assert.rejects(client.dial({ port: 9 }), { code: 'ECONNREFUSED' });
  await client.fs.mkdir('/node_modules/listen');
  const command = { abi: 'js', module: 'm.mjs' };
  const manifest = { name: 'listen', slicc: { commands: { listen: command } } };
  await client.fs.writeFile('/node_modules/listen/package.json', JSON.stringify(manifest));
  await client.fs.writeFile(
    '/node_modules/listen/m.mjs',
    `export default async function main(ctx) {
      const server = await ctx.net.listen({ port: 8080 });
      await ctx.fs.writeFile('/tmp/ready', new Uint8Array(1));
      for await (const conn of server) {
        const writer = conn.writable.getWriter();
        await writer.write(new TextEncoder().encode('hello'));
        await writer.close();
      }
      return 0;
    }`
  );
  void ask({ op: 'run', argv: ['listen'], options: {} });
  while (!(await client.fs.exists('/tmp/ready'))) await new Promise((r) => setTimeout(r, 10));
  const { readable, close } = await client.dial({ port: 8080 });
  const { value } = await readable.getReader().read();
  assert.equal(new TextDecoder().decode(value), 'hello');
  close();
});

async function pageWith(t, more = {}) {
  const workers = [];
  class PageWorker extends EventTarget {
    constructor() {
      super();
      workers.push(this);
    }
    postMessage({ id, op, shown }) {
      if (shown !== undefined) this.shown = [...(this.shown ?? []), shown];
      if (op === 'init') queueMicrotask(() => this.say({ id, result: true }));
    }
    say(data) {
      this.dispatchEvent(new MessageEvent('message', { data }));
    }
    terminate() {
      this.over = true;
    }
  }
  const { Worker, crossOriginIsolated, document } = globalThis;
  Object.assign(globalThis, { Worker: PageWorker, crossOriginIsolated: true, ...more });
  t.after(() => Object.assign(globalThis, { Worker, crossOriginIsolated, document }));
  return { workers, kernel: await createKernel() };
}

test('the kernel tells its page why it ends, and the page ends its worker and every call', {
  timeout: 60_000,
}, async (t) => {
  const { storage, says } = await served(t);
  storage.state.emptied = true;
  storage.cut();
  await until(() => says.some((said) => said.ended));
  const { ended } = says.find((said) => said.ended);
  assert.equal(ended, "the browser has emptied this kernel's storage");
  const { workers, kernel } = await pageWith(t);
  const running = kernel.run(['sleep', '9']);
  workers[0].say({ ended });
  const why = { message: `slicc-kernel ended: ${ended}` };
  await assert.rejects(running, why);
  await assert.rejects(kernel.run(['true']), why);
  assert.equal(workers[0].over, true);
});

test('the page tells its kernel whether it is in front, so that the limit of the storage counts there', async (t) => {
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const { workers, kernel } = await pageWith(t, { document });
  const [worker] = workers;
  const turn = (state) => {
    document.visibilityState = state;
    document.dispatchEvent(new Event('visibilitychange'));
  };
  turn('hidden');
  turn('visible');
  assert.deepEqual(worker.shown, [true, false, true]);
  await kernel.terminate();
  turn('hidden');
  assert.equal(worker.shown.length, 3);
  const { post, shown } = await served(t);
  for (const it of worker.shown) post({ shown: it });
  await until(() => shown.length === 3);
  assert.deepEqual(shown, worker.shown);
});

class FakeWorker extends EventTarget {
  constructor(made) {
    super();
    this.sent = [];
    made.push(this);
  }
  postMessage(...args) {
    this.sent.push(args);
  }
  terminate() {
    this.over = true;
  }
  loaded() {
    this.dispatchEvent(new MessageEvent('message', { data: TELLS_LOADED }));
  }
  failed() {
    this.dispatchEvent(Object.assign(new Event('error', { cancelable: true }), { message: 'no' }));
  }
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('a program whose worker script could not be loaded because of the loss is started again, with everything it was sent', async () => {
  const made = [];
  let backs = 0;
  const worker = lastingWorker(
    () => new FakeWorker(made),
    async () => void backs++
  );
  const heard = [];
  const dropped = () => heard.push('dropped');
  worker.addEventListener('message', ({ data }) => heard.push(data));
  worker.addEventListener('message', dropped);
  worker.addEventListener('error', () => heard.push('error'));
  worker.removeEventListener('message', dropped);
  worker.postMessage('init', []);
  made[0].failed();
  await tick();
  assert.equal(made.length, 2);
  assert.equal(backs, 1);
  made[1].loaded();
  assert.deepEqual(made[1].sent, [['init', []]]);
  worker.postMessage('more');
  worker.addEventListener('message', dropped);
  worker.removeEventListener('message', dropped);
  made[1].dispatchEvent(new MessageEvent('message', { data: 'ready' }));
  made[1].failed();
  assert.deepEqual(made[1].sent[1], ['more', []]);
  assert.deepEqual(heard, ['ready', 'error']);
  void worker.terminate();
  assert.equal(made[1].over, true);
});

test('a worker script that can never be loaded is an error after three tries, or when the storage stays away', async () => {
  const tries = [];
  const never = lastingWorker(
    () => new FakeWorker(tries),
    async () => {}
  );
  let errors = 0;
  never.addEventListener('error', () => errors++);
  for (let n = 0; n < 3; n++) {
    tries[n].failed();
    await tick();
  }
  assert.deepEqual([tries.length, errors], [3, 1]);
  const once = [];
  const away = lastingWorker(
    () => new FakeWorker(once),
    () => Promise.reject(new Error('away'))
  );
  away.addEventListener('error', () => errors++);
  once[0].failed();
  await tick();
  assert.deepEqual([once.length, errors], [1, 2]);
  const ended = [];
  const over = lastingWorker(
    () => new FakeWorker(ended),
    async () => {}
  );
  ended[0].failed();
  void over.terminate();
  await tick();
  assert.equal(ended.length, 1);
});

test('a JS module that could not be loaded because of the loss is loaded again; one that fails by itself runs once', async () => {
  const loads = [];
  let away = 2;
  const read = async (url) => {
    if (url === 'old' || away-- > 0) throw new TypeError('Load failed');
  };
  const load = async (url) => {
    loads.push(url);
    if (loads.length === 1) throw new TypeError('Importing a module script failed.');
    return { default: 'main' };
  };
  const found = await lastingImport(read, load)('old', 'text');
  assert.equal(found.default, 'main');
  assert.equal(loads.length, 2);
  assert.match(loads[1], /^blob:/);
  let runs = 0;
  const throws = async () => {
    runs++;
    throw new RangeError('its own');
  };
  await assert.rejects(lastingImport(async () => {}, throws)('new', 'text'), RangeError);
  await assert.rejects(lastingImport(read, throws)('old', undefined), RangeError);
  assert.equal(runs, 2);
  const nothing = () => Promise.reject(new TypeError('Load failed'));
  await assert.rejects(lastingImport(nothing, throws)('old', 'text'), RangeError);
  assert.equal(runs, 3);
});

test('a file lock that a program waits for is granted, even if the messages between the tabs were lost', {
  timeout: 20_000,
}, async () => {
  const root = `locks-${crypto.randomUUID()}`;
  let loses = false;
  const channel = (name) => {
    const real = new BroadcastChannel(name);
    const send = real.postMessage.bind(real);
    real.postMessage = (message) => {
      if (!loses) send(message);
    };
    return real;
  };
  const [first, second] = [0, 1].map(
    () => new LockService({ root, locks: navigator.locks, channel })
  );
  assert.equal(await first.set('/f', 1, 'write', 0, 9), true);
  assert.equal(await second.set('/f', 1, 'write', 0, 9), false);
  loses = true;
  const waits = second.wait(
    '/f',
    1,
    'write',
    { start: 0, end: 9 },
    () => new AbortController().signal
  );
  await tick();
  loses = false;
  second.reopened();
  first.reopened();
  assert.equal(await first.set('/f', 1, 'unlock', 0, 9), true);
  await waits;
  assert.equal(await first.set('/f', 1, 'write', 0, 9), false);
  first.close();
  second.close();
});

test('the other databases of a kernel are opened again', async (t) => {
  const storage = cutStorage(webkitDisk().tab().root);
  const { storage: lasting } = await lastingRoot({ top: storage.top }, false);
  const media = await openMedia('m:media', storage.factory, storage.top, lasting);
  const records = await openRecords('m:hostfs', storage.factory);
  const before = globalThis.indexedDB;
  globalThis.indexedDB = storage.factory;
  t.after(() => {
    globalThis.indexedDB = before;
  });
  const cas = indexedDbCaStore('m-ca');
  const folder = { source: 'a', target: '/b' };
  const ca = { cert: new Uint8Array([1]) };
  const drive = await lasting.root().getDirectoryHandle('drive', { create: true });
  await media.put('drive', drive);
  const cut = { id: 'r', at: Date.now(), names: ['/a', '/b'], kind: 'file', leg: 0, phase: 'copy' };
  await media.renames.put({ ...cut, root: drive });
  await records.refuse(folder);
  await cas.swap('me', undefined, ca);
  storage.cut();
  assert.equal(await (await media.get('drive')).isSameEntry(drive), true);
  const [left] = await media.renames.list();
  assert.deepEqual({ ...left, root: left.root.at }, { ...cut, root: '/drive' });
  assert.equal(await records.refused(folder), true);
  assert.deepEqual((await cas.get('me')).cert, ca.cert);
  const record = { ...folder, token: 't', type: 'hostfs', options: {}, origin: { kind: 'page' } };
  const newer = { cert: new Uint8Array([2]) };
  await records.keep(record);
  for (const [at, change] of [
    [3, () => records.keep({ ...record, token: 'u' })],
    [1, () => cas.swap('me', ca, newer)],
  ]) {
    storage.plan({ at });
    await assert.rejects(change());
    assert.equal(storage.state.names[at - 1], 'got');
    assert.deepEqual(storage.state.uncaught, []);
    await change();
  }
  assert.deepEqual((await cas.get('me')).cert, newer.cert);
  assert.equal(await records.get('t'), undefined);
  await records.refuse(folder);
  storage.cut();
  storage.state.refuses = 1;
  await assert.rejects(records.refused(folder), { name: 'UnknownError' });
  assert.equal(await records.refused(folder), true);
});

test('the scripts of the workers get new addresses, and one that was never pinned keeps its own', async (t) => {
  const before = globalThis.XMLHttpRequest;
  t.after(() => {
    globalThis.XMLHttpRequest = before;
  });
  globalThis.XMLHttpRequest = class {
    open(_, url) {
      this.url = url;
    }
    send() {
      this.status = this.url.endsWith('driver.js') ? 404 : 200;
      this.responseText = `// ${this.url}`;
    }
  };
  const at = { process: new URL('http://k/process.js'), driver: new URL('http://k/driver.js') };
  const urls = scriptUrls(undefined, at);
  const again = await scriptsAgain(urls);
  URL.revokeObjectURL(urls.process);
  const [first, second] = [again(), again()];
  assert.equal(first.driver, at.driver.href);
  assert.notEqual(first.process, second.process);
  assert.match(await (await fetch(second.process)).text(), /^\/\/ http:\/\/k\/process\.js/);
  const given = { process: new Blob(['a']), driver: new Blob(['b']) };
  const renewed = (await scriptsAgain(scriptUrls(given, at)))();
  assert.equal(await (await fetch(renewed.driver)).text(), 'b');
});
