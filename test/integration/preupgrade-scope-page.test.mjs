import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { launch, serve } from '@ai-ecoverse/slicc-shared-web/harness';
import { releaseDist } from './preupgrade-release.mjs';

let chrome;
before(async () => {
  chrome = await launch({
    isolated: true,
    timeout: 45000,
    roots: [
      ['/release/', await releaseDist()],
      ['/control/', 'test/integration/fixtures/preupgrade-control/'],
    ],
  });
});
after(() => chrome?.close());
const blank = '/control/blank.html';
const scopeName = () => 'cutover-fixture-' + crypto.randomUUID();
const seed = (tab, scope, value, mode) =>
  tab.evaluate(
    async (s, v, m) => {
      await (await import('/control/scope-snapshot.mjs')).seed(s, v, m);
    },
    scope,
    value,
    mode
  );
const state = (tab, scope, version = 1) =>
  tab.evaluate(
    async (s, v) => (await import('/control/scope-snapshot.mjs')).snapshot(s, v),
    scope,
    version
  );
const write = (tab, scope, kind, value) =>
  tab.evaluate(
    async (s, k, v) => (await import('/control/scope-snapshot.mjs')).lateWrite(s, k, v),
    scope,
    kind,
    value
  );

for (const kind of ['alias', 'volatile', 'parent'])
  test(
    'a late released writer through ' +
      kind +
      ' reaches the physical tree after an exact-name v1 refusal',
    async (t) => {
      const tab = await chrome.page(t),
        scope = scopeName();
      await tab.goto(blank);
      await seed(tab, scope, 'before', 0o600);
      await tab.evaluate(async (s) => {
        await (await import('/control/control.mjs')).versionOnlyControl(s);
      }, scope);
      const expected = await state(tab, scope, 2);
      await assert.rejects(write(tab, scope, 'exact', 'denied'), /lower than|version/i);
      assert.deepEqual(await state(tab, scope, 2), expected);
      assert.equal(await write(tab, scope, kind, 'late ' + kind), 'late ' + kind);
      assert.deepEqual(await state(tab, scope, 2), { ...expected, bytes: 'late ' + kind });
      t.diagnostic(
        '1.199.7: exact metadata open refused; ' +
          kind +
          ' wrote bytes; canonical v2 records unchanged'
      );
    }
  );

test('a released metadata helper on a sibling physical tree can change the shared sidecar without touching the original bytes', async (t) => {
  const tab = await chrome.page(t),
    scope = scopeName();
  await tab.goto(blank);
  await seed(tab, scope, 'original', 0o600);
  const observed = await tab.evaluate(async (s) => {
    const f = await import('/control/scope-snapshot.mjs'),
      h = await import('/control/control.mjs'),
      old = await import('/release/meta.js'),
      sibling = await f.root(s + '-sibling', true);
    await h.put(sibling, 'probe', 'other');
    await old.writeMetadata(sibling, [{ path: '/probe', mode: 0o711 }], { metadata: s });
    return h.read(sibling, 'probe');
  }, scope);
  assert.equal(observed, 'other');
  const after = await state(tab, scope);
  assert.equal(after.bytes, 'original');
  assert.equal(after.rows.find((x) => x.path === '/probe').mode, 0o711);
});

test('a separately served origin is not a compatibility floor if it admits the old program itself', async (t) => {
  const tab = await chrome.page(t),
    fresh = await tab.tab(),
    scope = scopeName(),
    separate = await serve({
      isolated: true,
      roots: [
        ['/release/', await releaseDist()],
        ['/control/', 'test/integration/fixtures/preupgrade-control/'],
      ],
    });
  t.after(() => separate.close());
  await tab.goto(blank);
  await fresh.goto(new URL(blank, separate.url).href);
  assert.notEqual(
    await tab.evaluate(() => location.origin),
    await fresh.evaluate(() => location.origin)
  );
  await seed(tab, scope, 'original', 0o600);
  await seed(fresh, scope, 'new origin', 0o640);
  await fresh.evaluate(async (s) => {
    await (await import('/control/control.mjs')).versionOnlyControl(s);
  }, scope);
  const before = await state(fresh, scope, 2);
  await assert.rejects(write(fresh, scope, 'exact', 'denied'), /lower than|version/i);
  assert.equal(await write(fresh, scope, 'alias', 'executed here'), 'executed here');
  assert.deepEqual(await state(fresh, scope, 2), { ...before, bytes: 'executed here' });
  assert.deepEqual(await state(tab, scope), {
    version: 1,
    bytes: 'original',
    rows: [{ path: '/probe', mode: 0o600 }],
  });
});

test('a held released close and later released writes cannot reach an unshared fresh origin with the same OPFS and IDB names', {
  timeout: 150000,
}, async (t) => {
  const tab = await chrome.page(t),
    fresh = await tab.tab(),
    scope = scopeName(),
    separate = await serve({
      isolated: true,
      roots: [['/control/', 'test/integration/fixtures/preupgrade-control/']],
    });
  t.after(() => separate.close());
  await tab.goto(blank);
  await fresh.goto(new URL(blank, separate.url).href);
  const origin = (p) => p.evaluate(() => location.origin);
  assert.notEqual(await origin(tab), await origin(fresh));
  await seed(tab, scope, 'before', 0o600);
  const phase = await tab.evaluate(async (s) => {
    const h = await import('/control/control.mjs'),
      { attachKernel } = await import('/release/index.js'),
      actor = await h.setup(s),
      kernel = await h.startOld(actor.root, s, 'close'),
      client = await attachKernel(await kernel.connect());
    const pending = client.fs.writeFile('/probe', 'issued close');
    window.heldWriter = { actor, kernel, pending };
    return Promise.race([
      actor.barrier.promise,
      pending.then(() => {
        throw Error('write completed without the close barrier');
      }),
    ]);
  }, scope);
  assert.equal(phase, 'write-issued-close-pending');
  await tab.send('Page.setWebLifecycleState', { state: 'frozen' });
  try {
    const empty = await fresh.evaluate(async () => {
      const top = await navigator.storage.getDirectory();
      return {
        paths: await Array.fromAsync(top.keys()),
        databases: (await indexedDB.databases()).map((d) => d.name),
      };
    });
    assert.deepEqual(empty, { paths: [], databases: [] });
    await seed(fresh, scope, 'destination', 0o640);
  } finally {
    await tab.send('Page.setWebLifecycleState', { state: 'active' });
  }
  const expected = { version: 1, bytes: 'destination', rows: [{ path: '/probe', mode: 0o640 }] };
  assert.deepEqual(await state(fresh, scope), expected);
  const landed = await tab.evaluate(async () => {
    const { actor, kernel, pending } = window.heldWriter,
      h = await import('/control/control.mjs');
    actor.channel.postMessage('release');
    try {
      await pending;
      return await h.read(actor.root, 'probe');
    } finally {
      kernel.terminate();
      actor.channel.close();
    }
  });
  assert.equal(landed, 'issued close');
  assert.deepEqual(await state(fresh, scope), expected);
  await fresh.reload();
  await tab.reload();
  assert.equal(await write(tab, scope, 'alias', 'late reopen'), 'late reopen');
  await tab.evaluate(async (s) => {
    const f = await import('/control/scope-snapshot.mjs'),
      old = await import('/release/meta.js');
    await old.writeMetadata(await f.root(s), [{ path: '/probe', mode: 0o711 }], { metadata: s });
  }, scope);
  const left = await state(tab, scope);
  assert.equal(left.bytes, 'late reopen');
  assert.equal(left.rows.find((x) => x.path === '/probe').mode, 0o711);
  assert.deepEqual(await state(fresh, scope), expected);
  t.diagnostic(
    'Original origin: pending close landed, late v1 boot wrote, old /meta changed mode. Separate never-shared origin: same path, bytes, DB name and entire row set stayed unchanged after reload.'
  );
});
