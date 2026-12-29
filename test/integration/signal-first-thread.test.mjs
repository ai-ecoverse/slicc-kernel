import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';

const fixture = new URL('./fixtures/sigfirst/', import.meta.url);
const JSPI = typeof WebAssembly.Suspending === 'function';

const held = (what) =>
  `${what}: pending, handled while blocked 0, after unblocking 1 by the first thread, 0 by another`;

const TO = {
  first: 'the first thread',
  own: 'the thread that execs',
  other: 'a thread that the exec ends',
  process: 'the process',
};

const rows = [
  [
    'a signal to the first thread, which blocks it, stays pending for it alone until it unblocks',
    'blocked',
    [
      `${held('alone')}, SI_TKILL`,
      `${held('another thread sleeps')}, SI_TKILL`,
      `${held('another thread makes calls')}, SI_TKILL`,
      'its sigpending does not show it',
      `${held('another thread sends it')}, SI_TKILL`,
    ],
  ],
  [
    'a signal to the first thread and the same signal to the process are two: the first thread and another handle one each',
    'both',
    ['one to the first thread, one to the process: while blocked 0 and 1, in the end 1 and 1'],
  ],
  [
    'a signal to the first thread ends a call there that lets it in',
    'wakes',
    [
      'pselect EINTR, handled 1 by the first thread, 0 by another',
      'usleep EINTR, handled 2 by the first thread, 0 by another',
    ],
  ],
  [
    'SIGPIPE for a write of the first thread, which blocks it, stays pending for that thread',
    'broken',
    ['write EPIPE', held('SIGPIPE')],
  ],
  [
    "another thread's sigwait takes a signal to the process, not one to the first thread",
    'waited',
    [
      "10: another thread's sigtimedwait timed out, the first thread's took it",
      "15: another thread's sigtimedwait timed out, the first thread's took it",
      "10 to the process: another thread's sigtimedwait took it",
      "15 to the process: another thread's sigtimedwait took it",
    ],
  ],
  [
    'a terminating signal to the first thread ends the process only once that thread unblocks it',
    'fatal',
    ['alive, SIGTERM pending'],
    { status: 143, signal: 'SIGTERM' },
  ],
  ...[
    ['exec', 'first', true],
    ['exec', 'process', true],
    ['exec', 'other', false],
    ['thread-exec', 'own', true],
    ['thread-exec', 'process', true],
    ['thread-exec', 'first', false],
    ['thread-exec', 'other', false],
  ].map(([mode, to, kept]) => [
    `a blocked signal to ${TO[to]} ${kept ? 'stays pending' : 'is gone'} after an exec by ${mode === 'exec' ? 'the first thread' : 'another thread'}`,
    `${mode} ${to}`,
    kept ? ['SIGTERM pending'] : ['SIGTERM not pending', 'alive'],
    kept ? { status: 143, signal: 'SIGTERM' } : { status: 0 },
  ]),
];

for (const [host, options] of [
  ['sync', {}],
  ['async', { blocking: 'async' }],
])
  for (const [what, mode, lines, end = { status: 0 }] of rows)
    test(`${what}, in WASIX on the ${host} host (#3016)`, {
      timeout: 60_000,
      skip: host === 'async' && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false,
    }, async (t) => {
      const kernel = await createNodeKernel(options);
      t.after(() => kernel.terminate());
      for (const file of ['package.json', 'bin/sigfirst.wasm'])
        await kernel.writeFile(
          `/node_modules/sigfirst/${file}`,
          await readFile(new URL(file, fixture))
        );
      assert.deepEqual(await kernel.run(['sigfirst', ...mode.split(' ')], { cwd: '/' }), {
        ...end,
        stdout: lines.map((line) => `${line}\n`).join(''),
        stderr: '',
      });
    });
