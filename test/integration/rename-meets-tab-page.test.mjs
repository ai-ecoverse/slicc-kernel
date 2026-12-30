import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted } from './kernel.mjs';
import { peerTab } from './rename-tabs.mjs';

const chrome = await launch();
after(() => chrome.close());

const ROUNDS = 150;

for (const [what, worker] of [
  ['Chrome', undefined],
  ['Chrome with the handles of WebKit', '/webkit/worker.js'],
])
  test(`${what}: renames onto a name that another tab keeps removing and renaming to all succeed (#3125)`, {
    timeout: 300_000,
  }, async (t) => {
    const { page } = await booted(chrome, t, worker ? { worker } : {});
    const other = await peerTab(page, worker ? { worker } : {});
    const made = await page.evaluate(() => window.kernel.run(['mkdir', '-p', '/root/meets']));
    if (made.status !== 0)
      await page.evaluate(() => window.kernel.writeFile('/root/meets/.keep', ''));
    const work = (tab, name) =>
      tab.evaluate(
        async (own, rounds) => {
          const { fs } = window.kernel;
          const errors = {};
          for (let i = 0; i < rounds; i++) {
            const source = `/root/meets/${own}${i}`;
            const target = `/root/meets/shared${i % 3}`;
            await fs.writeFile(source, own);
            await fs.rename(source, target).catch((err) => {
              errors[err.message] = (errors[err.message] ?? 0) + 1;
            });
            await fs.rm(target).catch((err) => {
              if (err.code !== 'ENOENT') errors[err.message] = (errors[err.message] ?? 0) + 1;
            });
          }
          return errors;
        },
        name,
        ROUNDS
      );
    assert.deepEqual(await Promise.all([work(page, 'a'), work(other, 'b')]), [{}, {}]);
    const left = await page.evaluate(() => window.opfs.list('root/meets'));
    assert.deepEqual(
      left.filter((name) => !name.startsWith('shared') && name !== '.keep'),
      []
    );
  });
