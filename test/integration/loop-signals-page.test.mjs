import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, ok } from './kernel.mjs';

const chrome = await launch();
after(() => chrome.close());

const FILES = ['package.json', 'bin/loopsig.wasm'];

test('in the browser, a caught SIGALRM reaches a WASIX loop that makes no WASI calls when its package opts in with loopSignals, and the loopSignals kernel option covers a package that does not (#2730)', {
  timeout: 180_000,
}, async (t) => {
  const { page, run } = await booted(chrome, t);
  await page.evaluate(
    (names) => window.copyTree('fixtures/loopsig/', 'node_modules/loopsig/', names),
    FILES
  );
  assert.deepEqual(
    await run(['loopsig', 'late'], { cwd: '/' }),
    ok('during the loop 14, after a call 14\n')
  );
  assert.deepEqual(
    await run(['loopsig-plain', 'late'], { cwd: '/' }),
    ok('during the loop 0, after a call 14\n')
  );
  await page.evaluate(() => window.secondKernel({ loopSignals: true }, 'looped'));
  assert.deepEqual(
    await page.evaluate(() => window.looped.run(['loopsig-plain', 'late'], { cwd: '/' })),
    ok('during the loop 14, after a call 14\n')
  );
});
