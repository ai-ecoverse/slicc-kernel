import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const fixture = new URL('fixtures/dlfork/', import.meta.url);

async function install(kernel, name) {
  const base = new URL(`${name}/`, modules);
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(
      `/node_modules/@ai-ecoverse/${name}/${relative(fileURLToPath(base), file)}`,
      await readFile(file)
    );
  }
}

const LONG = `${'./'.repeat(2045)}lib/m.so`;
const SHORT = `${'./'.repeat(2040)}lib/m.so`;
const DEEP = `${'./'.repeat(2044)}lib`;

const ROWS = [
  ['a directory named m.so first', 'dir:lib', 'm.so'],
  ['a link loop in an existing entry', 'loopy:lib', 'm.so'],
  ['an entry that is itself a loop', 'lp:lib', 'm.so'],
  ['a missing entry, a file and an unreadable one first', 'missing:file:unread:lib', 'm.so'],
  ['a name of 4098 bytes', '', LONG],
  ['a name of 4088 bytes', '', SHORT],
  ['an entry of 4091 bytes', `${DEEP}:lib`, 'm.so'],
];

const SCRIPT = [
  't() { out=$(LD_LIBRARY_PATH="$2" dlfork "$3" 2>&1 | head -1); echo "$1: ${out:0:120}"; }',
  ...ROWS.map(([label, path, name]) => `t '${label}' '${path}' '${name}'`),
].join('\n');

for (const users of ['off', 'enforce']) {
  test(`a WASIX dlopen search goes on past ENOENT, EACCES and ENOTDIR as glibc does, and stops at any other error, and a name of 4096 bytes or more is ENAMETOOLONG, with users ${users} (#2009)`, {
    timeout: 180_000,
  }, async (t) => {
    const kernel = await createNodeKernel({ users });
    t.after(() => kernel.terminate());
    for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
    for (const file of ['package.json', 'bin/dlfork.wasm']) {
      await kernel.writeFile(
        `/node_modules/dlfork/${file}`,
        await readFile(new URL(file, fixture))
      );
    }
    await kernel.writeFile('/tmp/side.so', await readFile(new URL('lib/libdlside.so', fixture)));
    const as = users === 'off' ? {} : { user: 'cone' };
    if (users === 'off') await kernel.run(['mkdir', '-p', '/home/cone'], { cwd: '/' });
    else await kernel.users.add({ name: 'cone' });
    const setup = [
      'mkdir -p w/dir/m.so w/lib w/loopy w/unread && cd w && cp /tmp/side.so lib/m.so',
      'ln -s m.so loopy/m.so && ln -s lp lp && echo f > file',
      'cp /tmp/side.so unread/m.so && chmod 000 unread/m.so',
    ].join(' && ');
    const made = await kernel.run(['bash', '-c', setup], { cwd: '/home/cone', ...as });
    assert.equal(made.status, 0, made.stderr);
    const r = await kernel.run(['bash', '-c', SCRIPT], { cwd: '/home/cone/w', ...as });
    const loaded = 'parent: add=47 count=42 inits=1';
    assert.deepEqual(
      r.stdout.trim().split('\n'),
      [
        'a directory named m.so first: dlopen: dir/m.so: cannot read file data: Is a directory',
        'a link loop in an existing entry: dlopen: m.so: cannot open shared object file: Too many levels of symbolic links',
        `an entry that is itself a loop: ${loaded}`,
        `a missing entry, a file and an unreadable one first: ${loaded}`,
        `a name of 4098 bytes: dlopen: ${LONG.slice(0, 112)}`,
        `a name of 4088 bytes: ${loaded}`,
        'an entry of 4091 bytes: dlopen: m.so: cannot open shared object file: File name too long',
      ],
      r.stderr
    );
  });
}
