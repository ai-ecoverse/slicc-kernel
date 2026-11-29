import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { client, REPO, startDev, until } from '../cloudflare-fixture/dev.mjs';
import { uploadFiles, uploadTree } from '../cloudflare-fixture/upload.mjs';
import { files, MODES, measured, WAIT_MS } from './frozenwaits.mjs';

const config = fileURLToPath(new URL('../cloudflare-fixture/wrangler.json', import.meta.url));
const MODULES = join(REPO, 'node_modules/@ai-ecoverse');
const programs = (path) => path === 'package.json' || path === 'bin' || path.startsWith('bin/');
const ROUNDS = Number(process.env.SLICC_CF_PROBE_ROUNDS ?? 5);
const TARGET_MS = 300;

const remote = { url: process.env.SLICC_CF_FIXTURE_URL, key: process.env.SLICC_CF_FIXTURE_KEY };

test('probe #1927: timed waits after compute with no I/O on a deployed Dynamic Worker', {
  timeout: 900_000,
  skip: remote.url ? false : 'no SLICC_CF_FIXTURE_URL',
}, async (t) => {
  const dev = await startDev(config, { remote });
  const call = client(dev);
  assert.equal((await call('/kernel/boot', { persist: true })).status, 200);
  for (const name of ['wasm-bash', 'wasm-coreutils']) {
    await uploadTree(call, join(MODULES, name), `/node_modules/@ai-ecoverse/${name}`, programs);
  }
  await uploadFiles(call, await files());
  const once = async (mode, count) => {
    const argv =
      mode === MODES.pipe
        ? ['bash', '-c', `sleep 3 | frozenwaits ${mode} ${count}`]
        : ['frozenwaits', mode, String(count)];
    await call('/kernel/syscalls', {});
    const { id } = await call('/kernel/terminal', { argv });
    const done = await until(
      async () => {
        const output = await call('/kernel/output', { id });
        return output.ended ? output : undefined;
      },
      { timeoutMs: 60_000, everyMs: 50 }
    );
    assert.equal(done.ended.status, 0, JSON.stringify(done).slice(0, 800));
    const got = measured(done.stamps);
    assert.ok(got, JSON.stringify(done).slice(0, 800));
    const { calls } = await call('/kernel/syscalls', {});
    const { stampC, ...rest } = got;
    const after = calls.filter(([at]) => at >= stampC);
    return {
      ...rest,
      selects: after.filter(([, , op]) => op === 'fd-select').length,
      callsAt: after
        .map(([at, , op]) => `${op === 'fd-select' ? 's' : 'w'}${at - stampC}`)
        .join(','),
    };
  };
  let count = 100_000_000;
  const calibration = [];
  for (let i = 0; i < 3; i++) {
    const got = await once(MODES.none, count);
    calibration.push({ count, computeGap: got.computeGap, ownFirst: got.ownFirst });
    count = Math.max(1, Math.round((count * TARGET_MS) / Math.max(1, got.computeGap)));
  }
  t.diagnostic(`calibration ${JSON.stringify(calibration)}; count ${count}`);
  const rows = [];
  for (const [name, mode] of Object.entries(MODES)) {
    for (let round = 0; round < ROUNDS; round++) {
      const got = await once(mode, count);
      const row = { name, round, ...got, wait: got.waitGap - got.computeGap };
      rows.push(row);
      t.diagnostic(JSON.stringify(row));
    }
  }
  const lines = [
    `count ${count}; calibration ${JSON.stringify(calibration)}`,
    '',
    '| mode | round | compute gap | compute+wait gap | wait | own compute 1 | own compute 2 | own op | errno | extra | selects | kernel calls after c | trips |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...rows.map(
      (r) =>
        `| ${r.name} | ${r.round} | ${r.computeGap} | ${r.waitGap} | ${r.wait} | ${r.ownFirst} | ${r.ownCompute} | ${r.ownOp} | ${r.errno} | ${r.extra} | ${r.selects} | ${r.callsAt} | ${r.trips ?? ''} |`
    ),
  ];
  console.log(lines.join('\n'));
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
  }
  for (const name of Object.keys(MODES)) {
    const waits = rows.filter((r) => r.name === name).map((r) => r.wait);
    t.diagnostic(`${name}: waits ${waits.join(' ')} ms (asked ${WAIT_MS})`);
  }
});
