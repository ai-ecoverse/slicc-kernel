import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { written } from './fd-follows-rename.mjs';
import { booted, installPackage, ok } from './kernel.mjs';
import { peerTab, sh } from './rename-tabs.mjs';

const chrome = await launch();
after(() => chrome.close());

test("a program's open file in one tab follows a rename of its directory in another tab (#1257, #1140)", {
  timeout: 1_500_000,
}, async (t) => {
  const { page } = await booted(chrome, t);
  await installPackage(page, 'wasm-coreutils');
  await installPackage(page, 'wasix-python', { skip: /^lib\/libpython[^/]*\.a$/ });
  const other = await peerTab(page);
  for (let i = 0; i < 120; i++)
    await sh(page, `mkdir -p /root/fd4/a/lib && echo ${i} > /root/fd4/a/lib/f${i}`);
  await written(page, other, {
    dir: '/root/fd4',
    file: '/root/fd4/a/log',
    from: '/root/fd4/a',
    to: '/root/fd4/b',
    renamed: '/root/fd4/b/log',
  });
});

test("a watch in one tab follows a rename of a directory above it in another tab, so this tab's later changes there arrive (#1356, #1257)", {
  timeout: 1_500_000,
}, async (t) => {
  const { page } = await booted(chrome, t);
  await installPackage(page, 'wasm-coreutils');
  for (const file of ['package.json', 'bin/watchtest.mjs']) {
    const text = await readFile(new URL(`./fixtures/watchtest/${file}`, import.meta.url), 'utf8');
    await page.evaluate((p, s) => window.opfs.write(p, s), `node_modules/watchtest/${file}`, text);
  }
  const other = await peerTab(page);
  assert.deepEqual(
    await sh(page, 'rm -rf /root/fw && mkdir -p /root/fw/a/w && echo made'),
    ok('made\n')
  );
  await page.evaluate(() => {
    window.watchRun = window.kernel.run(
      ['watchtest', 'events', '/root/fw/a/w', 'end', '/root/fw/ready'],
      { cwd: '/' }
    );
  });
  for (;;) {
    const r = await sh(page, '[ -e /root/fw/ready ] && echo yes || echo no');
    if (r.stdout === 'yes\n') break;
  }
  assert.deepEqual(await sh(other, 'mv /root/fw/a /root/fw/b && echo moved'), ok('moved\n'));
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.deepEqual(await sh(page, ': > /root/fw/b/w/end && echo touched'), ok('touched\n'));
  const watched = await page.evaluate(() =>
    Promise.race([
      window.watchRun,
      new Promise((resolve) => setTimeout(() => resolve({ stdout: 'no event in 20 s\n' }), 20_000)),
    ])
  );
  assert.equal(watched.stdout, 'rename end\n');
});
