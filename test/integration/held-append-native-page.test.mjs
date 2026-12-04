import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { launch } from './chrome.mjs';

const fixture = new URL('fixtures/held-append-native/worker.mjs', import.meta.url);
const bundle = await build({
  entryPoints: [fileURLToPath(fixture)],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'browser',
});
const chrome = await launch();
after(() => chrome.close());

async function actor(page, name) {
  await page.goto('/');
  await page.evaluate((source) => {
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    const w = new Worker(url, { type: 'module' });
    window.heldCall = (op, arg) =>
      new Promise((resolve, reject) => {
        w.onerror = (e) => reject(Error(e.message));
        w.onmessage = ({ data }) =>
          data.error ? reject(Error(data.error)) : resolve(data.value ?? null);
        w.postMessage([op, arg]);
      });
    window.stopHeld = () => {
      w.terminate();
      URL.revokeObjectURL(url);
    };
  }, bundle.outputFiles[0].text);
  const call = (op, arg) => page.evaluate((op, arg) => window.heldCall(op, arg), op, arg);
  await call('init', name);
  return call;
}

async function pair(t, run) {
  const a = await chrome.page(t),
    b = await a.tab(),
    name = 'append-' + crypto.randomUUID();
  const [writer, peer] = await Promise.all([actor(a, name), actor(b, name)]);
  try {
    assert.deepEqual(await Promise.all([writer('joined'), peer('joined')]), [true, true]);
    await peer('seed');
    const { fid, nativeFile, count } = await writer('open');
    assert.ok(fid && nativeFile);
    assert.equal(count, 1);
    await run(writer, peer, fid, count);
  } finally {
    await Promise.all([a, b].map((p) => p.evaluate(() => window.stopHeld())));
    await a.evaluate(async (name) => {
      await (await navigator.storage.getDirectory()).removeEntry(name, { recursive: true });
      indexedDB.deleteDatabase(name);
    }, name);
  }
}

for (const point of ['peered', 'peerSettled']) {
  test('native OPFS: held O_APPEND across ' + point + ', rename and old-name recreation (#2449)', {
    timeout: 90000,
  }, async (t) => {
    await pair(t, async (writer, peer, fid, count) => {
      assert.equal(await writer('pauseAppend', point), '/a/log');
      await peer('move');
      assert.equal(await writer('moved'), '/b/log');
      const other = await peer('recreate');
      assert.ok(other && other !== fid);
      const before = [
        { fid: other, text: 'replacement' },
        { fid, text: 'original+' },
      ];
      assert.deepEqual(await peer('snapshot'), before);
      const result = await writer('finish');
      const files = await peer('snapshot');
      assert.deepEqual({ result, files }, { result: { code: 'ESTALE' }, files: before });
      const end = await peer('pathAppend');
      const after = await peer('snapshot');
      assert.deepEqual(
        { end, after },
        {
          end: 12,
          after: [
            { fid: other, text: 'replacementP' },
            { fid, text: 'original+' },
          ],
        }
      );
      console.log(
        JSON.stringify({
          point,
          validDescriptorCount: count,
          result,
          files,
          pathAppendEnd: end,
          after,
        })
      );
    });
  });
}

for (const replacement of [false, true]) {
  const scenario = replacement
    ? 'foreign physical replacement, stale sidecar'
    : 'unchanged committed destination';
  test(
    'native OPFS: descriptor append after copying a held child: ' + scenario,
    { timeout: 90000 },
    (t) =>
      pair(t, async (writer, peer, fid) => {
        assert.deepEqual(await peer('copiedMove'), [['b', 'log']]);
        assert.equal(await writer('moved'), '/b/log');
        assert.deepEqual(await peer('movedFile'), { fid, text: 'original+' });
        if (replacement) {
          const other = await peer('interruptedReplacement');
          assert.ok(other && other !== fid);
          await writer('forgetMoved');
        }
        const before = await writer('inspectHeld');
        const copiedHandle = await peer('inspectCopy');
        assert.deepEqual(before.raw, { fid, text: replacement ? 'foreign' : 'original+' });
        const result = await writer('writeMoved');
        const after = await peer('movedFile');
        console.log(JSON.stringify({ scenario, before, copiedHandle, result, after }));
        assert.deepEqual(
          { result, after },
          {
            result: replacement ? { code: 'ESTALE' } : { count: 1 },
            after: { fid, text: replacement ? 'foreign' : 'original+!' },
          }
        );
      })
  );
}
