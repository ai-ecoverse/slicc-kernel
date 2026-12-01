import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);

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

const ROWS = [
  ['stat d/.', 'stat -c %F d/.'],
  ['stat absolute d/.', 'stat -c %F "$PWD/d/."'],
  ['stat e/.', 'stat -c %F e/.'],
  ['stat x/.', 'stat -c %F x/.'],
  ['stat l/.', 'stat -c %F l/.'],
  ['stat x/..', 'stat -c %F x/..'],
  ['cat x/.', 'cat x/.'],
  ['chmod x/.', 'chmod 755 x/.'],
  ['touch d/.', 'touch -d @0 d/.'],
  ['create x/.', ': > x/.'],
  ['create e/.', ': > e/.'],
  ['create d/.', ': > d/.'],
  ['exclusive e/.', 'dd if=/dev/null of=e/. conv=excl status=none'],
  ['exclusive e/..', 'dd if=/dev/null of=e/.. conv=excl status=none'],
  ['rmdir e/..', 'rmdir e/..'],
  ['rmdir x/..', 'rmdir x/..'],
  ['rmdir d/..', 'rmdir d/..'],
  ['unlink e/.', 'unlink e/.'],
  ['unlink x/.', 'unlink x/.'],
  ['unlink d/.', 'unlink d/.'],
  ['mkdir e/.', 'mkdir e/.'],
  ['mkdir e/..', 'mkdir e/..'],
  ['mkdir x/.', 'mkdir x/.'],
  ['mkdir d/.', 'mkdir d/.'],
  ['symlink e/.', 'ln -s -T x e/.'],
  ['symlink d/.', 'ln -s -T x d/.'],
  ['symlink to nothing at e/.', "ln -s -T '' e/."],
  ['symlink to nothing', "ln -s '' y"],
  ['link e/.', 'link x e/.'],
  ['link d/.', 'link x d/.'],
  ['mkfifo e/.', 'mkfifo e/.'],
  ['mkfifo d/.', 'mkfifo d/.'],
  ['rename e/.', 'mv e/. m'],
  ['rename e/..', 'mv e/.. m'],
  ['rename e/. to missing/m', 'mv e/. missing/m'],
  ['rename e2 to e/.', 'mv -T e2 e/.'],
  ['left', 'echo $(ls)'],
];

const SCRIPT = [
  't() { out=$(eval "$2" 2>&1) && echo "$1 ${out:-ok}" || echo "$1 ${out##*: }"; }',
  ...ROWS.map(([label, command]) => `t '${label}' '${command.replaceAll("'", "'\\''")}'`),
].join('\n');

function expected(searched) {
  const denied = (otherwise) => (searched ? otherwise : 'Permission denied');
  return [
    `stat d/. ${denied('directory')}`,
    `stat absolute d/. ${denied('directory')}`,
    'stat e/. directory',
    'stat x/. Not a directory',
    'stat l/. directory',
    'stat x/.. Not a directory',
    'cat x/. Not a directory',
    'chmod x/. Not a directory',
    `touch d/. ${denied('ok')}`,
    'create x/. Not a directory',
    'create e/. Is a directory',
    `create d/. ${denied('Is a directory')}`,
    'exclusive e/. File exists',
    'exclusive e/.. File exists',
    'rmdir e/.. Directory not empty',
    'rmdir x/.. Not a directory',
    `rmdir d/.. ${denied('Directory not empty')}`,
    'unlink e/. Is a directory',
    'unlink x/. Not a directory',
    `unlink d/. ${denied('Is a directory')}`,
    'mkdir e/. File exists',
    'mkdir e/.. File exists',
    'mkdir x/. Not a directory',
    `mkdir d/. ${denied('File exists')}`,
    'symlink e/. File exists',
    `symlink d/. ${denied('File exists')}`,
    'symlink to nothing at e/. No such file or directory',
    'symlink to nothing No such file or directory',
    'link e/. File exists',
    `link d/. ${denied('File exists')}`,
    'mkfifo e/. File exists',
    `mkfifo d/. ${denied('File exists')}`,
    'rename e/. Resource busy',
    'rename e/.. Resource busy',
    'rename e/. to missing/m No such file or directory',
    'rename e2 to e/. Resource busy',
    'left d e e2 l x',
  ];
}

async function run(t, options, user) {
  const kernel = await createNodeKernel(options);
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  const as = user ? { user } : {};
  if (user) await kernel.users.add({ name: user });
  else await kernel.run(['mkdir', '-p', '/home/cone'], { cwd: '/' });
  const setup = 'mkdir w && cd w && mkdir d e e2 && echo x > x && ln -s e l && chmod 644 d';
  const made = await kernel.run(['bash', '-c', setup], { cwd: '/home/cone', ...as });
  assert.equal(made.status, 0, made.stderr);
  const r = await kernel.run(['bash', '-c', SCRIPT], { cwd: '/home/cone/w', ...as });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trimEnd().split('\n');
}

test('a final . keeps its meaning for an Emscripten program with users on: d/. needs search on d, x/. and x/.. are ENOTDIR, l/. is the directory, and rmdir, unlink, mkdir, ln, link, mkfifo, a create and mv refuse it with the WASIX errno, leaving every name in place (#1996)', {
  timeout: 300_000,
}, async (t) => {
  assert.deepEqual(await run(t, { users: 'enforce' }, 'cone'), expected(false));
});

test('a final . keeps its meaning for an Emscripten program with users off: the calls that refuse it give the same errno, and nothing checks search (#1996)', {
  timeout: 300_000,
}, async (t) => {
  assert.deepEqual(await run(t, { users: 'off' }), expected(true));
});

test('a final . keeps its meaning for an Emscripten program the kernel runs itself, with users on (#1996)', {
  timeout: 300_000,
}, async (t) => {
  assert.deepEqual(
    await run(t, { users: 'enforce', emscripten: 'kernel' }, 'cone'),
    expected(false)
  );
});

test('a final . keeps its meaning for an Emscripten program the kernel runs itself, with users off (#1996)', {
  timeout: 300_000,
}, async (t) => {
  assert.deepEqual(await run(t, { users: 'off', emscripten: 'kernel' }), expected(true));
});
