import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { client, startDev } from './cloudflare-fixture/dev.mjs';
import { uploadFiles } from './cloudflare-fixture/upload.mjs';

const fixture = new URL('../fixtures/hostcall/', import.meta.url);
const config = fileURLToPath(new URL('./cloudflare-fixture/wrangler.json', import.meta.url));

test('only an ordinary DO with a declared link facade receives stamped WASI socket traffic', async (t) => {
  const dev = await startDev(config);
  assert.ok(!dev.skip, dev.skip);
  t.after(() => dev.stop());
  const files = await Promise.all(
    ['package.json', 'bin/hostcall.wasm', 'host/hostcall-host.mjs'].map(async (name) => [
      `/node_modules/hostcall/${name}`,
      await readFile(new URL(name, fixture)),
    ])
  );
  const call = client(dev);
  for (const enabled of [false, true]) {
    assert.equal((await call('/kernel/boot', { linkFixture: enabled })).status, 200);
    await uploadFiles(call, files);
    const result = await call('/kernel/run', { argv: ['hostcall', '{"op":"link"}'] });
    assert.equal(result.status, 0, JSON.stringify(result));
    assert.deepEqual(JSON.parse(result.stdout), {
      ok: true,
      value: enabled ? { address: 'tcp://127.0.0.1:7400', received: 'link:enforce:0:hello' } : null,
    });
  }
  const refused = await call('/kernel/boot', { linkFixture: true, leaseFixture: true });
  assert.notEqual(refused.status, 200, 'dedicated boot must not accept even a trusted link facade');
});
