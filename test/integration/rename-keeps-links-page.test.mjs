import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, installPackage, ok } from './kernel.mjs';
import { start, tell } from './rename-hold-page.mjs';

const chrome = await launch();
after(() => chrome.close());

const FILES = 12;

test("in OPFS the symlinks of a folder stay with it when a program makes its new name again after the rename has failed, and the program can use that name's old one once the rename is finished", {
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

  await tell(page, { fullFrom: '/srv/new/link' }, 'waiting');
  const moved = await as('alice', 'mv -T old new');
  t.diagnostic(JSON.stringify(moved));
  assert.equal(moved.status, 1);
  const names = await page.evaluate(() => window.opfs.list('srv'));
  assert.ok(
    !names.includes('new') && names.some((name) => name.startsWith('.new.')),
    String(names)
  );

  const tried = await as('bob', 'mkdir new');
  assert.equal(tried.status, 1);
  assert.match(tried.stderr, /No space left on device/);
  await tell(page, 'empty', 'emptied');
  const again = `[ "$(ls new | wc -l)" -eq ${FILES + 1} ] && mkdir -m 755 old`;
  for (let i = 0; (await as('bob', again)).status !== 0; i++) {
    assert.ok(i < 100);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const look = "readlink new/link; cat new/link new/key12; stat -c '%U %a' new new/key1 old; ls -A";
  const expected = 'key1\n1\n12\nalice 755\nalice 600\nbob 755\nnew\nold\n';
  assert.deepEqual(await as('alice', look), ok(expected));
});
