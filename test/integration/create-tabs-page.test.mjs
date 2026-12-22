import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, ok } from './kernel.mjs';
import { peerTab, sh } from './rename-tabs.mjs';

const chrome = await launch();
after(() => chrome.close());

const OPENER = [
  'mkdir -p /root/race /node_modules/opener',
  `echo '{"name":"opener","slicc":{"commands":{"opener":{"abi":"js","module":"main.mjs"}}}}' > /node_modules/opener/package.json`,
  "cat > /node_modules/opener/main.mjs <<'EOF'",
  'export default async function main(ctx) {',
  '  const f = await ctx.open(ctx.argv[1], { read: true, write: true, create: true });',
  '  const bytes = await f.read(0, 100);',
  "  await ctx.write(1, (await f.size()) + ' ' + new TextDecoder().decode(bytes));",
  '  await f.close();',
  '}',
  'EOF',
  'echo installed',
].join('\n');

test('in two Chrome tabs, an open that may create a file and is about to when the other tab makes that file opens the other tab’s file, with its bytes in place (#2815)', {
  timeout: 300_000,
}, async (t) => {
  const { page, read } = await booted(chrome, t, { worker: '/create-race-worker.js?name=marker' });
  const other = await peerTab(page);
  assert.deepEqual(await sh(page, OPENER), ok('installed\n'));
  await page.evaluate(() => {
    const control = new BroadcastChannel('create-race');
    const { promise, resolve } = Promise.withResolvers();
    control.onmessage = ({ data }) => data.stopped && resolve('stopped');
    window.opening = window.kernel.run(['opener', '/root/race/marker'], { cwd: '/' });
    window.stopped = Promise.race([promise, window.opening.then((r) => JSON.stringify(r))]);
    window.go = () => control.postMessage({ go: true });
  });
  assert.equal(await page.evaluate(() => window.stopped), 'stopped');
  assert.deepEqual(await sh(other, 'printf MARKER > /root/race/marker && echo made'), ok('made\n'));
  assert.equal(await read('root/race/marker'), 'MARKER');
  await page.evaluate(() => window.go());
  assert.deepEqual(await page.evaluate(() => window.opening), ok('6 MARKER'));
  assert.equal(await read('root/race/marker'), 'MARKER');
  for (const tab of [page, other])
    assert.deepEqual(await sh(tab, 'cat /root/race/marker'), ok('MARKER'));
});
