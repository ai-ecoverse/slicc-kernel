import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';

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

async function withMount(t, users, probe) {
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
  return kernel;
}

async function booted(t, users = 'enforce', probe = 'linktest') {
  const kernel = await withMount(t, users, probe);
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

test('the calling legacy glue sees both link names and the updated link count immediately', async (t) => {
  const bash = await booted(t, 'enforce', 'legacylink');
  const r = await bash('cd /mnt/t && printf hi > orig && legacylink orig second view');
  assert.deepEqual([r.status, r.stdout], [0, 'link: ok\nsame=1 nlink=2,2 prior=1\n'], r.stderr);
});

for (const [label, from, to, extra, status, output] of [
  ['255-byte basename', 'original', 'a'.repeat(253) + 'é', [], 0, 'link: ok'],
  ['256-byte basename', 'original', 'a'.repeat(254) + 'é', [], 1, 'Filename too long'],
  ['empty source', '', 'other', [], 1, 'No such file or directory'],
  ['glue device to tmpfs', '/dev/null', 'other', [], 1, 'Cross-device link'],
  [
    'missing source before device policy',
    'missing',
    '/dev/new',
    [],
    1,
    'No such file or directory',
  ],
  [
    'non-directory source parent before device policy',
    'original/child',
    '/dev/new',
    [],
    1,
    'Not a directory',
  ],
  ['unknown linkat flag', 'original', 'other', ['0x200'], 1, 'Invalid argument'],
  ['known linkat flag with named source', 'original', 'other', ['0x1000'], 0, 'link: ok'],
]) {
  test(`Emscripten hard link: ${label}`, async (t) => {
    const kernel = await withMount(t, 'enforce', 'legacylink');
    const cwd = '/mnt/t';
    await kernel.writeFile(cwd + '/original', 'ok');
    const r = await kernel.run(['legacylink', from, to, ...extra], { cwd });
    assert.deepEqual([r.status, r.stdout], [status, output + '\n'], r.stderr);
    const ls = await kernel.run(['ls', '-1'], { cwd });
    assert.equal(ls.status, 0, ls.stderr);
    assert.deepEqual(
      ls.stdout.trimEnd().split('\n').sort(),
      (status ? ['original'] : ['original', to]).sort()
    );
  });
}

async function afterRemoval(t, change, user, source = 'original') {
  const k = await withMount(t, 'enforce', 'legacylink');
  const cwd = '/mnt/t';
  const parent = cwd + '/parent';
  await k.writeFile(parent + '/original', 'ok');
  assert.equal((await k.run(['mkdir', parent + '/gone'], { cwd })).status, 0);
  if (user) await k.users.add({ name: user });
  const paused = Promise.withResolvers(),
    resume = Promise.withResolvers();
  let pid;
  setTestSyscallHook(async (c) => {
    if (c.pid === pid && c.op === 'proc-alarm') {
      paused.resolve();
      await resume.promise;
    }
  });
  t.after(() => setTestSyscallHook(undefined));
  const child = k.run(['legacylink', '../' + source, '../other', 'wait'], {
    cwd: parent + '/gone',
    ...(user && { user }),
    onStarted: (p) => {
      pid = p;
    },
  });
  try {
    assert.equal(
      await Promise.race([paused.promise.then(() => true), child.then(() => false)]),
      true
    );
    await change(k, parent);
  } finally {
    resume.resolve();
  }
  return { r: await child, k, parent };
}

async function removeCwd(k, parent) {
  const r = await k.run(['rmdir', 'gone'], { cwd: parent });
  assert.equal(r.status, 0, r.stderr);
}

test('a legacy link can resolve both operands starting with .. from a deleted cwd', {
  timeout: 60000,
}, async (t) => {
  const { r, k, parent } = await afterRemoval(t, removeCwd);
  assert.deepEqual([r.status, r.stdout], [0, 'link: ok\n'], r.stderr);
  assert.equal(new TextDecoder().decode(await k.readFile(parent + '/other')), 'ok');
});

test('dotdot after cwd removal follows the held parent across a rename', {
  timeout: 60000,
}, async (t) => {
  const { r, k, parent } = await afterRemoval(t, async (k, dir) => {
    await removeCwd(k, dir);
    const mv = await k.run(['mv', dir, dir + '-moved'], { cwd: '/' });
    assert.equal(mv.status, 0, mv.stderr);
  });
  assert.deepEqual([r.status, r.stdout], [0, 'link: ok\n'], r.stderr);
  assert.equal(new TextDecoder().decode(await k.readFile(parent + '-moved/other')), 'ok');
});

test('searching out of a deleted cwd checks its saved directory mode', {
  timeout: 60000,
}, async (t) => {
  const { r } = await afterRemoval(
    t,
    async (k, dir) => {
      await k.chmod(dir + '/gone', 0);
      await removeCwd(k, dir);
    },
    'cone',
    'absent'
  );
  assert.deepEqual([r.status, r.stdout], [1, 'Permission denied\n'], r.stderr);
});

test('a missing link source is reported before a closed destination descriptor', async (t) => {
  const k = await withMount(t, 'enforce', 'legacylink');
  const r = await k.run(['legacylink', 'missing', 'new', 'closed'], { cwd: '/mnt/t' });
  assert.deepEqual([r.status, r.stdout], [1, 'No such file or directory\n'], r.stderr);
});

test('a missing link target on a read-only mount gives EROFS before EXDEV', async (t) => {
  const k = await withMount(t, 'enforce', 'legacylink');
  assert.equal((await k.run(['mkdir', '/mnt/readonly'], { cwd: '/' })).status, 0);
  assert.equal(
    (
      await k.mount({
        type: 'tmpfs',
        source: 'tmpfs',
        target: '/mnt/readonly',
        options: { ro: '' },
      })
    ).state,
    'ok'
  );
  const r = await k.run(['legacylink', '/dev/null', 'new'], { cwd: '/mnt/readonly' });
  assert.deepEqual([r.status, r.stdout], [1, 'Read-only file system\n'], r.stderr);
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
