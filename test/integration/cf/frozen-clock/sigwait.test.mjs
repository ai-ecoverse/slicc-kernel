import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import wabt from 'wabt';
import { client, skipLocally, until } from '../cloudflare-fixture/dev.mjs';
import { uploadFiles } from '../cloudflare-fixture/upload.mjs';

const WAIT_FLOOR_MS = 220;
const ROUNDS = 5;

test('sigtimedwait on a deployed Worker waits 250 ms after pure compute', {
  timeout: 180_000,
}, async (t) => {
  const { SLICC_CF_FIXTURE_URL: url, SLICC_CF_FIXTURE_KEY: key } = process.env;
  if (skipLocally(t, url && key ? undefined : 'the PR staging step deploys the Cloudflare fixture'))
    return;

  const call = client({ url, key });
  const source = await readFile(new URL('./sigwait.wat', import.meta.url), 'utf8');
  const wat = (await wabt()).parseWat('sigwait.wat', source);
  const wasm = wat.toBinary({}).buffer;
  wat.destroy();
  assert.equal((await call('/kernel/boot', { persist: true })).status, 200);
  await uploadFiles(call, [
    [
      '/node_modules/frozenwait/package.json',
      JSON.stringify({
        name: 'frozenwait',
        private: true,
        slicc: { abi: 'wasi', commands: { frozenwait: { wasm: 'bin/frozenwait.wasm' } } },
      }),
    ],
    ['/node_modules/frozenwait/bin/frozenwait.wasm', new Uint8Array(wasm)],
  ]);
  const gaps = [];
  for (let round = 0; round < ROUNDS; round++) {
    const { id } = await call('/kernel/terminal', { argv: ['frozenwait'] });
    const done = await until(
      async () => {
        const output = await call('/kernel/output', { id });
        return output.ended ? output : undefined;
      },
      { timeoutMs: 25_000, everyMs: 50 }
    );
    assert.equal(done.ended.status, 0, JSON.stringify(done));
    const stamps = new Map(done.stamps.map(([at, line]) => [line.trim(), at]));
    const compute = stamps.get('computed') - stamps.get('before');
    const total = stamps.get('timed out') - stamps.get('computed');
    assert.ok(compute >= 200, `expected about 300 ms of compute, measured ${compute} ms`);
    const wait = total - compute;
    t.diagnostic(
      `round ${round + 1}: compute ${compute} ms, compute + wait ${total} ms, wait ${wait} ms`
    );
    gaps.push(wait);
  }
  assert.ok(
    gaps.every((gap) => gap >= WAIT_FLOOR_MS),
    `waits ${gaps.join(', ')} ms, floor ${WAIT_FLOOR_MS} ms`
  );
});
