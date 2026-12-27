import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, installPackage, ok } from './kernel.mjs';
import { holdMoves, start, tell } from './rename-hold-page.mjs';

const chrome = await launch();
after(() => chrome.close());

const FILES = 12;

test('in OPFS a user who makes room after a rename has failed finds all the files again with ls, in the same tab and without a reload', {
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
  const tree = `mkdir -m 755 old && for i in $(seq ${FILES}); do echo $i > old/key$i; done &&
    chmod 600 old/key* && ln -s key1 old/link`;
  assert.deepEqual(await as('alice', tree), ok());
  assert.deepEqual(await as('bob', 'mkdir -m 777 new'), ok());

  await holdMoves(page);
  await page.evaluate(() => {
    window.moved = window.kernel.run(['mv', '-T', 'old', 'new'], { cwd: '/srv', user: 'alice' });
  });
  await page.until(() => window.steps.has('moving'));
  const moved = await page.evaluate(() => {
    window.channel.postMessage('fill');
    return window.moved;
  });
  assert.equal(moved.status, 1, moved.stderr);
  const missing = await as('alice', 'ls old new');
  assert.doesNotMatch(missing.stdout, /key/);

  await tell(page, 'empty', 'emptied');
  const count = 'ls new 2>/dev/null | wc -l';
  for (let i = 0; Number((await as('alice', count)).stdout) !== FILES + 1; i++) {
    assert.ok(i < 100);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const look = "readlink new/link; cat new/link new/key12; stat -c '%U %a' new new/key1; ls -A";
  assert.deepEqual(await as('alice', look), ok('key1\n1\n12\nalice 755\nalice 600\nnew\n'));
});
