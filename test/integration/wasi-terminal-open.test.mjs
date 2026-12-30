import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';
import { install } from './cut-guests.mjs';

const PYTHON = `
import os, stat, sys
said = open('/tmp/said', 'w')
def say(what, make):
    try: print(what, make(), file=said)
    except OSError as e: print(what, e.strerror, file=said)
def terminal(name):
    fd = os.open(name, os.O_RDWR)
    try: return os.isatty(fd), stat.S_ISCHR(os.fstat(fd).st_mode), os.write(fd, b'here'), os.stat(name).st_rdev == os.fstat(0).st_rdev
    finally: os.close(fd)
def writer(name):
    with open(name, 'w') as f: return f.isatty(), f.write('there')
name = sys.argv[1]
say('fd', lambda: terminal(name))
say('file', lambda: writer(name))
say('own', lambda: terminal('/dev/tty'))
say('exclusive', lambda: os.open(name, os.O_RDWR | os.O_CREAT | os.O_EXCL))
say('folder', lambda: os.open(name, os.O_RDONLY | os.O_DIRECTORY))
say('missing', lambda: os.open('/dev/pts/77', os.O_RDWR))
said.close()
`;

const SAYS = [
  'fd (True, True, 4, True)',
  'file (True, 5)',
  'own (True, True, 4, True)',
  'exclusive File exists',
  'folder Not a directory',
  'missing No such file or directory',
];

test('a WASIX program opens the terminal it runs on by its name under /dev/pts', {
  timeout: 120_000,
}, async (t) => {
  const kernel = await createNodeKernel();
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils', 'wasm-screen', 'wasix-python'])
    await install(kernel, name);
  await kernel.writeFile('/tmp/terminal.py', PYTHON);
  const script = `screen -D -m -L -Logfile /tmp/screen bash -c 'python3 /tmp/terminal.py $(tty)'; cat /tmp/said`;
  const { stdout, stderr } = await kernel.run(['bash', '-c', script]);
  assert.deepEqual([stdout.trimEnd().split('\n'), stderr], [SAYS, '']);
  const shown = new TextDecoder().decode(await kernel.readFile('/tmp/screen'));
  assert.equal(shown, 'heretherehere');
});
