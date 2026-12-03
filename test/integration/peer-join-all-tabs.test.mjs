import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, installPackage, ok } from './kernel.mjs';
import { kernelIn, peerTab, sh } from './rename-tabs.mjs';

const chrome = await launch();
after(() => chrome.close());

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const steer = (tab, msg) =>
  tab.evaluate(
    (m) =>
      new Promise((resolve) => {
        const channel = new BroadcastChannel('pause-control');
        const seq = Math.random();
        channel.onmessage = ({ data }) => {
          if (data?.done !== seq) return;
          channel.close();
          resolve();
        };
        channel.postMessage({ id: 'h', seq, ...m });
      }),
    msg
  );

const HOLD = (dir) =>
  `exec 3< ${dir}/f; : > ${dir}/opened; until [ -e ${dir}/go ]; do :; done; cat <&3 || echo lost`;

async function holding(t, dir) {
  const { page } = await booted(chrome, t, { worker: '/rename/pause-worker.js?id=h' });
  await installPackage(page, 'wasm-coreutils');
  assert.deepEqual(
    await sh(page, `rm -rf ${dir} && mkdir -p ${dir} && echo held > ${dir}/f && echo made`),
    ok('made\n')
  );
  await page.evaluate((s) => {
    window.holder = window.kernel.run(['bash', '-c', s], { cwd: '/' });
  }, HOLD(dir));
  while ((await sh(page, `[ -e ${dir}/opened ] && echo y`)).stdout !== 'y\n') await sleep(20);
  return page;
}

async function heldBy(tab, path) {
  for (let i = 0; i < 400; i++) {
    if ((await sh(tab, 'cat /proc/sys/kernel/slicc_peer_held')).stdout.includes(path)) return;
    await sleep(25);
  }
  throw new Error(`the tab never learned that ${path} is held`);
}

async function removeWhileJoining(page, dir) {
  await steer(page, { set: { freeze: true } });
  const tab = await page.tab();
  await tab.goto('/');
  await tab.until(() => typeof window.boot === 'function');
  const boot = kernelIn(tab);
  const early = await Promise.race([boot.then(() => true), sleep(5000).then(() => false)]);
  let rm;
  if (early) rm = await sh(tab, `rm ${dir}/f && echo removed`);
  await steer(page, { thaw: true });
  await boot;
  if (!early) rm = await sh(tab, `rm ${dir}/f && echo removed`);
  assert.deepEqual(rm, ok('removed\n'));
  await sh(page, `: > ${dir}/go`);
  const r = await page.evaluate(() => window.holder);
  console.log(
    `removed by a tab that ${early ? 'booted' : 'waited'} while the holder was frozen: ${r.stdout.trim()}`
  );
  return r;
}

test('a tab joining two that share the root waits for the one holding a file open before it can remove it', {
  timeout: 900_000,
}, async (t) => {
  const dir = '/root/pja';
  const page = await holding(t, dir);
  const other = await peerTab(page);
  await heldBy(other, `${dir}/f`);
  const r = await removeWhileJoining(page, dir);
  assert.equal(r.stdout, 'held\n', r.stderr);
});

test('a tab joining one that is slow to answer waits for it before it can remove a file it holds open', {
  timeout: 900_000,
}, async (t) => {
  const dir = '/root/pjb';
  const page = await holding(t, dir);
  const r = await removeWhileJoining(page, dir);
  assert.equal(r.stdout, 'held\n', r.stderr);
});
