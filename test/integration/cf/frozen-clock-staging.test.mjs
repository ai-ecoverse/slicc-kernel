import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import wabt from 'wabt';
import { stagingAccess } from '../../../tools/staging-key.mjs';
import { client, skipLocally, until } from './cloudflare-fixture/dev.mjs';
import { uploadFiles } from './cloudflare-fixture/upload.mjs';

const WAIT_FLOOR_MS = 220;
const ROUNDS = 5;
const NAME = 'sigtimedwait on a deployed Worker waits 250 ms after pure compute';
const COMPUTED = /^computed$/;
const TIMED_OUT = /^timed out ([0-9a-f]{16}) ([0-9a-f]{16}) ([0-9a-f]{16})$/;

const staging = await stagingAccess(process.env);
const url = staging?.fixture;
const key = staging?.key;

function line(stamps, wanted) {
  const found = stamps.find(([, written]) => wanted.test(written.trim()));
  assert.ok(found, `no ${wanted} line in ${JSON.stringify(stamps)}`);
  const [at, written, reads] = found;
  return { at, reads, fields: written.trim().match(wanted).slice(1) };
}

function checksumHere(wasm) {
  let memory;
  const writes = [];
  const decoder = new TextDecoder();
  const { exports } = new WebAssembly.Instance(new WebAssembly.Module(wasm), {
    wasi_snapshot_preview1: {
      fd_write(fd, iovs) {
        const view = new DataView(memory.buffer);
        const at = view.getUint32(iovs, true);
        const bytes = new Uint8Array(memory.buffer, at, view.getUint32(iovs + 4, true));
        writes.push([0, decoder.decode(bytes), 0]);
        return 0;
      },
      clock_time_get: () => 0,
    },
    slicc: { sigmask_set: () => 0, sigwait: () => 6 },
  });
  memory = exports.memory;
  exports._start();
  return line(writes, TIMED_OUT).fields[0];
}

async function round(call, checksum) {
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
  const computed = line(done.stamps, COMPUTED);
  const timedOut = line(done.stamps, TIMED_OUT);
  assert.ok(
    timedOut.reads > computed.reads,
    `the wait read no kernel clock: ${JSON.stringify(done.stamps)}`
  );
  const [sum, started, entered] = timedOut.fields;
  assert.equal(
    sum,
    checksum,
    `the compute before sigtimedwait gave ${sum}, the same program run here ${checksum}`
  );
  const armed = reads[computed.reads];
  const ns = (hex) => BigInt(`0x${hex}`);
  return {
    moved: Number(ns(entered) - ns(started)) / 1e6,
    lag: armed - Number(ns(entered) / 1_000_000n),
    wait: timedOut.at - armed,
  };
}

if (process.env.GITHUB_EVENT_NAME === 'merge_group') {
  test(NAME, {
    skip: 'the merge queue deploys no fixture: tools/cf-staging.mjs deploys one for a pull request',
  });
} else if (staging?.fail) {
  test(NAME, () => assert.fail(staging.fail));
} else if (staging?.skip) {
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
    const checksum = checksumHere(wasm);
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
      const measured = await round(call, checksum);
      t.diagnostic(
        `round ${n}: the guest's clock moved ${measured.moved} ms across its compute and lagged the kernel's by ${measured.lag} ms as it entered sigtimedwait, which waited ${measured.wait} ms`
      );
      rounds.push(measured);
    }
    const waits = rounds.map(({ wait }) => wait);
    const moved = rounds.map((measured) => measured.moved);
    assert.ok(
      waits.every((wait) => wait >= WAIT_FLOOR_MS),
      `waits ${waits.join(', ')} ms, floor ${WAIT_FLOOR_MS} ms`
    );
    assert.ok(
      moved.every((ms) => ms === 0),
      `the guest's clock moved ${moved.join(', ')} ms across its compute: the row needs the clock of a deployed Worker, which stands still while code computes`
    );
  });
}
