import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, installPackage, ok } from './kernel.mjs';
import { holdMoves, start } from './rename-hold-page.mjs';

const chrome = await launch();
after(() => chrome.close());

const FILES = 12;

test('in OPFS a rename over an empty folder that a tab leaves unfinished keeps its files when the next start has no room for metadata once they are under the new name, and the start after that finishes it', {
  timeout: 300_000,
}, async (t) => {
  const { page } = await booted(chrome, t);
  await installPackage(page, 'wasm-coreutils');
  await start(page);
  const as = (user, script) =>
    page.evaluate(
      (s, u) => window.kernel.run(['bash', '-c', s], { cwd: '/srv', user: u }),
      script,
      user
    );
  const made = await page.evaluate(() =>
    window.kernel.run(['bash', '-c', 'rm -rf /srv && mkdir -m 777 /srv'], { cwd: '/' })
  );
  assert.deepEqual(made, ok());
  const tree = `mkdir -m 755 old && mkdir -m 700 old/below && echo below > old/below/file &&
    for i in $(seq ${FILES}); do echo $i > old/key$i; done && chmod 600 old/key* && ln -s key1 old/link`;
  assert.deepEqual(await as('alice', tree), ok());
  assert.deepEqual(await as('bob', 'mkdir -m 777 new'), ok());

  await holdMoves(page);
  await page.evaluate(() => {
    window.moved = window.kernel
      .run(['mv', '-T', 'old', 'new'], { cwd: '/srv', user: 'alice' })
      .catch(() => {});
  });
  await page.until(() => window.steps.has('moving'));
  await start(page, 2 * (FILES + 1));
  const list = (path) => page.evaluate((p) => window.opfs.list(p), path);
  const keys = Array.from({ length: FILES }, (_, i) => `key${i + 1}`);
  assert.deepEqual(await list('srv/new'), [...keys, 'below'].sort());
  assert.deepEqual(await list('srv/new/below'), ['file']);

  await start(page);
  assert.deepEqual(await list('srv'), ['new']);
  assert.deepEqual(await list('srv/new'), [...keys, 'below'].sort());
  const look = `stat -c '%U %a' new new/below new/key1; cat new/key* new/below/file new/link | sort -n`;
  const numbers = keys.flatMap((_, i) => (i === 0 ? ['1', '1'] : [String(i + 1)]));
  const expected = ['alice 755', 'alice 700', 'alice 600', 'below', ...numbers];
  assert.deepEqual(await as('alice', look), ok(`${expected.join('\n')}\n`));
});
