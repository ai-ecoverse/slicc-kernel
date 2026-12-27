import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { client, deployedAt, REPO, skipLocally, startDev } from './cloudflare-fixture/dev.mjs';
import { uploadTree } from './cloudflare-fixture/upload.mjs';

const config = fileURLToPath(new URL('./cloudflare-fixture/wrangler.json', import.meta.url));
const programs = (path) => path === 'package.json' || path === 'bin' || path.startsWith('bin/');
const TREES = [
  ['node_modules/@ai-ecoverse/wasm-bash', '/node_modules/@ai-ecoverse/wasm-bash'],
  ['node_modules/@ai-ecoverse/wasm-coreutils', '/node_modules/@ai-ecoverse/wasm-coreutils'],
  ['test/integration/fixtures/emhost', '/node_modules/emhost'],
];
let dev;
let call;
let processHost;

before(async () => {
  processHost = (await import(join(REPO, 'dist/cloudflare-sources.js')).catch(() => ({})))
    .PROCESS_SOURCE;
  if (!processHost) return;
  dev = await startDev(config, { remote: await deployedAt(process.env.SLICC_CF_FIXTURE_URL) });
  if (dev.skip) return;
  call = client(dev);
});

after(async () => {
  await dev?.stop?.();
});

test('in a Dynamic Worker, an Emscripten program mounts, asks for fstatfs, runs commands and connects sockets (#2844)', {
  timeout: 300_000,
}, async (t) => {
  if (skipLocally(t, processHost ? dev.skip : 'dist/async-process.js is not built yet')) return;
  assert.equal((await call('/kernel/boot', {})).status, 200);
  for (const [from, to] of TREES) await uploadTree(call, join(REPO, from), to, programs);
  const said = async (script) => {
    const r = await call('/kernel/run', { argv: ['bash', '-c', `cd /tmp; ${script}`] });
    return r.stdout;
  };
  assert.equal(await said("mkdir m; emhost mount none m tmpfs 0 ''; echo x > m/f"), '0\n');
  const [named, open] = (await said('emhost usage m/f keep')).split('\n');
  assert.match(named, /^path 4096 /);
  assert.equal(open.replace('fd', 'path'), named);
  assert.equal(
    await said("emhost umount m 0; ls m; emhost mount none /proc tmpfs 0 ''"),
    '0\n10\n'
  );
  assert.equal(
    await said("A=1 emhost system 'echo $A $B; exit 3' B=2; emhost system 'kill -9 $$'"),
    '1 2\nstatus 300\nstatus 9\n'
  );
  assert.equal(await said('emhost talk unix /var/run/nscd/socket'), 'connect errno 44\n');
});
