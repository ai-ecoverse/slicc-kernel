import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, installPackage, ok } from './kernel.mjs';
import { peerTab, sh } from './rename-tabs.mjs';

const chrome = await launch();
after(() => chrome.close());

const worker = '/webkit/cut-worker.js';
const JS = `
const bytes = (text) => new TextEncoder().encode(text);
export default async function main(ctx) {
  for (let i = 0; i < 20; i++) {
    const name = '/root/w/' + ctx.argv[1] + i;
    await ctx.fs.writeFile(name + '.new', bytes('from js ' + i));
    ctx.sync.fs.rename(name + '.new', name);
  }
  return 0;
}`;
const PYTHON = `
import os, sys, threading
def work():
    for i in range(20):
        name = '/root/w/%s%d' % (sys.argv[1], i)
        with open(name + '.new', 'w') as f: f.write('python' * 12000)
        os.replace(name + '.new', name)
if sys.argv[2:]:
    t = threading.Thread(target=work); t.start(); t.join()
else: work()
`;
const SHELL = `
set -e
cd /root/w
for i in $(seq 25); do echo $i > a; cat a a > b; mv b $ME$i; mkdir -p d$ME$i; mv $ME$i d$ME$i/f; done
cat d$ME*/f | wc -l`;

const cutEvery = (page, every) =>
  page.evaluate(
    (ms) =>
      new Promise((resolve) => {
        const orders = new BroadcastChannel('webkit-cut');
        orders.onmessage = ({ data }) => {
          orders.close();
          resolve(data.cuts);
        };
        orders.postMessage({ every: ms });
      }),
    every
  );

test('with the handles of WebKit, two tabs go on while handles, databases and blob URLs die every 700 ms (#3111)', {
  timeout: 600_000,
}, async (t) => {
  const { page } = await booted(chrome, t, { worker });
  await installPackage(page, 'wasm-coreutils');
  await installPackage(page, 'wasix-python', { skip: /^lib\/libpython[^/]*\.a$/ });
  await page.evaluate(async (source) => {
    const manifest = { name: 'jw', slicc: { commands: { jw: { abi: 'js', module: 'm.mjs' } } } };
    await window.opfs.write('node_modules/jw/package.json', JSON.stringify(manifest));
    await window.opfs.write('node_modules/jw/m.mjs', source);
  }, JS);
  const other = await peerTab(page, { worker });
  assert.deepEqual(await sh(page, 'mkdir -p /root/w'), ok());
  const before = await cutEvery(page, 700);
  const run = (tab, argv) => tab.evaluate((a) => window.kernel.run(a), argv);
  assert.deepEqual(await sh(page, `ME=x\n${SHELL}`), ok('50\n'));
  assert.deepEqual(await sh(other, `ME=y\n${SHELL}`), ok('50\n'));
  for (const [what, argv] of [
    ['py', ['python3', '-c', PYTHON]],
    ['thread', ['python3', '-c', PYTHON]],
    ['js', ['jw']],
  ]) {
    const thread = what === 'thread' ? ['thread'] : [];
    const mine = (tab, me) => run(tab, [...argv, `${what}${me}`, ...thread]);
    assert.deepEqual(await Promise.all([mine(page, 'x'), mine(other, 'y')]), [ok(), ok()]);
  }
  const cuts = (await cutEvery(page, 0)) - before;
  assert.ok(cuts > 5, `${cuts} losses`);
  const js = Array.from({ length: 20 }, (_, i) => `from js ${i}`).join('');
  assert.deepEqual(
    await sh(
      other,
      'cd /root/w; cat jsx? jsx?? jsy? jsy??; echo; cat py* thread* | wc -c; for f in *.new; do test ! -e "$f" || echo "$f"; done'
    ),
    ok(`${js}${js}\n${80 * 72000}\n`)
  );
});
