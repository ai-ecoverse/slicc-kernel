import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';
import { makeCa, selfSigned } from './test-certs.mjs';

const PROGRAM = `const verdict = (p) => p.then(() => 'ok', (e) => e.code);
export default async function main(ctx) {
  const { mode, own, client, ca } = JSON.parse(ctx.argv[1]);
  const at = { host: '127.0.0.1', port: 12443 };
  const identity = { cert: own.cert, key: own.key };
  const auth = { ca: own.cert, servername: 'localhost', cert: client.cert, key: client.key };
  let result;
  if (mode === 'open' || mode === 'syncOpen' || mode === 'serve' || mode === 'serveSelecting') {
    const options = { ...at, tls: { ...identity, ca, requestCert: true, handshakeTimeout: 1000, ...(mode === 'serveSelecting' ? {select: () => ({})} : {}) } };
    const l = mode === 'syncOpen' ? ctx.sync.net.listen(options) : await ctx.net.listen(options);
    if (mode === 'serve' || mode === 'serveSelecting') {
      const conn = await l.accept({ signal: AbortSignal.timeout(15000) });
      result = conn.tls.authorized;
      await conn.close();
    } else result = 'listening';
    await l.close();
  } else if (mode === 'probe') {
    result = await verdict(ctx.net.connect(at).then(c => c.close()));
  } else if (mode === 'idle') {
    const c = await ctx.net.connect(at);
    let timer;
    try {
      result = await Promise.race([
        c.readable.getReader().read().then(r => r.done),
        new Promise(done => { timer = setTimeout(() => done(false), 6000); }),
      ]);
    } finally {
      clearTimeout(timer);
      await c.close();
    }
  } else if (mode === 'client') {
    const c = await ctx.net.connect({ ...at, tls: auth });
    result = c.tls.authorized;
    await c.close();
  } else if (mode === 'unix') {
    const [a, b] = await ctx.socketpair();
    const [left, right] = await Promise.all([ctx.net.adopt(a), ctx.net.adopt(b)]);
    const [server, peer] = await Promise.all([
      ctx.net.secure(left, { server: true, ...identity, ca, requestCert: true }),
      ctx.net.secure(right, auth),
    ]);
    const [carrier, receiver] = await ctx.socketpair();
    result = [server.tls.authorized, peer.tls.authorized,
      await verdict(ctx.sendmsg(carrier, 'x', { fds: [server.fd] }))];
    await server.close();
    await peer.close();
    await ctx.close(carrier);
    await ctx.close(receiver);
  }
  await ctx.write(1, JSON.stringify(result));
}
`;

async function fixture(t) {
  const kernel = await createNodeKernel({ users: 'off' });
  t.after(() => kernel.terminate());
  const root = fileURLToPath(
    new URL('../../node_modules/@ai-ecoverse/wasm-tls-engine/', import.meta.url)
  );
  for (const e of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const path = join(e.parentPath, e.name);
    await kernel.writeFile(
      `/node_modules/@ai-ecoverse/wasm-tls-engine/${relative(root, path)}`,
      await readFile(path)
    );
  }
  await kernel.writeFile(
    '/node_modules/policy/package.json',
    JSON.stringify({
      name: 'policy',
      slicc: { commands: { policy: { abi: 'js', module: 'policy.mjs' } } },
    })
  );
  await kernel.writeFile('/node_modules/policy/policy.mjs', PROGRAM);
  const own = selfSigned('localhost');
  const ca = makeCa('test clients');
  const { cert, key } = ca.rsaClient('client.test');
  return async (mode) => {
    const result = await kernel.run(
      ['policy', JSON.stringify({ mode, own, ca: ca.pem, client: { cert, key } })],
      { cwd: '/' }
    );
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
}

function pause(t, op) {
  const entered = Promise.withResolvers();
  const accepting = Promise.withResolvers();
  const before = new Set();
  const resume = Promise.withResolvers();
  setTestSyscallHook(({ op: call }) => {
    before.add(call);
    if (call === 'sock-accept') accepting.resolve();
    if (call === op) {
      entered.resolve();
      return resume.promise;
    }
  });
  const release = () => {
    setTestSyscallHook(undefined);
    resume.resolve();
  };
  t.after(release);
  return { entered: entered.promise, accepting: accepting.promise, before, release };
}

test('a client cannot connect before TLS listen installs the policy (#2331)', {
  timeout: 30000,
}, async (t) => {
  const run = await fixture(t);
  for (const mode of ['open', 'syncOpen']) {
    const gate = pause(t, 'sock-tls-listen');
    const opening = run(mode);
    try {
      await gate.entered;
      assert.equal(gate.before.has('sock-bind'), false, mode);
      assert.equal(await run('probe'), 'ECONNREFUSED');
    } finally {
      gate.release();
      assert.equal(await opening, 'listening');
    }
  }
});

test('an idle client sees EOF before the delayed server handshake starts; the next client completes mutual TLS (#2331)', {
  timeout: 30000,
}, async (t) => {
  const run = await fixture(t);
  const gate = pause(t, 'sock-tls-serve');
  const serving = run('serveSelecting');
  let eof;
  try {
    await gate.accepting;
    const idle = run('idle');
    await gate.entered;
    eof = await idle;
  } finally {
    gate.release();
  }
  assert.deepEqual(await Promise.all([serving, run('client')]), [true, true]);
  assert.equal(eof, true, 'the idle peer should see EOF while the serve call is still paused');
});

test('passing an established TLS Unix socket as a descriptor still returns EOPNOTSUPP (#2331)', {
  timeout: 30000,
}, async (t) => {
  const run = await fixture(t);
  assert.deepEqual(await run('unix'), [true, true, 'EOPNOTSUPP']);
});
