import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, ok } from './kernel.mjs';

const chrome = await launch();
after(() => chrome.close());

const SIZE = 29_000;
const WARM = 10;
const BLOCK = 50;
const ROUNDS = 4;
const PATHS = ['copy', 'symlink', 'proxy'];
const STORE = '/home/cc/store';
const QUIET = { ms: 150, cap: 5000 };
const EEXIST = 20;
const WRITTEN = 'written through the copy';
const PHYSICAL = [
  'dir.getFileHandle+create',
  'file.createWritable',
  'writable.write',
  'writable.close',
];

const control = (page, what) =>
  page.evaluate(
    (w) =>
      new Promise((resolve, reject) => {
        const channel = new BroadcastChannel('copy-cost');
        const id = crypto.randomUUID();
        const timer = setTimeout(() => {
          channel.close();
          reject(new Error(`the kernel worker did not answer ${Object.keys(w).join(' ')}`));
        }, 120_000);
        channel.onmessage = ({ data }) => {
          if (data?.id !== id) return;
          clearTimeout(timer);
          channel.close();
          if (data.error) reject(new Error(data.error));
          else resolve(data);
        };
        channel.postMessage({ ...w, id });
      }),
    what
  );

const digests = (page, paths) =>
  page.evaluate(async (list) => {
    const out = [];
    for (const path of list) {
      const parts = path.split('/').filter(Boolean);
      const name = parts.pop();
      let dir = await navigator.storage.getDirectory();
      for (const part of parts) dir = await dir.getDirectoryHandle(part);
      const file = await (await dir.getFileHandle(name)).getFile();
      const digest = new Uint8Array(
        await crypto.subtle.digest('SHA-256', await file.arrayBuffer())
      );
      out.push(
        `${file.size}:${Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('')}`
      );
    }
    return out;
  }, paths);

const round = (x) => Math.round(x * 1000) / 1000;

const rounded = (_, v) => (typeof v === 'number' ? round(v) : v);

const quantile = (xs, q) => {
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
};

const merge = (tables) => {
  const out = {};
  for (const table of tables)
    for (const [kind, [n, ms]] of Object.entries(table)) {
      const row = (out[kind] ??= [0, 0]);
      row[0] += n;
      row[1] += ms;
    }
  return out;
};

const perFile = (table, n) =>
  Object.fromEntries(
    Object.entries(table)
      .sort(([, a], [, b]) => b[1] - a[1])
      .map(([kind, [count, ms]]) => [kind, [round(count / n), round(ms / n)]])
  );

function summarize(blocks, path) {
  const mine = blocks.filter((b) => b.path === path);
  const n = mine.reduce((a, b) => a + b.n, 0);
  const ms = mine.reduce((a, b) => a + b.ms, 0);
  const each = mine.flatMap((b) =>
    path === 'proxy' ? b.times.map((steps) => steps.reduce((a, s) => a + s, 0)) : b.times
  );
  const kernel = mine[0].kernel?.map((_, k) =>
    round(mine.reduce((a, b) => a + b.kernel[k], 0) / n)
  );
  const steps =
    path === 'proxy'
      ? [0, 1, 2].map((k) => round(mine.flatMap((b) => b.times).reduce((a, s) => a + s[k], 0) / n))
      : undefined;
  return {
    n,
    ms: round(ms),
    msPerFile: round(ms / n),
    rounds: mine.map((b) => round(b.ms / b.n)),
    p50: round(quantile(each, 0.5)),
    p90: round(quantile(each, 0.9)),
    max: round(Math.max(...each)),
    ...(kernel ? { kernel } : {}),
    ...(steps ? { steps } : {}),
    ops: perFile(merge(mine.map((b) => b.loop)), n),
    later: perFile(merge(mine.map((b) => b.after)), n),
    quiet: mine.every((b) => b.quiet),
  };
}

test('on the OPFS root, 200 exclusive copies of 29 KB store files are timed against 200 symlinks and 200 clone-shaped creations, with the backing operations of each (#2668)', {
  timeout: 600_000,
}, async (t) => {
  const { page, bash, run } = await booted(chrome, t, {
    users: 'enforce',
    worker: '/count/copy-cost-worker.js',
  });
  await page.evaluate(async () => {
    await window.copyTree('fixtures/clonecost/', 'node_modules/clonecost/', [
      'package.json',
      'host/bench.mjs',
    ]);
    await window.copyTree('fixtures/copytest/', 'node_modules/clonecost/', ['bin/copyhost.wasm']);
  });
  let next = 0;
  const plan = [['warm', WARM], ...Array.from({ length: ROUNDS }, (_, r) => [`r${r}`, BLOCK])].map(
    ([name, n], r) => {
      const first = next;
      next += n;
      return { name, n, first, order: PATHS.map((_, k) => PATHS[(k + r) % PATHS.length]) };
    }
  );
  const total = next;
  const dirs = plan.flatMap(({ name }) => PATHS.map((path) => `/home/cc/${name}/${path}`));
  assert.deepEqual(await bash(`mkdir -p ${STORE} ${dirs.join(' ')}`, { cwd: '/' }), ok());
  const bench = async (kind, to, first, n) => {
    const out = `/dev/shm/cc-${kind}-${first}.json`;
    const env = {
      BENCH_KIND: kind,
      BENCH_FIRST: `${first}`,
      BENCH_N: `${n}`,
      BENCH_SIZE: `${SIZE}`,
      BENCH_OUT: out,
      BENCH_WRITE: WRITTEN,
    };
    const r = await run(['clonecost', 'copy', STORE, to, '644', '1'], { cwd: '/', env });
    assert.deepEqual(r, ok(`copy ${to}: ok\n`));
    return out;
  };
  const report = async (out) => JSON.parse((await run(['cat', out], { cwd: '/' })).stdout);
  await bench('setup', STORE, 0, total);
  const sources = Array.from({ length: total }, (_, i) => `${STORE}/s${i}`);
  await control(page, { seed: { paths: sources } });
  const calibration = await control(page, { calibrate: 2000 });
  const blocks = [];
  for (const { name, n, first, order } of plan) {
    for (const path of order) {
      const to = `/home/cc/${name}/${path}`;
      const before = await control(page, { quiet: QUIET });
      await control(page, { clear: true });
      let seen;
      let out;
      if (path === 'proxy') seen = await control(page, { proxy: { from: STORE, to, first, n } });
      else out = await bench(path, to, first, n);
      const settled = await control(page, { quiet: QUIET });
      if (out) seen = await report(out);
      const { loop, after } = await control(page, {
        take: { from: seen.start, to: seen.end, upto: settled.at },
      });
      blocks.push({
        round: name,
        path,
        n,
        ms: seen.end - seen.start,
        times: seen.times,
        kernel: seen.kernel,
        loop,
        after,
        quiet: before.quiet && settled.quiet,
      });
    }
  }

  const timed = blocks.filter((b) => b.round !== 'warm');
  const summary = Object.fromEntries(PATHS.map((path) => [path, summarize(timed, path)]));
  const copy = summary.copy;
  const physical = PHYSICAL.reduce((a, kind) => a + (copy.ops[kind]?.[1] ?? 0), 0);
  const read = copy.ops['file.getFile']
    ? copy.ops['file.getFile'][1] / copy.ops['file.getFile'][0]
    : 0;
  const gaps = {
    copyMinusProxy: round(copy.msPerFile - summary.proxy.msPerFile),
    copyMinusSymlink: round(copy.msPerFile - summary.symlink.msPerFile),
    physical: round(physical),
    physicalAndRead: round(physical + read),
    physicalShare: round((physical + read) / copy.msPerFile),
  };
  const order = {
    kernel: 'fs calls, OPFS lookups, OPFS requests, meta read and write transactions',
    steps: 'exclusivity probe, uncached read, read-write transaction',
    physical: PHYSICAL,
  };
  console.log(
    `copy-clone-cost summary ${JSON.stringify({ size: SIZE, block: BLOCK, rounds: ROUNDS, warm: WARM, order, calibration, gaps, ...summary }, rounded)}`
  );
  console.log(`copy-clone-cost raw ${JSON.stringify(blocks, rounded)}`);
  for (const path of PATHS) {
    const s = summary[path];
    console.log(
      `copy-clone-cost ${path}: ${s.n} files in ${s.ms} ms, ${s.msPerFile} ms a file (rounds ${s.rounds.join(' ')}, p50 ${s.p50}, p90 ${s.p90})`
    );
  }
  console.log(
    `copy-clone-cost gap a file: copy - proxy ${gaps.copyMinusProxy} ms, copy - symlink ${gaps.copyMinusSymlink} ms, physical ${gaps.physical} ms (${gaps.physicalAndRead} ms with one getFile, ${gaps.physicalShare} of the copy)`
  );

  const copies = sources.map((_, i) => {
    const { name } = plan.find((p) => i >= p.first && i < p.first + p.n);
    return `/home/cc/${name}/copy/f${i}`;
  });
  await control(page, { quiet: QUIET });
  const stored = await digests(page, sources);
  assert.deepEqual(await digests(page, copies), stored);
  assert.ok(
    stored.every((d) => d.startsWith(`${SIZE}:`)),
    stored.find((d) => !d.startsWith(`${SIZE}:`))
  );
  assert.equal(new Set(stored).size, total);

  const [, r0] = plan;
  const again = await report(await bench('again', `/home/cc/${r0.name}/copy`, r0.first, r0.n));
  assert.deepEqual(again.results, Array(r0.n).fill(EEXIST));
  await control(page, { quiet: QUIET });
  const written = `${WRITTEN.length}:${createHash('sha256').update(WRITTEN).digest('hex')}`;
  assert.deepEqual(await digests(page, [copies[r0.first], sources[r0.first]]), [
    written,
    stored[r0.first],
  ]);
  assert.deepEqual(
    await digests(page, copies.slice(r0.first + 1, r0.first + r0.n)),
    stored.slice(r0.first + 1, r0.first + r0.n)
  );

  const links = await bash(
    'n=0; for f in /home/cc/*/symlink/*; do [ -L "$f" ] && n=$((n+1)); done; echo $n',
    { cwd: '/' }
  );
  assert.deepEqual(links, ok(`${total}\n`));
  for (const { name } of plan) {
    assert.deepEqual(
      await page.evaluate((p) => window.opfs.list(p), `home/cc/${name}/symlink`),
      []
    );
    assert.deepEqual(await page.evaluate((p) => window.opfs.list(p), `home/cc/${name}/proxy`), []);
  }
});
