import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';
import { install } from './cut-guests.mjs';

const TIMEOUT = { timeout: 120_000 };
const JSPI = typeof WebAssembly.Suspending === 'function';

const PYTHON = `
import os
said = open('/tmp/said', 'w')
def named(what, fd):
    name = os.readlink('/proc/self/fd/%d' % fd)
    a, b = os.stat(name), os.fstat(fd)
    same = (a.st_dev, a.st_ino) == (b.st_dev, b.st_ino)
    print(what, name, os.readlink('/dev/fd/%d' % fd) == name, same, file=said)
named('stdin', 0)
named('dup', os.dup(0))
named('opened', os.open(os.environ['NAME'], os.O_RDWR))
named('null', os.open('/dev/null', os.O_RDWR))
named('inherited', 40)
said.close()
`;
const says = (terminal) => [
  `stdin ${terminal} True True`,
  `dup ${terminal} True True`,
  `opened ${terminal} True True`,
  'null /dev/null True True',
  'inherited /dev/zero True True',
];

async function boot(t, options, packages = []) {
  const kernel = await createNodeKernel(options);
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils', 'wasix-python', ...packages])
    await install(kernel, name);
  await kernel.writeFile('/tmp/name.py', PYTHON);
  const said = async () =>
    new TextDecoder()
      .decode(await kernel.readFile('/tmp/said'))
      .trimEnd()
      .split('\n');
  return { kernel, said };
}

const RUN = 'NAME=$(tty) python3 /tmp/name.py 40</dev/zero';

for (const [host, options] of [
  ['on the ordinary host', {}],
  ['on the async host', { emscripten: 'kernel', blocking: 'async' }],
])
  test(`a WASIX program finds the name of its terminal in /proc/self/fd, and name and descriptor are the same file, ${host}`, {
    ...TIMEOUT,
    skip: options.blocking && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false,
  }, async (t) => {
    const { kernel, said } = await boot(t, options);
    let shown = '';
    const term = await kernel.openTerminal(['bash', '-c', RUN], {
      onData: (bytes) => {
        shown += new TextDecoder().decode(bytes);
      },
    });
    await term.exited;
    assert.equal(shown, '');
    assert.deepEqual(await said(), says('/dev/tty1'));
  });

test(
  'a WASIX program in screen finds the name of its terminal, and name and descriptor are the same file',
  TIMEOUT,
  async (t) => {
    const { kernel, said } = await boot(t, {}, ['wasm-screen']);
    await kernel.writeFile('/tmp/run.sh', RUN.replace('$(tty)', '/dev/tty'));
    await kernel.run(['bash', '-c', 'screen -D -m bash /tmp/run.sh']);
    assert.deepEqual(await said(), says('/dev/pts/0'));
  }
);
