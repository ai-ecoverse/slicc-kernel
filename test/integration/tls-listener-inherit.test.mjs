import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import wabtInit from 'wabt';
import { createNodeKernel } from '../../dist/node.js';
import { makeCa, selfSigned } from './test-certs.mjs';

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

const ACCEPT_WAT = `(module
  (import "wasi_snapshot_preview1" "sock_accept" (func $accept (param i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 1)
  (func (export "_start")
    (call $exit (call $accept (i32.const 32) (i32.const 0) (i32.const 0)))))`;

const PARENT = `export default async function main(ctx) {
  const { own, client, ca } = JSON.parse(ctx.argv[1]);
  const listener = await ctx.net.listen({ tls: { cert: own.cert, key: own.key, ca, requestCert: true } });
  const queued = await ctx.net.connect({ host: 'localhost', port: listener.port });
  const kid = await ctx.spawn({ argv: ['plainaccept'], fds: { 32: listener.fd } });
  const exited = await kid.wait();
  const status = exited.status ?? exited;
  let authorized = false;
  if (status === 58) {
    const [server, peer] = await Promise.all([
      listener.accept(),
      ctx.net.secure(queued, { servername: 'localhost', ca: own.cert, cert: client.cert, key: client.key }),
    ]);
    authorized = server.tls.authorized && peer.tls.authorized;
    await server.close();
  }
  await queued.close();
  await listener.close();
  ctx.write(1, JSON.stringify({ status, authorized }) + '\\n');
  return 0;
}
`;

const RAW = `const dec = new TextDecoder();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const code = (p) => p.then((v) => (v instanceof Uint8Array ? dec.decode(v) : v), (e) => e.code);
export default async function main(ctx) {
  const o = JSON.parse(ctx.argv[1]);
  const l = await ctx.net.listen({ tls: { cert: o.own.cert, key: o.own.key, ca: o.ca, requestCert: true, select: () => ({}) } });
  const accepting = l.accept().catch((e) => e.code);
  const client = await ctx.net.connect({ host: 'localhost', port: l.port });
  const out = {};
  for (let i = 0; i < 100 && !out.fd; i++) {
    for (let fd = 3; fd < 16; fd++) {
      if (fd === l.fd || fd === client.fd) continue;
      const wrote = await code(ctx.write(fd, 'leak'));
      if (wrote === 'EBADF') continue;
      out.fd = true;
      out.write = wrote;
      out.read = await Promise.race([code(ctx.read(fd, 16)), sleep(1000).then(() => 'blocked')]);
      break;
    }
    if (!out.fd) await sleep(20);
  }
  const reader = client.readable.getReader();
  out.client = await Promise.race([reader.read().then((r) => (r.value ? dec.decode(r.value) : 'end')), sleep(1000).then(() => 'nothing')]);
  reader.releaseLock();
  await client.close();
  await l.close();
  out.accept = await accepting;
  ctx.write(1, JSON.stringify(out) + '\\n');
  return 0;
}
`;

test("a JavaScript program's own fd read or write on a selectable TLS listener's accepted connection before its handshake is EPROTO, so nothing reaches the client in plaintext (#2331)", {
  timeout: 120_000,
}, async (t) => {
  const kernel = await createNodeKernel({ users: 'off' });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasm-tls-engine');
  await kernel.writeFile(
    '/node_modules/tlsraw/package.json',
    JSON.stringify({
      name: 'tlsraw',
      slicc: { commands: { tlsraw: { abi: 'js', module: 'bin/tlsraw.mjs' } } },
    })
  );
  await kernel.writeFile('/node_modules/tlsraw/bin/tlsraw.mjs', RAW);
  const own = selfSigned('localhost');
  const ca = makeCa('raw CA');
  const r = await kernel.run(['tlsraw', JSON.stringify({ own, ca: ca.pem })], { cwd: '/' });
  assert.equal(r.stderr, '');
  const out = JSON.parse(r.stdout);
  assert.deepEqual(
    out,
    { fd: true, write: 'EPROTO', read: 'EPROTO', client: 'nothing', accept: 'EBADF' },
    JSON.stringify(out)
  );
});

test('a refused WASI accept leaves the same queued connection available to its TLS listener (#2331)', {
  timeout: 120_000,
}, async (t) => {
  const kernel = await createNodeKernel({ users: 'off' });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasm-tls-engine');
  const wabt = await wabtInit();
  const mod = wabt.parseWat('plainaccept.wat', ACCEPT_WAT);
  const wasm = new Uint8Array(mod.toBinary({}).buffer);
  mod.destroy();
  await kernel.writeFile(
    '/node_modules/plainaccept/package.json',
    JSON.stringify({
      name: 'plainaccept',
      slicc: { abi: 'wasi', commands: { plainaccept: { wasm: 'bin/plainaccept.wasm' } } },
    })
  );
  await kernel.writeFile('/node_modules/plainaccept/bin/plainaccept.wasm', wasm);
  await kernel.writeFile(
    '/node_modules/tlsinherit/package.json',
    JSON.stringify({
      name: 'tlsinherit',
      slicc: { commands: { tlsinherit: { abi: 'js', module: 'bin/tlsinherit.mjs' } } },
    })
  );
  await kernel.writeFile('/node_modules/tlsinherit/bin/tlsinherit.mjs', PARENT);
  const own = selfSigned('localhost');
  const ca = makeCa('inherit CA');
  const client = ca.rsaClient('client.test');
  const r = await kernel.run(['tlsinherit', JSON.stringify({ own, ca: ca.pem, client })], {
    cwd: '/',
  });
  assert.equal(r.stderr, '');
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out, { status: 58, authorized: true });
});
