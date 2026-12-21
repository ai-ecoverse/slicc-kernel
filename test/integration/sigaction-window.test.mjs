import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';

const fixture = new URL('fixtures/sigwindow/', import.meta.url);
const FILES = [
  'package.json',
  'sigwindow.mjs',
  'bin/sigwindow.wasm',
  'bin/sigwindow-em',
  'bin/sigwindow-em.wasm',
  'bin/sigwindow-plain',
  'bin/sigwindow-plain.wasm',
];
const jspi = typeof WebAssembly.Suspending === 'function';
const BOUND_MS = 20_000;
const decoder = new TextDecoder();

const RUNTIMES = [
  ['Emscripten with its glue', 'sigwindow-em', { emscripten: 'glue' }, ''],
  ['Emscripten run by the kernel', 'sigwindow-em', { emscripten: 'kernel' }, ''],
  ['Emscripten on the async host', 'sigwindow-em', { emscripten: 'kernel', blocking: 'async' }, ''],
  ['WASIX', 'sigwindow', {}, ''],
  ['WASIX on the async host', 'sigwindow', { blocking: 'async' }, ''],
  ['WASIX, sigaction on a pthread', 'sigwindow', {}, 'thread-'],
  ['WASIX, sigaction on a pthread while the main thread spins', 'sigwindow', {}, 'spin-'],
  [
    'WASIX on the async host, sigaction on a pthread',
    'sigwindow',
    { blocking: 'async' },
    'thread-',
  ],
  ['JS', 'sigwindow-js', {}, ''],
];

async function booted(t, options) {
  const kernel = await createNodeKernel(options);
  t.after(() => kernel.terminate());
  for (const file of FILES) {
    await kernel.writeFile(
      `/node_modules/sigwindow/${file}`,
      await readFile(new URL(file, fixture))
    );
  }
  return kernel;
}

async function window(kernel, argv, after) {
  let out = '';
  const shown = () => out.replaceAll('\r\n', '\n');
  const term = await kernel.openTerminal(argv, {
    cwd: '/tmp',
    onData: (bytes) => {
      out += decoder.decode(bytes);
    },
  });
  const started = Date.now();
  while (!shown().includes(`${after}\n`) && Date.now() - started < BOUND_MS)
    await new Promise((resolve) => setTimeout(resolve, 5));
  await new Promise((resolve) => setTimeout(resolve, 100));
  term.signal('SIGTERM');
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(undefined), BOUND_MS);
  });
  const ended = await Promise.race([term.ended, late]);
  clearTimeout(timer);
  if (ended === undefined) {
    term.signal('SIGKILL');
    await term.ended;
  }
  return { ended: ended ?? `still running after ${BOUND_MS} ms`, out: shown() };
}

for (const [runtime, command, options, on] of RUNTIMES) {
  const skip = options.blocking === 'async' && !jspi;
  const whose = on ? "the thread's" : "the program's";
  const issue = on ? '#2747' : '#2742';

  test(`${runtime}: a SIGTERM sent after sigaction ignores it, before ${whose} next kernel call, is ignored (${issue})`, {
    skip,
    timeout: 120_000,
  }, async (t) => {
    const kernel = await booted(t, options);
    assert.deepEqual(await window(kernel, [command, `${on}ignore`], 'before'), {
      ended: { status: 0 },
      out: 'before\nafter\ncaught 0\n',
    });
  });

  test(`${runtime}: a SIGTERM sent after sigaction installs a handler, before ${whose} next kernel call, runs the handler (${issue})`, {
    skip,
    timeout: 120_000,
  }, async (t) => {
    const kernel = await booted(t, options);
    assert.deepEqual(await window(kernel, [command, `${on}catch`], 'before'), {
      ended: { status: 0 },
      out: 'before\nafter\ncaught 15\n',
    });
  });

  test(`${runtime}: a SIGTERM sent after sigaction restores SIG_DFL, before ${whose} next kernel call, ends the program (${issue})`, {
    skip,
    timeout: 120_000,
  }, async (t) => {
    const kernel = await booted(t, options);
    assert.deepEqual(await window(kernel, [command, `${on}default`], 'ignoring'), {
      ended: { status: 143, signal: 'SIGTERM' },
      out: 'ignoring\n',
    });
  });
}

test('an Emscripten program whose sigaction does not call the hook tells the kernel at its next kernel call, as before (#2742)', {
  timeout: 120_000,
}, async (t) => {
  const kernel = await booted(t, { emscripten: 'glue' });
  assert.deepEqual(await window(kernel, ['sigwindow-plain', 'ignore'], 'before'), {
    ended: { status: 143, signal: 'SIGTERM' },
    out: 'before\n',
  });
  assert.deepEqual(await window(kernel, ['sigwindow-plain', 'default'], 'ignoring'), {
    ended: { status: 0 },
    out: 'ignoring\nafter\ncaught 0\n',
  });
});
