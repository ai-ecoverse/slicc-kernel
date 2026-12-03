import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, installPackage, ok } from './kernel.mjs';
import { kernelIn, peerTab, sh, tree, whole, wholeAs } from './rename-tabs.mjs';
import { survivorView } from './survivor-view.mjs';

const chrome = await launch();
after(() => chrome.close());
const pass = (tab) =>
  tab.evaluate(() => {
    window.cutChannel.postMessage('release');
  });
const wait = (tab, role) => tab.evaluate((r) => window.cutEvents[r].promise, role);
test('after the mover dies with a sole child at each end, a local access during survivor replay and a booting peer see a whole tree', {
  timeout: 180000,
}, async (t) => {
  const key = crypto.randomUUID(),
    worker = (role) => '/rename/replay-cut-worker.js?role=' + role + '&key=' + key,
    dir = '/root/replay-phase',
    files = 8;
  const { page } = await booted(chrome, t, { worker: worker('survivor') });
  await installPackage(page, 'wasm-coreutils');
  const mover = await peerTab(page, { worker: worker('mover'), name: 'k' }),
    late = await page.tab();
  await late.goto('/');
  await late.until(() => typeof window.boot === 'function');
  await page.evaluate((k) => {
    const events = (window.cutEvents = {
        armed: Promise.withResolvers(),
        mover: Promise.withResolvers(),
        survivor: Promise.withResolvers(),
        listing: Promise.withResolvers(),
      }),
      ch = (window.cutChannel = new BroadcastChannel('survivor-cut:' + k));
    ch.onmessage = ({ data }) => {
      if (data === 'armed') events.armed.resolve(true);
      else if (data?.role) events[data.role].resolve(data.leaf);
    };
  }, key);
  assert.deepEqual(await sh(page, tree(dir, files)), ok('made\n'));
  const st = await sh(
    page,
    'chmod 640 ' +
      dir +
      '/a/lib/f1 && stat -c "%a %u %i" ' +
      dir +
      '/a/lib/f1 && stat -c %i ' +
      dir +
      '/a'
  );
  assert.equal(st.status, 0, st.stderr);
  await page.evaluate(async () => {
    window.cutClient = await window.attachKernel(await window.kernel.connect());
  });
  await mover.evaluate((d) => {
    window.moving = window.k.run(['mv', d + '/a', d + '/b'], { cwd: '/' }).then(
      (result) => ({ result }),
      (e) => ({ error: e.message })
    );
  }, dir);
  const first = await wait(page, 'mover');
  const split = await survivorView(page, dir, files);
  assert.deepEqual(split.counts, [files - 1, 1], JSON.stringify(split));
  assert.equal(split.missing + split.duplicates, 0);
  assert.ok(
    split.intents.some((r) => r.bound && r.roll),
    JSON.stringify(split)
  );
  await page.evaluate(() => window.cutChannel.postMessage('arm'));
  await wait(page, 'armed');
  await mover.evaluate(() => window.k.terminate());
  const next = await wait(page, 'survivor');
  assert.notEqual(first, next);
  const held = await survivorView(page, dir, files);
  assert.equal(held.missing + held.duplicates, 0, JSON.stringify(held));
  const join = kernelIn(late, { name: 'newcomer' }).then(
    () => null,
    (e) => e.message
  );
  await page.evaluate((d) => {
    window.cutListing = window.cutClient.fs.readdir(d).then(
      (names) => ({ names }),
      (e) => ({ code: e.code ?? null, message: e.message })
    );
  }, dir);
  await wait(page, 'listing').finally(() => pass(page));
  const inside = await page.evaluate(() => window.cutListing);
  const bootError = await join;
  assert.equal(bootError, null, bootError);
  const after = await sh(page, whole(dir)),
    joined = await sh(late, whole(dir), 'newcomer'),
    finished = await survivorView(page, dir, files);
  t.diagnostic(JSON.stringify({ first, next, inside, after, joined, held, finished }));
  assert.equal(after.status, 0, after.stderr);
  assert.ok(wholeAs(files)(after.stdout), JSON.stringify({ after, finished }));
  assert.ok(wholeAs(files)(joined.stdout), JSON.stringify({ joined, finished }));
  assert.deepEqual(finished.counts, [null, files]);
  assert.equal(finished.missing + finished.duplicates, 0);
  await kernelIn(mover, { name: 'again' });
  assert.deepEqual(
    await sh(mover, 'stat -c "%a %u %i" ' + dir + '/b/lib/f1 && stat -c %i ' + dir + '/b', 'again'),
    st
  );
  assert.ok(
    inside.names,
    'logical parent listing during active local replay: ' + JSON.stringify(inside)
  );
  assert.equal(
    inside.names.filter((n) => n === 'a' || n === 'b').length,
    1,
    JSON.stringify(inside)
  );
});
