import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';

async function installDir(kernel, dir, at) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(`${at}/${relative(dir, file)}`, await readFile(file));
  }
}

const here = (path) => fileURLToPath(new URL(path, import.meta.url));

async function scratch(t, user) {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils'])
    await installDir(
      kernel,
      here(`../../node_modules/@ai-ecoverse/${name}/`),
      `/node_modules/@ai-ecoverse/${name}`
    );
  for (const probe of ['legacylink', 'slashcalls'])
    await installDir(kernel, here(`fixtures/${probe}/`), `/node_modules/${probe}`);
  await kernel.run(['mkdir', '-p', '/mnt/t'], { cwd: '/' });
  await kernel.mount({ type: 'tmpfs', source: 'tmpfs', target: '/mnt/t' });
  await kernel.chmod('/mnt/t', 0o777);
  if (user !== 'root') await kernel.users.add({ name: user });
  const opts = { cwd: '/mnt/t', ...(user === 'root' ? {} : { user }) };
  const bash = (script) => kernel.run(['bash', '-c', script], opts);
  const made = await bash('printf kept > original && ln -s loop loop');
  assert.deepEqual(made, { status: 0, stdout: '', stderr: '' });
  return bash;
}

const state = 'ls -A | tr "\\n" " " && cat';

for (const [user, policy, denied] of [
  ['root', 63, 'Operation not permitted'],
  ['cone', 2, 'Permission denied'],
]) {
  test(`glue rename reports a source error before the /dev, /proc and /sys policy and changes nothing (${user})`, async (t) => {
    const bash = await scratch(t, user);
    const rows = [
      ['/dev/missing', '/dev/new', 44],
      ['absent/file', '/dev/new', 44],
      ['original/file', '/dev/new', 54],
      ['loop/file', '/dev/new', 32],
      ['/dev/null/file', '/dev/new', 54],
      ['absent/file', '/proc/new', 44],
      ['loop/file', '/sys/new', 32],
      ['/dev/null', '/dev/new', policy],
      ['absent', '/dev/new', 75],
      ['original', '/dev/new', 75],
      ['original', '/proc/new', 69],
    ];
    const r = await bash(
      rows
        .map(([from, to]) => `slashcalls rename-entry ${from} ${to}; echo ${from} ${to} $?`)
        .join('\n')
    );
    assert.deepEqual(
      [r.status, r.stdout.trimEnd().split('\n')],
      [0, rows.map((row) => row.join(' '))],
      r.stderr
    );
    assert.deepEqual(await bash(`${state} original`), {
      status: 0,
      stdout: 'loop original kept',
      stderr: '',
    });
    assert.deepEqual(await bash(`slashcalls rename-entry original renamed && ${state} renamed`), {
      status: 0,
      stdout: 'loop renamed kept',
      stderr: '',
    });
  });

  test(`glue link reports a source error or an existing name before the /dev, /proc and /sys policy and changes nothing (${user})`, async (t) => {
    const bash = await scratch(t, user);
    const rows = [
      ['loop/file', '/dev/new', '', 'Symbolic link loop'],
      ['loop', '/dev/new', '0x400', 'Symbolic link loop'],
      ['absent', '/proc/new', '', 'No such file or directory'],
      ['absent', '/sys/new', '0', 'No such file or directory'],
      ['original/file', '/proc/new', '0', 'Not a directory'],
      ['/dev/zero', '/dev/null', '', 'File exists'],
      ['/dev/zero', '/proc/self', '0', 'File exists'],
      ['/dev/null', '/dev/new', '', denied],
      ['loop', '/dev/new', '0', 'Cross-device link'],
      ['original', '/proc/new', '', 'Read-only file system'],
    ];
    const r = await bash(
      rows
        .map(([from, to, flags]) => `printf '%s ' ${from} ${to}; legacylink ${from} ${to} ${flags}`)
        .join('\n')
    );
    assert.deepEqual(
      [r.status, r.stdout.trimEnd().split('\n')],
      [1, rows.map(([from, to, , message]) => `${from} ${to} ${message}`)],
      r.stderr
    );
    assert.deepEqual(await bash(`${state} original`), {
      status: 0,
      stdout: 'loop original kept',
      stderr: '',
    });
    assert.deepEqual(
      await bash(`legacylink original hard && stat -c %h original && ${state} hard`),
      { status: 0, stdout: 'link: ok\n2\nhard loop original kept', stderr: '' }
    );
  });
}
