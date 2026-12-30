import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted } from './kernel.mjs';

const chrome = await launch();
after(() => chrome.close());

const TARGET = '/mnt/kb';

test('Chrome: the old file is still in the picked folder when the page goes away before the new one is saved, and the program had not ended (#3102, #3110)', async (t) => {
  const { page, bash, read } = await booted(chrome, t, { worker: '/close-hold-worker.js?name=f' });
  await page.evaluate(() => window.opfs.write('picked/f', 'the old one'));
  await page.evaluate(() => window.opfs.write('picked/g', 'the old one'));
  assert.equal((await bash(`mkdir -p ${TARGET}`, { cwd: '/' })).status, 0);
  await page.evaluate(
    (target) => window.kernel.mount({ type: 'fsa', source: 'none', target }),
    TARGET
  );
  await page.evaluate(() => window.insertPending(0));
  assert.equal((await bash(`echo new > ${TARGET}/g`, { cwd: '/' })).status, 0);
  assert.equal(await read('picked/g'), 'new\n');
  await page.evaluate((target) => {
    window.ended = false;
    new BroadcastChannel('close-hold').onmessage = () => {
      window.closing = true;
    };
    window.kernel.run(['bash', '-c', `echo new > ${target}/f`], { cwd: '/' }).finally(() => {
      window.ended = true;
    });
  }, TARGET);
  await page.until(() => window.closing === true);
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(await page.evaluate(() => window.ended), false);
  assert.equal(await read('picked/f'), 'the old one');
  await page.reload();
  await page.until(() => typeof window.boot === 'function');
  assert.equal(await read('picked/f'), 'the old one');
});
