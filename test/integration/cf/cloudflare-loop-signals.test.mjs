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
const FIXTURE = join(REPO, 'test/integration/fixtures/loopsig');
const programs = (path) => path === 'package.json' || path === 'bin' || path === 'bin/loopsig.wasm';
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

const skipped = (t) =>
  skipLocally(t, processHost ? dev.skip : 'dist/async-process.js is not built yet (workstream B2)');

async function boot(options) {
  assert.equal((await call('/kernel/boot', options)).status, 200);
  await uploadTree(call, FIXTURE, '/node_modules/loopsig', programs);
}

async function alarmed(command) {
  const { id } = await call('/kernel/terminal', { argv: [command, 'alarm'] });
  const done = await until(
    async () => {
      const output = await call('/kernel/output', { id });
      return output.ended ? output : undefined;
    },
    { timeoutMs: 30_000, everyMs: 100 }
  ).catch(async () => {
    await call('/kernel/signal', { id, signal: 'SIGKILL' });
    return { ended: 'still running after 30 s', out: '' };
  });
  return { ended: done.ended, out: done.out.replaceAll('\r\n', '\n') };
}

test('in a Dynamic Worker, a caught SIGALRM ends a WASIX loop that makes no WASI calls when its package opts in with loopSignals, and the loopSignals kernel option covers a package that does not (#2730)', {
  timeout: 300_000,
}, async (t) => {
  if (skipped(t)) return;
  await boot({});
  assert.deepEqual(await alarmed('loopsig'), {
    ended: { status: 0 },
    out: 'the loop ended on signal 14\n',
  });
  await boot({ loopSignals: true });
  assert.deepEqual(await alarmed('loopsig-plain'), {
    ended: { status: 0 },
    out: 'the loop ended on signal 14\n',
  });
});
