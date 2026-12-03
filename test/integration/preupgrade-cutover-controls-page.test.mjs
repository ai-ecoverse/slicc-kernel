import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import { launch } from '@ai-ecoverse/slicc-shared-web/harness';

const run = promisify(execFile),
  integrity =
    '+XqObTLlyopHx4bqxoJh+LavVydCj2E1H+sxs2DCwChX5KYA/pzkEyTl6HMEl4DVa2pfoQsMzCRB7UYRuLVcmw==';
let temp, chrome;
before(async () => {
  temp = await mkdtemp(join(tmpdir(), 'preupgrade-writer-'));
  await run(
    'npm',
    [
      'pack',
      '@ai-ecoverse/slicc-kernel@1.199.7',
      '--ignore-scripts',
      '--silent',
      '--pack-destination',
      temp,
    ],
    { timeout: 60000 }
  );
  const tar = join(temp, 'ai-ecoverse-slicc-kernel-1.199.7.tgz');
  assert.equal(
    createHash('sha512')
      .update(await readFile(tar))
      .digest('base64'),
    integrity
  );
  await run('tar', ['-xzf', tar, '-C', temp, 'package/dist']);
  chrome = await launch({
    roots: [
      ['/release/', join(temp, 'package/dist')],
      ['/control/', 'test/integration/fixtures/preupgrade-control/'],
    ],
    isolated: true,
    timeout: 45000,
  });
});
after(async () => {
  await chrome?.close();
  if (temp) await rm(temp, { recursive: true, force: true });
});

async function start(tab, scope, mode) {
  return tab.evaluate(
    async (scope, mode) => {
      const h = await import('/control/control.mjs'),
        actor = await h.setup(scope);
      window.actor = actor;
      const starting = h.startOld(actor.root, scope, mode);
      window.oldReady = starting;
      void starting.then(
        () => actor.phases.push('v1-booted'),
        (e) => actor.barrier.reject(e)
      );
      if (mode === 'close') {
        const old = await starting;
        await h.put(actor.root, 'probe', 'before');
        const { attachKernel } = await import('/release/index.js');
        const client = await attachKernel(await old.connect());
        actor.phases.push('client-attached');
        window.pendingWrite = client.fs.writeFile('/probe', 'after').then(
          () => true,
          () => false
        );
      }
      const held =
        mode === 'pre-lock'
          ? Promise.race([
              actor.barrier.promise,
              starting.then(() => {
                throw Error('v1 booted without reaching the pre-lock hook');
              }),
            ])
          : Promise.race([
              actor.barrier.promise,
              window.pendingWrite.then((ok) => {
                throw Error('unexpected write completion before hold: ' + ok);
              }),
            ]);
      return await held;
    },
    scope,
    mode
  );
}
async function observed(host, scope) {
  return host.evaluate(async (scope) => {
    const h = await import('/control/control.mjs'),
      db = (await indexedDB.databases()).find((d) => d.name === scope);
    return {
      version: db?.version,
      state: await h.assess(scope, new Set([scope])),
      withoutInventory: await h.assess(scope),
    };
  }, scope);
}
async function release(tab) {
  await tab.evaluate(() => {
    const sender = new BroadcastChannel('cutover-control:' + window.scope);
    sender.postMessage('release');
    sender.close();
  });
}

for (const mode of ['close', 'pre-lock'])
  test('actual v1 worker at ' + mode + ' is not fenced by a hello or schema version', {
    timeout: 150000,
  }, async (t) => {
    const tab = await chrome.page(t),
      host = await tab.tab(),
      scope = 'cutover-fixture-' + crypto.randomUUID();
    await tab.goto('/control/blank.html');
    await host.goto('/control/blank.html');
    await tab.evaluate((s) => {
      window.scope = s;
    }, scope);
    assert.equal(
      await start(tab, scope, mode).catch(async (err) => {
        const phases = await tab.evaluate(() => window.actor?.phases ?? []).catch(() => []);
        throw Error('v1 startup/hold ' + mode + ': ' + JSON.stringify(phases) + '; ' + err.message);
      }),
      mode === 'close' ? 'write-issued-close-pending' : 'before-lifetime-lock'
    );
    const expected = mode === 'close' ? 'close-other-tabs' : 'cutover-unavailable';
    assert.deepEqual(await observed(host, scope), {
      version: 1,
      state: 'close-other-tabs',
      withoutInventory: expected,
    });
    await tab.send('Page.setWebLifecycleState', { state: 'frozen' });
    try {
      assert.deepEqual(await observed(host, scope), {
        version: 1,
        state: 'close-other-tabs',
        withoutInventory: expected,
      });
    } finally {
      await tab.send('Page.setWebLifecycleState', { state: 'active' });
    }
    if (mode === 'close') {
      await host.evaluate(async (scope) => {
        const h = await import('/control/control.mjs'),
          root = await (await navigator.storage.getDirectory()).getDirectoryHandle(scope);
        if ((await h.read(root, 'probe')) !== 'before') throw Error('write was not paused');
        await h.versionOnlyControl(scope);
      }, scope);
    }
    await release(tab);
    t.diagnostic(
      mode +
        ': observed the held operation, verified v1 unchanged on blocked preflight, froze/thawed the tab and released the operation'
    );
    if (mode === 'close')
      assert.equal(
        await tab.evaluate(async () => {
          await window.pendingWrite;
          return (await import('/control/control.mjs')).read(window.actor.root, 'probe');
        }),
        'after',
        'issued close can publish despite a bare version change'
      );
    await tab.evaluate(async () => {
      (await window.oldReady).terminate();
    });
    await tab.close();
    if (mode === 'pre-lock')
      await host.evaluate(async (scope) => {
        await (await import('/control/control.mjs')).versionOnlyControl(scope);
      }, scope);
    const late = await host.evaluate(async (scope) => {
      const h = await import('/control/control.mjs'),
        root = await (await navigator.storage.getDirectory()).getDirectoryHandle(scope);
      try {
        const k = await h.startOld(root, scope, 'none');
        k.terminate();
        return { booted: true };
      } catch (error) {
        return { booted: false, message: error.message };
      }
    }, scope);
    assert.equal(late.booted, false, JSON.stringify(late));
    assert.match(late.message, /version|lower than/i);
    await host.close();
  });
