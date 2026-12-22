import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted } from './kernel.mjs';
import { peerTab } from './rename-tabs.mjs';

const chrome = await launch();
after(() => chrome.close());

const SIZE = 9;
const RECORD = '0123456789ABCDEFGHIJZ';
const FILES = ['package.json', 'bin/fallocfd', 'bin/fallocfd.wasm'];

async function ownOpener(page) {
  await page.evaluate(
    (n) => window.copyTree('fixtures/fallocfd/', 'node_modules/ownalloc/', n),
    FILES
  );
  await page.evaluate(async () => {
    const at = 'node_modules/ownalloc/';
    const main = 'function callMain(args=[]){';
    const glue = await window.opfs.read(`${at}bin/fallocfd`);
    if (!glue.includes(main)) throw new Error('the glue has another callMain');
    await window.opfs.write(
      `${at}bin/fallocfd`,
      glue.replace(main, `${main}FS.open(args.pop(),2);`)
    );
    const commands = { ownalloc: { glue: 'bin/fallocfd', wasm: 'bin/fallocfd.wasm' } };
    const slicc = { abi: 'emscripten', commands };
    await window.opfs.write(`${at}package.json`, JSON.stringify({ name: 'ownalloc', slicc }));
  });
}

for (const [descriptor, script] of [
  ['a descriptor it shares with its shell', `exec 7<>f; fallocfd 7 0 ${SIZE}`],
  ['a descriptor only it has', `ownalloc 3 0 ${SIZE} /home/f`],
])
  test(`in Chrome, fallocate by a program in its glue on ${descriptor} keeps what a program in another tab wrote past the new end while the call was on its way: neither the size nor a byte is lost`, {
    timeout: 120_000,
  }, async (t) => {
    const { page } = await booted(chrome, t, { worker: '/grow-worker.js' });
    await page.evaluate(
      (n) => window.copyTree('fixtures/fallocfd/', 'node_modules/fallocfd/', n),
      FILES
    );
    await ownOpener(page);
    const other = await peerTab(page);
    await page.evaluate((s) => {
      window.gate = new BroadcastChannel('grow-gate');
      const held = new Promise((resolve) => {
        window.gate.onmessage = () => resolve('held');
      });
      window.growing = window.kernel.run(['bash', '-c', `printf abcdef > f; ${s}`], {
        cwd: '/home',
      });
      window.reached = Promise.race([held, window.growing]);
    }, script);
    assert.equal(await page.evaluate(() => window.reached), 'held');
    const wrote = await other.evaluate(
      (record) => window.kernel.run(['bash', '-c', `printf ${record} 1<>f`], { cwd: '/home' }),
      RECORD
    );
    assert.deepEqual(wrote, { status: 0, stdout: '', stderr: '' });
    const grown = await page.evaluate(() => {
      window.gate.postMessage('resume');
      return window.growing;
    });
    assert.deepEqual(grown, { status: 0, stdout: 'ok\n', stderr: '' });
    const left = await page.evaluate(() => window.opfs.read('home/f'));
    assert.equal(left, RECORD, `the file holds ${left.length} bytes: ${JSON.stringify(left)}`);
  });
