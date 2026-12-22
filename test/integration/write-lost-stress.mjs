import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { launch } from './chrome.mjs';
import { booted, ok } from './kernel.mjs';
import { peerTab, sh } from './rename-tabs.mjs';

const WORKER = '/trace/trace-worker.js';
const LANES = 4;
const BUDGET_MS = 300_000;
const ROOT = '/root/stress';

const HOLDER = [
  'mkdir -p /node_modules/holder',
  `echo '{"name":"holder","slicc":{"commands":{"holder":{"abi":"js","module":"main.mjs"}}}}' > /node_modules/holder/package.json`,
  "cat > /node_modules/holder/main.mjs <<'EOF'",
  'export default async function main(ctx) {',
  '  const [, path, dir] = ctx.argv;',
  '  const enc = (s) => new TextEncoder().encode(s);',
  '  const f = await ctx.open(path, { read: true, write: true });',
  "  await f.write(0, enc('CHANGED'));",
  '  await f.sync();',
  "  await ctx.fs.writeFile(dir + '/opened', '');",
  "  while (!(await ctx.fs.exists(dir + '/made'))) await new Promise((r) => setTimeout(r, 5));",
  "  await f.write(0, enc('LATE'));",
  '  await f.sync();',
  '  await f.close();',
  "  await ctx.fs.writeFile(dir + '/closed', 'ok');",
  '}',
  'EOF',
  'echo installed',
].join('\n');

const stored = (page, path) =>
  page.evaluate(async (p) => {
    const parts = p.split('/').filter(Boolean);
    const name = parts.pop();
    try {
      let at = await navigator.storage.getDirectory();
      for (const part of parts) at = await at.getDirectoryHandle(part);
      return await (await (await at.getFileHandle(name)).getFile()).text();
    } catch (err) {
      return err?.name === 'NotFoundError' ? 'absent' : String(err);
    }
  }, path);

async function until(page, path) {
  for (let i = 0; i < 6000; i++) {
    if ((await stored(page, path)) !== 'absent') return;
    await sleep(10);
  }
  throw new Error(`${path} never appeared`);
}

const traces = (page, name, since, workers) =>
  page.evaluate(
    (ask, since, workers) =>
      new Promise((resolve) => {
        const control = new BroadcastChannel('write-trace');
        const id = Math.random();
        const got = [];
        const done = () => {
          control.close();
          resolve(got);
        };
        setTimeout(done, 3000);
        control.onmessage = ({ data }) => {
          if (data.id !== id || !data.events) return;
          got.push(data.events);
          if (got.length === workers) done();
        };
        control.postMessage({ ask, since, id });
      }),
    name,
    since,
    workers
  );

function classified(all, from) {
  const holder = all.find((events) => events.some(([, , , d]) => String(d).includes('CHANGED')));
  if (!holder) return { cause: 'no trace' };
  const late = holder.filter(([at]) => at >= from);
  const wrote = late.some(([, , what, d]) => / write$/.test(what) && String(d).includes('LATE'));
  let reading = false;
  let heardReading = false;
  for (const [, , what] of late) {
    if (what === 'read asked') reading = true;
    else if (what === 'read done') reading = false;
    else if (reading && what.startsWith('heard')) heardReading = true;
  }
  return { cause: wrote ? 'LATE was written' : 'LATE was never written', heardReading };
}

export function stress(holdFiles) {
  const options = { worker: WORKER, ...(holdFiles ? { holdFiles: true } : {}) };
  let chrome;
  const opened = process.env.SLICC_STRESS && launch().then((c) => (chrome = c));
  after(() => chrome?.close());
  for (const [where, peer] of [
    ['another tab', true],
    ['the same kernel', false],
  ])
    test(`stress: a rewrite from ${where}, then the program's write, ${holdFiles ? 'with' : 'without'} holdFiles`, {
      timeout: BUDGET_MS + 240_000,
      skip: process.env.SLICC_STRESS ? false : 'set SLICC_STRESS to run the stress',
    }, async (t) => {
      const { page } = await booted(await opened, t, options);
      const other = peer ? await peerTab(page, options) : page;
      assert.deepEqual(await sh(page, HOLDER), ok('installed\n'));
      const began = Date.now();
      const bad = [];
      const tally = {};
      let next = 0;
      let ran = 0;
      const once = async (i) => {
        const dir = `${ROOT}/d${i}`;
        const name = `st${i}`;
        const file = `${dir}/${name}`;
        const gap = i % 2 ? 0 : (i * 13) % 160;
        assert.deepEqual(
          await sh(page, `mkdir -p ${dir} && printf ORIGINAL > ${file} && echo ready`),
          ok('ready\n')
        );
        const since = Date.now();
        await page.evaluate(
          ([f, d, key]) => {
            window.stressing ??= {};
            window.stressing[key] = window.kernel.run(['holder', f, d], { cwd: '/' });
          },
          [file, dir, name]
        );
        await until(page, `${dir}/opened`);
        const wrote = await sh(other, `cd ${dir} && printf NEW > ${name} && echo done`);
        const rewritten = await page.evaluate(() => performance.timeOrigin + performance.now());
        if (gap) await sleep(gap);
        await page.evaluate((p) => window.opfs.write(p, ''), `${dir.slice(1)}/made`);
        const held = await page.evaluate((key) => window.stressing[key], name);
        const f = await stored(page, file);
        ran++;
        const clean = wrote.status === 0 && held.status === 0 && f === 'LATE';
        tally[f] = (tally[f] ?? 0) + 1;
        if (clean) return;
        await sleep(500);
        const all = await traces(page, name, since, peer ? 2 : 1);
        const why = classified(all, rewritten);
        bad.push({
          i,
          gap,
          f,
          later: await stored(page, file),
          wrote,
          held,
          ...why,
          ...(bad.length < 4
            ? {
                events: all.map((events) =>
                  events
                    .filter(([at]) => at >= rewritten - 400)
                    .map(([at, , what, d]) => `${(at - rewritten).toFixed(1)} ${what} ${d}`)
                ),
              }
            : {}),
        });
      };
      const lane = async () => {
        while (Date.now() - began < BUDGET_MS) await once(next++);
      };
      await Promise.all(Array.from({ length: LANES }, lane));
      const causes = {};
      for (const b of bad) {
        const key = `${b.f}: ${b.cause}, a notice came during its read: ${b.heardReading}`;
        causes[key] = (causes[key] ?? 0) + 1;
      }
      console.log(`STRESS ${JSON.stringify({ where, holdFiles, ran, tally, causes })}`);
      for (const b of bad.slice(0, 8)) console.log(`STRESS-BAD ${JSON.stringify(b)}`);
      assert.deepEqual({ ran, tally, causes }, { ran, tally: { LATE: ran }, causes: {} });
    });
}
