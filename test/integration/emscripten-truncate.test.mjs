import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const fixture = new URL('fixtures/pathtrunc/', import.meta.url);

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

async function installProbe(kernel) {
  for (const file of [
    'package.json',
    'bin/pathtrunc',
    'bin/pathtrunc.wasm',
    'bin/pathtrunc32',
    'bin/pathtrunc32.wasm',
  ]) {
    await kernel.writeFile(
      `/node_modules/pathtrunc/${file}`,
      await readFile(new URL(file, fixture))
    );
  }
}

const SCRIPT = [
  'pathtrunc 4 f',
  'pathtrunc32 2 l',
  'pathtrunc32 -4294967296 f',
  'echo "f=$(cat f)"',
  'pathtrunc 0 dd missing ro /dev/null noexec/f fifo missing/x',
  'pathtrunc -1 f',
  'pathtrunc 9223372036854775807 f dd',
  'echo "f=$(cat f)"',
  'pathtrunc 0 /node_modules/pathtrunc/bin/pathtrunc.wasm',
  'pathtrunc 9223372036854775807 "" /node_modules/pathtrunc/bin/pathtrunc.wasm',
  'pathtrunc 0 dd/.',
  'pathtrunc held f l',
  'link dd/. free 2>&1',
  'link dd free 2>&1',
  'echo $(ls)',
].join('\n');

function expected(users, glue) {
  const denied = users === 'enforce' || glue ? 'Permission denied' : 'ok';
  return [
    'f ok',
    'l ok',
    'f Invalid argument',
    'f=he',
    'dd Is a directory',
    'missing No such file or directory',
    `ro ${denied}`,
    '/dev/null Invalid argument',
    `noexec/f ${denied}`,
    'fifo Invalid argument',
    'missing/x No such file or directory',
    'f Invalid argument',
    'f File too large',
    'dd Is a directory',
    'f=he',
    `/node_modules/pathtrunc/bin/pathtrunc.wasm ${users === 'enforce' ? 'Permission denied' : 'Text file busy'}`,
    ' No such file or directory',
    `/node_modules/pathtrunc/bin/pathtrunc.wasm ${users === 'enforce' ? 'Permission denied' : 'Text file busy'}`,
    'dd/. Is a directory',
    'held 1',
    "link: cannot create link 'free' to 'dd/.': Operation not permitted",
    "link: cannot create link 'free' to 'dd': Operation not permitted",
    'dd f fifo l noexec ro',
  ];
}

const JSPI =
  typeof WebAssembly.Suspending === 'function' && typeof WebAssembly.promising === 'function';

for (const blocking of ['sync', 'async']) {
  for (const mode of ['truncate-locked', 'truncate-full']) {
    test(`pathname truncate keeps a process's record lock on the ${blocking} Emscripten kernel host${mode === 'truncate-full' ? ' at EMFILE' : ''} (#2044)`, {
      timeout: 60_000,
      skip: blocking === 'async' && !JSPI,
    }, async (t) => {
      const kernel = await createNodeKernel({ emscripten: 'kernel', blocking, users: 'enforce' });
      t.after(() => kernel.terminate());
      await installProbe(kernel);
      await kernel.writeFile('/tmp/f', 'contents');
      const ready = Promise.withResolvers();
      let pid;
      let output = '';
      const holder = kernel.run(['pathtrunc', mode, '/tmp/f'], {
        cwd: '/tmp',
        onStarted: (p) => {
          pid = p;
        },
        onStdout: (text) => {
          output += text;
          if (output.includes('truncated\n')) ready.resolve();
        },
      });
      const query = () => kernel.run(['pathtrunc', 'query-lock', '/tmp/f'], { cwd: '/tmp' });
      try {
        await Promise.race([
          ready.promise,
          holder.then((r) => assert.fail('holder exited before truncating: ' + JSON.stringify(r))),
        ]);
        assert.deepEqual(await query(), {
          status: 0,
          stdout: `write lock pid=${pid}\n`,
          stderr: '',
        });
        assert.equal((await kernel.readFile('/tmp/f')).length, 0);
      } finally {
        await kernel.writeFile('/tmp/release', 'go');
      }
      assert.deepEqual(await holder, { status: 0, stdout: 'truncated\n', stderr: '' });
      assert.deepEqual(await query(), { status: 0, stdout: 'unlocked\n', stderr: '' });
    });
  }
}

for (const [where, options] of [
  ['in its glue', {}],
  ['the kernel runs itself', { emscripten: 'kernel' }],
  ['on the async (JSPI) host', { emscripten: 'kernel', blocking: 'async' }],
]) {
  for (const users of ['enforce', 'off']) {
    test(`an Emscripten program ${where} truncates a file by its path as Linux does, with users ${users}: it follows a symlink, a directory is EISDIR, anything but a regular file EINVAL, a negative length EINVAL, one past the largest file EFBIG and the running program's own file ETXTBSY, and link of a directory is EPERM, never EMLINK (#2019)`, {
      timeout: 300_000,
      skip: options.blocking && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false,
    }, async (t) => {
      const kernel = await createNodeKernel({ users, ...options });
      t.after(() => kernel.terminate());
      for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
      await installProbe(kernel);
      const as = users === 'enforce' ? { user: 'cone' } : {};
      if (users === 'enforce') await kernel.users.add({ name: 'cone' });
      else await kernel.run(['mkdir', '-p', '/home/cone'], { cwd: '/' });
      const setup = [
        'mkdir -p w/noexec w/dd && cd w && echo hello > f && echo x > noexec/f',
        'echo r > ro && chmod 444 ro && chmod 644 noexec && ln -s f l && mkfifo fifo',
      ].join(' && ');
      const made = await kernel.run(['bash', '-c', setup], { cwd: '/home/cone', ...as });
      assert.equal(made.status, 0, made.stderr);
      if (options.emscripten) {
        const slash = await kernel.run(['pathtrunc', '0', 'f/'], { cwd: '/home/cone/w', ...as });
        assert.equal(slash.stdout, 'f/ Not a directory\n', slash.stderr);
      }
      const r = await kernel.run(['bash', '-c', SCRIPT], { cwd: '/home/cone/w', ...as });
      assert.deepEqual(
        r.stdout.trimEnd().split('\n'),
        expected(users, !options.emscripten),
        r.stderr
      );
    });
  }
}
