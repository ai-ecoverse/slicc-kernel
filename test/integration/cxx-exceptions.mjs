import assert from 'node:assert/strict';

export const FILES = [
  'package.json',
  'bin/cxxthrow',
  'bin/cxxthrow.wasm',
  'bin/cxxthrow-dyncalls',
  'bin/cxxthrow-dyncalls.wasm',
];

export const BUILDS = ['cxxthrow', 'cxxthrow-dyncalls'];

const NATIVE = {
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
  signal: [
    'the handler caught 11',
    'uncaught after the signal 1',
    'caught 13',
    'out of the handler 12',
    'uncaught 0',
  ],
  exit: ['atexit'],
};

export const MODES = Object.keys(NATIVE);

export async function likeNative(run, mode) {
  for (const build of BUILDS) {
    const { status, stdout, stderr } = await run([build, mode]);
    assert.deepEqual(
      { status, stdout, stderr },
      { status: mode === 'exit' ? 7 : 0, stdout: `${NATIVE[mode].join('\n')}\n`, stderr: '' },
      build
    );
  }
}

export async function endsWithAnError(run, { named }) {
  for (const build of BUILDS) {
    for (const [mode, printed, message] of [
      ['uncaught', '~main uncaught 1\n', named ? /exception of type St12out_of_range/ : /./],
      ['noexcept', '', /^Aborted\(\)/],
      ['bare', '', /^Aborted\(no exception to throw\)/],
    ]) {
      const { status, stdout, stderr } = await run([build, mode]);
      assert.deepEqual([status, stdout], [70, printed], `${build} ${mode}: ${stderr}`);
      assert.match(stderr, message);
    }
  }
}
