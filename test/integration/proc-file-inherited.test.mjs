import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';
import { install } from './cut-guests.mjs';

const MODES = [
  ['with its own glue', {}],
  ['the kernel runs itself', { emscripten: 'kernel' }],
  ['on the async (JSPI) host', { emscripten: 'kernel', blocking: 'async' }],
];

const PYTHON = `import os, sys
for fd in map(int, sys.argv[2:]):
    try: got = os.read(fd, int(sys.argv[1])).decode()
    except OSError as e: got = 'errno %d' % e.errno
    print(got.split('\\n')[0].strip())
`;

const STAT = `import os
st = os.fstat(34)
print('%o %d %s' % (st.st_mode, st.st_nlink, os.readlink('/proc/self/fd/34')))
try: os.write(34, b'x')
except OSError as e: print('no write')
try: os.open('/proc/self/fd/34', os.O_WRONLY)
except OSError as e: print('no reopen for writing')
print(os.read(os.open('/proc/self/fd/34', os.O_RDONLY), 13).decode())
`;

const JS = `export default async function main(ctx) {
  const text = new TextDecoder().decode(await ctx.read(Number(ctx.argv[1]), 13));
  await ctx.write(1, text + '\\n');
}`;

for (const [how, options] of MODES)
  test(`a program that bash ${how} starts gets the /proc and /sys files bash holds open, at bash's offset`, {
    timeout: 120_000,
    skip:
      options.blocking && typeof WebAssembly.Suspending !== 'function'
        ? 'this Node has no WebAssembly.Suspending (JSPI)'
        : false,
  }, async (t) => {
    const devices = {
      open() {
        throw new Error('no port in this test');
      },
    };
    const kernel = await createNodeKernel({ users: 'enforce', devices, ...options });
    t.after(() => kernel.terminate());
    for (const name of ['wasm-bash', 'wasm-coreutils', 'wasix-python']) await install(kernel, name);
    await kernel.devices.add({ path: 'ttyUSB3' });
    await kernel.writeFile('/tmp/read.py', PYTHON);
    await kernel.writeFile('/tmp/stat.py', STAT);
    await kernel.writeFile('/node_modules/reads/main.mjs', JS);
    const slicc = { commands: { reads: { abi: 'js', module: 'main.mjs' } } };
    await kernel.writeFile(
      '/node_modules/reads/package.json',
      JSON.stringify({ name: 'reads', slicc })
    );
    const bash = async (...script) => {
      const r = await kernel.run(['bash', '-c', script.join('\n')], { cwd: '/tmp' });
      assert.deepEqual([r.status, r.stderr], [0, ''], script.join('; '));
      return r.stdout.trimEnd().split('\n');
    };
    const VERSION = 'exec 34</proc/version';
    const LINUX = 'Linux version';

    await t.test('a WASIX program, spawned, from a subshell and by exec', async () => {
      for (const line of ['X; true', '(X); true', 'exec X'])
        assert.deepEqual(await bash(VERSION, line.replace('X', 'python3 /tmp/read.py 13 34')), [
          LINUX,
        ]);
    });
    await t.test('a bash and a JS program', async () => {
      assert.deepEqual(await bash(VERSION, `bash -c 'read -r -n 13 -u 34 x; echo "$x"'`), [LINUX]);
      if (!options.blocking) assert.deepEqual(await bash(VERSION, 'reads 34'), [LINUX]);
    });
    await t.test('the file of the process that opened it, and other files', async () => {
      const files = '35</proc/mounts 36</proc/sys/kernel/ostype 37</sys/class/tty/ttyUSB3/dev';
      const [name, mounts, ostype, dev, own] = await bash(
        `exec 34</proc/$$/status ${files}`,
        'python3 /tmp/read.py 400 34 35 36 37',
        'read -r own </sys/class/tty/ttyUSB3/dev; echo "$own"'
      );
      assert.deepEqual([name, ostype, dev], ['Name:\tbash', 'Linux', own]);
      assert.match(mounts, / \/ /);
    });
    await t.test(
      'one offset for both, also for a duplicate, and its own for each open',
      async () => {
        assert.deepEqual(
          await bash(
            `${VERSION} 36</proc/version; exec 35<&34`,
            'read -r -n 6 -u 34 x; echo "$x"',
            'python3 /tmp/read.py 4 34 35 36',
            'read -r -n 4 -u 34 x; echo "$x"',
            'read -r -n 5 -u 36 x; echo "$x"'
          ),
          ['Linux', 'vers', 'ion', 'Linu', '6.0.', 'x ver']
        );
      }
    );
    await t.test('the file on stdin too, and nothing after bash closes it', async () => {
      assert.deepEqual(await bash(VERSION, 'python3 /tmp/read.py 13 34 <&34'), [LINUX]);
      assert.deepEqual(await bash(VERSION, 'python3 /tmp/read.py 13 34 34<&-'), ['errno 8']);
    });
    await t.test('one link, in a forked subshell and in bash after the fork', async () => {
      for (const line of ['(X; true)', '(true); X']) {
        const links = line.replace('X', "stat -L -c '%h %a' /proc/self/fd/34");
        assert.deepEqual(await bash(VERSION, links), ['1 444'], line);
        const [shown] = await bash(VERSION, line.replace('X', 'python3 /tmp/stat.py'));
        assert.equal(shown, '100444 1 /proc/version', line);
      }
    });
    await t.test('its mode and name, and only for reading', async () => {
      assert.deepEqual(await bash(VERSION, 'python3 /tmp/stat.py'), [
        '100444 1 /proc/version',
        'no write',
        'no reopen for writing',
        LINUX,
      ]);
    });
  });
