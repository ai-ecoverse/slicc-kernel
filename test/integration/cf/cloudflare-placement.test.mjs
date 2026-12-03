import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PACKAGE, timedwaitsWasm, WAIT_MS } from './async-waits/timedwaits.mjs';
import {
  client,
  deployedAt,
  REPO,
  skipLocally,
  startDev,
  until,
} from './cloudflare-fixture/dev.mjs';
import { uploadFiles, uploadTree } from './cloudflare-fixture/upload.mjs';
import { leb, named, section } from './message-wasm.mjs';

const config = fileURLToPath(new URL('./cloudflare-fixture/wrangler.json', import.meta.url));
const MODULES = join(REPO, 'node_modules/@ai-ecoverse');
const EARLY_MS = 16;
const programs = (path) => path === 'package.json' || path === 'bin' || path.startsWith('bin/');
const deployed = Boolean(process.env.SLICC_CF_FIXTURE_URL);
let dev;
let processHost;

const wall = async (work) => {
  const started = performance.now();
  const value = await work();
  return { ms: Math.round(performance.now() - started), value };
};

async function kernel(boot = {}) {
  const call = client(dev);
  assert.equal((await call('/kernel/boot', { persist: true, ...boot })).status, 200);
  for (const name of ['wasm-bash', 'wasm-coreutils']) {
    await uploadTree(call, join(MODULES, name), `/node_modules/@ai-ecoverse/${name}`, programs);
  }
  await call('/kernel/file-write', { path: '/root/f', data: 'line\n'.repeat(100) });
  const run = (script) => call('/kernel/run', { argv: ['bash', '-c', script] });
  return { call, run };
}

function waitsOf(reads, stamps, pattern) {
  const after = [];
  for (const [, text, seen] of stamps) {
    for (const line of text.split(/\r?\n/)) if (pattern.test(line)) after.push(seen);
  }
  const out = [];
  for (let i = 1; i < after.length; i++) {
    if (after[i] < reads.length) out.push(reads[after[i]] - reads[after[i - 1]]);
  }
  return out;
}

const shown = (r) => ({ status: r.status, stdout: r.stdout, stderr: r.stderr });
const pipeline = (stages) =>
  `cd /root; cat f ${'| cat '.repeat(stages - 1)}> out${stages}; wc -l < out${stages}`;

before(async () => {
  processHost = (await import(join(REPO, 'dist/cloudflare-sources.js')).catch(() => ({})))
    .PROCESS_SOURCE;
  if (!processHost) return;
  dev = await startDev(config, {
    remote: await deployedAt(process.env.SLICC_CF_FIXTURE_URL),
  });
});

after(async () => {
  await dev?.stop?.();
});

const skipped = (t) =>
  skipLocally(t, processHost ? dev.skip : 'dist/async-process.js is not built yet (workstream B2)');

const SECOND_PAGES = 640;

function twoMemories() {
  const ready = [...new TextEncoder().encode('ready\n')];
  const data = [
    32,
    0,
    0,
    0,
    ready.length,
    0,
    0,
    0,
    48,
    0,
    0,
    0,
    1,
    0,
    0,
    0,
    ...new Array(16).fill(0),
    ...ready,
  ];
  const call = (fn, iov) => [0x41, fn === 0 ? 1 : 0, 0x41, iov, 0x41, 1, 0x41, 16, 0x10, fn, 0x1a];
  const body = [0, ...call(0, 0), ...call(1, 8), 0x0b];
  return new Uint8Array([
    0x00,
    0x61,
    0x73,
    0x6d,
    1,
    0,
    0,
    0,
    ...section(1, [2, 0x60, 4, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f, 0x60, 0, 0]),
    ...section(2, [
      2,
      ...named('wasi_snapshot_preview1'),
      ...named('fd_write'),
      0,
      0,
      ...named('wasi_snapshot_preview1'),
      ...named('fd_read'),
      0,
      0,
    ]),
    ...section(3, [1, 1]),
    ...section(5, [2, 0, 1, 0, ...leb(SECOND_PAGES)]),
    ...section(7, [2, ...named('memory'), 2, 0, ...named('_start'), 0, 2]),
    ...section(10, [1, ...leb(body.length), ...body]),
    ...section(11, [1, 0, 0x41, 0, 0x0b, ...leb(data.length), ...data]),
  ]);
}

const TWO_MEMORIES = {
  name: 'twomem',
  slicc: { abi: 'wasi', commands: { twomem: { wasm: 'bin/twomem.wasm' } } },
};

describe('placing processes by isolate memory', { concurrency: false }, () => {
  test('10- and 16-stage pipelines spread over isolates of one image', async (t) => {
    if (skipped(t)) return;
    const { call, run } = await kernel();
    for (const stages of [10, 16]) {
      const r = await wall(() => run(pipeline(stages)));
      assert.deepEqual(shown(r.value), { status: 0, stdout: '100\n', stderr: '' });
      t.diagnostic(`${stages} stages: ${r.ms} ms`);
    }
    const stats = await call('/kernel/stats', {});
    assert.ok(stats.peakShards >= 2, JSON.stringify(stats));
    assert.ok(stats.peak <= 8, JSON.stringify(stats));
    t.diagnostic(`at most ${stats.peakShards} isolates for one image, ${stats.peak} in flight`);
  });

  test('30 background jobs all print', async (t) => {
    if (skipped(t)) return;
    const { run } = await kernel();
    const r = await wall(() => run('for i in $(seq 30); do (sleep 1; echo $i) & done; wait'));
    assert.equal(r.value.status, 0, JSON.stringify(r.value).slice(0, 500));
    const printed = r.value.stdout
      .trim()
      .split('\n')
      .map(Number)
      .sort((a, b) => a - b);
    assert.deepEqual(
      printed,
      Array.from({ length: 30 }, (_, i) => i + 1)
    );
    t.diagnostic(`30 background jobs: ${r.ms} ms`);
  });

  test('a small budget moves fork children to another isolate, which pulls the snapshot', async (t) => {
    if (skipped(t)) return;
    const { call, run } = await kernel({ memory: 40 * 2 ** 20 });
    const r = await run('for i in 1 2 3; do (sleep 0.3; echo $i) & done; wait; (echo sub)');
    assert.equal(r.status, 0, JSON.stringify(r));
    assert.deepEqual(r.stdout.trim().split('\n').sort(), ['1', '2', '3', 'sub']);
    const forks = await until(async () => {
      const now = await call('/kernel/forks', {});
      return now.held === 0 ? now : undefined;
    });
    assert.ok(forks.fetched > 0, JSON.stringify(forks));
    assert.ok((await call('/kernel/stats', {})).peakShards >= 2);
  });

  test('an isolate that outgrows its limit loses its processes, and the rest carry on', async (t) => {
    if (skipped(t)) return;
    const { call, run } = await kernel();
    const { id } = await call('/kernel/terminal', { argv: ['sleep', '3'] });
    const size = deployed ? 200_000_000 : 20_000_000;
    const big = await run(`x=$(head -c ${size} /dev/zero | tr "\\0" a); echo \${#x}`);
    if (deployed) {
      assert.equal(big.status, 70, JSON.stringify(big).slice(0, 500));
      assert.match(big.stderr, /exceeded memory limit/);
    } else {
      assert.equal(big.stdout, `${size}\n`, JSON.stringify(big).slice(0, 500));
    }
    const sleeper = await until(async () => (await call('/kernel/output', { id })).ended, {
      timeoutMs: 30_000,
    });
    assert.equal(sleeper.status, 0);
    const after = await run(pipeline(3));
    assert.deepEqual(shown(after), { status: 0, stdout: '100\n', stderr: '' });
    t.diagnostic(`the large substitution ended with status ${big.status}`);
  });

  test('a program with a second, unexported memory stays counted at both memories after it reports its first (#2228)', async (t) => {
    if (skipped(t)) return;
    const { call } = await kernel();
    const bytes = twoMemories();
    assert.ok(WebAssembly.validate(bytes));
    await uploadFiles(call, [
      ['/node_modules/twomem/package.json', JSON.stringify(TWO_MEMORIES)],
      ['/node_modules/twomem/bin/twomem.wasm', bytes],
    ]);
    const { id } = await call('/kernel/terminal', { argv: ['twomem'] });
    await until(async () => (await call('/kernel/output', { id })).out.includes('ready'), {
      timeoutMs: 30_000,
    });
    const { placement } = await call('/kernel/forks', {});
    const used = Object.values(placement).map((shard) => shard.used);
    await call('/kernel/write', { id, data: 'x\n' });
    const done = await until(
      async () => (await call('/kernel/output', { id })).ended ?? undefined,
      {
        timeoutMs: 30_000,
      }
    );
    assert.equal(done.status, 0, JSON.stringify(done));
    assert.equal(used.length, 1, JSON.stringify(placement));
    assert.ok(used[0] >= (SECOND_PAGES + 1) / 16, `the shard counts ${used[0]} MiB`);
  });
});

describe('sleeping in a Dynamic Worker', { concurrency: false }, () => {
  test('sleep 1 between lines never ends early', async (t) => {
    if (skipped(t)) return;
    const clock = process.env.SLICC_CF_NO_CLOCK === undefined;
    const { call } = await kernel({ clock });
    const rounds = Number(process.env.SLICC_CF_SLEEP_ROUNDS ?? 1);
    const totals = [];
    const gaps = [];
    const waits = [];
    for (let round = 0; round < rounds; round++) {
      await call('/kernel/clock-reads', {});
      const started = performance.now();
      const { id } = await call('/kernel/terminal', {
        argv: [
          'bash',
          '-c',
          `${process.env.SLICC_CF_SLEEP_BEFORE ?? ''}for i in 1 2 3 4; do echo $i; sleep 1; done`,
        ],
      });
      const done = await until(
        async () => {
          const output = await call('/kernel/output', { id });
          return output.ended ? output : undefined;
        },
        { timeoutMs: 30_000, everyMs: 50 }
      );
      totals.push(Math.round(performance.now() - started));
      assert.equal(done.ended.status, 0);
      const lines = [];
      for (const [at, text] of done.stamps) {
        for (const line of text.split(/\r?\n/)) if (/^[1-4]$/.test(line)) lines.push([at, line]);
      }
      assert.deepEqual(
        lines.map(([, line]) => line),
        ['1', '2', '3', '4']
      );
      for (let i = 1; i < lines.length; i++) gaps.push(lines[i][0] - lines[i - 1][0]);
      if (clock) {
        const { reads } = await call('/kernel/clock-reads', {});
        waits.push(...waitsOf(reads, done.stamps, /^[1-4]$/));
      }
    }
    t.diagnostic(
      `totals ${totals.join(' ')} ms; gaps ${Math.min(...gaps)}..${Math.max(...gaps)} ms`
    );
    if (clock) t.diagnostic(`kernel waits ${Math.min(...waits)}..${Math.max(...waits)} ms`);
    for (const total of totals) assert.ok(total >= 4000, `a round took ${total} ms`);
    for (const wait of clock ? waits : gaps) {
      assert.ok(wait >= 1000 - EARLY_MS, `a wait of ${wait} ms`);
    }
  });

  test('a WASI futex_wait and sigtimedwait with a timeout never end early', async (t) => {
    if (skipped(t)) return;
    const clock = process.env.SLICC_CF_NO_CLOCK === undefined;
    const { call } = await kernel({ clock });
    await uploadFiles(call, [
      ['/node_modules/timedwaits/package.json', JSON.stringify(PACKAGE)],
      ['/node_modules/timedwaits/bin/timedwaits.wasm', await timedwaitsWasm()],
    ]);
    const rounds = Number(process.env.SLICC_CF_SLEEP_ROUNDS ?? 1);
    const gaps = [];
    const totals = [];
    const reported = [];
    for (let round = 0; round < rounds; round++) {
      const started = performance.now();
      const { id } = await call('/kernel/terminal', { argv: ['timedwaits'] });
      const done = await until(
        async () => {
          const output = await call('/kernel/output', { id });
          return output.ended ? output : undefined;
        },
        { timeoutMs: 30_000, everyMs: 50 }
      );
      totals.push(Math.round(performance.now() - started));
      assert.equal(done.ended.status, 0, JSON.stringify(done).slice(0, 500));
      const lines = [];
      for (const [at, text] of done.stamps) {
        for (const line of text.split(/\r?\n/)) {
          const m = /^(futex|sigwait) (\d+) (\d+) (\d+)$/.exec(line);
          if (!m) continue;
          const ok =
            (m[1] === 'futex' && m[3] === '0' && m[4] === '0') ||
            (m[1] === 'sigwait' && m[3] === '6' && m[4] === '0');
          if (!ok) continue;
          lines.push([at, line]);
          reported.push(Number(m[2]));
        }
      }
      assert.equal(lines.length, 8, done.out);
      for (let i = 1; i < lines.length; i++) gaps.push(lines[i][0] - lines[i - 1][0]);
    }
    t.diagnostic(
      `totals ${totals.join(' ')} ms; gaps ${Math.min(...gaps)}..${Math.max(...gaps)} ms; reported ${Math.min(...reported)}..${Math.max(...reported)} ms`
    );
    for (const total of totals)
      assert.ok(total >= 8 * (WAIT_MS - EARLY_MS), `a round took ${total} ms`);
    for (const ms of reported) {
      assert.ok(ms >= WAIT_MS - EARLY_MS, `a wait of ${ms} ms`);
    }
    for (const gap of gaps) {
      assert.ok(gap >= WAIT_MS - EARLY_MS, `a gap of ${gap} ms`);
    }
  });
});
