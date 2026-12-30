import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  client,
  deployedAt,
  REPO,
  skipLocally,
  startDev,
  until,
} from './cloudflare-fixture/dev.mjs';
import { uploadTree } from './cloudflare-fixture/upload.mjs';

const config = fileURLToPath(new URL('./cloudflare-fixture/wrangler.json', import.meta.url));
const FIXTURE = join(REPO, 'test/integration/fixtures/killspin');
const programs = (path) =>
  path === 'package.json' || path === 'bin' || path === 'bin/killspin.wasm';
let dev;
let call;

before(async () => {
  dev = await startDev(config, { remote: await deployedAt(process.env.SLICC_CF_FIXTURE_URL) });
  if (!dev.skip) call = client(dev);
});

after(async () => {
  await dev?.stop?.();
});

async function spinning() {
  const { id } = await call('/kernel/terminal', { argv: ['killspin'] });
  const output = () => call('/kernel/output', { id });
  await until(async () => (await output()).out.includes('spinning'), { timeoutMs: 30_000 });
  return {
    async killed() {
      await call('/kernel/signal', { id, signal: 'SIGKILL' });
      return until(async () => (await output()).ended, { timeoutMs: 30_000 });
    },
  };
}

test('in a Dynamic Worker, a killed program that ignores every error leaves the isolate to the next program of its image (#3097)', {
  timeout: 180_000,
}, async (t) => {
  if (skipLocally(t, dev.skip)) return;
  assert.equal((await call('/kernel/boot', {})).status, 200);
  await uploadTree(call, FIXTURE, '/node_modules/killspin', programs);
  for (const nth of ['first', 'second', 'third']) {
    const program = await spinning();
    assert.deepEqual(await program.killed(), { status: 137, signal: 'SIGKILL' }, nth);
  }
});
