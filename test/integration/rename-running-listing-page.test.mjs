import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, installPackage, ok } from './kernel.mjs';
import { sh } from './rename-tabs.mjs';

const chrome = await launch();
after(() => chrome.close());

const FILES = 40;
const IDLE_MS = 3000;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const listen = (page) =>
  page.evaluate(() => {
    window.holdLog = [];
    const channel = new BroadcastChannel('list-hold');
    channel.onmessage = ({ data }) => window.holdLog.push(data);
    window.holdSend = (msg) => channel.postMessage(msg);
  });

const heard = async (page, match) => {
  for (;;) {
    const log = await page.evaluate(() => window.holdLog);
    const found = log.find((m) => match(m));
    if (found) return found;
    await pause(20);
  }
};

const moves = async (page) =>
  Math.max(0, ...(await page.evaluate(() => window.holdLog)).map((m) => m.moves ?? 0));

test('in Chrome, an ls already reading a directory when mv renames its parent lists every file, and the rename moves none until then (#2466)', {
  timeout: 600_000,
}, async (t) => {
  const { page } = await booted(chrome, t, { worker: '/rename/list-hold-worker.js' });
  await installPackage(page, 'wasm-coreutils');
  const dir = '/root/rl';
  assert.deepEqual(
    await sh(
      page,
      `rm -rf ${dir} && mkdir -p ${dir}/big/held && for i in $(seq 0 ${FILES - 1}); do echo $i > ${dir}/big/held/f$i; done && echo '{}' > ${dir}/big/package.json && echo made`
    ),
    ok('made\n')
  );
  await listen(page);
  await page.evaluate((half) => window.holdSend({ hold: 'held', half, seq: 1 }), FILES / 2);
  const { directoryMove } = await heard(page, (m) => m.done === 1);
  await page.evaluate((d) => {
    window.listRun = window.kernel.run(['bash', '-c', `ls ${d}/big/held | wc -l`], { cwd: '/' });
  }, dir);
  await heard(page, (m) => m.held === 'held');
  await page.evaluate((d) => {
    window.moveRun = window.kernel.run(['bash', '-c', `mv ${d}/big ${d}/moved && echo moved`], {
      cwd: '/',
    });
  }, dir);
  for (let waited = 0; waited < IDLE_MS && (await moves(page)) === 0; waited += 100)
    await pause(100);
  const movedWhileHeld = await moves(page);
  await page.evaluate(() => window.holdSend({ release: true, seq: 2 }));
  const listed = await page.evaluate(() => window.listRun);
  const moved = await page.evaluate(() => window.moveRun);
  const copied = await moves(page);
  console.log(
    `directory move: ${directoryMove}; files moved one by one: ${copied}; moved while the listing was held: ${movedWhileHeld}; ls counted ${listed.stdout.trim()}`
  );
  assert.deepEqual(
    { listed: listed.stdout.trim(), movedWhileHeld, moved: moved.stdout },
    { listed: String(FILES), movedWhileHeld: 0, moved: 'moved\n' }
  );
  assert.deepEqual(
    await sh(page, `ls ${dir}/moved/held | wc -l; ls ${dir}`),
    ok(`${FILES}\nmoved\n`)
  );
});
