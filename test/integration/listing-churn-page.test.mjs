import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted } from './kernel.mjs';
import { peerTab, sh } from './rename-tabs.mjs';

const chrome = await launch();
after(() => chrome.close());

const DIR = '/root/churn';
const KEEP = 250;
const RUNS = 200;

const GLOBS = `cd ${DIR}; for i in {1..${RUNS}}; do n=0; for f in *; do [[ $f == k???? ]] && n=$((n+1)); done; echo $n; done`;
const LISTS = `cd ${DIR}; for i in {1..${RUNS / 4}}; do n=0; for f in $(ls); do [[ $f == k???? ]] && n=$((n+1)); done; echo $n; done`;
const CHURN = `cd ${DIR}; while [[ ! -e /root/stop ]]; do for i in {1000..1059}; do : > k\${i}x; done; rm k????x; echo; done`;
const BESIDE = `cd ${DIR}; for i in {1..${RUNS}}; do : > k1005x; rm k1005x; n=0; for f in *; do [[ $f == k???? ]] && n=$((n+1)); done; echo $n; done`;

const short = ({ stdout, stderr }) => {
  const counts = stdout.trim().split('\n').map(Number);
  return `${counts.filter((n) => n !== KEEP).length} of ${counts.length} short${stderr.slice(0, 200)}`;
};

for (const by of ['another tab', 'another program in the tab', 'nobody else'])
  test(`probe: listings while ${by} removes files`, { timeout: 600_000 }, async (t) => {
    const { page } = await booted(chrome, t);
    const remover = by === 'another tab' ? await peerTab(page) : page;
    await sh(page, `mkdir -p ${DIR} && cd ${DIR} && for i in {1000..1249}; do : > k$i; done`);
    if (by === 'nobody else') {
      console.log(
        `probe, a program that removes files itself: glob ${short(await sh(page, BESIDE))}`
      );
      return;
    }
    await remover.evaluate((script) => {
      window.churn = window.kernel.run(['bash', '-c', script], { cwd: '/' });
    }, CHURN);
    const globs = short(await sh(page, GLOBS));
    const lists = short(await sh(page, LISTS));
    await sh(remover, ': > /root/stop');
    const rounds = await remover.evaluate(async () => (await window.churn).stdout.length);
    console.log(`probe, ${by}: glob ${globs}; ls ${lists}; ${rounds * 60} removals`);
  });

test('probe: listings while another tab removes files as fast as the browser can', {
  timeout: 600_000,
}, async (t) => {
  const { page } = await booted(chrome, t);
  const other = await peerTab(page);
  await sh(page, `mkdir -p ${DIR} && cd ${DIR} && for i in {1000..1249}; do : > k$i; done`);
  await other.evaluate(async (path) => {
    let dir = await navigator.storage.getDirectory();
    for (const part of path.split('/').filter(Boolean)) dir = await dir.getDirectoryHandle(part);
    window.churning = true;
    window.churned = 0;
    window.churn = (async () => {
      while (window.churning) {
        const names = Array.from({ length: 60 }, (_, i) => `k${1000 + i * 4}x`);
        await Promise.all(names.map((n) => dir.getFileHandle(n, { create: true })));
        for (let i = 0; i < names.length; i += 4) {
          await Promise.all(names.slice(i, i + 4).map((n) => dir.removeEntry(n)));
          window.churned += 4;
        }
      }
    })();
  }, DIR);
  const globs = short(await sh(page, GLOBS));
  const lists = short(await sh(page, LISTS));
  const churned = await other.evaluate(async () => {
    window.churning = false;
    await window.churn;
    return window.churned;
  });
  console.log(
    `probe, raw removals in another tab: glob ${globs}; ls ${lists}; ${churned} removals`
  );
});
