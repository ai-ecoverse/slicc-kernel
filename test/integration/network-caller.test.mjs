import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { attachKernel, createNodeKernel, fetchTransport } from '../../dist/node.js';
import { fakeUplink } from '../../dist/testing.js';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { userCred } from '../../src/kernel/cred.ts';
import { FdTable, KernelError } from '../../src/kernel/fd-table.ts';
import { Routes } from '../../src/kernel/net/routes.ts';
import { WasmProcess } from '../../src/kernel/process.ts';
import { SealedBroker } from '../../src/kernel/sealed.ts';
import { LoopbackNet } from '../../src/kernel/socket.ts';
import { Launcher } from '../../src/launcher.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const HOST = '192.0.2.7';
const TAG = 'synthetic-tag';
const WS_URL = 'wss://sockets.test/feed';
const TIMEOUT = { timeout: 120_000 };
const CLAIMED = { pid: 1, ppid: 0, uid: 0, gid: 0, groups: [0], users: 'enforce' };

const HOSTS = [
  ['', {}],
  [" with emscripten: 'kernel'", { emscripten: 'kernel' }],
  [' in the async host', { blocking: 'async', emscripten: 'kernel' }],
];

const UPGRADE = [
  'GET http://sockets.test/feed HTTP/1.1',
  'Host: sockets.test',
  'Upgrade: websocket',
  'Connection: Upgrade',
  'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
  'Sec-WebSocket-Version: 13',
  '\r\n',
].join('\r\n');

const JS = `export default async function main(ctx) {
  const say = (err) => err.cause?.code ?? err.code ?? err.message;
  const steps = {
    websocket: () => ctx.websocket('${WS_URL}', { protocols: 'feed' }),
    dial: () => ctx.net.connect({ host: '${HOST}', port: 80 }),
    tls: () => ctx.net.connect({ host: '${HOST}', port: 6697, tls: { path: 'kernel', insecure: true } }),
    proxy: async () => {
      const c = await ctx.net.connect({ host: '127.0.0.1', port: 3128 });
      const w = c.writable.getWriter();
      await w.write(new TextEncoder().encode(
        ${JSON.stringify(UPGRADE)}
      ));
      await c.readable.getReader().read();
    },
  };
  const out = [];
  for (const step of ctx.argv.slice(1)) out.push(await steps[step]().then(() => 'ok', say));
  await ctx.write(1, JSON.stringify({ pid: ctx.pid, out }));
}`;

const PYTHON_DIAL = `
import os, socket, threading
def dial():
    socket.create_connection(('${HOST}', 80)).close()
dial()
thread = threading.Thread(target=dial)
thread.start()
thread.join()
print(os.getpid(), end='')
`;

const PYTHON_UDP = `
import os, socket, threading
def udp():
    return socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
first = udp()
first.sendto(b'sendto', ('${HOST}', 9))
first.sendto(b'again', ('${HOST}', 9))
second = udp()
second.connect(('${HOST}', 9))
thread = threading.Thread(target=os.write, args=(second.fileno(), b'write'))
thread.start()
thread.join()
print(os.getpid(), end='')
`;

const PYTHON_USER = `
import os, socket
for uid in (0, 4242):
    os.seteuid(uid)
    socket.create_connection(('${HOST}', 80)).close()
`;

const PYTHON_FORK = `
import os, socket
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
s.connect(('${HOST}', 9))
child = os.fork()
if child == 0:
    s.send(b'child')
    os._exit(0)
os.waitpid(child, 0)
s.send(b'parent')
print(os.getpid(), child, end='')
`;

const PYTHON_PROXY = `
import os, socket, sys
s = socket.create_connection(('127.0.0.1', 3128))
child = os.fork()
if child == 0:
    s.sendall(sys.argv[1].encode())
    s.recv(100)
    os._exit(0)
os.waitpid(child, 0)
print(os.getpid(), child, end='')
`;

async function install(kernel, ...names) {
  for (const name of names) {
    const base = new URL(`${name}/`, modules);
    const entries = await readdir(base, { recursive: true, withFileTypes: true });
    for (const entry of entries.filter((e) => e.isFile())) {
      const file = join(entry.parentPath, entry.name);
      await kernel.writeFile(
        `/node_modules/@ai-ecoverse/${name}/${relative(fileURLToPath(base), file)}`,
        await readFile(file)
      );
    }
  }
}

function hooks(given = {}) {
  const seen = [];
  const inner = fakeUplink({
    routes: { prefixes: [], exit: true },
    peers: { [`${HOST}:80`]: (peer) => peer.end(), [`${HOST}:6697`]: { error: 'ECONNREFUSED' } },
    datagrams: { [`${HOST}:9`]: () => undefined },
    ...given,
  });
  const note = (hook, request, more) => seen.push({ hook, request, more });
  return {
    seen,
    inner,
    uplink: {
      ...inner,
      dial: (request, ...more) => {
        note('dial', request, more);
        return inner.dial(request);
      },
      udp: (request, ...more) => {
        note('udp', request, more);
        return inner.udp(request);
      },
    },
    transport: {
      traits: {
        manualRedirects: true,
        encodedBodies: false,
        maxRequestBody: 1024,
        websocket: true,
      },
      fetch: async () => assert.fail('no request may reach fetch'),
      websocket: async (request, ...more) => {
        note('websocket', request, more);
        throw Object.assign(new Error('mock'), { code: 'EHOSTUNREACH' });
      },
    },
    callers: () => seen.splice(0).map(({ hook, more }) => [hook, more.at(-1)]),
  };
}

async function booted(t, mock, options, ...packages) {
  const { uplink, transport } = mock;
  const kernel = await createNodeKernel({ network: { uplink, transport }, ...options });
  t.after(() => kernel.terminate());
  await install(kernel, ...packages);
  await kernel.writeFile(
    '/node_modules/asker/package.json',
    JSON.stringify({ slicc: { commands: { asker: { abi: 'js', module: 'main.mjs' } } } })
  );
  await kernel.writeFile('/node_modules/asker/main.mjs', JS);
  return kernel;
}

async function connected(t, kernel, options) {
  const client = await attachKernel(await kernel.connect(options));
  t.after(() => client.close());
  return async (...argv) => {
    const r = await client.run(argv, { cwd: '/tmp', env: { PYTHON_FORK: 'true' } });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
}

const same = (callers, hook, pid, who) => {
  const expected = callers.map(([, caller]) => [hook, { pid, ppid: caller?.ppid, ...who }]);
  assert.deepEqual(callers, expected);
};

for (const [host, options] of HOSTS) {
  const skip = options.blocking === 'async' && typeof WebAssembly.Suspending !== 'function';
  const packages = ['wasm-bash', 'wasm-curl', 'wasix-python', 'wasm-tls-engine'];

  test(`the websocket, dial and udp hooks get the process that called, for a user with a tag and for root${host}`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const mock = hooks();
    const kernel = await booted(t, mock, options, ...packages);
    await kernel.users.add({ name: 'worker', groups: ['dialout'] });
    const accounts = await kernel.users.list();
    for (const [user, tag] of [
      ['worker', { tag: TAG }],
      ['root', {}],
    ]) {
      const { uid, gid, groups } = accounts.find((account) => account.name === user);
      const who = { uid, gid, user, groups, users: 'enforce', ...tag };
      const run = await connected(t, kernel, { user, ...tag });

      const dialled = Number(await run('python3', '-c', PYTHON_DIAL));
      const dials = mock.callers();
      assert.equal(dials.length, 2);
      same(dials, 'dial', dialled, who);

      const sender = Number(await run('python3', '-c', PYTHON_UDP));
      const flows = mock.callers();
      assert.equal(flows.length, 2);
      same(flows, 'udp', sender, who);

      const curl = `curl -s --noproxy '*' http://${HOST}/ & echo $!; wait $! || true`;
      const curled = Number(await run('bash', '-c', curl));
      const direct = mock.callers();
      assert.equal(direct.length, 1);
      same(direct, 'dial', curled, who);

      if (options.blocking === 'async') continue;
      const { pid, out } = JSON.parse(await run('asker', 'websocket', 'dial', 'tls'));
      assert.deepEqual(out.slice(0, 2), ['EHOSTUNREACH', 'ok']);
      const [socket, ...rest] = mock.seen;
      assert.equal(socket.request.url, WS_URL);
      assert.deepEqual(
        [socket, ...rest].map(({ request }) => Object.keys(request).sort()),
        [
          ['headers', 'protocols', 'signal', 'url'],
          ['host', 'network', 'port', 'signal'],
          ['host', 'network', 'port', 'signal'],
        ]
      );
      assert.equal(socket.more.length, 2);
      assert.equal(socket.more[0], pid);
      const [opened, ...tcp] = mock.callers();
      same([opened], 'websocket', pid, who);
      assert.equal(tcp.length, 2);
      same(tcp, 'dial', pid, who);
    }
  });

  test(`a udp flow belongs to the process whose send opened it, an exec keeps the pid and a seteuid changes the uid${host}`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const mock = hooks();
    const kernel = await booted(t, mock, options, 'wasm-bash', 'wasix-python');
    const run = await connected(t, kernel, {});
    const [parent, child] = (await run('python3', '-c', PYTHON_FORK)).split(' ').map(Number);
    assert.notEqual(parent, child);
    assert.deepEqual(
      mock.callers().map(([hook, { pid, ppid }]) => [hook, pid, ppid]),
      [['udp', child, parent]]
    );
    assert.deepEqual(
      mock.inner.sent.map(({ bytes }) => new TextDecoder().decode(bytes)),
      ['child', 'parent']
    );
    const both = await run('bash', '-c', 'echo $$; exec python3 -c "$0"', PYTHON_DIAL);
    const [shell, image] = both.split('\n').map(Number);
    assert.equal(image, shell);
    assert.deepEqual(
      mock.callers().map(([hook, { pid }]) => [hook, pid]),
      [
        ['dial', shell],
        ['dial', shell],
      ]
    );
    await run('python3', '-c', PYTHON_USER);
    assert.deepEqual(
      mock.callers().map(([hook, { uid, user }]) => [hook, uid, user]),
      [
        ['dial', 0, 'root'],
        ['dial', 4242, undefined],
      ]
    );
  });
}

test(
  "the kernel's own DNS dial and a client's own requests have no caller, also through the proxy, whatever the client claims",
  TIMEOUT,
  async (t) => {
    const nameserver = '192.0.2.53';
    const mock = hooks({ nameserver });
    const kernel = await booted(t, mock, {}, 'wasix-python');
    const run = await connected(t, kernel, { tag: TAG });
    const lookup = "import socket\ntry: socket.getaddrinfo('host.test', 80)\nexcept OSError: pass";
    await run('python3', '-c', lookup);
    assert.ok(mock.seen.length > 0);
    for (const { hook, request, more } of mock.seen.splice(0))
      assert.deepEqual([hook, request.host, request.port, more], ['dial', nameserver, 53, []]);

    const client = await attachKernel(await kernel.connect({ tag: TAG }));
    t.after(() => client.close());
    const request = {
      url: WS_URL,
      protocols: [],
      headers: [],
      signal: new AbortController().signal,
    };
    await assert.rejects(client.transport.websocket(request, 1, CLAIMED), { code: 'EHOSTUNREACH' });
    assert.deepEqual(mock.callers(), [['websocket', undefined]]);

    const socket = await client.dial({ host: '127.0.0.1', port: 3128 });
    const writer = socket.writable.getWriter();
    await writer.write(new TextEncoder().encode(UPGRADE));
    await socket.readable.getReader().read();
    await writer.close().catch(() => undefined);
    assert.deepEqual(mock.callers(), [['websocket', undefined]]);

    const { pid } = JSON.parse(await run('asker', 'websocket'));
    assert.deepEqual(
      mock.callers().map(([hook, caller]) => [hook, caller.pid, caller.tag]),
      [['websocket', pid, TAG]]
    );
  }
);

for (const [host, options] of HOSTS) {
  const skip = options.blocking === 'async' && typeof WebAssembly.Suspending !== 'function';
  test(`through the proxy the websocket hook gets the process that connected, marked as such, also when its child sends the request${host}`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const mock = hooks();
    const kernel = await booted(t, mock, options, 'wasix-python');
    await kernel.users.add({ name: 'worker' });
    const run = await connected(t, kernel, { user: 'worker', tag: TAG });
    const output = await run('python3', '-c', PYTHON_PROXY, UPGRADE);
    const [parent, child] = output.split(' ').map(Number);
    assert.notEqual(parent, child);
    const via = ([hook, who]) => [hook, who.pid, who.user, who.tag, who.via];
    assert.deepEqual(mock.callers().map(via), [['websocket', parent, 'worker', TAG, 'proxy']]);
    if (options.blocking === 'async') return;
    const { pid } = JSON.parse(await run('asker', 'proxy', 'websocket'));
    assert.deepEqual(mock.callers().map(via), [
      ['websocket', pid, 'worker', TAG, 'proxy'],
      ['websocket', pid, 'worker', TAG, undefined],
    ]);
  });
}

for (const users of ['off', 'report']) {
  test(`with users: '${users}' the caller says so`, TIMEOUT, async (t) => {
    const mock = hooks();
    const kernel = await booted(t, mock, { users });
    const run = await connected(t, kernel, { tag: TAG });
    const { pid } = JSON.parse(await run('asker', 'websocket', 'dial'));
    assert.deepEqual(
      mock.callers().map(([hook, who]) => [hook, who.pid, who.uid, who.users, who.tag]),
      [
        ['websocket', pid, 0, users, TAG],
        ['dial', pid, 0, users, TAG],
      ]
    );
  });
}

test('a WebSocket of a process the kernel no longer knows fails with ESRCH and reaches no hook', async (t) => {
  const mock = hooks();
  const l = new Launcher({
    fs: new OpfsFs(memoryRoot()),
    users: 'enforce',
    transport: mock.transport,
    createWorker: () => assert.fail('no program may start'),
  });
  t.after(() => l.unmountAll());
  await l.prepare();
  const { uid, gid } = await l.users.add({ name: 'worker' });
  const pid = 81;
  l.jobs.add(pid, undefined, () => undefined);
  l.creds.set(pid, {
    cred: () => ({
      ruid: uid,
      euid: uid,
      suid: uid,
      rgid: gid,
      egid: gid,
      sgid: gid,
      groups: [gid],
    }),
    dumpable: () => true,
  });
  const http = l.httpFor(pid);
  const open = async () => {
    const { json } = await http.syscall({
      op: 'net-ws-open',
      url: WS_URL,
      protocols: [],
      headers: [],
      owner: 1,
      stamp: CLAIMED,
    });
    return (await http.syscall({ op: 'net-ws-ready', handle: json })).errno;
  };
  assert.equal(await open(), 'EHOSTUNREACH');
  assert.deepEqual(
    mock.callers().map(([hook, who]) => [hook, who.pid, who.uid]),
    [['websocket', pid, uid]]
  );
  l.creds.delete(pid);
  assert.equal(await open(), 'ESRCH');
  assert.deepEqual(mock.seen, []);
});

test('a TCP dial or a UDP send of a process that cannot be looked up fails with ESRCH and reaches no hook, and another process sharing the socket is asked for itself', async () => {
  const { uplink, callers, seen } = hooks();
  const net = new LoopbackNet();
  const routes = new Routes(false);
  routes.set({ prefixes: [], exit: true });
  net.useUplink({ uplink, routes });
  const start = (pid, identity, fds = new FdTable()) =>
    new WasmProcess(pid, fds, {
      fs: new OpfsFs(memoryRoot()),
      net,
      sealed: new SealedBroker(undefined, 'enforce'),
      cred: userCred(1000, 1000),
      identity,
    });
  let lookup = async () => ({ pid: 81, ppid: 1 });
  const lost = start(81, () => lookup());
  const json = async (process, req) => {
    const r = await process.syscall(req);
    assert.ok(r.ok, JSON.stringify(r));
    return r.json;
  };
  const addr = { family: 'inet', host: HOST, port: 9 };
  const web = { ...addr, port: 80 };
  const body = new TextEncoder().encode('synthetic');
  const tcp = () => json(lost, { op: 'sock-open', domain: 'inet' });
  const udp = () => json(lost, { op: 'sock-open', domain: 'inet', type: 'dgram' });
  const steps = {
    connect: async () => ({ op: 'sock-connect', fd: await tcp(), addr: web, nonblock: false }),
    'nonblocking connect': async () => ({
      op: 'sock-connect',
      fd: await tcp(),
      addr: web,
      nonblock: true,
    }),
    sendto: async () => ({ op: 'sock-sendto', fd: await udp(), addr, body, nonblock: false }),
    write: async () => {
      const fd = await udp();
      await json(lost, { op: 'sock-connect', fd, addr, nonblock: false });
      return { op: 'fd-write', fd, body };
    },
  };
  const claiming = { caller: CLAIMED, stamp: CLAIMED };
  const known = lookup;
  const unknown = async () => {
    throw new KernelError('ESRCH');
  };
  for (const [name, step] of Object.entries(steps)) {
    const failing = { ...(await step()), ...claiming };
    lookup = unknown;
    assert.deepEqual([name, (await lost.syscall(failing)).errno], [name, 'ESRCH']);
    assert.deepEqual([name, seen], [name, []]);
    lookup = known;
    const nonblock = name === 'nonblocking connect';
    const got = await lost.syscall({ ...(await step()), ...claiming });
    assert.deepEqual([name, got.ok || got.errno], [name, nonblock ? 'EINPROGRESS' : true]);
    assert.deepEqual(
      callers().map(([hook, who]) => [hook, who.pid, who.uid]),
      [[name.endsWith('connect') ? 'dial' : 'udp', 81, 1000]]
    );
  }

  const fd = await udp();
  const other = start(82, async () => ({ pid: 82, ppid: 81 }), lost.fds.fork());
  const held = Promise.withResolvers();
  lookup = () => held.promise;
  const send = { op: 'sock-sendto', fd, addr, body, nonblock: false };
  const ending = lost.syscall(send);
  await lost.exit();
  held.resolve({ pid: 81, ppid: 1 });
  assert.equal((await ending).ok, false);
  assert.deepEqual(seen, []);
  assert.equal(await json(other, send), body.length);
  assert.deepEqual(
    callers().map(([hook, who]) => [hook, who.pid]),
    [['udp', 82]]
  );
  await other.exit();
});

test(
  'the caller stays with the hook: a fetchTransport WebSocket sends nothing about it',
  TIMEOUT,
  async (t) => {
    const opened = [];
    class MockSocket {
      constructor(...args) {
        opened.push(args);
        throw new Error('mock');
      }
    }
    const transport = fetchTransport({ webSocket: MockSocket, webSocketHeaders: true });
    const kernel = await booted(t, { transport }, {});
    const run = await connected(t, kernel, { tag: TAG });
    await run('asker', 'websocket');
    assert.deepEqual(opened, [[WS_URL, { protocols: ['feed'], headers: {} }]]);
  }
);
