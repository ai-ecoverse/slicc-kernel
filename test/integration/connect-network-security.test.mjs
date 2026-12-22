import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { attachKernel, createNodeKernel } from '../../dist/node.js';
import { fakeUplink } from '../../dist/testing.js';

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

const UNIX = `
import errno, os, socket, sys
role, kind, path = sys.argv[1:4]
s = socket.socket(socket.AF_UNIX, getattr(socket, kind))
if role == 'serve':
    s.bind(path)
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
else:
    try:
        s.connect(path); s.send(b'sent'); print('sent')
    except OSError as e: print(errno.errorcode[e.errno])
`;

test('with network: false, Unix sockets work between processes of the restriction and not across it, in either direction', {
  timeout: 170_000,
}, async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasix-python');
  await kernel.users.add({ name: 'cone' });
  const sides = {
    normal: await attachKernel(await kernel.connect({ user: 'cone' })),
    limited: await attachKernel(await kernel.connect({ user: 'cone', network: false })),
    peer: await attachKernel(await kernel.connect({ user: 'cone', network: false })),
  };
  let n = 0;
  const python = (side, ...args) =>
    sides[side].run(['python3', '-c', UNIX, ...args], { cwd: '/home/cone', env: FORK });
  for (const kind of ['SOCK_STREAM', 'SOCK_DGRAM']) {
    for (const side of ['normal', 'limited'])
      assert.equal((await python(side, 'pair', kind, '-')).stdout, 'pair\n');
    for (const [server, client, answer] of [
      ['normal', 'normal', 'sent'],
      ['limited', 'limited', 'sent'],
      ['limited', 'peer', 'sent'],
      ['normal', 'limited', 'ECONNREFUSED'],
      ['limited', 'normal', 'ECONNREFUSED'],
    ]) {
      const path = `/home/cone/s${++n}`;
      const serving = python(server, 'serve', kind, path, `${path}.ready`);
      for (const start = Date.now(); !(await sides.normal.fs.exists(`${path}.ready`)); )
        assert.ok(Date.now() - start < 30_000, 'the server never listened');
      const got = await python(client, 'connect', kind, path);
      assert.deepEqual([kind, server, client, got.stdout], [kind, server, client, `${answer}\n`]);
      if (answer !== 'sent')
        assert.equal((await python(server, 'connect', kind, path)).stdout, 'sent\n');
      assert.equal((await serving).stdout, 'sent\n');
    }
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
