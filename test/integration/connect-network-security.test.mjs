import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { attachKernel, createNodeKernel } from '../../dist/node.js';
import { fakeUplink } from '../../dist/testing.js';
import { FdTable } from '../../src/kernel/fd-table.ts';
import { LoopbackNet } from '../../src/kernel/socket.ts';
import { socketSyscall } from '../../src/kernel/socket-syscalls.ts';
import { dnsAnswer } from './cf/cloudflare-fixture/dns-answer.js';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);

async function install(kernel, name) {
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

async function installSocktest(kernel) {
  const socktest = new URL('fixtures/socktest/', import.meta.url);
  for (const file of await readdir(socktest, { recursive: true, withFileTypes: true })) {
    const path = join(file.parentPath, file.name);
    const to = `/node_modules/socktest/${relative(fileURLToPath(socktest), path)}`;
    if (file.isFile()) await kernel.writeFile(to, await readFile(path));
  }
}

const NETWORK_CALLS = `export default async function main(ctx) {
  const bytes = new TextEncoder().encode('x');
  const code = (e) => e?.cause?.code ?? e?.code ?? String(e);
  const tcp = (port, host) => ctx.net.connect({ port, host }).then((c) => c.close());
  const routes = {
    fetch: () => ctx.fetch('https://web.test/'),
    websocket: () => ctx.websocket('wss://web.test/'),
    'loopback fetch': () => ctx.fetch('http://127.0.0.1:8099/'),
    'loopback websocket': () => ctx.websocket('ws://127.0.0.1:8099/'),
    tcp: () => tcp(80, '203.0.113.7'),
    loopback: () => tcp(8099, '127.0.0.1'),
    localhost: () => tcp(8099, 'localhost'),
    proxy: () => tcp(3128, '127.0.0.1'),
    facade: () => tcp(7400, '127.0.0.1'),
    'dns server': () => tcp(53, '127.0.0.53'),
    tls: () => ctx.net.connect({ port: 443, host: 'web.test', tls: {} }),
    listen: () => ctx.net.listen({ port: 8100 }).then((l) => l.close()),
    'listen anywhere': () => ctx.net.listen({ port: 0, host: '0.0.0.0' }).then((l) => l.close()),
    resolve: () => ctx.net.resolve('name.test'),
    'resolve v6': () => ctx.net.resolve('name.test', { family: 6 }),
  };
  const out = {};
  for (const [name, work] of Object.entries(routes)) out[name] = await work().then(() => 'reached', code);
  out['hosts file'] = (await ctx.net.resolve('localhost', { family: 4 })).join();
  await ctx.write(1, JSON.stringify(out));
}
`;

const PYTHON = `
import errno, json, os, socket, struct, subprocess, sys, threading, urllib.request
out = {}
def tried(name, work):
    try:
        work()
        out[name] = 'reached'
    except socket.gaierror as e:
        out[name] = 'EAI'
    except OSError as e:
        reason = getattr(e, 'reason', e)
        out[name] = errno.errorcode.get(getattr(reason, 'errno', None) or e.errno, repr(e))
def stream():
    return socket.socket(socket.AF_INET, socket.SOCK_STREAM)
def dgram():
    return socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
def nonblocking():
    s = stream()
    s.setblocking(False)
    code = s.connect_ex(('203.0.113.7', 80))
    if code not in (0, errno.EINPROGRESS): raise OSError(code, 'connect')
def connected():
    s = dgram()
    s.connect(('203.0.113.7', 9))
    os.write(s.fileno(), b'x')
def listening():
    s = stream()
    s.listen()
def query():
    s = dgram()
    name = b''.join(bytes([len(p)]) + p for p in [b'name', b'test']) + bytes(1)
    s.sendto(struct.pack('>6H', 1, 256, 1, 0, 0, 0) + name + struct.pack('>2H', 1, 1), ('127.0.0.53', 53))
    s.settimeout(20)
    s.recvfrom(512)
def threaded():
    t = threading.Thread(target=lambda: tried('from a thread', lambda: stream().connect(('203.0.113.7', 80))))
    t.start(); t.join()
tried('tcp', lambda: stream().connect(('203.0.113.7', 80)))
tried('nonblocking tcp', nonblocking)
tried('loopback', lambda: stream().connect(('127.0.0.1', 8099)))
tried('proxy', lambda: stream().connect(('127.0.0.1', 3128)))
tried('facade', lambda: stream().connect(('127.0.0.1', 7400)))
tried('udp', lambda: dgram().sendto(b'x', ('203.0.113.7', 9)))
tried('connected udp', connected)
tried('loopback udp', lambda: dgram().sendto(b'x', ('127.0.0.1', 8098)))
tried('dns query', query)
tried('bind tcp', lambda: stream().bind(('127.0.0.1', 0)))
tried('bind udp', lambda: dgram().bind(('0.0.0.0', 0)))
tried('listen', listening)
tried('getaddrinfo', lambda: socket.getaddrinfo('name.test', 80))
tried('gethostbyname', lambda: socket.gethostbyname('name.test'))
tried('urllib', lambda: urllib.request.urlopen('http://web.test/', timeout=20).read())
threaded()
pid = os.fork()
if pid == 0:
    out.clear()
    tried('from a fork', lambda: stream().connect(('203.0.113.7', 80)))
    open('/tmp/forked-' + sys.argv[1], 'w').write(json.dumps(out))
    os._exit(0)
os.waitpid(pid, 0)
out.update(json.load(open('/tmp/forked-' + sys.argv[1])))
print(json.dumps(out))
`;

function hooks() {
  const calls = [];
  const note = (name, answer) => async (req) => {
    calls.push(name);
    return answer(req);
  };
  const uplink = fakeUplink({
    routes: { prefixes: [], exit: true },
    names: { 'name.test': ['203.0.113.7'], 'web.test': ['203.0.113.7'] },
    peers: { '203.0.113.7:80': (socket) => socket.end() },
    datagrams: {},
  });
  const spied = {
    ...uplink,
    resolve: note('uplink.resolve', () => ['203.0.113.7']),
    dial: note('uplink.dial', (req) => uplink.dial(req)),
    udp: note('uplink.udp', (req) => uplink.udp(req)),
  };
  const refuse = () => Promise.reject(Object.assign(new Error('refused'), { status: 502 }));
  const transport = {
    traits: { manualRedirects: true, encodedBodies: true, maxRequestBody: 1024, websocket: true },
    fetch: note('transport.fetch', refuse),
    websocket: note('transport.websocket', refuse),
  };
  const facade = note('facade', () => Promise.reject(new Error('refused')));
  return {
    calls,
    network: { uplink: spied, transport },
    facades: { link: { port: 7400, hook: facade } },
  };
}

const FORK = { PYTHON_FORK: 'true' };

const SERVER = `
import socket
s = socket.create_server(('127.0.0.1', 8099))
open('/tmp/served', 'w').close()
while True:
    conn, _ = s.accept()
    open('/tmp/served', 'w').write('connected')
    conn.close()
`;

async function program(kernel, name, source) {
  await kernel.writeFile(
    `/node_modules/${name}/package.json`,
    JSON.stringify({ name, slicc: { commands: { [name]: { abi: 'js', module: 'main.mjs' } } } })
  );
  await kernel.writeFile(`/node_modules/${name}/main.mjs`, source);
}

const NEEDED = [
  'facade',
  'transport.fetch',
  'transport.websocket',
  'uplink.dial',
  'uplink.resolve',
  'uplink.udp',
];

for (const [name, options] of [
  ['', {}],
  [" with emscripten: 'kernel'", { emscripten: 'kernel' }],
  [' in the async host', { blocking: 'async', emscripten: 'kernel' }],
]) {
  test(`network: false keeps every route of JS, WASIX and Emscripten programs from the network and from each embedder hook${name}`, {
    timeout: 170_000,
    skip: options.blocking === 'async' && typeof WebAssembly.Suspending !== 'function',
  }, async (t) => {
    const { calls, network, facades } = hooks();
    const kernel = await createNodeKernel({ users: 'enforce', network, facades, ...options });
    t.after(() => kernel.terminate());
    for (const pkg of ['wasm-bash', 'wasm-coreutils', 'wasm-curl', 'wasix-python'])
      await install(kernel, pkg);
    await kernel.users.add({ name: 'cone' });
    await program(kernel, 'netcalls', NETWORK_CALLS);
    await installSocktest(kernel);
    const normal = await attachKernel(await kernel.connect({ user: 'cone' }));
    const limited = await attachKernel(await kernel.connect({ user: 'cone', network: false }));
    const server = await normal.spawn(['python3', '-c', SERVER], { cwd: '/tmp' });
    for (const start = Date.now(); !(await normal.fs.exists('/tmp/served')); )
      assert.ok(Date.now() - start < 30_000, 'the server never listened');
    const json = async (client, argv) => {
      const r = await client.run(argv, { cwd: '/tmp', env: FORK });
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(r.stdout);
    };

    const scripted = options.blocking !== 'async';
    if (scripted) {
      const {
        listen,
        'listen anywhere': anywhere,
        'hosts file': hosts,
        resolve,
        'resolve v6': resolve6,
        ...connecting
      } = await json(limited, ['netcalls']);
      assert.deepEqual([listen, anywhere], ['EADDRNOTAVAIL', 'EADDRNOTAVAIL']);
      assert.equal(hosts, '127.0.0.1');
      assert.notEqual(resolve, 'reached');
      assert.notEqual(resolve6, 'reached');
      for (const [route, code] of Object.entries(connecting))
        assert.deepEqual([route, code], [route, 'ENETUNREACH']);
    }

    const python = await json(limited, ['python3', '-c', PYTHON, 'limited']);
    const { getaddrinfo, gethostbyname, urllib, ...sockets } = python;
    assert.deepEqual([getaddrinfo, gethostbyname], ['EAI', 'EAI']);
    assert.notEqual(urllib, 'reached');
    const binds = ['bind tcp', 'bind udp', 'listen'];
    for (const [route, code] of Object.entries(sockets)) {
      const expected = binds.includes(route) ? 'EADDRNOTAVAIL' : 'ENETUNREACH';
      assert.deepEqual([route, code], [route, expected]);
    }

    const curl = ['curl', '-s', '-m', '20'];
    for (const args of [
      ['http://web.test/'],
      ['https://web.test/'],
      ['http://127.0.0.1:8099/'],
      ['--proxy', 'http://127.0.0.1:3128', 'http://web.test/'],
      ['--noproxy', '*', 'http://203.0.113.7/'],
    ]) {
      assert.notEqual((await limited.run([...curl, ...args], { cwd: '/tmp' })).status, 0);
    }
    const unix = async (client, ...argv) => {
      const r = await client.run(['socktest', ...argv], { cwd: '/tmp' });
      return r.stdout.trim();
    };
    const listening = normal.run(['socktest', 'unixserver', '/tmp/unix', '1'], { cwd: '/tmp' });
    for (const start = Date.now(); !(await normal.fs.exists('/tmp/unix')); )
      assert.ok(Date.now() - start < 30_000, 'the Unix server never listened');
    assert.match(await unix(limited, 'unixclient', '/tmp/unix', 'x'), /connect: .*not permitted/i);
    assert.match(await unix(limited, 'unixserver', '/tmp/own', '1'), /bind: .*not permitted/i);
    assert.equal(await normal.fs.exists('/tmp/own'), false);
    assert.match(await unix(normal, 'unixclient', '/tmp/unix', 'x'), /^reply /);
    assert.equal((await listening).status, 0);
    await assert.rejects(limited.dial({ port: 8099 }), { code: 'EPERM' });
    await assert.rejects(limited.dial({ port: 7400 }), { code: 'EPERM' });
    const request = { url: 'https://web.test/', method: 'GET', headers: [] };
    await assert.rejects(limited.fetch(request), { code: 'EPERM' });
    const socket = { url: 'wss://web.test/', protocols: [], headers: [] };
    await assert.rejects(
      limited.transport.websocket({ ...socket, signal: new AbortController().signal })
    );
    const mount = { type: 'tmpfs', source: 'none', target: '/home/cone' };
    await assert.rejects(limited.mount(mount), { code: 'EPERM' });
    await assert.rejects(limited.umount('/dev/shm'), { code: 'EPERM' });
    assert.equal(await limited.fs.readText('/tmp/served'), '');
    assert.deepEqual(calls, []);

    if (scripted) await json(normal, ['netcalls']);
    await json(normal, ['python3', '-c', PYTHON, 'normal']);
    const needed = scripted ? NEEDED : NEEDED.filter((hook) => hook !== 'transport.websocket');
    assert.deepEqual([...new Set(calls)].sort(), needed);
    assert.equal(await normal.fs.readText('/tmp/served'), 'connected');
    await server.signal('SIGKILL');
  });
}

const LOOKUP = `export default async (ctx) => {
  const got = await ctx.net.resolve(ctx.argv[1], { family: 4 }).then((a) => a.join(), () => 'failed');
  await ctx.write(1, got + '\\n');
}`;

const PYTHON_LOOKUP = `
import socket, sys
try: print(socket.getaddrinfo(sys.argv[1], 80, socket.AF_INET)[0][4][0])
except socket.gaierror: print('failed')
`;

for (const [name, options] of [
  ['', {}],
  [" with emscripten: 'kernel'", { emscripten: 'kernel' }],
  [' in the async host', { blocking: 'async', emscripten: 'kernel' }],
]) {
  test(`network: false gets no answer the kernel has cached for others, asks neither resolve nor fetch, and still reads /etc/hosts${name}`, {
    timeout: 170_000,
    skip: options.blocking === 'async' && typeof WebAssembly.Suspending !== 'function',
  }, async (t) => {
    const calls = [];
    const uplink = {
      ...fakeUplink({ routes: { prefixes: [], exit: true } }),
      resolve: async (name) => {
        calls.push(`resolve ${name}`);
        return name === 'uplink.test' ? { addresses: ['203.0.113.7'], ttl: 60 } : [];
      },
    };
    const transport = {
      traits: { manualRedirects: true, encodedBodies: true, maxRequestBody: 1 << 20 },
      fetch: async (req) => {
        calls.push('fetch');
        const body = (async function* () {
          yield dnsAnswer(req.body);
        })();
        const headers = [['content-type', 'application/dns-message']];
        return { status: 200, statusText: 'OK', headers, body, cancel: async () => {} };
      },
    };
    const kernel = await createNodeKernel({
      users: 'enforce',
      network: { uplink, transport, doh: 'https://dns.test/q' },
      ...options,
    });
    t.after(() => kernel.terminate());
    await install(kernel, 'wasix-python');
    await installSocktest(kernel);
    await program(kernel, 'lookup', LOOKUP);
    await kernel.users.add({ name: 'cone' });
    await kernel.writeFile('/etc/hosts', '127.0.0.1 localhost\n203.0.113.9 listed.test\n');
    const normal = await attachKernel(await kernel.connect({ user: 'cone' }));
    const limited = await attachKernel(await kernel.connect({ user: 'cone', network: false }));
    const python = ['python3', '-c', PYTHON_LOOKUP];
    const programs = options.blocking === 'async' ? [python] : [python, ['lookup']];
    const lookup = async (client, argv, name) => {
      const r = await client.run([...argv, name], { cwd: '/tmp' });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    for (const [name, asked] of [
      ['uplink.test', ['resolve uplink.test']],
      ['example.com', ['resolve example.com', 'fetch']],
    ]) {
      const address = await lookup(normal, python, name);
      assert.match(address, /^\d+\.\d+\.\d+\.\d+$/);
      assert.deepEqual(calls.splice(0), asked);
      for (const argv of programs) assert.equal(await lookup(limited, argv, name), 'failed', name);
      const em = await limited.run(['socktest', 'http', name, '80', '/'], { cwd: '/tmp' });
      assert.match(em.stdout, /^getaddrinfo: /);
      for (const argv of programs) assert.equal(await lookup(normal, argv, name), address);
      assert.deepEqual(calls, [], `${name} was cached, and nothing asked for it again`);
    }
    for (const client of [limited, normal])
      for (const argv of programs)
        assert.equal(await lookup(client, argv, 'listed.test'), '203.0.113.9');
    assert.deepEqual(calls, []);
  });
}

const UNIX = `
import errno, os, socket, sys
role, kind, where = sys.argv[1:4]
name = chr(0) + where[1:] if where.startswith('@') else where
def made():
    return socket.socket(socket.AF_UNIX, getattr(socket, kind))
def tried(work):
    try:
        work(); return 'done'
    except OSError as e: return errno.errorcode[e.errno]
if role == 'serve':
    s = made()
    s.bind(name)
    if kind == 'SOCK_STREAM': s.listen()
    open(sys.argv[4], 'w').close()
    peer = s.accept()[0] if kind == 'SOCK_STREAM' else s
    print(peer.recv(10).decode())
elif role == 'pair':
    a, b = socket.socketpair(socket.AF_UNIX, getattr(socket, kind))
    pid = os.fork()
    if pid == 0:
        a.sendall(b'pair'); os._exit(0)
    print(b.recv(10).decode()); os.waitpid(pid, 0)
elif role == 'bind': print(tried(lambda: made().bind(name)))
elif role == 'sendto': print(tried(lambda: made().sendto(b'sent', name)))
else:
    s = made()
    print(tried(lambda: (s.connect(name), s.send(b'sent'))))
`;

test('with network: false, a program can neither bind nor reach a Unix socket, and a socketpair still works', {
  timeout: 170_000,
}, async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasix-python');
  await kernel.users.add({ name: 'cone' });
  const normal = await attachKernel(await kernel.connect({ user: 'cone' }));
  const limited = await attachKernel(await kernel.connect({ user: 'cone', network: false }));
  const python = async (client, ...args) => {
    const r = await client.run(['python3', '-c', UNIX, ...args], { cwd: '/home/cone', env: FORK });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  let n = 0;
  for (const kind of ['SOCK_STREAM', 'SOCK_DGRAM']) {
    for (const client of [normal, limited])
      assert.equal(await python(client, 'pair', kind, '-'), 'pair');
    const [free, taken, missing] = [1, 2, 3].map(() => `/home/cone/s${++n}`);
    const ready = `/home/cone/ready${n}`;
    const serving = python(normal, 'serve', kind, taken, ready);
    for (const start = Date.now(); !(await normal.fs.exists(ready)); )
      assert.ok(Date.now() - start < 30_000, 'the server never listened');
    for (const name of [free, taken, missing, '@abstract'])
      for (const role of kind === 'SOCK_DGRAM'
        ? ['bind', 'connect', 'sendto']
        : ['bind', 'connect'])
        assert.equal(await python(limited, role, kind, name), 'EPERM', `${role} ${name}`);
    assert.equal(await normal.fs.exists(free), false);
    assert.equal(await python(normal, 'bind', kind, free), 'done');
    assert.equal(await python(normal, 'connect', kind, taken), 'done');
    assert.equal(await serving, 'sent');
  }
});

test('the kernel refuses an abstract Unix name of a process without a network, whatever the socket, and takes it from others', async () => {
  const addr = { family: 'unix', path: '\0name' };
  for (const type of ['stream', 'dgram']) {
    const net = new LoopbackNet();
    const process = (net) => {
      const proc = { fds: new FdTable(), net, blocking: () => new AbortController().signal };
      const call = async (req) =>
        socketSyscall(req, proc).then(
          (answer) => answer.json ?? 'done',
          (err) => err.code
        );
      return { call, open: () => call({ op: 'sock-open', domain: 'unix', type }) };
    };
    const server = process(net);
    const listener = await server.open();
    assert.equal(await server.call({ op: 'sock-bind', fd: listener, addr }), 'done');
    if (type === 'stream') await server.call({ op: 'sock-listen', fd: listener, backlog: 1 });
    const requests = (fd) => [
      { op: 'sock-connect', fd, addr, nonblock: false },
      ...(type === 'dgram'
        ? [{ op: 'sock-sendto', fd, addr, body: new Uint8Array(1), nonblock: true }]
        : []),
    ];
    for (const req of requests(await server.open()))
      assert.equal(await server.call(req), req.op === 'sock-sendto' ? 1 : 'done', req.op);
    const limited = process(new LoopbackNet(true));
    const fd = await limited.open();
    for (const req of [{ op: 'sock-bind', fd, addr }, ...requests(fd)])
      assert.equal(await limited.call(req), 'EPERM', req.op);
    const [a, b] = await limited.call({ op: 'sock-pair', domain: 'unix', type });
    assert.ok(Number.isInteger(a) && Number.isInteger(b));
  }
});

test('network: false stays with a process that sudo starts, and with a sudoRun of its request', async (t) => {
  const { calls, network, facades } = hooks();
  const asked = [];
  let answer = 'once';
  const kernel = await createNodeKernel({
    users: 'enforce',
    network,
    facades,
    approve: (req) => {
      asked.push(req);
      return answer;
    },
  });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasm-bash');
  await install(kernel, 'wasm-coreutils');
  await kernel.users.add({ name: 'cone', groups: ['sudo'] });
  const TCP = `export default async (ctx) => {
    const got = await ctx.net.connect({ host: '203.0.113.7', port: 80 }).then(() => 'reached', (e) => e.code);
    await ctx.write(1, got + '\\n');
  }`;
  await program(kernel, 'tcp', TCP);
  const normal = await attachKernel(await kernel.connect({ user: 'cone' }));
  const limited = await attachKernel(await kernel.connect({ user: 'cone', network: false }));
  const sudo = (client) => client.run(['bash', '-c', 'sudo tcp'], { cwd: '/tmp' });
  const through = await sudo(limited);
  assert.equal(through.stdout, 'ENETUNREACH\n', through.stderr);
  assert.equal((await sudo(normal)).stdout, 'reached\n');
  assert.deepEqual(
    asked.map((req) => req.network),
    [false, undefined]
  );
  answer = 'deny';
  calls.length = 0;
  await sudo(limited);
  await sudo(normal);
  const root = await attachKernel(await kernel.connect());
  for (const [request, expected] of [
    [asked[2], 'ENETUNREACH\n'],
    [asked[3], 'reached\n'],
  ]) {
    const run = await root.sudoRun(request, { stdout: '/tmp/out' });
    assert.deepEqual(await run.ended, { status: 0 });
    assert.equal(await root.fs.readText('/tmp/out'), expected);
  }
  const offline = await attachKernel(await kernel.connect({ network: false }));
  const run = await offline.sudoRun(asked[3], { stdout: '/tmp/out' });
  await run.ended;
  assert.equal(await root.fs.readText('/tmp/out'), 'ENETUNREACH\n');
  assert.deepEqual(calls, ['uplink.dial']);
  await assert.rejects(root.sudoRun({ ...asked[3], network: true }), { code: 'EINVAL' });
});

test('with network: false, mount(2) and umount(2) are refused for every file system type, and what is mounted stays usable', async (t) => {
  const granted = [];
  const kernel = await createNodeKernel({
    users: 'enforce',
    hostfs: async (source) => {
      granted.push(source);
      throw Object.assign(new Error('not today'), { code: 'EACCES' });
    },
  });
  t.after(() => kernel.terminate());
  for (const file of ['package.json', 'bin/mounttest.wasm'])
    await kernel.writeFile(
      `/node_modules/mounttest/${file}`,
      await readFile(new URL(`fixtures/mounttest/${file}`, import.meta.url))
    );
  await kernel.users.add({ name: 'cone' });
  const normal = await attachKernel(await kernel.connect({ user: 'cone' }));
  const limited = await attachKernel(await kernel.connect({ user: 'cone', network: false }));
  const call = (client, ...args) => client.run(['mounttest', ...args], { cwd: '/home/cone' });
  await normal.fs.mkdir('/home/cone/kept');
  const kept = await call(normal, 'mount', 'none', '/home/cone/kept', 'tmpfs', '0', '');
  assert.equal(kept.status, 0, kept.stderr);
  for (const type of ['hostfs', 'fsa', 'tmpfs', 'nosuchfs']) {
    const target = `/home/cone/${type}`;
    await normal.fs.mkdir(target);
    const got = await call(limited, 'mount', 'project', target, type, '0', '');
    assert.notEqual(got.status, 0, type);
    assert.match(got.stdout + got.stderr, /EPERM|not permitted/i, type);
  }
  const gone = await call(limited, 'umount', '/home/cone/kept', '0');
  assert.notEqual(gone.status, 0);
  assert.match(gone.stdout + gone.stderr, /EPERM|not permitted/i);
  assert.deepEqual(granted, []);
  await limited.fs.writeFile('/home/cone/kept/note', 'usable');
  assert.equal(await normal.fs.readText('/home/cone/kept/note'), 'usable');
  await call(normal, 'mount', 'project', '/home/cone/hostfs', 'hostfs', '0', '');
  assert.deepEqual(granted, ['project']);
  assert.equal((await call(normal, 'umount', '/home/cone/kept', '0')).status, 0);
});

test('connect takes only a boolean for network, and readonly excludes network: true', async (t) => {
  const kernel = await createNodeKernel();
  t.after(() => kernel.terminate());
  await assert.rejects(kernel.connect({ network: 'no' }), {
    name: 'TypeError',
    message: 'connect: network must be true or false',
  });
  await assert.rejects(kernel.connect({ readonly: true, network: true }), {
    name: 'TypeError',
    message: "connect: readonly can't be combined with network",
  });
});
