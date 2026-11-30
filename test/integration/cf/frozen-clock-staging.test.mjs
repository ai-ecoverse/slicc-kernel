import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import wabt from 'wabt';
import { stagingAccess } from '../../../tools/staging-key.mjs';
import { client, skipLocally, until } from './cloudflare-fixture/dev.mjs';
import { uploadFiles } from './cloudflare-fixture/upload.mjs';

const WAIT_FLOOR_MS = 220;
const COMPUTE_FLOOR_MS = 200;
const ROUNDS = 5;
const NAME = 'sigtimedwait on a deployed Worker waits 250 ms after pure compute';

const staging = await stagingAccess(process.env);
const url = staging?.fixture;
const key = staging?.key;

function line(stamps, text) {
  const found = stamps.find(([, written]) => written.trim() === text);
  assert.ok(found, `no "${text}" line in ${JSON.stringify(stamps)}`);
  const [at, , reads] = found;
  return { at, reads };
}

async function round(call) {
  const { id } = await call('/kernel/terminal', { argv: ['frozenwait'] });
  const done = await until(
    async () => {
      const output = await call('/kernel/output', { id });
      return output.ended ? output : undefined;
    },
    { timeoutMs: 25_000, everyMs: 50 }
  );
  assert.equal(done.ended.status, 0, JSON.stringify(done));
  const { reads } = await call('/kernel/clock-reads');
  const before = line(done.stamps, 'before');
  const computed = line(done.stamps, 'computed');
  const timedOut = line(done.stamps, 'timed out');
  assert.ok(
    timedOut.reads > computed.reads,
    `the wait read no kernel clock: ${JSON.stringify(done.stamps)}`
  );
  const armed = reads[computed.reads];
  return {
    between: computed.at - before.at,
    compute: armed - computed.at,
    wait: timedOut.at - armed,
  };
}

if (process.env.GITHUB_EVENT_NAME === 'merge_group') {
  test(NAME, {
    skip: 'the merge queue deploys no fixture: tools/cf-staging.mjs deploys one for a pull request',
  });
} else if (!staging) {
  test(NAME, { skip: 'the staging deploy is paused in ci.yml: no STAGING_URL' });
} else if (staging.fail) {
  test(NAME, () => assert.fail(staging.fail));
} else if (staging.skip) {
  test(NAME, { skip: staging.skip });
} else {
  test(NAME, { timeout: 180_000 }, async (t) => {
    const why = 'no fixture in STAGING_URL: tools/cf-staging.mjs deploys one for a pull request';
    if (skipLocally(t, url && key ? undefined : why)) return;
    const call = client({ url, key });
    let answer;
    await until(
      async () => {
        answer = await call('/ready').catch((error) => ({ thrown: String(error) }));
        return answer.status === 404 && answer.error === 'unknown route';
      },
      { timeoutMs: 90_000, everyMs: 1000 }
    ).catch(() => assert.fail(`the fixture at ${url} is not ready: ${JSON.stringify(answer)}`));
    const source = await readFile(new URL('./frozen-clock/sigwait.wat', import.meta.url), 'utf8');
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
    const rounds = [];
    for (let n = 1; n <= ROUNDS; n++) {
      const measured = await round(call);
      t.diagnostic(
        `round ${n}: ${measured.between} ms from "before" to "computed", ${measured.compute} ms from "computed" into sigtimedwait, ${measured.wait} ms in it`
      );
      rounds.push(measured);
    }
    const computes = rounds.map(({ compute }) => compute);
    const waits = rounds.map(({ wait }) => wait);
    assert.ok(
      computes.every((compute) => compute >= COMPUTE_FLOOR_MS),
      `computes before the wait ${computes.join(', ')} ms, floor ${COMPUTE_FLOOR_MS} ms`
    );
    assert.ok(
      waits.every((wait) => wait >= WAIT_FLOOR_MS),
      `waits ${waits.join(', ')} ms, floor ${WAIT_FLOOR_MS} ms`
    );
  });
}
