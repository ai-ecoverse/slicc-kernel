import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, installPackage, ok } from './kernel.mjs';
import { peerTab, sh } from './rename-tabs.mjs';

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

const sharedLeft = (tab) =>
  tab.evaluate(async () => {
    const top = await navigator.storage.getDirectory();
    const dir = await top.getDirectoryHandle('.slicc-unlinked').catch(() => undefined);
    if (!dir) return [];
    const out = [];
    try {
      for await (const [name] of dir.entries()) if (name.startsWith('shared.')) out.push(name);
    } catch (e) {
      if (e?.name === 'NotFoundError') return null;
      throw e;
    }
    return out;
  });

const HOLD = (dir, tag) =>
  `exec 3< ${dir}/f; : > ${dir}/opened-${tag}; until [ -e ${dir}/go-${tag} ]; do :; done; cat <&3 || echo lost`;

test('a file kept for a tab that removes it while another holder closes is dropped once the remover lets it go, not a day later', {
  timeout: 900_000,
}, async (t) => {
  const dir = '/root/pag';
  const { page } = await booted(chrome, t);
  await installPackage(page, 'wasm-coreutils');
  assert.deepEqual(
    await sh(page, `rm -rf ${dir} && mkdir -p ${dir} && echo held > ${dir}/f && echo made`),
    ok('made\n')
  );
  const holder = await peerTab(page, { worker: '/rename/pause-worker.js?id=h' });
  await listen(page);
  for (const [tab, tag] of [
    [holder, 'h'],
    [page, 'r'],
  ]) {
    await tab.evaluate(
      (s, n) => {
        window[`hold${n}`] = window.kernel.run(['bash', '-c', s], { cwd: '/' });
      },
      HOLD(dir, tag),
      tag
    );
    while ((await sh(page, `[ -e ${dir}/opened-${tag} ] && echo y`)).stdout !== 'y\n')
      await sleep(20);
  }
  for (
    let i = 0;
    !(await sh(page, 'cat /proc/sys/kernel/slicc_peer_held')).stdout.includes(`${dir}/f`);
    i++
  ) {
    assert.ok(i < 400, 'the remover never learned of the hold');
    await sleep(25);
  }
  await steer(holder, { set: { freeze: true } });
  await page.evaluate((d) => {
    window.removing = window.kernel.run(['bash', '-c', `rm ${d}/f && echo removed`], { cwd: '/' });
  }, dir);
  await heard(page, (m) => m.id === 'h' && m.keepings >= 1);
  await holder.close();
  assert.deepEqual(await page.evaluate(() => window.removing), ok('removed\n'));
  await sh(page, `: > ${dir}/go-r`);
  const r = await page.evaluate(() => window.holdr);
  let left = null;
  for (let i = 0; i < 200; i++) {
    left = await sharedLeft(page);
    if (left?.length === 0) break;
    await sleep(50);
  }
  console.log(
    `the remover read ${r.stdout.trim()}; shared kept files left: ${JSON.stringify(left)}`
  );
  assert.equal(r.stdout, 'held\n', r.stderr);
  assert.deepEqual(left, [], 'the shared kept file waits for an answer from the closed tab');
});
