import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';
import { makeCa } from './test-certs.mjs';

const PROGRAM = `const pause = () => new Promise((done) => setTimeout(done, 5));
async function text(readable) {
  let all = '';
  for await (const chunk of readable) all += new TextDecoder().decode(chunk);
  return all;
}
async function overlapping(ctx, l, server, client, rounds) {
  const pair = () => Promise.all([ctx.net.connect({ host: '127.0.0.1', port: l.port }), l.accept()]);
  const secured = ([mine, theirs]) => Promise.all([ctx.net.secure(mine, client), ctx.net.secure(theirs, server)]);
  const out = [];
  let [mine, theirs] = await secured(await pair());
  for (let i = 0; i < rounds; i++) {
    const next = await pair();
    await mine.close();
    const dialling = ctx.net.secure(next[0], client);
    dialling.catch(() => {});
    await pause();
    await theirs.close();
    await pause();
    [mine, theirs] = await Promise.all([dialling, ctx.net.secure(next[1], server)]);
    out.push(mine.tls.protocol);
  }
  const w = theirs.writable.getWriter();
  await w.write(new TextEncoder().encode('still here'));
  await w.close();
  out.push(await text(mine.readable));
  return out;
}
async function step(stage, run) {
  const signal = AbortSignal.timeout(10000);
  const late = new Promise((_, fail) => {
    signal.addEventListener('abort', () => fail(signal.reason), { once: true });
  });
  try {
    return await Promise.race([run(signal), late]);
  } catch (e) {
    throw { stage, name: e.name, code: e.code, detail: e.detail };
  }
}
async function listening(ctx, l, client, rounds) {
  const plain = (at) =>
    step(at + ': connect', (signal) => ctx.net.connect({ host: '127.0.0.1', port: l.port, signal }));
  const dial = (at, socket) =>
    step(at + ': client handshake', (signal) => ctx.net.connect({ socket, tls: client, signal }));
  const accept = (at) => step(at + ': accept', (signal) => l.accept({ signal }));
  const close = (at, side, conn) => step(at + ': ' + side + ' close', () => conn.close());
  const out = [];
  let [theirs, mine] = await Promise.all([
    accept('opening'),
    plain('opening').then((socket) => dial('opening', socket)),
  ]);
  for (let i = 0; i < rounds; i++) {
    const at = 'round ' + i;
    await close(at, 'client', mine);
    await pause();
    const next = await plain(at);
    await pause();
    await close(at, 'server', theirs);
    await pause();
    mine = await dial(at, next);
    out.push(\`dialled \${mine.tls.protocol}\`);
    theirs = await accept(at);
    out.push(\`accepted \${theirs.tls.protocol}\`);
  }
  return out;
}
export default async function main(ctx) {
  const { mode, own, ca, times } = JSON.parse(ctx.argv[1]);
  const client = { ca, servername: 'a.test', maxVersion: 'TLSv1.2' };
  let out;
  try {
    if (mode === 'overlapping') {
      const l = await ctx.net.listen({});
      out = await overlapping(ctx, l, { server: true, ...own }, client, times);
    } else {
      const l = await ctx.net.listen({ tls: own });
      out = await listening(ctx, l, { ca, servername: 'a.test' }, times);
    }
  } catch (e) {
    out = { stage: e.stage, name: e.name, code: e.code, detail: e.detail };
  }
  await ctx.write(1, JSON.stringify(out));
  ctx.exit(0);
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
    '/node_modules/closed/package.json',
    JSON.stringify({
      name: 'closed',
      slicc: { commands: { closed: { abi: 'js', module: 'closed.mjs' } } },
    })
  );
  await kernel.writeFile('/node_modules/closed/closed.mjs', PROGRAM);
  const ca = makeCa();
  const { cert, key } = ca.server('a.test');
  return async (mode, times) => {
    const o = { mode, times, own: { cert, key }, ca: ca.pem };
    const r = await kernel.run(['closed', JSON.stringify(o)], { cwd: '/' });
    assert.equal(r.stderr, '');
    return JSON.parse(r.stdout);
  };
}

test('a TLS connection its program has closed leaves the next handshake alone when its peer closes later, twenty times over', {
  timeout: 60_000,
}, async (t) => {
  const run = await fixture(t);
  assert.deepEqual(await run('overlapping', 20), [...Array(20).fill('TLSv1.2'), 'still here']);
});

test('a TLS listener accepts every client that finished its handshake, also when connections closed on one side end on the other while it shakes hands', {
  timeout: 60_000,
}, async (t) => {
  const run = await fixture(t);
  const round = ['dialled TLSv1.3', 'accepted TLSv1.3'];
  assert.deepEqual(await run('listening', 20), Array(20).fill(round).flat());
});
