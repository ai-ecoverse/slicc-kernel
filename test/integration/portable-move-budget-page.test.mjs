import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, installPackage, ok } from './kernel.mjs';

const chrome = await launch();
after(() => chrome.close());
test('a solo browser OPFS directory mv of 400 files uses native child moves without reading or rewriting their bytes', {
  timeout: 180000,
}, async (t) => {
  const { page, run } = await booted(chrome, t, {
    worker: '/count/count-worker.js?k=rename-budget',
  });
  await installPackage(page, 'wasm-coreutils');
  const dir = await page.evaluate(async () => {
    const name = 'roll-tree-' + crypto.randomUUID(),
      root = await navigator.storage.getDirectory(),
      home = await root.getDirectoryHandle('home'),
      parent = await home.getDirectoryHandle(name, { create: true }),
      src = await parent.getDirectoryHandle('old', { create: true }),
      lib = await src.getDirectoryHandle('lib', { create: true });
    for (let i = 0; i < 400; i++) {
      const f = await lib.getFileHandle('roll-budget-' + i, { create: true }),
        w = await f.createWritable();
      await w.write(String(i));
      await w.close();
    }
    return name;
  });
  const counts = (reset) =>
    page.evaluate(
      (reset) =>
        new Promise((resolve) => {
          const c = new BroadcastChannel('second-tab-count'),
            id = Math.random();
          c.onmessage = ({ data }) => {
            if (data.id !== id || data.from !== 'rename-budget') return;
            c.close();
            resolve(data.counts);
          };
          c.postMessage({ to: 'rename-budget', id, reset });
        }),
      reset
    );
  await counts(true);
  const start = performance.now();
  assert.deepEqual(await run(['mv', '--no-copy', 'old', 'new'], { cwd: '/home/' + dir }), ok());
  const ms = Math.round(performance.now() - start),
    c = await counts(false);
  const budget = {
    moves: c['tree move'] ?? 0,
    reads: c['tree getFile'] ?? 0,
    writables: c['tree createWritable'] ?? 0,
    syncHandles: c['tree createSyncAccessHandle'] ?? 0,
    scratchLocks: c['lock slicc-kept'] ?? 0,
  };
  t.diagnostic(JSON.stringify({ ...budget, ms }));
  assert.deepEqual(budget, { moves: 400, reads: 0, writables: 0, syncHandles: 0, scratchLocks: 0 });
  const result = await page.evaluate(async (name) => {
    const root = await navigator.storage.getDirectory(),
      parent = await (await root.getDirectoryHandle('home')).getDirectoryHandle(name),
      target = await (await parent.getDirectoryHandle('new')).getDirectoryHandle('lib');
    return {
      count: (await Array.fromAsync(target.keys())).length,
      last: await (await (await target.getFileHandle('roll-budget-399')).getFile()).text(),
      left: await parent.getDirectoryHandle('old').then(
        () => true,
        () => false
      ),
    };
  }, dir);
  assert.deepEqual(result, { count: 400, last: '399', left: false });
});
