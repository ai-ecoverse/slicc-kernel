import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, installPackage, ok } from './kernel.mjs';
import { holdMoves, start, tell } from './rename-hold-page.mjs';
import { joined } from './rename-tabs.mjs';

const chrome = await launch();
after(() => chrome.close());

const FILES = 12;

test('in OPFS no user of another tab reads a file by its exact path in the temporary folder of a rename that failed with the rights only in memory, and that tab finishes the rename', {
  timeout: 300_000,
}, async (t) => {
  const { page } = await booted(chrome, t);
  await installPackage(page, 'wasm-coreutils');
  await start(page);
  const as = (tab, user, script) =>
    tab.evaluate(
      (s, u) => window.kernel.run(['bash', '-c', s], { cwd: '/srv', user: u }),
      script,
      user
    );
  const made = await page.evaluate(() =>
    window.kernel.run(['bash', '-c', 'rm -rf /srv && mkdir -m 777 /srv'], { cwd: '/' })
  );
  assert.deepEqual(made, ok());
  const mine = `mkdir -m 755 old && mkdir -m 777 old/open &&
    for i in $(seq ${FILES}); do echo mine > old/key$i; done && chmod 600 old/key*`;
  assert.deepEqual(await as(page, 'alice', mine), ok());
  const theirs = 'echo secret > old/open/bobs && chmod 600 old/open/bobs && mkdir -m 777 new';
  assert.deepEqual(await as(page, 'bob', theirs), ok());

  const other = await page.tab();
  await other.goto('/');
  await other.until(() => typeof window.boot === 'function');
  await other.evaluate(() => window.secondKernel({ users: 'enforce' }, 'kernel'));
  await joined(page);

  await tell(page, 'unplaced', 'refusing');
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
  const names = await page.evaluate(() => window.opfs.list('srv'));
  const [at] = names.filter((name) => name.startsWith('.new.'));
  assert.ok(at, String(names));
  const files = await page.evaluate((p) => window.opfs.list(p), `srv/${at}/open`);
  assert.deepEqual(files, ['bobs']);

  for (const user of ['alice', 'bob', 'root']) {
    const seen = await as(other, user, `cat ${at}/open/bobs ${at}/key1; ls ${at}`);
    assert.equal(seen.stdout, '', user);
    assert.equal(seen.stderr.match(/No such file or directory/g)?.length, 3, seen.stderr);
  }
  assert.deepEqual(await as(other, 'alice', 'ls -A'), ok('new\n'));
  const look = "stat -c '%U %a' new new/key1 new/open/bobs";
  assert.deepEqual(await as(other, 'alice', look), ok('alice 755\nalice 600\nbob 600\n'));
  assert.deepEqual(await as(other, 'bob', 'cat new/open/bobs'), ok('secret\n'));
  const alice = await as(other, 'alice', 'cat new/open/bobs');
  assert.equal(alice.stdout, '');
  assert.match(alice.stderr, /Permission denied/);
});
