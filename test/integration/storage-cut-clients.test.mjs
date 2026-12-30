import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import 'fake-indexeddb/auto';
import { portCdpHook } from '../../src/cdp/port.ts';
import { attachKernel } from '../../src/client/attach.ts';
import { dialStream } from '../../src/client/dial-stream.ts';
import { portFacadeHook } from '../../src/facade/port.ts';
import { lastingRoot } from '../../src/fs/lasting-meta.ts';
import { createKernel, serveHostfsPort } from '../../src/index.ts';
import { serveKernel } from '../../src/serve.ts';
import { cutStorage } from './cut-storage.mjs';
import { dyingPorts } from './dying-ports.mjs';
import { memoryHost } from './hostfs-memory-host.mjs';
import { webkitDisk } from './webkit-opfs.mjs';

const TIMEOUT = { timeout: 60_000 };
const entry = process.env.SLICC_PROCESS_WORKER
  ? new URL(process.env.SLICC_PROCESS_WORKER)
  : new URL('../../dist/node-process-worker.js', import.meta.url);
const driverEntry = new URL('../../dist/node-driver-worker.js', import.meta.url);
const GONE = { name: 'KernelGoneError' };
const LISTEN = `export default async function main(ctx) {
  await ctx.fs.mkdir('/tmp/ended');
  const server = await ctx.net.listen({ port: 8080 });
  await ctx.fs.writeFile('/tmp/ready', new Uint8Array(1));
  let count = 0;
  for await (const conn of server) {
    const name = '/tmp/ended/' + count++;
    const ended = () => ctx.fs.writeFile(name, new Uint8Array(1));
    void (async () => {
      const reader = conn.readable.getReader();
      while (!(await reader.read()).done);
    })().then(ended, ended);
  }
  return 0;
}`;

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const within = (promise, ms = 1500) =>
  Promise.race([promise, pause(ms).then(() => assert.fail(`nothing within ${ms} ms`))]);

const told = async (says) => {
  while (!says.some(({ cut }) => cut)) await pause(5);
};

const hosted = (worker) => ({
  postMessage: (message, transfer) => worker.postMessage(message, transfer),
  addEventListener: (type, handler) => worker.on(type, (data) => handler({ data })),
  removeEventListener: () => undefined,
  terminate: () => void worker.terminate(),
});

const DRIVER = `const errno = (code) => Object.assign(new Error(code), { code });
export default ({ fetch }) => {
  const files = new Map();
  let made = 0;
  const open = new Map();
  const at = (path) => path.replace(/^[/]+/, '');
  return {
    handlers: {
      async getattr(path) {
        const name = at(path);
        if (name === '') return { kind: 'directory', size: 0, mtime: 0, mode: 0o40755 };
        if (name === 'asked') return { kind: 'file', size: 200, mtime: 0, mode: 0o100644 };
        if (!files.has(name)) throw errno('ENOENT');
        return { kind: 'file', size: files.get(name).length, mtime: 0, mode: 0o100644 };
      },
      readdir: async () => [...files.keys()].map((name) => ({ name, kind: 'file' })),
      async open(path, flags) {
        const name = at(path);
        if (flags.create && !files.has(name)) files.set(name, new Uint8Array(0));
        if (flags.truncate) files.set(name, new Uint8Array(0));
        open.set(++made, name);
        return made;
      },
      async read(fh, offset, size) {
        if (open.get(fh) !== 'asked') return files.get(open.get(fh)).slice(offset, offset + size);
        const said = await fetch({ url: 'http://nowhere.invalid/', method: 'GET', headers: [] }).then(
          ({ status }) => String(status),
          (err) => err.message
        );
        return new TextEncoder().encode('fetch said ' + said).slice(offset, offset + size);
      },
      async write(fh, offset, bytes) {
        const old = files.get(open.get(fh));
        const next = new Uint8Array(Math.max(old.length, offset + bytes.length));
        next.set(old);
        next.set(bytes, offset);
        files.set(open.get(fh), next);
      },
      release: async (fh) => void open.delete(fh),
      mkdir: async () => { throw errno('ENOTSUP'); },
      rmdir: async () => { throw errno('ENOTSUP'); },
      unlink: async (path) => void files.delete(at(path)),
      rename: async () => { throw errno('ENOTSUP'); },
    },
  };
};`;

async function served(t, { lasts = true, page = {}, grant } = {}) {
  const storage = cutStorage(webkitDisk().tab().root);
  const { port1, port2 } = new MessageChannel();
  const killPorts = dyingPorts(t);
  const says = [];
  serveKernel(port2, {
    storage: storage.top,
    leavesCopies: true,
    syncAccess: true,
    ...(lasts && {
      lasting: (metadata) =>
        lastingRoot(
          { top: storage.top, locks: navigator.locks, factory: storage.factory },
          metadata
        ),
    }),
    createDriverWorker: () => hosted(new Worker(driverEntry)),
    createWorker: () => {
      const worker = new Worker(entry);
      t.after(() => worker.terminate());
      return {
        postMessage: (message, transfer) =>
          worker.postMessage(
            message.program ? { ...message, program: { ...message.program } } : message,
            transfer
          ),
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
    if (data.id === undefined) {
      says.push(data);
      data.port?.start();
      data.port?.postMessage({ open: true });
      if (data.hostfs)
        void grant().then((given) =>
          port1.postMessage({ hostfsGrant: { id: data.hostfs.id, grant: given } }, [given.port])
        );
    } else if (data.fd === undefined) waiting.get(data.id)?.(data);
  });
  const ask = (message) =>
    new Promise((resolve) => {
      waiting.set(++ids, resolve);
      port1.postMessage({ ...message, id: ids });
    });
  const init = {
    op: 'init',
    metadata: `c-${crypto.randomUUID()}`,
    media: false,
    ca: false,
    ...page,
  };
  assert.equal((await ask(init)).error, undefined);
  const connect = async () => {
    const { result, error, code } = await ask({ op: 'connect' });
    if (error) throw Object.assign(new Error(error), { code });
    return attachKernel(result);
  };
  const lose = (how) => {
    killPorts();
    storage.cut(how);
  };
  return { storage, ask, connect, lose, says };
}

test(
  'after a loss every client ends at once, though its port says nothing, and the next one works',
  TIMEOUT,
  async (t) => {
    const { connect, lose } = await served(t);
    const [one, two] = [await connect(), await connect()];
    await one.fs.writeFile('/tmp/f', 'before');
    lose();
    await within(assert.rejects(two.fs.readText('/tmp/f'), GONE));
    await within(Promise.all([one.closed, two.closed]));
    await assert.rejects(one.fs.readText('/tmp/f'), GONE);
    const next = await within(connect());
    assert.equal(await next.fs.readText('/tmp/f'), 'before');
    lose();
    await within(next.closed);
  }
);

test(
  'a client is told while the storage is still away, and the next one waits until it is back',
  TIMEOUT,
  async (t) => {
    const { connect, lose } = await served(t);
    const client = await connect();
    lose({ down: 700 });
    const began = performance.now();
    await within(client.closed, 400);
    const next = await within(connect(), 3000);
    assert.ok(performance.now() - began >= 600);
    await next.fs.writeFile('/tmp/f', 'after');
    assert.equal(await next.fs.readText('/tmp/f'), 'after');
  }
);

test('a loss ends the sockets of a client and of the page, on both sides', TIMEOUT, async (t) => {
  const { connect, lose, ask, says } = await served(t);
  const client = await connect();
  await client.fs.mkdir('/node_modules/listen');
  const manifest = {
    name: 'listen',
    slicc: { commands: { listen: { abi: 'js', module: 'm.mjs' } } },
  };
  await client.fs.writeFile('/node_modules/listen/package.json', JSON.stringify(manifest));
  await client.fs.writeFile('/node_modules/listen/m.mjs', LISTEN);
  void ask({ op: 'run', argv: ['listen'], options: {} });
  while (!(await client.fs.exists('/tmp/ready'))) await pause(10);
  const mine = await client.dial({ port: 8080 });
  const pages = dialStream((await ask({ op: 'dial', port: 8080 })).result);
  const reading = [mine, pages].map(({ readable }) => readable.getReader().read());
  await pause(50);
  lose();
  await within(assert.rejects(reading[0], { code: 'ECONNRESET' }));
  await within(told(says));
  assert.equal(says.filter(({ cut }) => cut).length, 1);
  pages.fail(Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' }));
  await assert.rejects(reading[1], { code: 'ECONNRESET' });
  const next = await within(connect());
  await within(
    (async () => {
      while ((await next.fs.readdir('/tmp/ended')).length < 2) await pause(10);
    })(),
    3000
  );
});

const TALK = `export default async function main(ctx) {
  const cdp = new URL(ctx.env.SLICC_CDP_URL);
  const conn = await ctx.net.connect({ port: Number(ctx.argv[1]) });
  const hello = ctx.argv[1] === '7000' ? 'hello' : [
    'GET ' + cdp.pathname + ' HTTP/1.1', 'Host: ' + cdp.host, 'Connection: Upgrade',
    'Upgrade: websocket', 'Sec-WebSocket-Version: 13',
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', '', '',
  ].join('\\r\\n');
  await conn.writable.getWriter().write(new TextEncoder().encode(hello));
  const reader = conn.readable.getReader();
  let said = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      said += new TextDecoder().decode(value);
    }
  } catch {}
  await ctx.write(1, new TextEncoder().encode(said));
  return 0;
}`;

for (const [what, port, serve] of [
  ['a facade', 7000, (client, hook) => client.serveFacade('api', hook)],
  ['CDP', 9222, (client, hook) => client.serveCdp(hook)],
])
  test(
    `a client serves ${what} to a program; a loss cuts it off, and the next client can serve it again`,
    TIMEOUT,
    async (t) => {
      const page = { facades: { api: { port: 7000 } } };
      const { connect, lose, ask } = await served(t, { page });
      let client = await connect();
      await client.fs.mkdir('/node_modules/talk');
      const manifest = {
        name: 'talk',
        slicc: { commands: { talk: { abi: 'js', module: 'm.mjs' } } },
      };
      await client.fs.writeFile('/node_modules/talk/package.json', JSON.stringify(manifest));
      await client.fs.writeFile('/node_modules/talk/m.mjs', TALK);
      for (const _ of [1, 2]) {
        const opened = Promise.withResolvers();
        let closed = 0;
        await serve(client, async () => {
          const conn = { send() {}, close: () => closed++, onmessage: null };
          setTimeout(() => {
            conn.onmessage?.(port === 7000 ? new TextEncoder().encode('served') : '{"served":1}');
            setTimeout(opened.resolve, 50);
          }, 20);
          return conn;
        });
        const talking = ask({ op: 'run', argv: ['talk', String(port)], options: {} });
        await within(opened.promise, 3000);
        lose();
        const { result, error } = await within(talking, 5000);
        assert.equal(error, undefined);
        assert.match(new TextDecoder().decode(result.stdout), /served/);
        await within(client.closed);
        assert.equal(closed, 1);
        client = await within(connect());
      }
    }
  );

for (const [what, port, hello] of [
  ['a facade', 7000, 'hello'],
  [
    'CDP',
    9222,
    [
      'GET PATH HTTP/1.1',
      'Host: 127.0.0.1:9222',
      'Connection: Upgrade',
      'Upgrade: websocket',
      'Sec-WebSocket-Version: 13',
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
      '',
      '',
    ].join('\\r\\n'),
  ],
])
  test(
    `a program that talks to ${what} of the page is cut off at a loss, and its next connection works`,
    TIMEOUT,
    async (t) => {
      const page = { cdp: true, facades: { api: { port: 7000, hook: true } } };
      const { connect, lose, ask, says } = await served(t, { page });
      const client = await connect();
      await client.fs.mkdir('/node_modules/talk');
      const manifest = {
        name: 'talk',
        slicc: { commands: { talk: { abi: 'js', module: 'm.mjs' } } },
      };
      await client.fs.writeFile('/node_modules/talk/package.json', JSON.stringify(manifest));
      await client.fs.writeFile(
        '/node_modules/talk/m.mjs',
        `export default async function main(ctx) {
        const path = new URL(ctx.env.SLICC_CDP_URL).pathname;
        for (let i = 0; i < 2; i++) {
          const conn = await ctx.net.connect({ port: ${port} });
          await conn.writable.getWriter().write(new TextEncoder().encode('${hello}'.replace('PATH', path)));
          const reader = conn.readable.getReader();
          try { while (!(await reader.read()).done); } catch {}
        }
        return 0;
      }`
      );
      const talking = ask({ op: 'run', argv: ['talk'], options: {} });
      const opened = () => says.filter((said) => said.cdpOpen || said.facadeOpen).length;
      for (const nth of [1, 2]) {
        await within(
          (async () => {
            while (opened() < nth) await pause(5);
          })()
        );
        await pause(30);
        lose();
      }
      assert.equal((await within(talking)).result.exitCode ?? 0, 0);
    }
  );

test(
  'a folder of the page fails at once at a loss, and is asked for again when the storage is back',
  TIMEOUT,
  async (t) => {
    const host = memoryHost(serveHostfsPort);
    t.after(() => host.close());
    let grants = 0;
    const grant = async () => {
      grants++;
      return host.grant();
    };
    const { connect, lose, ask } = await served(t, { page: { hostfs: true }, grant });
    const first = await connect();
    await first.fs.mkdir('/mnt/h');
    const spec = { type: 'hostfs', source: 'project', target: '/mnt/h', options: {} };
    assert.equal((await ask({ op: 'mount', spec })).error, undefined);
    await first.fs.writeFile('/mnt/h/f', 'kept');
    assert.equal(grants, 1);
    lose({ down: 300 });
    await pause(100);
    assert.equal(grants, 1);
    const client = await within(connect());
    const began = performance.now();
    const text = async () => {
      for (;;) {
        try {
          return await client.fs.readText('/mnt/h/f');
        } catch (err) {
          assert.ok(['ENOMEDIUM', 'ENOTCONN'].includes(err.code), err.message);
          await pause(20);
        }
      }
    };
    assert.equal(await within(text(), 5000), 'kept');
    assert.ok(performance.now() - began < 5000);
    assert.equal(grants, 2);
    await client.fs.writeFile('/mnt/h/f', 'and written');
    assert.equal(await client.fs.readText('/mnt/h/f'), 'and written');
  }
);

test(
  'a driver from a package goes on after a loss, with all that it holds in memory',
  TIMEOUT,
  async (t) => {
    const { connect, lose, ask } = await served(t);
    let client = await connect();
    await client.fs.mkdir('/mnt/d');
    await client.fs.mkdir('/node_modules/memfs');
    const manifest = { name: 'memfs', slicc: { filesystems: { memfs: { module: 'driver.mjs' } } } };
    await client.fs.writeFile('/node_modules/memfs/package.json', JSON.stringify(manifest));
    await client.fs.writeFile('/node_modules/memfs/driver.mjs', DRIVER);
    const spec = { type: 'memfs', source: 'none', target: '/mnt/d', options: {} };
    const mounted = await ask({ op: 'mount', spec });
    assert.equal(mounted.error, undefined);
    await client.fs.writeFile('/mnt/d/f', 'kept in the worker');
    for (const _ of [1, 2]) {
      lose();
      client = await within(connect());
      assert.equal(await within(client.fs.readText('/mnt/d/f')), 'kept in the worker');
      assert.match(await within(client.fs.readText('/mnt/d/asked')), /^fetch said ./);
    }
    assert.equal((await within(ask({ op: 'umount', target: '/mnt/d' }))).error, undefined);
  }
);

test(
  'a kernel that has no such layer keeps one lock for all its clients, and says nothing',
  TIMEOUT,
  async (t) => {
    const { connect, says } = await served(t, { lasts: false });
    const [one, two] = [await connect(), await connect()];
    await one.close();
    await one.closed;
    await two.fs.writeFile('/tmp/f', 'still here');
    assert.equal(await two.fs.readText('/tmp/f'), 'still here');
    assert.ok(!says.some(({ cut }) => cut));
  }
);

test(
  'the page ends its sockets, CDP sessions and facades when the kernel tells it of a loss, and serves the next ones',
  TIMEOUT,
  async (t) => {
    let worker;
    class PageWorker extends EventTarget {
      constructor() {
        super();
        worker = this;
      }
      postMessage({ id, op }) {
        if (op === 'init') queueMicrotask(() => this.say({ id, result: true }));
        if (op === 'dial') this.say({ id, result: new MessageChannel().port1 });
      }
      say(data) {
        this.dispatchEvent(new MessageEvent('message', { data }));
      }
      terminate() {}
    }
    const before = [globalThis.Worker, globalThis.crossOriginIsolated];
    Object.assign(globalThis, { Worker: PageWorker, crossOriginIsolated: true });
    t.after(() => {
      [globalThis.Worker, globalThis.crossOriginIsolated] = before;
    });
    const ended = [];
    const host = (name) => async () => ({ send() {}, close: () => ended.push(name) });
    const kernel = await createKernel({
      cdp: host('cdp'),
      facades: { api: { port: 7000, hook: host('facade') } },
    });
    const open = async () => {
      const [cdp, facade] = [new MessageChannel(), new MessageChannel()];
      for (const { port1, port2 } of [cdp, facade])
        t.after(() => [port1, port2].map((port) => port.close()));
      worker.say({ cdpOpen: {}, port: cdp.port1 });
      worker.say({ facadeOpen: { name: 'api', stamp: {} }, port: facade.port1 });
      await pause(10);
    };
    await open();
    const folder = new MessageChannel();
    for (const port of [folder.port1, folder.port2]) t.after(() => port.close());
    const released = [];
    serveHostfsPort(folder.port1, {
      capabilities: {},
      token: 'folder',
      call: async (op, { fh }) => (op === 'open' ? { fh: 7 } : void released.push([op, fh])),
    });
    folder.port2.postMessage({ id: 1, op: 'call', name: 'open', body: { path: 'f' } });
    await new Promise((resolve) => folder.port2.once('message', resolve));
    const { readable } = await kernel.dial({ port: 80 });
    const reading = readable.getReader().read();
    worker.say({ cut: true });
    await within(assert.rejects(reading, { code: 'ECONNRESET' }));
    assert.deepEqual(ended.sort(), ['cdp', 'facade']);
    assert.deepEqual(released, [['release', 7]]);
    await open();
    assert.equal(ended.length, 2);
    worker.say({ cut: true });
    assert.equal(ended.length, 4);
  }
);

test('a CDP session and a facade of the page end in the kernel at each loss, though their ports say nothing', async () => {
  for (const [hook, call] of [
    [portCdpHook, (open) => open({})],
    [portFacadeHook, (open) => open({}, { name: 'api' })],
  ]) {
    let next = Promise.withResolvers();
    const open = hook(
      (_request, port) => {
        port.start();
        port.postMessage({ open: true });
      },
      () => next.promise
    );
    for (let i = 0; i < 2; i++) {
      const session = await call(open);
      const ended = new Promise((resolve) => {
        session.onclose = resolve;
      });
      const now = next;
      next = Promise.withResolvers();
      now.resolve();
      await within(ended);
    }
  }
});
