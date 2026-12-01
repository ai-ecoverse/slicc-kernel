import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import wabtInit from 'wabt';
import { createNodeKernel } from '../../dist/node.js';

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

const CHECKS = [
  'import errno, os, stat',
  'def t(label, fn):',
  '    try:',
  '        r = fn()',
  '        print(label, r, flush=True)',
  '    except OSError as e:',
  '        print(label, errno.errorcode.get(e.errno, e.errno), flush=True)',
  'def kind(p):',
  "    return 'dir' if stat.S_ISDIR(os.stat(p).st_mode) else 'other'",
  'def create(p, excl=0):',
  '    os.close(os.open(p, os.O_CREAT | os.O_WRONLY | excl, 0o644))',
  'def spawned(p):',
  '    acts = [(os.POSIX_SPAWN_OPEN, 1, p, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)]',
  "    pid = os.posix_spawn('/usr/bin/true', ['true'], dict(os.environ), file_actions=acts)",
  '    return os.waitpid(pid, 0)[1] >> 8',
  'import ctypes',
  'libc = ctypes.CDLL(None)',
  'class Timespec(ctypes.Structure):',
  "    _fields_ = [('sec', ctypes.c_int64), ('nsec', ctypes.c_long)]",
  'def omitted(p):',
  '    times = (Timespec * 2)(Timespec(0, -2), Timespec(0, -2))',
  '    rc = libc.utimensat(-2, p.encode(), times, 0)',
  '    return rc if rc == 0 else errno.errorcode.get(ctypes.get_errno(), rc)',
  "t('stat d/.', lambda: kind('d/.'))",
  "t('stat e/.', lambda: kind('e/.'))",
  "t('stat x/.', lambda: kind('x/.'))",
  "t('stat .', lambda: kind('.'))",
  "t('stat /top', lambda: kind('/top'))",
  "t('rmdir /top/.', lambda: os.rmdir('/top/.'))",
  "t('rmdir /top', lambda: os.rmdir('/top'))",
  "t('preopen remains', lambda: os.path.isdir('/top'))",
  "t('stat absolute d/.', lambda: kind(os.getcwd() + '/d/.'))",
  "t('rmdir d/.', lambda: os.rmdir('d/.'))",
  "t('rmdir e/.', lambda: os.rmdir('e/.'))",
  "t('rmdir e/..', lambda: os.rmdir('e/..'))",
  "t('rename e/.', lambda: os.rename('e/.', 'm'))",
  "t('rename e/..', lambda: os.rename('e/..', 'm'))",
  "t('rename to e/.', lambda: os.rename('x', 'e/.'))",
  "t('unlink e/.', lambda: os.unlink('e/.'))",
  "t('unlink x/.', lambda: os.unlink('x/.'))",
  "t('mkdir e/.', lambda: os.mkdir('e/.'))",
  "t('mkdir e/..', lambda: os.mkdir('e/..'))",
  "t('symlink e/.', lambda: os.symlink('x', 'e/.'))",
  "t('link e/.', lambda: os.link('x', 'e/.'))",
  "t('mkfifo e/.', lambda: os.mkfifo('e/.'))",
  "t('create e/.', lambda: create('e/.'))",
  "t('create e/..', lambda: create('e/..'))",
  "t('exclusive e/.', lambda: create('e/.', os.O_EXCL))",
  "t('exclusive e/..', lambda: create('e/..', os.O_EXCL))",
  "t('exclusive .', lambda: create('.', os.O_EXCL))",
  "t('exclusive e/', lambda: create('e/', os.O_EXCL))",
  "t('spawn exclusive e/..', lambda: spawned('e/..'))",
  "t('rename e/. to missing/m', lambda: os.rename('e/.', 'missing/m'))",
  "t('rename missing/m to e/..', lambda: os.rename('missing/m', 'e/..'))",
  "t('rename e/. to d/m', lambda: os.rename('e/.', 'd/m'))",
  "t('rename d/m to e/..', lambda: os.rename('d/m', 'e/..'))",
  "t('link missing to e/..', lambda: os.link('missing', 'e/..'))",
  "t('omitted d/.', lambda: omitted('d/.'))",
  "t('left', lambda: sorted(os.listdir('.')))",
].join('\n');

function expected(searched) {
  return [
    `stat d/. ${searched ? 'dir' : 'EACCES'}`,
    'stat e/. dir',
    'stat x/. ENOTDIR',
    'stat . dir',
    'stat /top dir',
    `rmdir /top/. ${searched ? 'EBUSY' : 'EACCES'}`,
    `rmdir /top ${searched ? 'EBUSY' : 'EACCES'}`,
    'preopen remains True',
    `stat absolute d/. ${searched ? 'dir' : 'EACCES'}`,
    `rmdir d/. ${searched ? 'EINVAL' : 'EACCES'}`,
    'rmdir e/. EINVAL',
    'rmdir e/.. ENOTEMPTY',
    'rename e/. EBUSY',
    'rename e/.. EBUSY',
    'rename to e/. EBUSY',
    'unlink e/. EISDIR',
    'unlink x/. ENOTDIR',
    'mkdir e/. EEXIST',
    'mkdir e/.. EEXIST',
    'symlink e/. EEXIST',
    'link e/. EEXIST',
    'mkfifo e/. EEXIST',
    'create e/. EISDIR',
    'create e/.. EISDIR',
    'exclusive e/. EEXIST',
    'exclusive e/.. EEXIST',
    'exclusive . EEXIST',
    'exclusive e/ EISDIR',
    'spawn exclusive e/.. EEXIST',
    'rename e/. to missing/m ENOENT',
    'rename missing/m to e/.. ENOENT',
    `rename e/. to d/m ${searched ? 'EBUSY' : 'EACCES'}`,
    `rename d/m to e/.. ${searched ? 'EBUSY' : 'EACCES'}`,
    'link missing to e/.. ENOENT',
    'omitted d/. 0',
    "left ['d', 'e', 'x']",
  ];
}

test('rmdir distinguishes a WASI name ending in dot from the literal name of a preopen root (#1997)', async (t) => {
  const kernel = await createNodeKernel({ users: 'off' });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasm-coreutils');
  assert.equal((await kernel.run(['mkdir', '/top'])).status, 0);
  const wasm = await wabtInit();
  for (const [name, path, status] of [
    ['dot', '/top/.', 28],
    ['root', '/top', 10],
  ]) {
    const mod = wasm.parseWat(
      `${name}.wat`,
      `(module
      (import "wasi_snapshot_preview1" "path_remove_directory" (func $rmdir (param i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
      (memory (export "memory") 1)
      (data (i32.const 0) "${path}")
      (func (export "_start") (call $exit (call $rmdir (i32.const 3) (i32.const 0) (i32.const ${path.length}))))
    )`
    );
    await kernel.writeFile(`/node_modules/rmdir-${name}/main.wasm`, mod.toBinary({}).buffer);
    mod.destroy();
    await kernel.writeFile(
      `/node_modules/rmdir-${name}/package.json`,
      JSON.stringify({
        slicc: { abi: 'wasi', commands: { [`rmdir-${name}`]: { wasm: 'main.wasm' } } },
      })
    );
    const r = await kernel.run([`rmdir-${name}`], { cwd: '/' });
    assert.equal(r.status, status, `${path}: ${r.stderr}`);
  }
  assert.equal((await kernel.run(['test', '-d', '/top'])).status, 0);
});

const PREOPEN_RENAME = [
  'import errno, os',
  'def remove(path):',
  '    try:',
  '        os.rmdir(path)',
  "        print(path, 'removed')",
  '    except OSError as e:',
  '        print(path, errno.errorcode[e.errno])',
  "remove('/proc')",
  "remove('/top')",
  "remove('/tmp/root-link/top')",
  'def rename(src, dst):',
  '    try:',
  '        os.rename(src, dst)',
  "        print('renamed', src, dst)",
  '    except OSError as e:',
  '        print(src, dst, errno.errorcode.get(e.errno, e.errno))',
  "os.mkdir('/new')",
  "rename('/tmp/root-link/dev', '/devx')",
  "print('shm still mounted', os.path.isdir('/dev/shm'))",
  "rename('/top9', '/moved')",
  "rename('/top', '/dev/shm/x')",
  "rename('/top', '/tmp/root-link/top/sub')",
  "rename('/new', '/tmp/root-link/top')",
  "open('/new-file','w').close()",
  "rename('/new-file','/top')",
  "fd = os.open('/new', os.O_RDONLY)",
  "for base in ['/proc/self/fd', '/dev/fd']:",
  "    try: os.rmdir(f'{base}/{fd}')",
  '    except OSError as e: print(base, errno.errorcode.get(e.errno, e.errno))',
  "print('still directory', __import__('stat').S_ISDIR(os.fstat(fd).st_mode))",
  'def move_outside(src, dst):',
  "    child = os.posix_spawnp('external-rename', ['external-rename', src, dst], os.environ)",
  '    assert os.waitpid(child, 0)[1] == 0',
  "move_outside('/top9', '/moved')",
  "os.mkdir('/top9')",
  "remove('/top9')",
  "remove('/moved')",
  "move_outside('/stickyroot', '/tmp/held-preopen')",
].join('\n');

for (const users of ['off', 'enforce']) {
  test(`WASI rmdir protects the preopen identity through a symlinked parent and rename, users ${users} (#1997 review)`, {
    timeout: 180_000,
  }, async (t) => {
    const kernel = await createNodeKernel({ users });
    t.after(() => kernel.terminate());
    for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
    await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
    await kernel.writeFile(
      '/node_modules/external-rename/package.json',
      JSON.stringify({
        name: 'external-rename',
        slicc: { commands: { 'external-rename': { abi: 'js', module: 'main.mjs' } } },
      })
    );
    await kernel.writeFile(
      '/node_modules/external-rename/main.mjs',
      'export default async function main(ctx) { await ctx.fs.rename(ctx.argv[1], ctx.argv[2]); }'
    );
    const setup = await kernel.run([
      'bash',
      '-c',
      'mkdir /top /top9 /stickyroot && ln -s / /tmp/root-link && chmod 1777 /tmp',
    ]);
    assert.equal(setup.status, 0, setup.stderr);
    const args =
      users === 'enforce'
        ? PREOPEN_RENAME +
          `\nuid = __import__('pwd').getpwnam('cone').pw_uid\nos.setuid(uid)\nremove('/tmp/held-preopen')\nremove('/proc')`
        : PREOPEN_RENAME;
    if (users === 'enforce') await kernel.users.add({ name: 'cone' });
    const r = await kernel.run(['python3', '-c', args], { cwd: '/' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.stdout.trim().split('\n'), [
      '/proc EBUSY',
      '/top EBUSY',
      '/tmp/root-link/top EBUSY',
      '/tmp/root-link/dev /devx EBUSY',
      'shm still mounted True',
      '/top9 /moved EBUSY',
      '/top /dev/shm/x EXDEV',
      '/top /tmp/root-link/top/sub EINVAL',
      '/new /tmp/root-link/top EBUSY',
      '/new-file /top EISDIR',
      '/proc/self/fd ENOTDIR',
      '/dev/fd ENOTDIR',
      'still directory True',
      '/top9 removed',
      '/moved EBUSY',
      ...(users === 'enforce' ? ['/tmp/held-preopen EPERM', '/proc EACCES'] : []),
    ]);
  });
}

async function run(t, users, user) {
  const kernel = await createNodeKernel({ users });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
  const as = user ? { user } : {};
  if (user) await kernel.users.add({ name: user });
  else await kernel.run(['mkdir', '-p', '/home/cone'], { cwd: '/' });
  await kernel.run(['bash', '-c', 'mkdir /top && chmod 700 /top'], { cwd: '/' });
  const setup = 'mkdir w && cd w && mkdir d e && echo x > x && chmod 644 d';
  const made = await kernel.run(['bash', '-c', setup], { cwd: '/home/cone', ...as });
  assert.equal(made.status, 0, made.stderr);
  await kernel.writeFile('/tmp/dots.py', CHECKS);
  const r = await kernel.run(['python3', '/tmp/dots.py'], { cwd: '/home/cone/w', ...as });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim().split('\n');
}

test('a final . keeps its meaning for a WASIX program with users on: d/. needs search on d (a top-level directory named without one needs none), and rmdir, rename (after a search check on the directory of each name), unlink, mkdir, symlink, link, mkfifo and a create refuse it with Linux errno, leaving d and e in place (#1977, #1996)', {
  timeout: 300_000,
}, async (t) => {
  assert.deepEqual(await run(t, 'enforce', 'cone'), expected(false));
});

test('a final . keeps its meaning for a WASIX program with users off: the calls that refuse it give the same errno, and nothing checks search (#1977)', {
  timeout: 300_000,
}, async (t) => {
  assert.deepEqual(await run(t, 'off'), expected(true));
});
