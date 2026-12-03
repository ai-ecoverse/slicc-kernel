import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';

const LEDGER = 'slicc-kernel.test.tls-context-owners';
const ENGINE = '/node_modules/@ai-ecoverse/wasm-tls-engine/dist';

const GLUE = `export default async function () {
  const HEAPU8 = new Uint8Array(1 << 22);
  let top = 16;
  let next = 0x100000;
  const owners = new Map();
  globalThis[Symbol.for(${JSON.stringify(LEDGER)})] = owners;
  const own = (kind) => {
    const id = next++;
    owners.set(id, { kind, frees: 0 });
    return id;
  };
  const free = (id) => {
    owners.get(id).frees++;
  };
  return {
    HEAPU8,
    _malloc: (n) => {
      const at = top;
      top += (n + 16) & ~15;
      return at;
    },
    _free: () => {},
    _tls_last_error: () => -1,
    _tls_strerror: () => 0,
    _tls_server_new: () => 0,
    _tls_server_select: () => 0,
    _tls_server_select2: () => 0,
    _tls_client_new: () => 0,
    _tls_leaf_import: () => own('leaf'),
    _tls_leaf_free: free,
    _tls_ca_new: () => own('ca'),
    _tls_ca_add_der: () => 0,
    _tls_ca_add_bundle: (id) => {
      owners.get(id).kind = 'roots';
      return 1;
    },
    _tls_ca_free: free,
  };
}
`;

const PACKAGE = JSON.stringify({
  name: 'tlsctx',
  slicc: { commands: { tlsctx: { abi: 'js', module: 'bin/tlsctx.mjs' } } },
});

const PROGRAM = `export default async function main(ctx) {
  const own = { cert: new Uint8Array([0x30, 1]), key: 'synthetic' };
  const shapes = [{}, { ca: new Uint8Array([0x30, 2]) }, { requestCert: true }];
  const code = (p) => p.then(() => 'ok', (e) => e.code);
  const held = [];
  let full;
  while (!full) {
    try {
      held.push((await ctx.open('/dev/null', { read: true })).fd);
    } catch (e) {
      full = e.code;
    }
  }
  const refused = [];
  for (const shape of shapes) refused.push(await code(ctx.net.tlsContext({ ...own, ...shape })));
  const still = await code(ctx.open('/dev/null', { read: true }));
  const freed = held[held.length - 1];
  await ctx.close(freed);
  const made = [];
  for (const shape of shapes) {
    const context = await ctx.net.tlsContext({ ...own, ...shape });
    made.push(context.fd === freed);
    await context.close();
  }
  ctx.write(1, JSON.stringify({ full, refused, still, made }) + '\\n');
  return 0;
}
`;

test('a tls context refused for a full fd table is EMFILE, leaves the table as it was, and frees its leaf and its own ca store once each, never the shared roots; the next context takes the freed descriptor and frees once on close (#2381)', {
  timeout: 120_000,
}, async (t) => {
  const kernel = await createNodeKernel({ users: 'off' });
  t.after(() => kernel.terminate());
  await kernel.writeFile(`${ENGINE}/slicc-tls-engine.mjs`, GLUE);
  await kernel.writeFile(`${ENGINE}/slicc-tls-engine.wasm`, new Uint8Array([0, 97, 115, 109]));
  await kernel.writeFile(`${ENGINE}/roots.der`, new Uint8Array([0x30, 0]));
  await kernel.writeFile('/node_modules/tlsctx/package.json', PACKAGE);
  await kernel.writeFile('/node_modules/tlsctx/bin/tlsctx.mjs', PROGRAM);
  const r = await kernel.run(['tlsctx'], { cwd: '/' });
  assert.equal(r.stderr, '');
  assert.deepEqual(JSON.parse(r.stdout), {
    full: 'EMFILE',
    refused: ['EMFILE', 'EMFILE', 'EMFILE'],
    still: 'EMFILE',
    made: [true, true, true],
  });
  const owners = [...globalThis[Symbol.for(LEDGER)].values()];
  const of = (kind) => owners.filter((o) => o.kind === kind).map((o) => o.frees);
  assert.deepEqual(of('leaf'), [1, 1, 1, 1, 1, 1]);
  assert.deepEqual(of('ca'), [1, 1]);
  assert.deepEqual(of('roots'), [0]);
});
