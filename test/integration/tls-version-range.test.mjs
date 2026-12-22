import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { connect as tcp } from 'node:net';
import { join, relative } from 'node:path';
import { Duplex } from 'node:stream';
import { test } from 'node:test';
import { createServer, connect as tlsConnect } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { attachKernel, createNodeKernel } from '../../dist/node.js';
import { fakeUplink } from '../../dist/testing.js';
import { makeCa } from './test-certs.mjs';

const TIMEOUT = { timeout: 120_000 };
const PORT = 4433;
const ca = makeCa();
const own = ca.server('a.test');
const other = ca.server('b.test');

const PROGRAM = `const enc = new TextEncoder();
const failure = (e) => ({ code: e.code, detail: e.detail ?? '', alert: e.alert });
async function dial(ctx, { via, host, port, tls }) {
  if (via === 'connect') return ctx.net.connect({ host, port, tls });
  const socket = await ctx.net.connect({ host, port });
  if (via === 'secure') return ctx.net.secure(socket, { servername: host, ...tls });
  return ctx.net.connect({ socket, host, tls });
}
async function dialled(ctx, d) {
  try {
    const c = await dial(ctx, d);
    await c.close();
    return c.tls.path === 'transport' ? 'transport' : c.tls.protocol;
  } catch (e) {
    return failure(e);
  }
}
async function listening(ctx, { mode, tls, own, other }) {
  if (mode === 'secure') return ctx.net.listen({});
  if (mode === 'listen') return ctx.net.listen({ tls: { ...own, ...tls } });
  if (mode === 'sync') return ctx.sync.net.listen({ tls: { ...own, ...tls } });
  const contexts = { 'a.test': await ctx.net.tlsContext(own), 'b.test': await ctx.net.tlsContext(other) };
  const select = async ({ servername, protocols }) => {
    await ctx.write(1, 'selecting\\n');
    return { context: contexts[servername], alpn: protocols[0] };
  };
  const { alpn, ...range } = tls;
  return ctx.net.listen({ tls: { select, ...range } });
}
async function served(ctx, l, { mode, tls, own }) {
  let c = await l.accept();
  try {
    if (mode === 'secure') c = await ctx.net.secure(c, { server: true, ...own, ...tls });
    const w = c.writable.getWriter();
    await w.write(enc.encode(c.tls.protocol));
    await w.close();
    return c.tls.protocol;
  } catch (e) {
    return failure(e);
  } finally {
    await c.close();
  }
}
export default async function main(ctx) {
  const o = JSON.parse(ctx.argv[1]);
  const say = (v) => ctx.write(1, JSON.stringify(v) + '\\n');
  if (o.dials) {
    const out = [];
    for (const d of o.dials) out.push(await dialled(ctx, d));
    return say(out);
  }
  let l;
  try {
    l = await listening(ctx, o);
  } catch (e) {
    return say({ refused: failure(e) });
  }
  await say({ port: l.port });
  for (let i = 0; i < o.accepts; i++) await say({ served: await served(ctx, l, o) });
  await l.close();
}
`;

function offeredVersions(hello) {
  let at = 5 + 4 + 2 + 32;
  at += 1 + hello[at];
  at += 2 + hello.readUInt16BE(at);
  at += 1 + hello[at];
  const end = at + 2 + hello.readUInt16BE(at);
  for (at += 2; at < end; at += 4 + hello.readUInt16BE(at + 2)) {
    if (hello.readUInt16BE(at) !== 43) continue;
    const list = hello.subarray(at + 5, at + 5 + hello[at + 4]);
    return Array.from({ length: list.length / 2 }, (_, i) => list.readUInt16BE(2 * i)).sort();
  }
  return [hello.readUInt16BE(9)];
}

function pipeTo(port, hellos) {
  return (p) => {
    const sock = tcp(port, '127.0.0.1');
    sock.on('data', (d) => p.write(new Uint8Array(d)));
    sock.on('end', () => p.end());
    sock.on('error', () => p.end());
    void (async () => {
      let hello = Buffer.alloc(0);
      for (;;) {
        const bytes = await p.read().catch(() => null);
        if (!bytes) return void sock.end();
        if (hello) hello = Buffer.concat([hello, bytes]);
        if (hello?.length > 5 && hello.length >= 5 + hello.readUInt16BE(3)) {
          hellos.push(offeredVersions(hello));
          hello = undefined;
        }
        sock.write(bytes);
      }
    })();
  };
}

async function nodeServer(t, range = {}) {
  const peer = { seen: [] };
  const server = createServer({ key: own.key, cert: own.cert, ...range }, (s) => {
    peer.seen.push(s.getProtocol());
    s.on('error', () => {});
    s.end();
  });
  server.on('tlsClientError', (e) => peer.seen.push(e.code));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  peer.port = server.address().port;
  peer.take = () => peer.seen.splice(0);
  return peer;
}

function without(glue, names) {
  if (names.length === 0) return glue;
  const from = 'export default createTlsEngine;';
  const text = glue.toString();
  assert.ok(text.includes(from));
  return text.replace(
    from,
    `export default async (options) => {
  const m = await createTlsEngine(options);
  for (const name of ${JSON.stringify(names)}) {
    if (typeof m[name] !== 'function') throw new Error('no ' + name);
    delete m[name];
  }
  return m;
};`
  );
}

async function install(kernel, missing) {
  const root = fileURLToPath(
    new URL('../../node_modules/@ai-ecoverse/wasm-tls-engine/', import.meta.url)
  );
  for (const e of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const path = join(e.parentPath, e.name);
    const bytes = await readFile(path);
    await kernel.writeFile(
      `/node_modules/@ai-ecoverse/wasm-tls-engine/${relative(root, path)}`,
      e.name === 'slicc-tls-engine.mjs' ? without(bytes, missing) : bytes
    );
  }
}

async function kernelWith(t, { hosts = {}, missing = [] } = {}) {
  const names = {};
  const peers = {};
  const hellos = [];
  Object.entries(hosts).forEach(([host, port], i) => {
    const address = `203.0.113.${10 + i}`;
    names[host] = [address];
    for (const p of [PORT, 443]) peers[`${address}:${p}`] = pipeTo(port, hellos);
  });
  const uplink = fakeUplink({ routes: { prefixes: [], exit: true }, names, peers });
  const transport = {
    traits: { manualRedirects: false, encodedBodies: false, maxRequestBody: 1 << 20 },
    fetch: async () => assert.fail('the transport was asked'),
  };
  const kernel = await createNodeKernel({ users: 'off', network: { uplink, transport } });
  t.after(() => kernel.terminate());
  await install(kernel, missing);
  await kernel.writeFile(
    '/node_modules/range/package.json',
    JSON.stringify({
      name: 'range',
      slicc: { commands: { range: { abi: 'js', module: 'range.mjs' } } },
    })
  );
  await kernel.writeFile('/node_modules/range/range.mjs', PROGRAM);
  const client = await attachKernel(await kernel.connect());
  t.after(() => client.close());

  const dial = async (dials) => {
    const r = await kernel.run(['range', JSON.stringify({ dials })], { cwd: '/' });
    assert.equal(r.stderr, '');
    return JSON.parse(r.stdout);
  };

  const serve = async (o) => {
    let text = '';
    const lines = () => text.split('\n').slice(0, -1);
    const first = Promise.withResolvers();
    const identity = { cert: own.cert, key: own.key };
    const second = { cert: other.cert, key: other.key };
    const ran = kernel.run(
      ['range', JSON.stringify({ accepts: 0, ...o, own: identity, other: second })],
      {
        cwd: '/',
        onStdout(chunk) {
          text += chunk;
          if (lines().length > 0) first.resolve(JSON.parse(lines()[0]));
        },
      }
    );
    ran.then((r) => first.reject(new Error(r.stderr || 'no port')), first.reject);
    const { port, refused } = await first.promise;
    const seen = async () => {
      await ran;
      return lines()
        .filter((line) => line.startsWith('{"served"'))
        .map((line) => JSON.parse(line).served);
    };
    return { port, refused, seen, selected: () => lines().includes('selecting') };
  };

  const nodeClient = async (port, options = {}) => {
    const { readable, writable } = await client.dial({ port });
    const socket = tlsConnect({
      socket: Duplex.fromWeb({ readable, writable }),
      ca: ca.pem,
      servername: 'a.test',
      ...options,
    });
    const got = { text: '' };
    await new Promise((resolve) => {
      socket.on('secureConnect', () => {
        got.protocol = socket.getProtocol();
        got.alpn = socket.alpnProtocol;
      });
      socket.on('data', (d) => {
        got.text += d;
      });
      socket.on('error', (e) => {
        got.code = e.code;
        resolve();
      });
      socket.on('end', resolve);
      socket.on('close', resolve);
    });
    socket.destroy();
    return got;
  };
  return { dial, serve, nodeClient, hellos, uplink };
}

const ROUTES = ['connect', 'upgrade', 'secure'];
const V1_2 = 0x0303;
const V1_3 = 0x0304;

const RANGES = [
  [{}, 'TLSv1.3', [V1_2, V1_3]],
  [{ minVersion: null, maxVersion: null }, 'TLSv1.3', [V1_2, V1_3]],
  [{ maxVersion: 'TLSv1.2' }, 'TLSv1.2', [V1_2]],
  [{ minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' }, 'TLSv1.2', [V1_2]],
  [{ minVersion: 'TLSv1.3' }, 'TLSv1.3', [V1_3]],
  [{ minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3' }, 'TLSv1.3', [V1_3]],
  [{ minVersion: 'TLSv1' }, 'TLSv1.3', [V1_2, V1_3]],
  [{ minVersion: 'TLSv1.1', maxVersion: 'TLSv1.3' }, 'TLSv1.3', [V1_2, V1_3]],
  [{ minVersion: 'TLSv1', maxVersion: 'TLSv1.2' }, 'TLSv1.2', [V1_2]],
  [{ minVersion: 'TLSv1.1', maxVersion: 'TLSv1.2' }, 'TLSv1.2', [V1_2]],
];

const UNKNOWN = [
  { minVersion: 'TLSv1.4' },
  { maxVersion: 'TLSv1.4' },
  { minVersion: 'tlsv1.2' },
  { minVersion: 'toString' },
  { maxVersion: 3 },
];

const EMPTY = [
  { maxVersion: 'TLSv1.1' },
  { maxVersion: 'TLSv1' },
  { minVersion: 'TLSv1', maxVersion: 'TLSv1.1' },
  { minVersion: 'TLSv1.3', maxVersion: 'TLSv1.2' },
];

test(
  "minVersion and maxVersion limit a client's session to a Node server: the version both ends negotiate and the versions the ClientHello offers, for connect, a socket upgrade and secure, with TLSv1.2 the lowest offered, also on an engine without _tls_client_new_name (#2760)",
  TIMEOUT,
  async (t) => {
    const open = await nodeServer(t);
    for (const missing of [[], ['_tls_client_new_name']]) {
      const { dial, hellos } = await kernelWith(t, { hosts: { 'a.test': open.port }, missing });
      for (const via of ROUTES) {
        const got = await dial(
          RANGES.map(([range]) => ({
            via,
            host: 'a.test',
            port: PORT,
            tls: { ca: ca.pem, ...range },
          }))
        );
        const versions = RANGES.map(([, version]) => version);
        assert.deepEqual(got, versions, `${via} without ${missing}`);
        assert.deepEqual(open.take(), versions, `${via} without ${missing}, as the server sees it`);
        assert.deepEqual(
          hellos.splice(0),
          RANGES.map(([, , offered]) => offered),
          `${via} without ${missing}, as offered`
        );
      }
    }
  }
);

test(
  'a client range that a Node server does not share fails the handshake on both ends: the server finds no supported protocol, and the client gets its protocol_version alert (#2760)',
  TIMEOUT,
  async (t) => {
    const only12 = await nodeServer(t, { maxVersion: 'TLSv1.2' });
    const only13 = await nodeServer(t, { minVersion: 'TLSv1.3' });
    const { dial } = await kernelWith(t, {
      hosts: { 'old.test': only12.port, 'new.test': only13.port },
    });
    const tls = { ca: ca.pem, servername: 'a.test' };
    for (const via of ROUTES) {
      const got = await dial([
        { via, host: 'old.test', port: PORT, tls: { ...tls, minVersion: 'TLSv1.3' } },
        { via, host: 'new.test', port: PORT, tls: { ...tls, maxVersion: 'TLSv1.2' } },
        { via, host: 'old.test', port: PORT, tls: { ...tls, maxVersion: 'TLSv1.2' } },
        { via, host: 'new.test', port: PORT, tls: { ...tls, minVersion: 'TLSv1.3' } },
      ]);
      for (const refused of got.slice(0, 2)) {
        assert.equal(refused.code, 'ERR_SSL_HANDSHAKE_FAILURE', JSON.stringify(refused));
        assert.equal(refused.alert, 70, JSON.stringify(refused));
      }
      assert.deepEqual(got.slice(2), ['TLSv1.2', 'TLSv1.3']);
      assert.deepEqual(only12.take(), ['ERR_SSL_UNSUPPORTED_PROTOCOL', 'TLSv1.2']);
      assert.deepEqual(only13.take(), ['ERR_SSL_UNSUPPORTED_PROTOCOL', 'TLSv1.3']);
    }
  }
);

const MODES = ['listen', 'sync', 'secure', 'select'];

test(
  "minVersion and maxVersion limit a server's sessions with a Node client: the version both ends negotiate, for a listener, a synchronous one, secure({ server: true }) and select by SNI and ALPN (#2760)",
  TIMEOUT,
  async (t) => {
    const { serve, nodeClient } = await kernelWith(t);
    for (const mode of MODES) {
      for (const [range, version] of RANGES) {
        const at = `${mode} ${JSON.stringify(range)}`;
        const server = await serve({ mode, accepts: 1, tls: { alpn: ['h2'], ...range } });
        assert.ok(server.port, `${at} ${JSON.stringify(server.refused)}`);
        const got = await nodeClient(server.port, {
          ALPNProtocols: ['h2', 'http/1.1'],
          servername: mode === 'select' ? 'b.test' : 'a.test',
        });
        assert.deepEqual(got, { text: version, protocol: version, alpn: 'h2' }, at);
        assert.deepEqual(await server.seen(), [version], at);
        assert.equal(server.selected(), mode === 'select', at);
      }
    }
  }
);

test(
  'a server range that a Node client does not share fails the handshake on both ends, and a listener goes on to serve the next client (#2760)',
  TIMEOUT,
  async (t) => {
    const { serve, nodeClient } = await kernelWith(t);
    const pins = [
      [{ maxVersion: 'TLSv1.2' }, { minVersion: 'TLSv1.3' }, 'TLSv1.2'],
      [{ minVersion: 'TLSv1.3' }, { maxVersion: 'TLSv1.2' }, 'TLSv1.3'],
    ];
    for (const mode of MODES) {
      for (const [range, theirs, version] of pins) {
        const at = `${mode} ${JSON.stringify(range)}`;
        const server = await serve({ mode, accepts: mode === 'secure' ? 2 : 1, tls: range });
        const refused = await nodeClient(server.port, theirs);
        assert.match(String(refused.code), /^ERR_SSL_.*ALERT/, `${at} ${JSON.stringify(refused)}`);
        assert.equal(refused.protocol, undefined, at);
        const next = await nodeClient(server.port);
        assert.equal(next.protocol, version, at);
        const seen = await server.seen();
        assert.equal(seen.at(-1), version, at);
        if (mode === 'secure') assert.equal(seen[0].code, 'ERR_SSL_HANDSHAKE_FAILURE', at);
      }
    }
  }
);

function nodeRefusal(port, range) {
  let socket;
  try {
    socket = tlsConnect({ port, host: '127.0.0.1', servername: 'a.test', ca: ca.pem, ...range });
  } catch (e) {
    return Promise.resolve({ throws: e.code });
  }
  return new Promise((resolve) => {
    socket.on('secureConnect', () => resolve({}));
    socket.on('error', (e) => resolve({ emits: e.code }));
  });
}

test(
  "a client range that Node refuses is refused with Node's code and dials nothing: an unknown version name, which Node throws, and a range with no version left, which Node emits (#2760)",
  TIMEOUT,
  async (t) => {
    const open = await nodeServer(t);
    const { dial, hellos, uplink } = await kernelWith(t, { hosts: { 'a.test': open.port } });
    const cases = [
      ...UNKNOWN.map((range) => [range, { throws: 'ERR_TLS_INVALID_PROTOCOL_VERSION' }]),
      ...EMPTY.map((range) => [range, { emits: 'ERR_SSL_NO_PROTOCOLS_AVAILABLE' }]),
    ];
    for (const [range, refusal] of cases)
      assert.deepEqual(await nodeRefusal(open.port, range), refusal, JSON.stringify(range));
    const codes = cases.map(([, refusal]) => refusal.throws ?? refusal.emits);
    const asked = (o) => cases.map(([range]) => ({ ...o, tls: { ...o.tls, ...range } }));
    const tls = { ca: ca.pem };
    const code = (got) => got.map((r) => r.code);
    const at = { host: 'a.test', port: PORT, tls };
    assert.deepEqual(code(await dial(asked({ via: 'connect', ...at }))), codes);
    const away = { via: 'connect', host: 'elsewhere.test', port: 443, tls: {} };
    assert.deepEqual(code(await dial(asked(away))), codes);
    assert.deepEqual(uplink.dialled, []);
    for (const via of ['upgrade', 'secure'])
      assert.deepEqual(code(await dial(asked({ via, ...at }))), codes, via);
    assert.deepEqual(hellos, []);
  }
);

test(
  "a server range that Node refuses is refused as Node does: an unknown version name at listen, and with no version left each client gets a protocol_version alert, before select, with Node's code for the program (#2760)",
  TIMEOUT,
  async (t) => {
    const { serve, nodeClient } = await kernelWith(t);
    for (const range of UNKNOWN) {
      const refused = { code: 'ERR_TLS_INVALID_PROTOCOL_VERSION' };
      assert.throws(() => createServer({ key: own.key, cert: own.cert, ...range }), refused);
      for (const mode of ['listen', 'sync', 'select']) {
        const server = await serve({ mode, tls: range });
        assert.equal(server.refused?.code, refused.code, `${mode} ${JSON.stringify(range)}`);
      }
      const server = await serve({ mode: 'secure', accepts: 1, tls: range });
      await nodeClient(server.port);
      assert.equal((await server.seen())[0].code, refused.code, `secure ${JSON.stringify(range)}`);
    }
    for (const range of EMPTY) {
      const node = await nodeServer(t, range);
      const alert = await nodeRefusal(node.port, {});
      assert.deepEqual(alert, { emits: 'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION' });
      const [code] = node.take();
      assert.equal(code, 'ERR_SSL_NO_PROTOCOLS_AVAILABLE');
      for (const mode of MODES) {
        const at = `${mode} ${JSON.stringify(range)}`;
        const server = await serve({ mode, accepts: 1, tls: range });
        assert.ok(server.port, `${at} ${JSON.stringify(server.refused)}`);
        assert.equal((await nodeClient(server.port)).code, alert.emits, at);
        if (mode === 'secure') assert.equal((await server.seen())[0].code, code, at);
        else assert.equal((await nodeClient(server.port)).code, alert.emits, `${at}, again`);
        assert.equal(server.selected(), false, at);
      }
    }
  }
);

test(
  'an engine without _tls_version_flags refuses a range it would have to limit with ENOTSUP, for a client and a server, and still serves every range that needs no limit (#2760)',
  TIMEOUT,
  async (t) => {
    const open = await nodeServer(t);
    const { dial, serve, nodeClient, hellos } = await kernelWith(t, {
      hosts: { 'a.test': open.port },
      missing: ['_tls_version_flags'],
    });
    const limits = ([, , offered]) => offered.length === 1;
    const refused = (got, at) => {
      assert.equal(got?.code, 'ENOTSUP', `${at} ${JSON.stringify(got)}`);
      assert.match(got.detail, /tls engine cannot limit the TLS version/, at);
    };
    for (const via of ROUTES) {
      const got = await dial(
        RANGES.map(([range]) => ({
          via,
          host: 'a.test',
          port: PORT,
          tls: { ca: ca.pem, ...range },
        }))
      );
      RANGES.forEach((row, i) => {
        if (limits(row)) refused(got[i], `${via} ${JSON.stringify(row[0])}`);
        else assert.equal(got[i], 'TLSv1.3', `${via} ${JSON.stringify(row[0])}`);
      });
      const open13 = RANGES.filter((row) => !limits(row)).map(() => 'TLSv1.3');
      const versions = open.take().filter((seen) => seen !== 'ECONNRESET');
      assert.deepEqual(versions, open13, via);
      assert.equal(hellos.splice(0).length, open13.length, via);
    }
    for (const mode of MODES) {
      for (const row of RANGES) {
        const at = `${mode} ${JSON.stringify(row[0])}`;
        const server = await serve({ mode, accepts: 1, tls: row[0] });
        if (limits(row) && mode !== 'secure') {
          refused(server.refused, at);
          continue;
        }
        const got = await nodeClient(server.port);
        const [seen] = await server.seen();
        if (limits(row)) refused(seen, at);
        else assert.deepEqual([got.protocol, seen], ['TLSv1.3', 'TLSv1.3'], at);
      }
    }
  }
);

test(
  "a range the transport cannot promise takes the kernel's own handshake on 443, and is ENOTSUP where only the transport reaches; one that needs no limit stays on the transport; a client over the kernel's loopback is limited too (#2760)",
  TIMEOUT,
  async (t) => {
    const open = await nodeServer(t);
    const { dial, serve } = await kernelWith(t, { hosts: { 'a.test': open.port } });
    const via = 'connect';
    const away = { via, host: 'elsewhere.test', port: 443 };
    const range = { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.3' };
    const routed = { via, host: 'a.test', port: 443 };
    const insecure = { rejectUnauthorized: false };
    const got = await dial([
      { ...away, tls: { maxVersion: 'TLSv1.2' } },
      { ...away, tls: { minVersion: 'TLSv1.3' } },
      { ...away, tls: { minVersion: 'TLSv1.3', path: 'transport' } },
      { ...away, tls: range },
      { ...routed, tls: range },
      { ...routed, tls: { ...insecure, maxVersion: 'TLSv1.2' } },
      { ...routed, tls: { ...insecure, minVersion: 'TLSv1.3' } },
    ]);
    assert.deepEqual(
      got.map((r) => r.code ?? r),
      ['ENOTSUP', 'ENOTSUP', 'ENOTSUP', 'transport', 'transport', 'TLSv1.2', 'TLSv1.3']
    );
    assert.deepEqual(open.take(), ['TLSv1.2', 'TLSv1.3']);
    const server = await serve({ mode: 'listen', accepts: 2, tls: {} });
    const tls = { ca: ca.pem, servername: 'a.test' };
    const near = { via, host: '127.0.0.1', port: server.port };
    assert.deepEqual(
      await dial([
        { ...near, tls: { ...tls, maxVersion: 'TLSv1.2' } },
        { ...near, tls: { ...tls, minVersion: 'TLSv1.3' } },
      ]),
      ['TLSv1.2', 'TLSv1.3']
    );
    assert.deepEqual(await server.seen(), ['TLSv1.2', 'TLSv1.3']);
  }
);
