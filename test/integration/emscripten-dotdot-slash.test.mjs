import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';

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
  ['stat noexec/../x', 'stat -c %s noexec/../x'],
  ['cat noexec/../x', 'cat noexec/../x'],
  ['stat file/../x', 'stat -c %s file/../x'],
  ['stat file/', 'stat -c %F file/'],
  ['cat file/', 'cat file/'],
  ['stat ld/', 'stat -c %F ld/'],
  ['stat missing/', 'stat -c %F missing/'],
  ['readlink ld/', 'readlink ld/ || echo failed'],
  ['chmod file/', 'chmod 644 file/'],
  ['touch file/', 'touch file/'],
  ['create new/', ': > new/'],
  ['create file/', ': > file/'],
  ['create missing/new/', ': > missing/new/'],
  ['unlink file/', 'unlink file/'],
  ['unlink dir/', 'unlink dir/'],
  ['unlink missing/', 'unlink missing/'],
  ['rename file/', 'mv -T file/ m'],
  ['rename onto z/', 'mv -T y z/'],
  ['rename dd/ to dd2/', 'mv -T dd/ dd2/'],
  ['mkdir new2/', 'mkdir new2/'],
  ['mkdir file/', 'mkdir file/'],
  ['rmdir new2/', 'rmdir new2/'],
  ['rmdir file/', 'rmdir file/'],
  ['symlink at q/', 'ln -s -T x q/'],
  ['cd dir/', 'cd dir/ && pwd'],
  ['cd file/', 'cd file/'],
  ['left', 'echo $(ls)'],
];

const SCRIPT = [
  't() { out=$(eval "$2" 2>&1) && echo "$1 ${out:-ok}" || echo "$1 ${out##*: }"; }',
  ...ROWS.map(([label, command]) => `t '${label}' '${command.replaceAll("'", "'\\''")}'`),
].join('\n');

function expected(searched) {
  return [
    `stat noexec/../x ${searched ? '6' : 'Permission denied'}`,
    `cat noexec/../x ${searched ? 'hello' : 'Permission denied'}`,
    'stat file/../x Not a directory',
    'stat file/ Not a directory',
    'cat file/ Not a directory',
    'stat ld/ directory',
    'stat missing/ No such file or directory',
    'readlink ld/ failed',
    'chmod file/ Not a directory',
    'touch file/ Not a directory',
    'create new/ Is a directory',
    'create file/ Is a directory',
    'create missing/new/ No such file or directory',
    'unlink file/ Not a directory',
    'unlink dir/ Is a directory',
    'unlink missing/ No such file or directory',
    'rename file/ Not a directory',
    'rename onto z/ Not a directory',
    'rename dd/ to dd2/ ok',
    'mkdir new2/ ok',
    'mkdir file/ File exists',
    'rmdir new2/ ok',
    'rmdir file/ Not a directory',
    'symlink at q/ Not a directory',
    'cd dir/ /home/cone/w/dir',
    'cd file/ Not a directory',
    'left dd2 dir file ld noexec q x y z',
  ];
}

async function run(t, options, user) {
  const kernel = await createNodeKernel(options);
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  const as = user ? { user } : {};
  if (user) await kernel.users.add({ name: user });
  else await kernel.run(['mkdir', '-p', '/home/cone'], { cwd: '/' });
  const setup = [
    'mkdir -p w/noexec w/dir w/dd && cd w && echo hello > x && echo f > file',
    'echo y > y && echo z > z && echo q > q && ln -s dir ld && chmod 644 noexec',
  ].join(' && ');
  const made = await kernel.run(['bash', '-c', setup], { cwd: '/home/cone', ...as });
  assert.equal(made.status, 0, made.stderr);
  const r = await kernel.run(['bash', '-c', SCRIPT], { cwd: '/home/cone/w', ...as });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trimEnd().split('\n');
}

const fixture = new URL('fixtures/slashcalls/', import.meta.url);

async function installProbe(kernel) {
  for (const file of ['package.json', 'bin/slashcalls', 'bin/slashcalls.wasm']) {
    await kernel.writeFile(
      `/node_modules/slashcalls/${file}`,
      await readFile(new URL(file, fixture))
    );
  }
}

async function slashcalls(t, options) {
  const kernel = await createNodeKernel(options);
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  await installProbe(kernel);
  const setup = await kernel.run(
    ['bash', '-c', 'mkdir dir && echo x > file && ln -s file/../dir badwalk'],
    { cwd: '/tmp' }
  );
  assert.equal(setup.status, 0, setup.stderr);
  const r = await kernel.run(['slashcalls'], { cwd: '/tmp' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim().split('\n');
}

const JSPI =
  typeof WebAssembly.Suspending === 'function' && typeof WebAssembly.promising === 'function';

for (const [where, options] of [
  ['in its glue', {}],
  ['the kernel runs itself', { emscripten: 'kernel' }],
  ['on the async (JSPI) host', { emscripten: 'kernel', blocking: 'async' }],
]) {
  test(`a removed cwd refuses relative entry operations ${where}, including for a second user`, {
    timeout: 60000,
    skip: options.blocking && !JSPI,
  }, async (t) => {
    const kernel = await createNodeKernel({ users: 'enforce', ...options });
    t.after(() => kernel.terminate());
    await kernel.users.add({ name: 'cone' });
    await install(kernel, 'wasm-coreutils');
    await installProbe(kernel);
    const cwd = '/tmp/held';
    assert.equal((await kernel.run(['mkdir', cwd], { cwd: '/tmp' })).status, 0);
    const paused = Promise.withResolvers(),
      resume = Promise.withResolvers();
    let pid;
    setTestSyscallHook(async (c) => {
      if (c.op === 'proc-alarm' && c.pid === pid) {
        paused.resolve();
        await resume.promise;
      }
    });
    t.after(() => setTestSyscallHook(undefined));
    const child = kernel.run(['slashcalls', 'removed-cwd'], {
      cwd,
      user: 'cone',
      onStarted: (p) => {
        pid = p;
      },
    });
    try {
      assert.equal(
        await Promise.race([paused.promise.then(() => true), child.then(() => false)]),
        true
      );
      assert.equal((await kernel.run(['rmdir', cwd], { cwd: '/tmp' })).status, 0);
      assert.equal((await kernel.run(['mkdir', '-p', cwd + '/tool'], { cwd: '/tmp' })).status, 0);
      const as = { user: 'cone', cwd: '/tmp' };
      for (const argv of [
        ['mkdir', cwd + ' (deleted)'],
        ['touch', cwd + ' (deleted)/marker'],
      ]) {
        const made = await kernel.run(argv, as);
        assert.equal(made.status, 0, made.stderr);
      }
    } finally {
      resume.resolve();
    }
    const r = await child;
    assert.deepEqual(
      [r.status, r.stdout],
      [
        0,
        [
          'create: No such file or directory',
          'stat: No such file or directory',
          'absolute: ok',
          'dirfd: ok',
          'parent: ok',
          'cwd stat: ok',
          'held: 1',
          'symlink: ok',
          'symlinkat: ok',
          'socket: ok',
          'execv: No such file or directory',
          '',
        ].join('\n'),
      ],
      r.stderr
    );
    for (const [name, target] of [
      ['/tmp/abs', 'x'],
      ['/tmp/rel', './x'],
    ]) {
      const link = await kernel.run(['readlink', name], { cwd: '/tmp' });
      assert.deepEqual([link.status, link.stdout.trimEnd()], [0, target], link.stderr);
    }
    const entries = await kernel.run(['ls', '-A', cwd + ' (deleted)'], { cwd: '/tmp' });
    assert.deepEqual([entries.status, entries.stdout], [0, 'marker\n'], entries.stderr);
  });
  test(`env does not resolve a relative executable against the former cwd name ${where}`, {
    timeout: 60000,
    skip: options.blocking && !JSPI,
  }, async (t) => {
    const kernel = await createNodeKernel({ users: 'enforce', ...options });
    t.after(() => kernel.terminate());
    await kernel.users.add({ name: 'cone' });
    await install(kernel, 'wasm-coreutils');
    await kernel.users.add({ name: 'reed' });
    const as = { cwd: '/tmp', user: 'cone' };
    const cwd = '/tmp/env-dir';
    assert.equal((await kernel.run(['mkdir', cwd], as)).status, 0);
    let pid;
    let changed = false;
    setTestSyscallHook(async (c) => {
      if (c.pid !== pid || c.op !== 'proc-spawn' || changed) return;
      changed = true;
      assert.equal((await kernel.run(['rmdir', cwd], as)).status, 0);
      const made = await kernel.run(['mkdir', '-p', cwd + '/tool'], { ...as, user: 'reed' });
      assert.equal(made.status, 0, made.stderr);
    });
    t.after(() => setTestSyscallHook(undefined));
    const r = await kernel.run(['env', './tool'], {
      ...as,
      cwd,
      onStarted: (p) => {
        pid = p;
      },
    });
    assert.equal(changed, true);
    assert.equal(r.status, 127, r.stderr);
    assert.match(r.stderr, /No such file or directory/);
  });
  test(`directory-only operations retain their path requirements ${where} (#1974 read)`, {
    timeout: 180_000,
    skip: options.blocking && !JSPI ? 'JSPI unavailable' : false,
  }, async (t) => {
    assert.deepEqual(await slashcalls(t, options), [
      'directory open: ok',
      'directory write open: Is a directory',
      'walk link: Not a directory',
      'open: Not a directory',
      'unlink: Not a directory',
      'symlink: Not a directory',
      'fifo: Not a directory',
      'rename: Not a directory',
      'rename parent: No such file or directory',
      'link source: No such file or directory',
      'descriptor directory: ok',
    ]);
  });
  for (const users of ['enforce', 'off']) {
    test(`an Emscripten program ${where} checks search on a directory it leaves by .., and a trailing slash asks for a directory, with users ${users}: file/ is ENOTDIR, ld/ is the directory, unlink, rename and a create refuse a slashed name as Linux does, and mkdir and rmdir take it as it is (#1974)`, {
      timeout: 300_000,
      skip: options.blocking && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false,
    }, async (t) => {
      const on = users === 'enforce';
      assert.deepEqual(await run(t, { users, ...options }, on ? 'cone' : undefined), expected(!on));
    });
  }
}
