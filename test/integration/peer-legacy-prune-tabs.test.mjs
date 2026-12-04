import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, installPackage, ok } from './kernel.mjs';
import { sh } from './rename-tabs.mjs';

const chrome = await launch();
after(() => chrome.close());

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const WATCH = 'slicc-kernel-dirs:slicc-kernel:watch';

const read = async (tab, file) => (await sh(tab, `cat /proc/sys/kernel/${file}`)).stdout;

test('a peer whose alive lock no tab has seen, as an older kernel can be, is dropped by a prune but not for good: its later holds count again', {
  timeout: 900_000,
}, async (t) => {
  const dir = '/root/pkl';
  const { page } = await booted(chrome, t);
  await installPackage(page, 'wasm-coreutils');
  assert.deepEqual(
    await sh(page, `rm -rf ${dir} && mkdir -p ${dir} && echo w > ${dir}/w && echo made`),
    ok('made\n')
  );
  const legacy = await page.tab();
  await legacy.goto('/');
  await legacy.evaluate((name) => {
    window.answered = [];
    window.legacy = new BroadcastChannel(name);
    window.legacy.onmessage = ({ data }) => {
      if (data?.to === 'legacy-tab') window.answered.push(Object.keys(data).sort().join(','));
    };
    window.legacy.postMessage({ hello: 'legacy-tab', renames: true, keeps: true });
  }, WATCH);
  let answered = [];
  for (let i = 0; i < 400 && answered.length === 0; i++) {
    answered = await legacy.evaluate(() => window.answered);
    if (answered.length === 0) await sleep(25);
  }
  assert.ok(answered.length > 0, 'the kernel never answered the peer');
  assert.deepEqual(await sh(page, `exec 3< ${dir}/w; exec 3<&-; echo opened`), ok('opened\n'));
  let dropped = 1;
  for (let i = 0; i < 200 && (dropped = Number(await read(page, 'slicc_shared_root'))) !== 0; i++)
    await sleep(25);
  assert.equal(dropped, 0, 'the open did not time out on the silent peer and prune it');
  await legacy.evaluate((path) => {
    window.legacy.postMessage({
      tab: 'legacy-tab',
      holds: { add: [[path, undefined]], drop: [], instance: 'legacy' },
      seq: 1,
    });
  }, `${dir}/held`);
  let held = '';
  for (let i = 0; i < 200 && !held.includes(`${dir}/held`); i++) {
    held = await read(page, 'slicc_peer_held');
    if (!held.includes(`${dir}/held`)) await sleep(25);
  }
  console.log(
    `the kernel answered the peer with ${JSON.stringify(answered)}; shared after the prune ${dropped}; peer holds after it: ${JSON.stringify(held)}`
  );
  assert.ok(held.includes(`${dir}/held`), 'a hold from the pruned peer was ignored');
});
