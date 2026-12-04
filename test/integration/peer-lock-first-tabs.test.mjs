import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, installPackage, ok } from './kernel.mjs';
import { kernelIn, sh } from './rename-tabs.mjs';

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
        channel.postMessage({ id: 'j', seq, ...m });
      }),
    msg
  );

const shared = async (tab) =>
  Number((await sh(tab, 'cat /proc/sys/kernel/slicc_shared_root')).stdout);

test("a tab whose alive lock is registered late is not dropped by another tab's prune before it is, and a file that tab then opens is kept when it removes it", {
  timeout: 900_000,
}, async (t) => {
  const dir = '/root/plf';
  const { page } = await booted(chrome, t);
  await installPackage(page, 'wasm-coreutils');
  assert.deepEqual(
    await sh(
      page,
      `rm -rf ${dir} && mkdir -p ${dir} && echo held > ${dir}/f && echo w > ${dir}/w && echo made`
    ),
    ok('made\n')
  );
  const joiner = await page.tab();
  await joiner.goto('/');
  await joiner.until(() => typeof window.boot === 'function');
  const boot = kernelIn(joiner, {
    worker: '/rename/pause-worker.js?id=j&lockDelay=6000&freeze=:watch',
  });
  let early = 0;
  for (let i = 0; i < 160 && (early = await shared(page)) !== 1; i++) await sleep(25);
  assert.deepEqual(await sh(page, `exec 3< ${dir}/w; exec 3<&-; echo opened`), ok('opened\n'));
  await sleep(1000);
  const pruned = await shared(page);
  await boot;
  await steer(joiner, { thaw: true });
  let after = 0;
  for (let i = 0; i < 200 && (after = await shared(page)) !== 1; i++) await sleep(25);
  console.log(
    `shared before the joiner's lock: ${early}, after the write's prune: ${pruned}, after its boot: ${after}`
  );
  assert.equal(after, 1, 'the tab dropped a joiner whose alive lock was not registered yet');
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
  for (let i = 0; i < 400; i++) {
    if ((await sh(joiner, 'cat /proc/sys/kernel/slicc_peer_held')).stdout.includes(`${dir}/f`))
      break;
    await sleep(25);
  }
  assert.deepEqual(await sh(joiner, `rm ${dir}/f && echo removed`), ok('removed\n'));
  await sh(page, `: > ${dir}/go`);
  const r = await page.evaluate(() => window.holder);
  console.log(`the holder read ${r.stdout.trim()}`);
  assert.equal(r.stdout, 'held\n', r.stderr);
});
