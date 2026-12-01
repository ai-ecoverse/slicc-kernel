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

const W = '/home/cone/w';
const LONG = `${'./'.repeat(2045)}lib/m.so`;
const SHORT = `${'./'.repeat(2040)}lib/m.so`;
const DEEP = `${'./'.repeat(2044)}lib`;

const ROWS = [
  ['a directory named m.so first', 'dir:lib', 'm.so'],
  ['a link loop ends its list, and the default directories still load', 'loopy:lib', 'd.so'],
  ['a relative entry that is a loop ends its list', 'lp:lib', 'm.so'],
  ['an absolute entry that is a loop is passed over', `${W}/lp:lib`, 'm.so'],
  ['an entry through a loop is probed as written', `${W}/lp/../dir2:${W}/lib`, 'm.so'],
  ['a missing entry, a file and an unreadable one first', 'missing:file:unread:lib', 'm.so'],
  ['every candidate missing', 'missing', 'zz.so'],
  ['an unreadable one only', 'unread', 'u.so'],
  ['trailing slashes on an entry', `lib${'/'.repeat(4100)}`, 'm.so'],
  ['an empty entry with a directory of the name', `:${W}/lib`, 'm.so', 'dir'],
  ['a name of 4098 bytes', '', LONG],
  ['a name of 4088 bytes', '', SHORT],
  ['an entry of 4091 bytes ends its list', `${DEEP}:lib`, 'm.so'],
];

const SCRIPT = [
  't() { out=$(cd "${4:-.}" && LD_LIBRARY_PATH="$2" dlfork "$3" 2>&1 | head -1); echo "$1: ${out:0:120}"; }',
  ...ROWS.map(([label, path, name, cwd = '.']) => `t '${label}' '${path}' '${name}' '${cwd}'`),
].join('\n');

for (const users of ['off', 'enforce']) {
  test(`a WASIX dlopen search goes on past ENOENT, EACCES and ENOTDIR as glibc does, ends a list at any other error in an entry that exists (relative ones always count), stops at a file it can't read, reports the last errno, and a name of 4096 bytes or more is ENAMETOOLONG, with users ${users} (#2009)`, {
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
    await kernel.writeFile('/usr/lib/d.so', await readFile(new URL('lib/libdlside.so', fixture)));
    const setup = [
      'mkdir -p w/dir/m.so w/dir2 w/lib w/loopy w/unread && cd w && cp /tmp/side.so lib/m.so',
      'ln -s d.so loopy/d.so && echo junk > lib/d.so && ln -s lp lp && echo f > file',
      'cp /tmp/side.so unread/m.so && cp /tmp/side.so unread/u.so && chmod 000 unread/*.so',
    ].join(' && ');
    const made = await kernel.run(['bash', '-c', setup], { cwd: '/home/cone', ...as });
    assert.equal(made.status, 0, made.stderr);
    const r = await kernel.run(['bash', '-c', SCRIPT], { cwd: '/home/cone/w', ...as });
    const loaded = 'parent: add=47 count=42 inits=1';
    const missing = (name) =>
      `dlopen: ${name}: cannot open shared object file: No such file or directory`;
    assert.deepEqual(
      r.stdout.trim().split('\n'),
      [
        'a directory named m.so first: dlopen: dir/m.so: cannot read file data: Is a directory',
        `a link loop ends its list, and the default directories still load: ${loaded}`,
        `a relative entry that is a loop ends its list: ${missing('m.so')}`,
        `an absolute entry that is a loop is passed over: ${loaded}`,
        `an entry through a loop is probed as written: ${loaded}`,
        `a missing entry, a file and an unreadable one first: ${loaded}`,
        `every candidate missing: ${missing('zz.so')}`,
        `an unreadable one only: ${users === 'off' ? loaded : missing('u.so')}`,
        `trailing slashes on an entry: ${loaded}`,
        'an empty entry with a directory of the name: dlopen: m.so: cannot read file data: Is a directory',
        `a name of 4098 bytes: dlopen: ${LONG.slice(0, 112)}`,
        `a name of 4088 bytes: ${loaded}`,
        `an entry of 4091 bytes ends its list: ${missing('m.so')}`,
      ],
      r.stderr
    );
  });
}
