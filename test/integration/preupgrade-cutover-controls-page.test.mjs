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
      ['/candidate/', 'dist/'],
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

test('opt-in BIOS v0 uses the fail-closed candidate or rejects a real pre-upgrade worker before ordinary init', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/control/blank.html');
  const result = await page.evaluate(async () => {
    const current = await import('/candidate/index.js'),
      old = await import('/release/index.js'),
      scope = 'cutover-fixture-' + crypto.randomUUID(),
      root = await (await navigator.storage.getDirectory()).getDirectoryHandle(scope, {
        create: true,
      });
    const snapshots = async () => ({
      files: await Array.fromAsync(root.keys()),
      dbs: (await indexedDB.databases())
        .filter((db) => db.name?.includes(scope))
        .map((v) => [v.name, v.version]),
    });
    const before = await snapshots();
    const outcomes = [];
    for (const mode of ['old', 'cancel', 'held']) {
      const notices = [];
      let acquired = 0,
        released = 0;
      const cutover = {
        protocol: current.CUTOVER_PROTOCOL,
        onBlocked: async (n) => {
          notices.push(n.reason);
          return mode === 'cancel'
            ? 'cancel'
            : n.reason === 'cutover-required'
              ? 'confirm'
              : 'cancel';
        },
        acquireManagedWriters: async () => {
          acquired++;
          return {
            status: 'held',
            release: async () => {
              released++;
            },
          };
        },
      };
      let failed;
      try {
        await current.createKernel({
          root,
          metadata: scope,
          ca: false,
          media: false,
          cutover,
          worker: new URL(
            (mode === 'old' ? '/release/' : '/candidate/') + 'kernel-worker.js',
            location.href
          ),
        });
      } catch (err) {
        failed = [err.name, err.code];
      }
      outcomes.push({ mode, notices, acquired, released, failed, after: await snapshots() });
    }
    return {
      protocol: current.CUTOVER_PROTOCOL,
      oldSupports: old.CUTOVER_PROTOCOL !== undefined,
      before,
      outcomes,
    };
  });
  assert.equal(result.protocol, 'slicc7-cutover-v0');
  assert.equal(result.oldSupports, false);
  assert.deepEqual(result.before, { files: [], dbs: [] });
  for (const row of result.outcomes) {
    assert.deepEqual(row.after, result.before);
    if (row.mode === 'old') {
      assert.deepEqual(row.notices, []);
      assert.equal(row.failed[1], 'ECUTOVERUNAVAILABLE');
    } else if (row.mode === 'cancel') {
      assert.deepEqual(row.notices, ['cutover-required']);
      assert.equal(row.failed[0], 'AbortError');
    } else {
      assert.deepEqual(row.notices, ['cutover-required', 'cutover-unavailable']);
      assert.equal(row.failed[1], 'ECUTOVERUNAVAILABLE');
    }
    assert.equal(row.acquired, row.mode === 'held' ? 1 : 0);
    assert.equal(row.released, row.acquired);
  }
});

for (const observe of ['replace', 'meta'])
  test('an actual v1 installer SharedWorker with ' +
    observe +
    ' in flight is not fenced by an ordinary DB open', { timeout: 90000 }, async (t) => {
    const page = await chrome.page(t);
    await page.goto('/control/blank.html');
    const out = await page.evaluate(async (observe) => {
      const h = await import('/control/control.mjs'),
        old = await import('/release/meta.js'),
        current = await import('/candidate/meta.js');
      const scope = 'cutover-fixture-' + crypto.randomUUID(),
        root = await (await navigator.storage.getDirectory()).getDirectoryHandle(scope, {
          create: true,
        });
      await h.put(root, 'probe', 'before');
      await old.writeMetadata(root, [{ path: '/probe', mode: 0o600 }], { metadata: scope });
      const worker = new SharedWorker('/control/meta-actor.mjs', { type: 'module', name: scope }),
        held = Promise.withResolvers(),
        versionChange = Promise.withResolvers(),
        finished = Promise.withResolvers();
      worker.onerror = (e) => {
        held.reject(Error(e.message));
        finished.reject(Error(e.message));
      };
      worker.port.onmessage = ({ data }) => {
        if (data.versionChange) versionChange.resolve('prior-connection-notified');
        if (data.held) held.resolve(data.held);
        if (data.result) finished.resolve(data.result);
        if (data.error) {
          held.reject(Error(data.error));
          finished.reject(Error(data.error));
        }
      };
      worker.port.postMessage({ op: 'start', scope, observe });
      const at = await held.promise;
      const locks = await navigator.locks.query(),
        rootPeers = locks.held.filter((l) =>
          l.name.startsWith('slicc-kernel-dirs:' + scope + ':watch:')
        ).length;
      const before = await h.read(root, 'probe');
      let phase;
      const upgrade = indexedDB.open(scope, 2);
      const upgraded = new Promise((resolve, reject) => {
        upgrade.onerror = () => reject(upgrade.error);
        upgrade.onsuccess = () => {
          upgrade.result.close();
          resolve('opened');
        };
      });
      try {
        phase =
          observe === 'meta'
            ? await Promise.race([versionChange.promise, upgraded])
            : await upgraded;
      } finally {
        worker.port.postMessage({ op: 'resume' });
      }
      const result = await finished.promise;
      await upgraded;
      worker.port.close();
      const names = async () =>
          (await indexedDB.databases()).map((e) => [e.name, e.version]).sort(),
        prior = await names();
      const refusals = [];
      for (const mod of [old, current]) {
        try {
          await mod.writeMetadata(root, [{ path: '/probe', mode: 0o700 }], { metadata: scope });
          refusals.push('wrote');
        } catch (e) {
          refusals.push(e.name);
        }
      }
      const read = await new Promise((resolve, reject) => {
        const req = indexedDB.open(scope, 2);
        req.onsuccess = () => {
          const db = req.result,
            tx = db.transaction('entries'),
            entry = tx.objectStore('entries').get('/probe');
          tx.oncomplete = () => {
            db.close();
            resolve(entry.result.mode);
          };
          tx.onabort = () => reject(tx.error);
        };
        req.onerror = () => reject(req.error);
      });
      return {
        at,
        rootPeers,
        before,
        phase,
        result,
        bytes: await h.read(root, 'probe'),
        read,
        refusals,
        dbsUnchanged: JSON.stringify(prior) === JSON.stringify(await names()),
      };
    }, observe);
    assert.deepEqual(out, {
      at: observe === 'meta' ? 'issued-IDB-put' : 'issued-OPFS-write',
      rootPeers: 0,
      before: 'before',
      phase: observe === 'meta' ? 'prior-connection-notified' : 'opened',
      result: observe === 'meta' ? 'wrote' : 'VersionError',
      bytes: observe === 'meta' ? 'before' : 'after',
      read: observe === 'meta' ? 0o711 : 0o600,
      refusals: ['VersionError', 'VersionError'],
      dbsUnchanged: true,
    });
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
