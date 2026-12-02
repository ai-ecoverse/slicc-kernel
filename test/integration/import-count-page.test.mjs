import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { COMMAND, countWasm, DIR, LIMIT_MS, PACKAGE, REFUSED } from './import-count.mjs';
import { booted } from './kernel.mjs';

const DEADLINE_MS = 10_000;
const chrome = await launch();
after(() => chrome.close());

test('the browser launcher refuses a module whose import count is 2^32-1 within a second (#2198)', async (t) => {
  const { page } = await booted(chrome, t);
  const outcome = await page.evaluate(
    async ({ dir, command, manifest, wasm, deadline }) => {
      await window.kernel.writeFile(`${dir}/package.json`, manifest);
      await window.kernel.writeFile(`${dir}/count.wasm`, new Uint8Array(wasm));
      const started = performance.now();
      const late = new Promise((resolve) => setTimeout(resolve, deadline, { late: true }));
      const ran = window.kernel.run([command]).then(
        (r) => ({ status: r.status, stderr: r.stderr }),
        (err) => ({ error: String(err) })
      );
      return { ...(await Promise.race([ran, late])), ms: performance.now() - started };
    },
    { dir: DIR, command: COMMAND, manifest: PACKAGE, wasm: [...countWasm()], deadline: DEADLINE_MS }
  );
  assert.match(outcome.error ?? outcome.stderr ?? '', REFUSED, JSON.stringify(outcome));
  assert.ok(outcome.ms < LIMIT_MS, `the launcher took ${Math.round(outcome.ms)} ms`);
});
