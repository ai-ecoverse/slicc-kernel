import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const JSPI =
  typeof WebAssembly.Suspending === 'function' && typeof WebAssembly.promising === 'function';
const MODES = [
  ['glue', {}],
  ['kernel', { emscripten: 'kernel' }],
  ['JSPI', { emscripten: 'kernel', blocking: 'async' }],
];
const TIMEOUT = 300_000;

async function install(kernel, name) {
  const base = new URL(`${name}/`, modules);
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    const rel = relative(fileURLToPath(base), file);
    await kernel.writeFile(`/node_modules/@ai-ecoverse/${name}/${rel}`, await readFile(file));
  }
}

async function shell(t, options, users) {
  const kernel = await createNodeKernel({ users, ...options });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  await kernel.users.add({ name: 'cone' });
  const as = users === 'off' ? { cwd: '/tmp' } : { user: 'cone', cwd: '/tmp' };
  return (script) => kernel.run(['bash', '-c', `export PATH=/usr/bin:/bin\n${script}`], as);
}

const ENTERS = [
  'mkdir -p /tmp/q/x && exec 3< /tmp/q/x && exec 4< /tmp/q',
  '(cd -P /dev/fd/3 && pwd -P)',
  '(cd -P /dev/fd/4 && pwd -P)',
  '(cd -P /tmp/q/x && pwd -P)',
  '(cd -P /proc/self/fd/3 && pwd -P)',
  '(exec 0< /tmp/q/x; cd -P /dev/stdin && pwd -P)',
  '(cd /dev/fd/3 && echo "$PWD" && pwd -P)',
  'cd -P /proc/$$/fd/3 && /bin/pwd && touch here && cd -P .. && test -e x/here && pwd -P',
  'mkdir -p /tmp/r/x && exec 5< /tmp/r/x && mv /tmp/r/x /tmp/r/y && mkdir /tmp/r/x && touch /tmp/r/x/new',
  'cd -P /dev/fd/5 && test . -ef /tmp/r/y && test ! . -ef /tmp/r/x && test ! -e new && pwd -P',
].join('\n');

const ENTERED = [
  '/tmp/q/x',
  '/tmp/q',
  '/tmp/q/x',
  '/tmp/q/x',
  '/tmp/q/x',
  '/dev/fd/3',
  '/tmp/q/x',
  '/tmp/q/x',
  '/tmp/q',
  '/tmp/r/y',
];

const REFUSES = [
  'mkdir -p /tmp/n/d && chmod 600 /tmp/n/d && exec 6< /tmp/n/d',
  '(cd -P /dev/fd/6 || echo "alias $?")',
  '(cd -P /tmp/n/d || echo "direct $?")',
  '(cd -P /dev/fd/9 || echo "closed $?")',
  'echo hi > /tmp/f && exec 7< /tmp/f',
  '(cd -P /dev/fd/7 || echo "file $?")',
  'pwd -P',
].join('\n');

for (const [mode, options] of MODES) {
  const skip = options.blocking && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false;
  for (const users of ['off', 'report', 'enforce']) {
    test(`bash in ${mode} mode, users ${users}, changes directory through /dev/fd/N, /proc/self/fd/N and /dev/stdin into the open directory itself, after a rename too (#2525)`, {
      skip,
      timeout: TIMEOUT,
    }, async (t) => {
      const sh = await shell(t, options, users);
      const run = await sh(ENTERS);
      assert.equal(run.stderr, '');
      assert.deepEqual(run.stdout.trimEnd().split('\n'), ENTERED);
      assert.equal(run.status, 0);
    });
  }
  test(`bash in ${mode} mode keeps a directory alias to search permission and refuses a closed or non-directory descriptor, staying where it was (#2525)`, {
    skip,
    timeout: TIMEOUT,
  }, async (t) => {
    const sh = await shell(t, options, 'enforce');
    const run = await sh(REFUSES);
    assert.deepEqual(run.stdout.trimEnd().split('\n'), [
      'alias 1',
      'direct 1',
      'closed 1',
      'file 1',
      '/tmp',
    ]);
    const denied = run.stderr.split('\n').filter((line) => line.endsWith('Permission denied'));
    assert.deepEqual(denied, [
      'bash: line 3: cd: /dev/fd/6: Permission denied',
      'bash: line 4: cd: /tmp/n/d: Permission denied',
    ]);
    assert.equal(run.status, 0);
  });
}
