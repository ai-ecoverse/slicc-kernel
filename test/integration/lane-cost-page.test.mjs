import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, installPackage } from './kernel.mjs';

const chrome = await launch();
after(() => chrome.close());

const ROUNDS = 31;
const FILES = 800;
const STARTS = 40;
const WAYS = ['port', 'post'];
const READER = `export default async function main(ctx) {
  const many = Array.from({ length: ${FILES} }, (_, i) => '/srv/many/f' + i + '.js');
  let n = 0;
  for (const path of many) n += ctx.sync.fs.readFile(path).length;
  const began = performance.now();
  for (const path of many) n += ctx.sync.fs.readFile(path).length;
  await ctx.write(1, n + ' ' + (performance.now() - began));
}`;
const STARTER = 'export default () => 0;';
const JOBS = {
  [`a JS program that reads ${FILES} files twice with ctx.sync`]: 'reader',
  [`the second ${FILES} reads alone, timed inside the program`]: 'inner',
  [`${STARTS} starts of a JS program, one after the other`]: 'starts',
};
const median = (all) => [...all].sort((a, b) => a - b)[Math.floor(all.length / 2)];

const setUp = (page) =>
  page.evaluate(
    async (reader, starter, files) => {
      const { opfs } = window;
      for (const [name, text] of [
        ['reader', reader],
        ['starter', starter],
      ]) {
        const slicc = { commands: { [name]: { abi: 'js', module: 'm.mjs' } } };
        await opfs.write(`node_modules/${name}/package.json`, JSON.stringify({ name, slicc }));
        await opfs.write(`node_modules/${name}/m.mjs`, text);
      }
      for (let i = 0; i < files; i += 16)
        await Promise.all(
          Array.from({ length: 16 }, (_, n) =>
            opfs.write(`srv/many/f${i + n}.js`, `export const v${i + n} = 'needle';\n`)
          )
        );
    },
    READER,
    STARTER,
    FILES
  );

const started = (page, name, query) =>
  page.evaluate(
    async (n, q) => {
      window[n]?.terminate();
      const worker = new URL(`/lane/worker.js?${q}`, location.href);
      await window.secondKernel({ worker }, n);
    },
    name,
    query
  );

async function run(page, name, script) {
  await page.evaluate(
    (n, s) => {
      window.laneRun = undefined;
      const began = performance.now();
      window[n].run(['bash', '-c', s], { cwd: '/' }).then(
        (r) => {
          window.laneRun = { ms: performance.now() - began, ...r };
        },
        (err) => {
          window.laneRun = { status: -1, stdout: '', stderr: String(err) };
        }
      );
    },
    name,
    script
  );
  await page.until(() => window.laneRun !== undefined);
  return page.evaluate(() => window.laneRun);
}

const LOOP = `for i in $(seq ${STARTS}); do starter; done`;

test('what the way of blocking calls costs a JS program in Chrome', {
  timeout: 1_700_000,
}, async (t) => {
  const { page } = await booted(chrome, t);
  await installPackage(page, 'wasm-coreutils');
  await setUp(page);
  await page.evaluate(() => window.kernel.terminate());
  for (const way of WAYS) {
    await started(page, 'kernel', `${way}&count=${way}`);
    const counted = async (script) => {
      const ask = () =>
        page.evaluate(
          (w) =>
            new Promise((resolve) => {
              const orders = new BroadcastChannel(`lane-count-${w}`);
              orders.onmessage = ({ data }) => {
                orders.close();
                resolve(data);
              };
              orders.postMessage('ask');
            }),
          way
        );
      await run(page, 'kernel', script);
      await ask();
      assert.equal((await run(page, 'kernel', script)).status, 0);
      return ask();
    };
    console.log(`COUNT ${way} | reader | ${JSON.stringify(await counted('reader'))}`);
    console.log(`COUNT ${way} | ${STARTS} starts | ${JSON.stringify(await counted(LOOP))}`);
    await page.evaluate(() => window.kernel.terminate());
  }
  const times = Object.fromEntries(Object.values(JOBS).map((job) => [job, { port: [], post: [] }]));
  for (const way of WAYS) await started(page, way, way);
  for (let round = -2; round < ROUNDS; round++)
    for (const way of round % 2 ? WAYS : [...WAYS].reverse()) {
      const read = await run(page, way, 'reader');
      assert.equal(read.status, 0, read.stderr);
      const starts = await run(page, way, LOOP);
      assert.equal(starts.status, 0, starts.stderr);
      if (round < 0) continue;
      times.reader[way].push(read.ms);
      times.inner[way].push(Number(read.stdout.split(' ')[1]));
      times.starts[way].push(starts.ms);
    }
  for (const [what, job] of Object.entries(JOBS)) {
    const { port, post } = times[job];
    const [before, now] = [median(port), median(post)];
    const pairs = median(post.map((ms, i) => ms / port[i]));
    console.log(
      `SPEED ${what} | MessageChannel ${before.toFixed(1)} ms | worker.postMessage ${now.toFixed(1)} ms | ${((now / before - 1) * 100).toFixed(1)} % | median of pairs ${((pairs - 1) * 100).toFixed(1)} % | lowest ${Math.min(...port).toFixed(1)} and ${Math.min(...post).toFixed(1)}`
    );
  }
});
