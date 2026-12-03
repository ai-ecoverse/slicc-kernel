import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);

async function install(kernel, name, skip) {
  const base = new URL(`${name}/`, modules);
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    if (skip?.test(relative(fileURLToPath(base), file))) continue;
    await kernel.writeFile(
      `/node_modules/@ai-ecoverse/${name}/${relative(fileURLToPath(base), file)}`,
      await readFile(file)
    );
  }
}

for (const users of ['off', 'enforce']) {
  for (const emscripten of ['glue', 'kernel']) {
    test(`wasm-coreutils removes ordinary top-level directories, ${emscripten}, users ${users}`, {
      timeout: 60000,
    }, async (t) => {
      const kernel = await createNodeKernel({ users, emscripten });
      t.after(() => kernel.terminate());
      for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
      const run = (script, cwd = '/') => kernel.run(['bash', '-c', script], { cwd });
      assert.equal((await run('mkdir /foo /bar /baz; echo data > /bar/f')).status, 0);
      const removed = await run('rmdir foo && rm -r /bar && rmdir /baz');
      assert.equal(removed.status, 0, removed.stderr);
      assert.equal(
        (await run('test ! -e /foo && test ! -e /bar && test ! -e /baz', '/tmp')).status,
        0
      );
      const again = await run('mkdir /foo && rmdir /foo && test ! -e /foo', '/tmp');
      assert.equal(again.status, 0, again.stderr);
      const recreated = await run(
        'mkdir /e && cd /e && rmdir /e && test ! -d /e && mkdir /e && test -d /e'
      );
      assert.equal(recreated.status, 0, recreated.stderr);
      assert.equal((await run('mkdir /scratch-mount')).status, 0);
      await kernel.mount({ type: 'tmpfs', source: 'none', target: '/scratch-mount' });
      const busy = await kernel.run(['rmdir', '/scratch-mount']);
      assert.notEqual(busy.status, 0);
      assert.match(busy.stderr, /Resource busy/);
    });
  }
}

test('a kernel-personality rename forgets a removed projection within the same process', async (t) => {
  const kernel = await createNodeKernel({ emscripten: 'kernel' });
  t.after(() => kernel.terminate());
  for (const file of ['package.json', 'bin/slashcalls', 'bin/slashcalls.wasm'])
    await kernel.writeFile(
      '/node_modules/slashcalls/' + file,
      await readFile(new URL('fixtures/slashcalls/' + file, import.meta.url))
    );
  await kernel.writeFile('/work/first', 'old');
  await kernel.writeFile('/tmp/new', 'replacement');
  const r = await kernel.run(['slashcalls', 'drop-mount']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(new TextDecoder().decode(await kernel.readFile('/work')), 'replacement');
});

for (const emscripten of ['glue', 'kernel']) {
  test(`rmdir keeps the fixed runtime roots even with empty backing directories, ${emscripten}`, async (t) => {
    const k = await createNodeKernel({ emscripten, users: 'off' });
    t.after(() => k.terminate());
    await install(k, 'wasm-coreutils');
    for (const name of ['tmp', 'home', 'usr', 'bin']) {
      const dir = await k.root.getDirectoryHandle(name, { create: true });
      for await (const child of dir.keys()) await dir.removeEntry(child, { recursive: true });
      assert.equal((await dir.keys().next()).done, true, name);
      const result = await k.run(['rmdir', '/' + name], { cwd: '/' });
      assert.equal(result.status, 1, name);
      assert.match(result.stderr, /Resource busy/, name);
      assert.ok(await k.root.getDirectoryHandle(name));
    }
  });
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
  ['stat /proc/self/fd/.', 'stat -c %F /proc/self/fd/.'],
  ['stat /dev/fd/.', 'stat -c %F /dev/fd/.'],
  ['list /dev/fd/.', 'ls /dev/fd/. >/dev/null'],
  ['stat /proc/self/.', 'stat -c %F /proc/self/.'],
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
    'stat /proc/self/fd/. directory',
    'stat /dev/fd/. directory',
    'list /dev/fd/. ok',
    'stat /proc/self/. directory',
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

for (const emscripten of ['glue', 'kernel']) {
  test(`a component after a regular-file fd alias is ENOTDIR in Emscripten ${emscripten}`, async (t) => {
    const kernel = await createNodeKernel(emscripten === 'kernel' ? { emscripten } : {});
    t.after(() => kernel.terminate());
    for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
    const probe = [
      'echo x > x && chmod 644 x',
      'cat /proc/self/fd/7 7<x',
      'cat /proc/self/fd/7/. 7<x',
      'chmod 600 /proc/self/fd/7/. 7<x',
      'stat -L -c %F /dev/fd/7/./ 7<x',
      'stat -c %F /proc/self/fd/7/missing 7<x',
      'stat -c %a x',
    ].join('\n');
    const result = await kernel.run(['bash', '-c', probe], { cwd: '/tmp' });
    assert.equal(result.status, 0);
    assert.equal(result.stdout, 'x\n644\n');
    assert.deepEqual(
      result.stderr
        .trim()
        .split('\n')
        .map((line) => line.split(': ').at(-1)),
      Array(4).fill('Not a directory')
    );
  });
}

const JSPI =
  typeof WebAssembly.Suspending === 'function' && typeof WebAssembly.promising === 'function';
const ASYNC = { emscripten: 'kernel', blocking: 'async' };
const NO_JSPI = JSPI ? false : 'this Node has no WebAssembly.Suspending (JSPI)';

async function fdtailKernel(t, options = {}) {
  const kernel = await createNodeKernel(options);
  t.after(() => kernel.terminate());
  for (const file of ['package.json', 'bin/fdtail', 'bin/fdtail.wasm']) {
    await kernel.writeFile(
      '/node_modules/fdtail/' + file,
      await readFile(new URL('fixtures/fdtail/' + file, import.meta.url))
    );
  }
  return kernel;
}

for (const op of ['chmod', 'chown', 'list', 'empty', 'times']) {
  test(`glue ${op} on a held directory does not follow its former name to a symlink replacement`, async (t) => {
    const kernel = await fdtailKernel(t, { users: 'enforce' });
    const r = await kernel.run(['fdtail', 'held-meta', op], { cwd: '/tmp', user: 0 });
    assert.deepEqual(r, { status: 0, stdout: '', stderr: '' });
  });
}

for (const [check, ranged] of [
  ['flush', false],
  ['flush', true],
  ['release', true],
  ['resize', true],
  ['rename', true],
]) {
  test(`a glue dirfd-opened file keeps its independent handle after its parent is removed: ${check}, ranged ${ranged}`, {
    timeout: 60000,
  }, async (t) => {
    const kernel = await fdtailKernel(t, { ranged });
    for (const pkg of ['wasm-coreutils', 'wasm-bash']) await install(kernel, pkg);
    const closed = Promise.withResolvers();
    let output = '';
    const opts = { cwd: '/tmp' };
    const prog = kernel.run(['fdtail', 'moved-file', check], {
      ...opts,
      onStdout: (s) => {
        output += s;
        if (output.includes('closed\n')) closed.resolve();
      },
    });
    const shell = (s) => kernel.run(['bash', '-c', s], opts);
    try {
      const moved = await Promise.race([
        shell(
          'until [ -d pending ]; do sleep 0.02; done; mv t/out out && rmdir t && mkdir t && echo replacement > t/out && touch other/a'
        ),
        prog.then((r) => {
          throw Error(JSON.stringify(r));
        }),
      ]);
      assert.equal(moved.status, 0, moved.stderr);
      assert.equal(
        (await kernel.readFile('/tmp/out')).length,
        0,
        'write is still buffered in the holder'
      );
      await kernel.writeFile('/tmp/go', '');
      await Promise.race([
        closed.promise,
        prog.then((r) => {
          throw Error(JSON.stringify(r));
        }),
      ]);
      if (check === 'release') {
        const removed = await shell('rm out');
        assert.equal(removed.status, 0, removed.stderr);
        const kept = await kernel.root.getDirectoryHandle('.slicc-unlinked').catch(() => undefined);
        assert.deepEqual(kept ? await Array.fromAsync(kept.keys()) : [], []);
      } else {
        if (check === 'rename') {
          assert.deepEqual(await kernel.readFile('/tmp/other/b'), new Uint8Array());
          assert.match(output, /rename ok\n/);
        }
        if (check === 'resize') assert.match(output, /fstat ok\ntruncate ok\n/);
        assert.equal(
          new TextDecoder().decode(await kernel.readFile('/tmp/out')),
          check === 'resize' ? 'da' : 'data'
        );
      }
      assert.match(output, /close file ok\n/);
      assert.equal(new TextDecoder().decode(await kernel.readFile('/tmp/t/out')), 'replacement\n');
    } finally {
      await kernel.writeFile('/tmp/go', '');
      await kernel.writeFile('/tmp/finish', '');
    }
    assert.equal((await prog).status, 0);
  });
}

test('glue checks missing and already-open names relative to a moved directory without enumerating processes', async (t) => {
  const kernel = await fdtailKernel(t);
  let output = '';
  const calls = [];
  setTestSyscallHook(({ op }) => {
    if (output === 'checking\n') calls.push(op);
  });
  t.after(() => setTestSyscallHook(undefined));
  const r = await kernel.run(['fdtail', 'row', 'retry'], {
    cwd: '/tmp',
    onStdout: (s) => {
      output += s;
    },
  });
  assert.deepEqual(r, { status: 0, stdout: 'checking\nchecked\n', stderr: '' });
  assert.ok(calls.includes('fd-directory-promote-route'));
  assert.ok(!calls.includes('fd-directory-promote'));
  assert.equal(calls.filter((op) => op === 'proc-list').length, 0);
});

test('glue removes a nested directory through its parent fd before detaching its top-level mount', async (t) => {
  const kernel = await fdtailKernel(t);
  await kernel.writeFile('/work/dir/inner/file', 'ok');
  const r = await kernel.run(['fdtail', 'remove-tree']);
  assert.deepEqual(r, { status: 0, stdout: '', stderr: '' });
  assert.deepEqual(await kernel.readFile('/work'), new TextEncoder().encode('replaced'));
});

test('an Emscripten file opened under a directory alias locks the held inode after its containing directory moves', async (t) => {
  const kernel = await fdtailKernel(t);
  for (const file of ['package.json', 'bin/locktest', 'bin/locktest.wasm'])
    await kernel.writeFile(
      '/node_modules/locktest/' + file,
      await readFile(new URL('fixtures/locktest/' + file, import.meta.url))
    );
  const ready = Promise.withResolvers();
  let out = '';
  const holder = kernel.run(['fdtail', 'row', 'lock'], {
    cwd: '/tmp',
    onStdout: (s) => {
      out += s;
      if (out.includes('locked\n')) ready.resolve();
    },
  });
  try {
    await Promise.race([
      ready.promise,
      holder.then((r) => {
        throw Error(JSON.stringify(r));
      }),
    ]);
    for (const [path, expected] of [
      ['e/a', /^getlk w pid=/],
      ['d/a', /^getlk none/],
    ]) {
      const probe = await kernel.run(['locktest', 'open', path, 'rw', 'getlk', 'w', '0', '0'], {
        cwd: '/tmp',
      });
      assert.equal(probe.status, 0, probe.stderr);
      assert.match(probe.stdout, expected);
    }
  } finally {
    await kernel.writeFile('/tmp/go', 'go');
    assert.equal((await holder).status, 0);
  }
});

test('a glue directory open retries a cached inode that changes before the lease is registered', async (t) => {
  const kernel = await fdtailKernel(t);
  for (const pkg of ['wasm-bash', 'wasm-coreutils']) await install(kernel, pkg);
  assert.equal((await kernel.run(['mkdir', '/tmp/d'])).status, 0);
  let primed = false;
  let attempts = 0;
  t.after(() => setTestSyscallHook(undefined));
  setTestSyscallHook(async ({ op }) => {
    if (!primed || op !== 'fd-directory-track' || ++attempts !== 1) return;
    const r = await kernel.run(['bash', '-c', 'rmdir /tmp/d && mkdir /tmp/d']);
    assert.equal(r.status, 0, r.stderr);
  });
  const r = await kernel.run(['fdtail', 'stale'], {
    cwd: '/tmp',
    onStdout: () => {
      primed = true;
    },
  });
  assert.ok(attempts >= 2);
  assert.deepEqual(r, { status: 0, stdout: 'cached\n', stderr: '' });
});

test('unused glue directory opens stay outside the kernel fd table and first use keeps the removed inode', async (t) => {
  const kernel = await fdtailKernel(t, { users: 'enforce' });
  const ops = { open: [], replace: [], use: [] };
  let output = '';
  setTestSyscallHook(({ op }) => {
    const phase = output.trimEnd().split('\n').at(-1);
    if (
      ops[phase] &&
      [
        'fd-reserve',
        'fd-close',
        'fd-directory-track',
        'fd-directory-inspect',
        'fd-directory-promote',
        'fd-directory-promote-route',
      ].includes(op)
    )
      ops[phase].push(op);
  });
  t.after(() => setTestSyscallHook(undefined));
  const r = await kernel.run(['fdtail', 'unused-dirs'], {
    cwd: '/tmp',
    onStdout: (s) => {
      output += s;
    },
  });
  assert.deepEqual(r, { status: 0, stdout: 'open\nreplace\nuse\nchild\ndone\n', stderr: '' });
  assert.deepEqual(ops.open, Array(32).fill('fd-directory-track'));
  assert.ok(!ops.replace.some((op) => op.startsWith('fd-directory-promote')));
  assert.deepEqual(ops.use, ['fd-directory-inspect']);
});

for (const [probe, description, expected] of [
  ['ticket-full', 'reports EMFILE at directory open', 'directory open: EMFILE'],
  ['ticket-promote', 'keeps capacity for promotion when a pipe needs it', 'pipe: EMFILE'],
]) {
  test(`a glue guest under fd pressure ${description}`, async (t) => {
    const kernel = await fdtailKernel(t, { users: 'enforce' });
    const r = await kernel.run(['fdtail', probe], { cwd: '/tmp' });
    assert.equal(r.status, 0, `${probe}: exit ${r.status}; ${r.stdout}${r.stderr}`);
    assert.equal(r.stdout, `${expected}\npromoted original\n`);
  });
}

for (const wait of [true, false]) {
  test(`glue keeps the original directory across eager fallback with ${wait ? '64 occupied tickets' : 'no Atomics.waitAsync'}`, async (t) => {
    if (!wait) {
      const original = Object.getOwnPropertyDescriptor(Atomics, 'waitAsync');
      Object.defineProperty(Atomics, 'waitAsync', { ...original, value: undefined });
      t.after(() => Object.defineProperty(Atomics, 'waitAsync', original));
    }
    const kernel = await fdtailKernel(t, { users: 'enforce' });
    let output = '';
    const ops = { open: [], reuse: [], inspect: [], close: [] };
    setTestSyscallHook(({ op }) => {
      const phase = output.trimEnd().split('\n').at(-1);
      if (
        ops[phase] &&
        (op === 'fd-reserve' || op === 'fd-close' || op.startsWith('fd-directory-'))
      )
        ops[phase].push(op);
    });
    t.after(() => setTestSyscallHook(undefined));
    const r = await kernel.run(['fdtail', 'ticket-fallback'], {
      cwd: '/tmp',
      onStdout: (s) => {
        output += s;
      },
    });
    assert.deepEqual(r, { status: 0, stdout: 'open\nreuse\ninspect\nclose\ndone\n', stderr: '' });
    assert.deepEqual(
      ops.open,
      wait ? [...Array(64).fill('fd-directory-track'), 'fd-reserve'] : Array(65).fill('fd-reserve')
    );
    assert.deepEqual(ops.reuse, wait ? ['fd-directory-track'] : ['fd-close', 'fd-reserve']);
    assert.deepEqual(ops.inspect, ['fd-directory-state']);
    assert.deepEqual(ops.close, Array(wait ? 1 : 65).fill('fd-close'));
  });
}

function childResults(moved) {
  return {
    status: 0,
    stderr: '',
    stdout: [
      ...(moved ? ['ready', 'relative child ok', 'held cwd /home/cone/parent/moved'] : []),
      'read child ok',
      'create child ok',
      'mkdir child ok',
      'open subdirectory ok',
      'nested create ok',
      'lstat slash directory',
      'readlink slash Invalid argument',
      'bare readlink ok',
      ...(moved ? ['readonly child Permission denied', 'outside parent Permission denied'] : []),
      'retained child ok',
      'retired child No such file or directory',
      '',
    ].join('\n'),
  };
}

for (const [name, options, skip] of [
  ['glue', {}, false],
  ['kernel', { emscripten: 'kernel' }, false],
  ['JSPI', ASYNC, NO_JSPI],
]) {
  test(`Emscripten ${name} changes directory metadata by fd after a peer renames it`, {
    skip,
  }, async (t) => {
    const kernel = await fdtailKernel(t, { users: 'enforce', ...options });
    await kernel.groups.add('project', { gid: 1857 });
    await kernel.users.add({ name: 'cone', groups: ['project'] });
    const as = { cwd: '/home/cone', user: 'cone' };
    const ready = Promise.withResolvers();
    const calls = [];
    let pid,
      out = '';
    setTestSyscallHook((call) => {
      if (call.pid === pid && (call.op === 'fd-chmod' || call.op === 'fd-chown'))
        calls.push(call.op);
    });
    t.after(() => setTestSyscallHook(undefined));
    const holder = kernel.run(['fdtail', 'peer-dir-metadata'], {
      ...as,
      onStarted: (id) => {
        pid = id;
      },
      onStdout(s) {
        out += s;
        if (out.includes('ready\n')) ready.resolve(true);
      },
    });
    assert.equal(await Promise.race([ready.promise, holder]), true);
    try {
      const moved = await kernel.run(['fdtail', 'move-dir'], as);
      assert.deepEqual(moved, { status: 0, stdout: '', stderr: '' });
    } finally {
      await kernel.writeFile('/home/cone/go', '');
    }
    assert.deepEqual(await holder, { status: 0, stdout: 'ready\n', stderr: '' });
    assert.deepEqual(calls, ['fd-chmod', 'fd-chown', 'fd-chmod', 'fd-chmod', 'fd-chmod']);
  });

  for (const row of ['single', 'cache', 'removed', 'removed-parent', 'view', 'names']) {
    test(`Emscripten ${name} keeps the held directory for ${row} operations`, {
      skip,
    }, async (t) => {
      const kernel = await fdtailKernel(t, options);
      const r = await kernel.run(['fdtail', 'row', row], { cwd: '/tmp' });
      assert.deepEqual(r, { status: 0, stdout: '', stderr: '' });
    });
  }

  test(`Emscripten ${name} resolves children and a trailing slash on directory descriptor aliases`, {
    skip,
  }, async (t) => {
    const kernel = await createNodeKernel(options);
    t.after(() => kernel.terminate());
    for (const path of ['package.json', 'bin/fdtail', 'bin/fdtail.wasm'])
      await kernel.writeFile(
        '/node_modules/fdtail/' + path,
        await readFile(new URL('fixtures/fdtail/' + path, import.meta.url))
      );
    const r = await kernel.run(['fdtail', 'children'], { cwd: '/tmp' });
    assert.deepEqual(r, childResults(false));
    assert.deepEqual([...(await kernel.readFile('/tmp/parent/dir/new'))], []);
    for (const pkg of ['wasm-bash', 'wasm-coreutils']) await install(kernel, pkg);
    await kernel.users.add({ name: 'cone' });
    const as = { user: 'cone', cwd: '/home/cone' };
    const ready = Promise.withResolvers();
    let output = '';
    const holder = kernel.run(['fdtail', 'moved'], {
      ...as,
      onStdout: (s) => {
        output += s;
        if (output.includes('ready\n')) ready.resolve();
      },
    });
    await Promise.race([
      ready.promise,
      holder.then((r) => {
        throw Error('did not hold directory: ' + JSON.stringify(r));
      }),
    ]);
    const renamed = await kernel.run(
      [
        'bash',
        '-c',
        'mv parent/dir parent/moved && mkdir parent/dir && printf replacement > parent/dir/original && chmod 555 parent/moved/locked && chmod 600 parent && touch go',
      ],
      as
    );
    assert.equal(renamed.status, 0, renamed.stderr);
    const moved = await holder;
    assert.deepEqual(moved, childResults(true));
    await assert.rejects(kernel.readFile('/home/cone/gone/new'), { code: 'ENOENT' });
    assert.deepEqual([...(await kernel.readFile('/home/cone/parent/moved/new'))], []);
    await assert.rejects(kernel.readFile('/home/cone/parent/dir/new'), { code: 'ENOENT' });
  });

  test(`Emscripten ${name} distinguishes a slashed fd creation from a traversal past the fd`, {
    skip,
  }, async (t) => {
    const kernel = await createNodeKernel(options);
    t.after(() => kernel.terminate());
    for (const path of ['package.json', 'bin/fdtail', 'bin/fdtail.wasm']) {
      await kernel.writeFile(
        '/node_modules/fdtail/' + path,
        await readFile(new URL('fixtures/fdtail/' + path, import.meta.url))
      );
    }
    const r = await kernel.run(['fdtail'], { cwd: '/tmp' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(
      r.stdout.trimEnd().split('\n'),
      [
        'pid chmod slash Not a directory',
        'pid stat slash Not a directory',
        'pid read slash Not a directory',
        'mkdir slash File exists',
        'mkfifo slash File exists',
        'symlink slash File exists',
        'create slash Is a directory',
        'utime slash Not a directory',
        'create dot Not a directory',
        'mkdir dot Not a directory',
        'rmdir dot Not a directory',
        'unlink dot Not a directory',
        'stat directory dot ok',
        'directory 1',
        'closed empty No such file or directory',
        'pipe empty No such file or directory',
        'original 644',
      ],
      r.stderr
    );
  });
}

test('a final . keeps its meaning for an Emscripten program on the async (JSPI) host, with users on (#1996)', {
  timeout: 300_000,
  skip: NO_JSPI,
}, async (t) => {
  assert.deepEqual(await run(t, { users: 'enforce', ...ASYNC }, 'cone'), expected(false));
});

test('a final . keeps its meaning for an Emscripten program on the async (JSPI) host, with users off (#1996)', {
  timeout: 300_000,
  skip: NO_JSPI,
}, async (t) => {
  assert.deepEqual(await run(t, { users: 'off', ...ASYNC }), expected(true));
});

async function swapping(t, options) {
  const kernel = await createNodeKernel({ users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  t.after(() => setTestSyscallHook(undefined));
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  await kernel.users.add({ name: 'cone' });
  const as = { cwd: '/home/cone/w', user: 'cone' };
  const made = await kernel.run(['bash', '-c', 'mkdir -p w/d w/e'], { ...as, cwd: '/home/cone' });
  assert.equal(made.status, 0, made.stderr);
  const rows = [];
  for (const [dir, argv] of [
    ['d', ['dd', 'of=d/.', 'conv=nocreat', 'count=0', 'status=none']],
    ['e', ['cat', 'e/.']],
  ]) {
    let armed = true;
    setTestSyscallHook(async ({ op }) => {
      if (!armed || op !== 'proc-umask') return;
      armed = false;
      await kernel.run(['bash', '-c', `rmdir ${dir} && printf keep > ${dir}`], as);
    });
    const r = await kernel.run(argv, as);
    setTestSyscallHook(undefined);
    const left = await kernel.run(['bash', '-c', `echo $(stat -c %F ${dir}) $(cat ${dir})`], as);
    rows.push(`${argv[0]} ${r.status} ${r.stdout}${r.stderr.trim()} | ${left.stdout.trim()}`);
  }
  return rows;
}

const SWAPPED = [
  "dd 1 dd: failed to open 'd/.': Is a directory | directory",
  'cat 1 cat: e/.: Not a directory | regular file keep',
];

test('an open of d/. never reaches a file put in place of d after the lookup: dd of=d/. conv=nocreat is EISDIR without opening anything, and a read-only open is ENOTDIR for the file, which keeps its data (#1996 review)', {
  timeout: 300_000,
}, async (t) => {
  assert.deepEqual(await swapping(t, { emscripten: 'kernel' }), SWAPPED);
});

test('an open of d/. never reaches a file put in place of d after the lookup, on the async (JSPI) host (#1996 review)', {
  timeout: 300_000,
  skip: NO_JSPI,
}, async (t) => {
  assert.deepEqual(await swapping(t, ASYNC), SWAPPED);
});

const fixture = new URL('fixtures/dotaccess/', import.meta.url);

const IDS = [
  'import os, pwd',
  "C = pwd.getpwnam('cone').pw_uid",
  'def run(label):',
  '    print(label, flush=True)',
  "    args = ['dotaccess', 'r/.', 'r/..', 'e/.'] + (['r/d/../x', 'dn'] if os.environ.get('DEEP') else [])",
  "    pid = os.posix_spawn('/usr/bin/dotaccess', args, dict(os.environ))",
  '    os.waitpid(pid, 0)',
  'os.setresuid(C, 0, 0)',
  "run('real cone')",
  'os.setresuid(0, 0, 0)',
  'os.seteuid(C)',
  "run('effective cone')",
].join('\n');

async function ids(t, options) {
  const kernel = await createNodeKernel({ users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
  for (const file of ['package.json', 'bin/dotaccess', 'bin/dotaccess.wasm']) {
    await kernel.writeFile(
      `/node_modules/dotaccess/${file}`,
      await readFile(new URL(file, fixture))
    );
  }
  await kernel.users.add({ name: 'cone' });
  const setup = 'mkdir -p w/r/d w/e && touch w/r/x && chmod 700 w/r && ln -s /dev/null w/dn';
  const made = await kernel.run(['bash', '-c', setup], { cwd: '/home/cone' });
  assert.equal(made.status, 0, made.stderr);
  const r = await kernel.run(['python3', '-c', IDS], {
    cwd: '/home/cone/w',
    env: options.emscripten ? { DEEP: '1' } : {},
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim().split('\n');
}

const CHECKED = [
  'real cone',
  'r/. access Permission denied',
  'r/. eaccess ok',
  'r/.. access Permission denied',
  'r/.. eaccess ok',
  'e/. access ok',
  'e/. eaccess ok',
  'effective cone',
  'r/. access ok',
  'r/. eaccess Permission denied',
  'r/.. access ok',
  'r/.. eaccess Permission denied',
  'e/. access ok',
  'e/. eaccess ok',
];

for (const [where, options] of [
  ['in its glue', {}],
  ['the kernel runs itself', { emscripten: 'kernel' }],
  ['on the async (JSPI) host', ASYNC],
]) {
  test(`access("r/.") of an Emscripten program ${where} checks search on r with the real ids, and with AT_EACCESS the effective ones (#1996 review)`, {
    timeout: 300_000,
    skip: options.blocking ? NO_JSPI : false,
  }, async (t) => {
    const expected = [...CHECKED];
    if (options.emscripten) {
      expected.splice(
        expected.indexOf('effective cone'),
        0,
        'r/d/../x access Permission denied',
        'r/d/../x eaccess ok',
        'dn access ok',
        'dn eaccess ok'
      );
      expected.push(
        'r/d/../x access ok',
        'r/d/../x eaccess Permission denied',
        'dn access ok',
        'dn eaccess ok'
      );
    }
    assert.deepEqual(await ids(t, options), expected);
  });
}
