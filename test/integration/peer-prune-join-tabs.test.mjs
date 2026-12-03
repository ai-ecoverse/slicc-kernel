import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, installPackage, ok } from './kernel.mjs';
import { kernelIn, peerTab, sh } from './rename-tabs.mjs';

const chrome = await launch();
after(() => chrome.close());

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const steer = (tab, id, msg) =>
  tab.evaluate(
    ({ id, msg }) =>
      new Promise((resolve) => {
        const channel = new BroadcastChannel('pause-control');
        const seq = Math.random();
        channel.onmessage = ({ data }) => {
          if (data?.done !== seq) return;
          channel.close();
          resolve();
        };
        channel.postMessage({ id, seq, ...msg });
      }),
    { id, msg }
  );

const listen = (tab) =>
  tab.evaluate(() => {
    window.pauseLog = [];
    const channel = new BroadcastChannel('pause-control');
    channel.onmessage = ({ data }) => window.pauseLog.push(data);
  });

const heard = async (tab, match) => {
  for (let i = 0; i < 600; i++) {
    if ((await tab.evaluate(() => window.pauseLog)).some(match)) return;
    await sleep(20);
  }
  throw new Error('never heard it');
};

const shared = async (tab) =>
  Number((await sh(tab, 'cat /proc/sys/kernel/slicc_shared_root')).stdout);

test("a tab that joins while another tab's prune is asking for the alive locks stays its peer, and a file that tab then opens is kept for it", {
  timeout: 900_000,
}, async (t) => {
  const dir = '/root/ppk';
  const { page } = await booted(chrome, t, { worker: '/rename/pause-worker.js?id=h' });
  await installPackage(page, 'wasm-coreutils');
  assert.deepEqual(
    await sh(
      page,
      `rm -rf ${dir} && mkdir -p ${dir} && echo held > ${dir}/f && echo t > ${dir}/t && echo made`
    ),
    ok('made\n')
  );
  await listen(page);
  const third = await peerTab(page, { worker: '/rename/pause-worker.js?id=c' });
  await steer(page, 'h', { set: { holdQueries: 'prune' } });
  await steer(page, 'c', { set: { freeze: true } });
  assert.deepEqual(await sh(page, `cat ${dir}/t`), ok('t\n'));
  await heard(page, (m) => m.id === 'h' && m.queried >= 1);
  await third.close();
  for (let i = 0; i < 200 && (await shared(page)) !== 0; i++) await sleep(25);
  const joiner = await page.tab();
  await joiner.goto('/');
  await joiner.until(() => typeof window.boot === 'function');
  await kernelIn(joiner);
  for (let i = 0; i < 200 && (await shared(page)) !== 1; i++) await sleep(25);
  await steer(page, 'h', { queries: true });
  await sleep(500);
  const after = await shared(page);
  await page.evaluate((d) => {
    window.holder = window.kernel.run(
      [
        'bash',
        '-c',
        `exec 3< ${d}/f; : > ${d}/opened; until [ -e ${d}/go ]; do :; done; cat <&3 || echo lost`,
      ],
      { cwd: '/' }
    );
  }, dir);
  while ((await sh(page, `[ -e ${dir}/opened ] && echo y`)).stdout !== 'y\n') await sleep(20);
  assert.deepEqual(await sh(joiner, `rm ${dir}/f && echo removed`), ok('removed\n'));
  await sh(page, `: > ${dir}/go`);
  const r = await page.evaluate(() => window.holder);
  console.log(`shared after the prune: ${after}; the holder read ${r.stdout.trim()}`);
  assert.equal(after, 1, 'the prune dropped the tab that joined while it asked');
  assert.equal(r.stdout, 'held\n', r.stderr);
});
