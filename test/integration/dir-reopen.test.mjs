import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';

const fixture = new URL('fixtures/dirreopen/', import.meta.url);
const FILES = ['bin/dirreopen', 'bin/dirreopen.wasm', 'package.json'];
const JSPI =
  typeof WebAssembly.Suspending === 'function' && typeof WebAssembly.promising === 'function';
const GLUE = ['glue', {}];
const KERNEL = [
  ['kernel', { emscripten: 'kernel' }],
  ['JSPI', { emscripten: 'kernel', blocking: 'async' }],
];
const ROWS = {
  lifetime: [
    'fixture',
    'source',
    'reopen',
    'nested',
    'independent',
    'close source',
    'fstat',
    'openat',
    'fstatat',
    'empty path',
    'name',
    'nested after',
    'reopen after',
    'dup',
    'dupfd',
    'close reopened',
    'dup after',
    'fchdir',
    'close dups',
    'close nested',
    'independent after',
    'close last',
    'released',
    'fd reuse',
  ],
  binding: [
    'fixture',
    'source',
    'moved',
    'other',
    'reopen',
    'close source',
    'openat',
    'name',
    'renamed',
    'renamed openat',
    'renamed name',
    'renamed nested',
    'close',
    'spelling untouched',
  ],
  full: [
    'fixture',
    'source',
    'filled',
    'refused',
    'freed',
    'room',
    'close source',
    'after',
    'close',
    'fd reuse',
  ],
  removed: [
    'fixture',
    'source',
    'remove',
    'source removed',
    'replacement',
    'reopen',
    'nested',
    'independent',
    'close source',
    'fstat',
    'empty path',
    'no lookup',
    'no create',
    'replacement moved',
    'reopen after',
    'dup',
    'close reopened',
    'parent',
    'dup after',
    'close dups',
    'independent after',
    'close last',
    'released',
    'replacement kept',
    'fd reuse',
  ],
  'removed-full': [
    'fixture',
    'source',
    'remove',
    'filled',
    'refused',
    'freed',
    'room',
    'close source',
    'after',
    'close',
    'fd reuse',
  ],
  'removed-rights': [
    'fixture',
    'source',
    'remove',
    'reopen',
    'nested',
    'source rights',
    'close source',
    'read refused',
    'getdents refused',
    'dup path only',
    'close',
  ],
  rights: [
    'fixture',
    'source',
    'reopen',
    'nested',
    'source rights',
    'close source',
    'path only',
    'read refused',
    'getdents refused',
    'dup path only',
    'lookup kept',
    'close',
  ],
};
const TITLES = {
  lifetime:
    'keeps a path-only directory reopened through /proc/self/fd, its duplicates and its own reopens working after the source descriptor closes',
  binding: 'binds a path-only directory reopen to the open directory, not its old name',
  full: 'gets EMFILE from a directory reopen into a full table, leaks nothing, and reopens once a slot frees',
  rights:
    'gets only path-only rights on a reopened directory and its duplicates while the source keeps its own',
  removed:
    'reopens a removed directory through /proc/self/fd as that directory, with nlink 0, no lookups, its parent kept and no hold on the name made after it',
  'removed-full':
    'gets EMFILE from a removed directory reopen into a full table, leaks nothing, and reopens once a slot frees',
  'removed-rights':
    'gets only path-only rights on a reopened removed directory and its duplicates while the source keeps its own',
};
const CONTROL = ['lifetime', 'binding', 'full', 'removed', 'removed-full'];

async function boot(t, options) {
  const kernel = await createNodeKernel({ users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  for (const file of FILES) {
    await kernel.writeFile(
      `/node_modules/dirreopen/${file}`,
      await readFile(new URL(file, fixture))
    );
  }
  await kernel.users.add({ name: 'cone' });
  return kernel;
}

for (const [mode, options] of [GLUE, ...KERNEL]) {
  const skip = options.blocking && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false;
  const scenarios = mode === 'glue' ? CONTROL : Object.keys(ROWS);
  for (const name of scenarios) {
    test(`an Emscripten program in ${mode} mode ${TITLES[name]}`, { skip }, async (t) => {
      const kernel = await boot(t, options);
      const run = await kernel.run(['dirreopen', name, '/tmp/dirreopen.XXXXXX'], {
        user: 'cone',
        cwd: '/home/cone',
      });
      assert.deepEqual(
        run.stdout.trimEnd().split('\n'),
        ROWS[name].map((row) => `${row} ok`),
        run.stderr
      );
      assert.equal(run.status, 0, run.stderr);
    });
  }
}
