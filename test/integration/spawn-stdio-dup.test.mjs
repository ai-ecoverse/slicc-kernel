import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';

const fixture = new URL('fixtures/dupstdio/', import.meta.url);
const cases = {
  'final dup2': [
    ['self', 'marker', 1],
    ['absent', 'EBADF', -1],
    ['missing-other', 'EBADF', 0],
    ['closed-source', 'EBADF', 0],
  ],
  'ordinary and superseding actions': [
    ['none', 'closed', 0],
    ['then-close', 'device', 0],
    ['then-open', 'replacement', 0],
    ['other', 'marker', 1],
    ['high', 'marker', 1],
  ],
};

for (const [mode, options] of [
  ['glue', { emscripten: 'glue' }],
  ['kernel', { emscripten: 'kernel' }],
  ['JSPI', { emscripten: 'kernel', blocking: 'async' }],
]) {
  for (const [group, rows] of Object.entries(cases)) {
    test(`Emscripten spawn CLOEXEC stdio: ${group} (${mode}, #2460)`, {
      timeout: 90000,
      skip: mode === 'JSPI' && typeof WebAssembly.Suspending !== 'function',
    }, async (t) => {
      const k = await createNodeKernel(options);
      t.after(() => k.terminate());
      for (const file of ['package.json', 'bin/dupstdio', 'bin/dupstdio.wasm'])
        await k.writeFile(`/node_modules/dupstdio/${file}`, await readFile(new URL(file, fixture)));
      await k.writeFile('/tmp/marker', 'K');
      await k.writeFile('/tmp/replacement', 'Z');
      for (const [name, result, offset] of rows) {
        const r = await k.run(['dupstdio', name]);
        const stdout = [0, 1, 2].map((n) => `${n} ${name} ${result} ${offset}\n`).join('');
        assert.deepEqual(r, { status: 0, stdout, stderr: '' }, `${mode} ${name}`);
      }
    });
  }
}
