import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';

const fixture = new URL('./fixtures/sigjoined/', import.meta.url);
const JSPI = typeof WebAssembly.Suspending === 'function';
const COPIES = 8;

const rows = [
  [
    'a signal the first thread blocks stays pending for the process when other threads end, and is handled on unblocking',
    ['joined', '60'],
    '60 sent, 60 pending, 60 after another thread, 0 handled before unblocking, 60 after\n',
  ],
  [
    'a terminating signal the first thread blocks stays pending when a thread that did not block it has ended',
    ['fatal', '60'],
    '60 sent, 60 pending, 60 taken by sigwait\n',
  ],
  [
    'a signal the first thread blocks is handled by some thread that does not, though those threads keep ending',
    ['churn', '40'],
    '40 sent, 40 handled while threads end, 0 by main\n',
  ],
  [
    'a signal the first thread blocks is handled by a thread that sleeps or waits on a condition',
    ['parked', '5'],
    '5 sent, 5 handled by a sleeping thread, 5 by one that waits on a condition\n',
  ],
  [
    'a signal the first thread waits for with sigwait goes there, not to a thread that does not block it',
    ['waited', '4'],
    '4 sent, 4 taken by sigwait, 0 handled\n',
  ],
];

async function start(t, options) {
  const kernel = await createNodeKernel(options);
  t.after(() => kernel.terminate());
  for (const file of ['package.json', 'bin/sigjoined.wasm'])
    await kernel.writeFile(
      `/node_modules/sigjoined/${file}`,
      await readFile(new URL(file, fixture))
    );
  return (args) => kernel.run(['sigjoined', ...args], { cwd: '/' });
}

for (const [host, options] of [
  ['sync', {}],
  ['async', { blocking: 'async' }],
])
  for (const [what, args, stdout] of rows)
    test(`${what}, in ${COPIES} WASIX programs at once on the ${host} host (#3013)`, {
      timeout: 120_000,
      skip: host === 'async' && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false,
    }, async (t) => {
      const run = await start(t, options);
      const copies = await Promise.all(Array.from({ length: COPIES }, () => run(args)));
      assert.deepEqual(
        copies,
        copies.map(() => ({ status: 0, stdout, stderr: '' }))
      );
    });

test('a terminating signal the first thread blocks ends the process though the thread that does not block it only computes (#3013)', async (t) => {
  const run = await start(t, {});
  assert.deepEqual(await run(['spin']), {
    status: 143,
    signal: 'SIGTERM',
    stdout: '',
    stderr: '',
  });
});
