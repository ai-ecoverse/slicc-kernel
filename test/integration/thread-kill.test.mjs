import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';

const fixture = new URL('./fixtures/threadkill/', import.meta.url);
const JSPI = typeof WebAssembly.Suspending === 'function';
const GONE = 'ESRCH ESRCH ESRCH ESRCH ESRCH';

for (const [host, options, turns] of [
  ['sync', {}, []],
  ['async', { blocking: 'async', loopSignals: true }, ['turns']],
]) {
  for (const [what, ...runs] of [
    [
      'a signal to a thread that has ended answers ESRCH and never reaches the program, joined or detached',
      ['ended'],
      `pthread_kill before the join: ESRCH\njoined: ${GONE}\ndetached: ${GONE}\nmain handled 0\n`,
    ],
    [
      'a signal to a live thread is handled by that thread, just starting or about to return',
      ['starting', '40', ...turns],
      '40 sent, 40 handled by the new thread, 0 by another\n',
      ['ending', '20'],
      '20 sent, 20 handled by the ending thread, 0 by main\n',
    ],
    [
      'signals sent to a thread until it has ended never reach the main thread',
      ['racing', '40'],
      'sent, main handled 0\n',
    ],
  ])
    test(`${what}, in WASIX on the ${host} host (#2953)`, {
      timeout: 120_000,
      skip: host === 'async' && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false,
    }, async (t) => {
      const kernel = await createNodeKernel(options);
      t.after(() => kernel.terminate());
      for (const file of ['package.json', 'bin/threadkill.wasm'])
        await kernel.writeFile(
          `/node_modules/threadkill/${file}`,
          await readFile(new URL(file, fixture))
        );
      for (let i = 0; i < runs.length; i += 2)
        assert.deepEqual(await kernel.run(['threadkill', ...runs[i]], { cwd: '/' }), {
          status: 0,
          stdout: runs[i + 1],
          stderr: '',
        });
    });
}
