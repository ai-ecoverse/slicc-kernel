import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { DYLINK_COUNT, IMPORT_COUNT, LIMIT_MS, MESSAGE, REFUSED } from './hostile-counts.mjs';
import { booted } from './kernel.mjs';

const DEADLINE_MS = 10_000;
const chrome = await launch();
after(() => chrome.close());

async function launched(t, { command, dir, manifest, wasm }) {
  const { page } = await booted(chrome, t);
  return page.evaluate(
    async ({ command, dir, manifest, wasm, deadline }) => {
      const client = await window.attachKernel(await window.kernel.connect());
      try {
        await client.fs.mkdir(dir);
        await client.fs.writeFile(`${dir}/package.json`, manifest);
        await client.fs.writeFile(`${dir}/count.wasm`, new Uint8Array(wasm));
      } finally {
        await client.close();
      }
      const started = performance.now();
      const late = new Promise((resolve) => setTimeout(resolve, deadline, { late: true }));
      const ran = window.kernel.run([command]).then(
        (r) => ({ status: r.status, stdout: r.stdout, stderr: r.stderr }),
        (err) => ({ error: String(err) })
      );
      return { ...(await Promise.race([ran, late])), ms: performance.now() - started };
    },
    { command, dir, manifest, wasm: [...wasm], deadline: DEADLINE_MS }
  );
}

test('the browser launcher refuses a module whose import count is 2^32-1 within a second (#2198)', async (t) => {
  const outcome = await launched(t, IMPORT_COUNT);
  assert.match(outcome.error ?? outcome.stderr ?? '', REFUSED, JSON.stringify(outcome));
  assert.ok(outcome.ms < LIMIT_MS, `the launcher took ${Math.round(outcome.ms)} ms`);
});

test('in the browser a program whose dylink.0 claims 2^32-1 needed libraries ignores it and runs within a second (#2198)', async (t) => {
  const outcome = await launched(t, DYLINK_COUNT);
  assert.deepEqual(
    { status: outcome.status, stdout: outcome.stdout, stderr: outcome.stderr },
    { status: 0, stdout: MESSAGE, stderr: '' },
    JSON.stringify(outcome)
  );
  assert.ok(outcome.ms < LIMIT_MS, `the program took ${Math.round(outcome.ms)} ms`);
});
