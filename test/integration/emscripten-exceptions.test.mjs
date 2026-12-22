import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';

const JSPI = typeof WebAssembly.Suspending === 'function';
const MODES = [
  ['through its own glue', { emscripten: 'glue' }],
  ['when the kernel runs it', { emscripten: 'kernel' }],
  ['on the async (JSPI) host', { emscripten: 'kernel', blocking: 'async' }],
];

const OUTPUT = {
  select: [
    'int 42',
    'uncaught after 0',
    'Right 2',
    'uncaught after 0',
    'logic_error range',
    'uncaught after 0',
    'text text',
    'uncaught after 0',
    'anything else',
    'uncaught after 0',
    'Left pointer null 1',
    'uncaught after 0',
    'nothing thrown',
    'went on',
    'uncaught after 0',
  ],
  unwind: [
    '~inner uncaught 1',
    'inside a destructor caught 7',
    'uncaught there 1',
    '~middle uncaught 1',
    '~outer uncaught 1',
    'caught 5',
    'live 1',
    'destroy exception 5',
    'live 0',
    '~second member uncaught 1',
    '~first member uncaught 1',
    'caught constructor',
  ],
  rethrow: [
    'sorted range',
    'sorted range',
    'and then range',
    'first catch 8',
    '~rethrowing uncaught 1',
    'same object 1',
    'live 1',
    'destroy exception 8',
    'live 0',
    'destroy exception 9',
    'caught translated',
    'live 0',
    'uncaught 0',
  ],
  pointer: [
    'kept live 1',
    'again 6',
    'again 6',
    'kept live 1',
    'destroy exception 6',
    'released live 0',
  ],
  longjmp: ['setjmp returned 3', 'int 42', 'uncaught after 0'],
};

const fixture = new URL('fixtures/cxxthrow/', import.meta.url);

async function boot(t, options) {
  const kernel = await createNodeKernel({ users: 'off', ...options });
  t.after(() => kernel.terminate());
  for (const file of ['package.json', 'bin/cxxthrow', 'bin/cxxthrow.wasm'])
    await kernel.writeFile(
      `/node_modules/cxxthrow/${file}`,
      await readFile(new URL(file, fixture))
    );
  return (mode) => kernel.run(['cxxthrow', mode], { cwd: '/tmp' });
}

for (const [where, options] of MODES) {
  const skip = options.blocking && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false;

  for (const [mode, lines] of Object.entries(OUTPUT))
    test(`a C++ program ${where} gives what a native build prints for ${mode} (#2816)`, {
      skip,
    }, async (t) => {
      const run = await boot(t, options);
      assert.deepEqual(await run(mode), { status: 0, stdout: `${lines.join('\n')}\n`, stderr: '' });
    });

  test(`exit() inside a try block ${where} runs atexit handlers and no catch block or destructor (#2816)`, {
    skip,
  }, async (t) => {
    const run = await boot(t, options);
    assert.deepEqual(await run('exit'), { status: 7, stdout: 'atexit\n', stderr: '' });
  });

  test(`a C++ exception nobody catches ends the program ${where} with an error (#2816)`, {
    skip,
  }, async (t) => {
    const run = await boot(t, options);
    const uncaught = await run('uncaught');
    assert.deepEqual([uncaught.status, uncaught.stdout], [70, '~main uncaught 1\n']);
    if (options.emscripten === 'kernel')
      assert.match(uncaught.stderr, /uncaught C\+\+ exception of type St12out_of_range/);
    for (const [mode, message] of [
      ['noexcept', /^Aborted\(\)/],
      ['bare', /^Aborted\(no exception to throw\)/],
    ]) {
      const { status, stdout, stderr } = await run(mode);
      assert.deepEqual([status, stdout], [70, ''], mode);
      assert.match(stderr, message);
    }
  });
}
