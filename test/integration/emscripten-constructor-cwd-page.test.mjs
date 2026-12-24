import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, ok } from './kernel.mjs';

const chrome = await launch();
after(() => chrome.close());

const saw = (cwd) => `constructor ${cwd}\nmain ${cwd}\ndirectory 1\n`;

test("in the browser, which runs a program's own glue, constructors and main see the startup working directory", {
  timeout: 120_000,
}, async (t) => {
  const { page, run, bash, exists } = await booted(chrome, t);
  await page.evaluate(
    (names) => window.copyTree('fixtures/startcwd/', 'node_modules/startcwd/', names),
    ['package.json', 'bin/startcwd', 'bin/startcwd.wasm']
  );
  for (const cwd of ['/', '/tmp', '/project/src'])
    assert.deepEqual(await run(['startcwd'], { cwd }), ok(saw(cwd)));
  assert.deepEqual(
    await bash('cd /project/src && startcwd', { cwd: '/' }),
    ok(saw('/project/src'))
  );
  const created = await run(['startcwd', 'create', 'made'], { cwd: '/project/src' });
  assert.deepEqual(created, ok(saw('/project/src')));
  assert.equal(await exists('project/src/made'), true);
  const removed = await run(['startcwd', 'remove', '/gone'], { cwd: '/gone' });
  assert.deepEqual(removed, ok(`${saw('/gone')}removed 1\n`));
  assert.equal(await exists('gone'), false);
});
