import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import {
  checkedOut,
  EMSCRIPTEN,
  FILES,
  GIT,
  PTHREAD,
  rowsOf,
  shift,
  still,
  WASIX,
} from './close-mtime.mjs';
import { booted, installPackage } from './kernel.mjs';

const chrome = await launch();
after(() => chrome.close());

for (const [kind, command, host, options] of [
  ['Emscripten', EMSCRIPTEN, 'the default host', {}],
  ['Emscripten', EMSCRIPTEN, 'holdFiles', { holdFiles: true }],
  ['Emscripten', EMSCRIPTEN, "emscripten: 'kernel'", { emscripten: 'kernel' }],
  ['WASIX', WASIX, 'the default host', {}],
  ['WASIX', WASIX, 'holdFiles', { holdFiles: true }],
  ['WASIX pthread', PTHREAD, 'the default host', {}],
])
  test(`${kind}: on the OPFS root in a page, closing a file keeps the times its program saw, with ${host} (#2962)`, async (t) => {
    const { page, bash } = await booted(chrome, t, options);
    const copy = (files) =>
      window.copyTree('fixtures/closetime/', 'node_modules/closetime/', files);
    await page.evaluate(copy, FILES);
    for (const { name, script, written } of rowsOf(command)) {
      const r = shift(await bash(`mkdir -p /home/times && cd /home/times && ${script}`));
      assert.deepEqual(r, still(written, r), name);
    }
  });

test('on the OPFS root in a page, git checkout leaves the times of its files as its index has them (#2962)', async (t) => {
  const { page, bash } = await booted(chrome, t);
  await installPackage(page, 'wasm-git');
  const r = checkedOut(await bash(`mkdir -p /home/times && cd /home/times && ${GIT}`));
  assert.match(r.files, /^(?:ctime: \d+:\d+\nmtime: \d+:\d+\n){6}$/);
  assert.deepEqual(r, { status: 0, stderr: '', files: r.files, index: r.files });
});
