import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, ok } from './kernel.mjs';
import { peerTab, sh } from './rename-tabs.mjs';

const chrome = await launch();
after(() => chrome.close());

const DIR = '/root/shared';
const KEPT = Array.from({ length: 30 }, (_, i) => `k${100 + i}`);

for (const by of ['another tab', 'another program in the tab'])
  test(`in Chrome, a listing that has read the folder when ${by} removes one of its files still names every other file (#2864)`, {
    timeout: 300_000,
  }, async (t) => {
    const { page } = await booted(chrome, t, { worker: '/listing-removal-worker.js?name=k105x' });
    const remover = by === 'another tab' ? await peerTab(page) : page;
    assert.deepEqual(
      await sh(page, `mkdir -p ${DIR} && cd ${DIR} && touch ${KEPT.join(' ')} k105x && echo made`),
      ok('made\n')
    );
    await page.evaluate((dir) => {
      const control = new BroadcastChannel('listing-removal');
      const said = { armed: Promise.withResolvers(), stopped: Promise.withResolvers() };
      control.onmessage = ({ data }) => {
        for (const word of Object.keys(data)) said[word]?.resolve(word);
      };
      control.postMessage({ arm: true });
      window.armed = said.armed.promise;
      window.list = () => {
        window.listing = window.kernel.run(['bash', '-c', 'echo *'], { cwd: dir });
        return Promise.race([
          said.stopped.promise,
          window.listing.then((r) => `listed before the hold: ${r.stdout}`),
        ]);
      };
      window.go = () => control.postMessage({ go: true });
    }, DIR);
    assert.equal(await page.evaluate(() => window.armed), 'armed');
    assert.equal(await page.evaluate(() => window.list()), 'stopped');
    assert.deepEqual(await sh(remover, `rm ${DIR}/k105x && echo removed`), ok('removed\n'));
    await page.evaluate(() => window.go());
    const r = await page.evaluate(() => window.listing);
    assert.deepEqual([r.status, r.stderr], [0, '']);
    assert.deepEqual(
      r.stdout
        .trim()
        .split(' ')
        .filter((name) => name !== 'k105x'),
      KEPT
    );
  });
