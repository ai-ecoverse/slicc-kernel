import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted } from './kernel.mjs';

if (process.env.GITHUB_ACTIONS !== 'true') throw Error('CI/staging benchmark only');
const chrome = await launch();
after(() => chrome.close());
const refs = JSON.parse(await readFile('dist/bench-2364/refs.json', 'utf8'));
const arms = ['main', 'perop', 'group'];
const orders = [
  [0, 1, 2],
  [1, 2, 0],
  [2, 0, 1],
  [2, 1, 0],
  [0, 2, 1],
  [1, 0, 2],
];
const samples = [];

test('paired headed Chrome shell benchmark on OPFS', { timeout: 2400000 }, async (t) => {
  for (const [round, order] of orders.entries()) {
    for (const index of order) {
      const arm = arms[index];
      await t.test(`round ${round + 1}: ${arm}`, { timeout: 180000 }, async (sub) => {
        const { page } = await booted(chrome, sub, {
          worker: `/dist/bench-2364/${arm}/kernel-worker.js`,
          network: false,
        });
        try {
          const result = await page.evaluate(async () => {
            const rpc = new BroadcastChannel('directory-benchmark');
            const drain = () =>
              new Promise((ok, fail) => {
                const id = crypto.randomUUID();
                const timer = setTimeout(
                  () => fail(Error('flush acknowledgment timed out')),
                  35000
                );
                rpc.onmessage = ({ data }) => {
                  if (data.reply !== id) return;
                  clearTimeout(timer);
                  if (data.error) fail(Error(data.error));
                  else ok(data);
                };
                rpc.postMessage({ request: id });
              });
            const run = async (script) => {
              const r = await window.kernel.run(['bash', '-c', script], { cwd: '/' });
              if (r.status !== 0) throw Error(JSON.stringify(r));
            };
            const entries = async (dir) =>
              (await Array.fromAsync(dir.values())).map((h) => [h.name, h.kind]);
            const root = await navigator.storage.getDirectory();
            try {
              await run(
                'mkdir -p /warm/x && touch /warm/x/w && cp -r /warm/x /warm/y && rm -rf /warm'
              );
              await drain();
              const start = performance.now();
              await run('mkdir -p /b/x && cd /b/x && touch f{1..1500} && cp -r /b/x /b/y');
              const setup = performance.now() - start;
              await drain();
              const tree = await root.getDirectoryHandle('b');
              const dirs = await entries(tree);
              if (
                dirs.length !== 2 ||
                dirs.some(([n, k]) => !['x', 'y'].includes(n) || k !== 'directory')
              )
                throw Error('unexpected tree root');
              for (const dir of ['x', 'y']) {
                const files = await entries(await tree.getDirectoryHandle(dir));
                const names = new Set(files.map(([n]) => n));
                if (
                  files.length !== 1500 ||
                  files.some(([, k]) => k !== 'file') ||
                  Array.from({ length: 1500 }, (_, i) => `f${i + 1}`).some((n) => !names.has(n))
                )
                  throw Error(`invalid fixture in ${dir}: ${files.length}`);
              }
              const before = await drain();
              const t0 = performance.now();
              await run('rm -rf /b');
              const t1 = performance.now();
              const counts = await drain();
              const t2 = performance.now();
              try {
                await root.getDirectoryHandle('b');
                throw Error('tree survived rm');
              } catch (err) {
                if (err.name !== 'NotFoundError') throw err;
              }
              return {
                setupMs: setup,
                rmMs: t1 - t0,
                drainedMs: t2 - t0,
                reads: counts.reads - before.reads,
                writes: counts.writes - before.writes,
                files: 3000,
                browser: navigator.userAgent,
                cores: navigator.hardwareConcurrency,
              };
            } finally {
              rpc.close();
            }
          });
          assert.ok(result.writes > 0);
          const row = {
            round: round + 1,
            position: order.indexOf(index) + 1,
            arm,
            sha: refs[arm],
            ...result,
          };
          console.log('OPFS_SAMPLE ' + JSON.stringify(row));
          samples.push(row);
        } finally {
          await page.evaluate(() => window.kernel.terminate());
        }
      });
    }
  }
  assert.equal(samples.length, 18);
  console.log('OPFS_PAIRED ' + JSON.stringify(samples));
});
