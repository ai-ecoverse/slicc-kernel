import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { endsWithAnError, FILES, likeNative, MODES } from '../cxx-exceptions.mjs';
import { client, deployedAt, REPO, skipLocally, startDev } from './cloudflare-fixture/dev.mjs';
import { uploadFiles } from './cloudflare-fixture/upload.mjs';

const config = fileURLToPath(new URL('./cloudflare-fixture/wrangler.json', import.meta.url));
const fixture = new URL('../fixtures/cxxthrow/', import.meta.url);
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

test('in a Dynamic Worker, C++ exceptions behave as in a native build (#2816)', {
  timeout: 300_000,
}, async (t) => {
  if (skipLocally(t, processHost ? dev.skip : 'dist/async-process.js is not built yet')) return;
  assert.equal((await call('/kernel/boot', {})).status, 200);
  await uploadFiles(
    call,
    await Promise.all(
      FILES.map(async (file) => [
        `/node_modules/cxxthrow/${file}`,
        await readFile(new URL(file, fixture)),
      ])
    )
  );
  const run = (argv) => call('/kernel/run', { argv });
  for (const mode of MODES) await likeNative(run, mode);
  await endsWithAnError(run, { named: true });
});
