import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);

async function installDir(kernel, dir, at) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(`${at}/${relative(dir, file)}`, await readFile(file));
  }
}

const install = (kernel, name) =>
  installDir(
    kernel,
    fileURLToPath(new URL(`${name}/`, modules)),
    `/node_modules/@ai-ecoverse/${name}`
  );

async function booted(t, users = 'enforce', probe = 'linktest') {
  const kernel = await createNodeKernel({ users });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  await installDir(
    kernel,
    fileURLToPath(new URL(`fixtures/${probe}/`, import.meta.url)),
    `/node_modules/${probe}`
  );
  await kernel.run(['mkdir', '-p', '/mnt/t'], { cwd: '/' });
  await kernel.mount({ type: 'tmpfs', source: 'tmpfs', target: '/mnt/t' });
  return (script) => kernel.run(['bash', '-c', script], { cwd: '/' });
}

test('a legacy Emscripten link uses the live inode and does not follow a final symlink', async (t) => {
  const bash = await booted(t, 'enforce', 'legacylink');
  const r = await bash(
    [
      'cd /mnt/t',
      'printf hi > original',
      'legacylink original other',
      'printf ! >> other',
      'cat original',
      'echo',
      'stat -c "%i %h" original other',
      'ln -s original sym',
      'legacylink sym alias',
      'stat -c "%F %i %h" sym alias',
    ].join(' && ')
  );
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const [link, data, first, second, symlink, sym, alias] = r.stdout.trim().split('\n');
  assert.deepEqual([link, data, symlink], ['link: ok', 'hi!', 'link: ok']);
  assert.equal(first, second);
  assert.match(first, /^\d+ 2$/);
  assert.equal(sym, alias);
  assert.match(sym, /^symbolic link \d+ 2$/);
});

test('mounted glue uses both held dirfds for linkat and renameat and only the link name for symlinkat', async (t) => {
  const bash = await booted(t, 'enforce', 'slashcalls');
  const r = await bash('cd /mnt/t && slashcalls directory-pairs');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.trimEnd().split('\n'), [
    'linkat: ok',
    'renameat: ok',
    'symlinkat: ok',
    'linkat: No such file or directory',
    'renameat: No such file or directory',
    'symlinkat: No such file or directory',
  ]);
  const check = await bash(
    'cd /mnt/t && test -z "$(ls -A left)" && test "$(ls -A right)" = symbol && test -d right/symbol && test -d slot/occupied && test original-right/hard -ef original-right/renamed && cat original-right/hard && echo && readlink original-right/symbol'
  );
  assert.deepEqual(check, { status: 0, stdout: 'kept\n../original-right/hard\n', stderr: '' });
});

test('ln -L through a symlink on tmpfs links the target', async (t) => {
  const bash = await booted(t);
  const r = await bash(
    'cd /mnt/t && printf hi > orig && ln -s orig sym && ln -L sym hard && stat -c "%i %h %F" orig hard && cat hard'
  );
  assert.equal(r.status, 0, r.stderr);
  const [a, b, body] = r.stdout.trim().split('\n');
  assert.equal(a, b);
  assert.match(a, / 2 regular file$/);
  assert.equal(body, 'hi');
});

test('ln -P of a symlink on tmpfs links the symlink itself', async (t) => {
  const bash = await booted(t);
  const r = await bash(
    'cd /mnt/t && printf hi > orig && ln -s orig sym && ln -P sym hard && stat -c "%F" hard'
  );
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'symbolic link');
});

test('ln -L through a symlink on the OPFS root gives EMLINK', async (t) => {
  const bash = await booted(t);
  const r = await bash('printf x > /a && ln -s a /s && ln -L /s /b');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Too many links/);
});

for (const users of ['enforce', 'off']) {
  test(`a WASI linkat with AT_SYMLINK_FOLLOW through a symlink on tmpfs links the target (users: ${users})`, async (t) => {
    const bash = await booted(t, users);
    const r = await bash(
      'cd /mnt/t && printf hi > orig && ln -s orig sym && linktest sym hard && cat hard'
    );
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(r.stdout, 'file same=1 nlink=2\nhi');
  });
}

test('a WASI linkat with AT_SYMLINK_FOLLOW on the OPFS root gives EPERM', async (t) => {
  const bash = await booted(t);
  const r = await bash('printf x > /a && ln -s a /s && linktest /s /b');
  assert.equal(r.status, 1);
  assert.equal(r.stdout, 'linkat: Operation not permitted\n');
});
