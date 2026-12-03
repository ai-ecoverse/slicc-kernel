import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { launch } from '@ai-ecoverse/slicc-shared-web/harness';
import { build } from 'esbuild';
import lockfile from '../../package-lock.json' with { type: 'json' };

let chrome, compiled;
before(async () => {
  const dist = new URL('.', import.meta.resolve('slicc-kernel-preupgrade')),
    pkg = JSON.parse(await readFile(new URL('../package.json', dist), 'utf8'));
  assert.equal(pkg.name, '@ai-ecoverse/slicc-kernel');
  assert.equal(pkg.version, '1.199.7');
  assert.equal(
    lockfile.packages['node_modules/slicc-kernel-preupgrade'].integrity,
    'sha512-+XqObTLlyopHx4bqxoJh+LavVydCj2E1H+sxs2DCwChX5KYA/pzkEyTl6HMEl4DVa2pfoQsMzCRB7UYRuLVcmw=='
  );
  compiled = await mkdtemp(join(tmpdir(), 'slicc-split-reader-'));
  await build({
    entryPoints: ['src/fs/legacy-export.ts'],
    outfile: join(compiled, 'export.mjs'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
  });
  chrome = await launch({
    roots: [
      ['/release/', fileURLToPath(dist)],
      ['/inspect/', compiled],
      ['/control/', 'test/integration/fixtures/preupgrade-control/'],
    ],
    isolated: true,
    timeout: 45000,
  });
});
after(async () => {
  try {
    await chrome?.close();
  } finally {
    if (compiled) await rm(compiled, { recursive: true, force: true });
  }
});

test('inspect and verify both OPFS trees from a real released worker killed after the first native child move', {
  timeout: 150000,
}, async (t) => {
  const mover = await chrome.page(t),
    observer = await mover.tab(),
    scope = 'cutover-fixture-' + crypto.randomUUID();
  await mover.goto('/control/blank.html');
  await observer.goto('/control/blank.html');
  const moved = await mover.evaluate(
    async (s) => (await import('/control/split-history.mjs')).interrupt(s),
    scope
  );
  assert.ok(['a', 'b'].includes(moved));
  const remaining = moved === 'a' ? 'b' : 'a';
  await mover.close();
  const snapshot = () =>
    observer.evaluate(async (s) => (await import('/control/split-history.mjs')).oldState(s), scope);
  const before = await snapshot();
  assert.equal(before.records.length, 1);
  const [{ path: intent, rename }] = before.records;
  assert.equal(rename.from, '/old');
  assert.equal(rename.to, '/new');
  assert.equal(typeof rename.lock, 'string');
  assert.ok(rename.root.ino);
  assert.equal(rename.sourceCleanup, undefined);
  assert.equal(rename.replaceId, undefined);
  assert.equal(
    before.metadata.some((r) => r.path.startsWith('rename-target:' + intent)),
    false
  );
  const directory = (name) => before.tree.find((r) => r[0] === name)[2];
  assert.deepEqual(directory('old'), [[remaining, 'file', remaining.toUpperCase()]]);
  assert.deepEqual(directory('new'), [[moved, 'file', moved.toUpperCase()]]);
  assert.equal(before.metadata.find((r) => r.path === '/old/a').mode, 0o640);
  assert.equal(before.metadata.find((r) => r.path === '/old/b').mode, 0o604);
  const inspect = () =>
    observer.evaluate(
      async ([s, i]) => {
        const h = await import('/control/split-history.mjs'),
          api = await import('/inspect/export.mjs'),
          reader = await h.reader(s),
          { sink } = await h.roots(s);
        return {
          classified: await api.inspectOldRenames(reader),
          verified: await api.verifyOldRenameExport(reader, i, sink),
          source: await h.tree(await sink.getDirectoryHandle('source')),
          destination: await h.tree(await sink.getDirectoryHandle('destination')),
          metadata: JSON.parse(
            await (await (await sink.getFileHandle('metadata.json')).getFile()).text()
          ),
        };
      },
      [scope, intent]
    );
  await observer.evaluate(
    async ([s, i]) => {
      const h = await import('/control/split-history.mjs'),
        api = await import('/inspect/export.mjs'),
        { sink } = await h.roots(s);
      await api.exportOldRename(await h.reader(s), i, sink);
    },
    [scope, intent]
  );
  await observer.reload();
  const classification = { kind: 'ambiguous-legacy-rename', intent, from: '/old', to: '/new' },
    saved = await inspect();
  assert.deepEqual(saved.classified, [classification]);
  assert.deepEqual(saved.verified, classification);
  assert.deepEqual(saved.source, directory('old'));
  assert.deepEqual(saved.destination, directory('new'));
  assert.deepEqual(saved.metadata, before.metadata);
  assert.deepEqual(await snapshot(), before);
  const substituted = await observer.evaluate(
    async ([s, leaf]) => {
      const h = await import('/control/split-history.mjs'),
        { put } = await import('/control/control.mjs'),
        { root } = await h.roots(s);
      await root.removeEntry('new', { recursive: true });
      const absent = await root.getDirectoryHandle('new').then(
        () => false,
        (e) => {
          if (e.name !== 'NotFoundError') throw e;
          return true;
        }
      );
      const replacement = await root.getDirectoryHandle('new', { create: true });
      await put(replacement, leaf, leaf.toUpperCase());
      return absent;
    },
    [scope, moved]
  );
  assert.equal(
    substituted,
    true,
    'the original destination was removed before the substitute was created'
  );
  assert.deepEqual(await snapshot(), before);
  assert.deepEqual(await inspect(), saved);
  await observer.evaluate(
    async ([s, leaf]) => {
      const h = await import('/control/split-history.mjs'),
        { put } = await import('/control/control.mjs'),
        { sink } = await h.roots(s);
      await put(await sink.getDirectoryHandle('destination'), leaf, 'corrupt');
    },
    [scope, moved]
  );
  await assert.rejects(inspect(), /EIO/);
  assert.deepEqual(await snapshot(), before);
  t.diagnostic(
    '1.199.7 wrote a real unbound split intent, moved ' +
      moved +
      ' natively, and died. Cold export verified both slots and original metadata. An independently substituted destination produced identical observations; export corruption was rejected.'
  );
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
