import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';
import { MemoryMeta } from '../../src/fs/meta.ts';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const fixture = new URL('./fixtures/fdalias/', import.meta.url);

async function install(kernel, name, skip) {
  const base = new URL(`${name}/`, modules);
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    const rel = relative(fileURLToPath(base), file);
    if (skip?.test(rel)) continue;
    await kernel.writeFile(`/node_modules/@ai-ecoverse/${name}/${rel}`, await readFile(file));
  }
}

async function kernelWith(t, users) {
  const kernel = await createNodeKernel({ users });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  for (const file of ['package.json', 'bin/fdalias.wasm']) {
    await kernel.writeFile(`/node_modules/fdalias/${file}`, await readFile(new URL(file, fixture)));
  }
  const bash = (script) => kernel.run(['bash', '-c', script], { cwd: '/home' });
  return { kernel, bash };
}

for (const users of ['off', 'enforce']) {
  test(`a WASIX stat of /dev/stdin and /proc/self/fd/N describes the fd's object, users ${users} (#894)`, {
    timeout: 60_000,
  }, async (t) => {
    const { bash } = await kernelWith(t, users);
    assert.deepEqual(
      await bash('echo x | fdalias /dev/stdin /proc/self/fd/0 /dev/fd/0 /proc/self/fd/50'),
      {
        status: 0,
        stdout: [
          '/dev/stdin: stat fifo, lstat lnk, link /proc/self/fd/0',
          '/proc/self/fd/0: stat fifo, lstat lnk, link pipe:[',
          '/dev/fd/0: stat fifo, lstat lnk, link pipe:[',
          '/proc/self/fd/50: stat No such file or directory, lstat No such file or directory, link No such file or directory',
          '',
        ].join('\n'),
        stderr: '',
      }
    );
    assert.deepEqual(
      await bash(
        'echo hi > /tmp/f; fdalias /dev/stdin /proc/self/fd/0 < /tmp/f; fdalias cat /proc/self/fd/0 < /tmp/f; echo piped | fdalias cat /proc/self/fd/0; fdalias /dev/stdin < /dev/null'
      ),
      {
        status: 0,
        stdout: [
          '/dev/stdin: stat reg, lstat lnk, link /proc/self/fd/0',
          '/proc/self/fd/0: stat reg, lstat lnk, link /tmp/f',
          'read /proc/self/fd/0: hi',
          'read /proc/self/fd/0: piped',
          '/dev/stdin: stat chr, lstat lnk, link /proc/self/fd/0',
          '',
        ].join('\n'),
        stderr: '',
      }
    );
  });
}

for (const users of ['off', 'enforce']) {
  test(`a WASIX program's own open of a FIFO reads back as its path through /proc/self/fd/N, a pipe as pipe:[ino], users ${users} (#909)`, {
    timeout: 60_000,
  }, async (t) => {
    const { bash } = await kernelWith(t, users);
    assert.deepEqual(
      await bash('mkfifo /tmp/f; fdalias open /tmp/f; echo x | fdalias /proc/self/fd/0'),
      {
        status: 0,
        stdout: 'opened /tmp/f: link /tmp/f\n/proc/self/fd/0: stat fifo, lstat lnk, link pipe:[\n',
        stderr: '',
      }
    );
  });
}

test('on a terminal, /dev/stdin and /proc/self/fd/0 stat as a character device (#894)', {
  timeout: 60_000,
}, async (t) => {
  const { kernel } = await kernelWith(t, 'enforce');
  const term = await kernel.openTerminal(['fdalias', '/dev/stdin', '/proc/self/fd/0'], {
    cwd: '/',
  });
  let out = '';
  term.onData = (bytes) => {
    out += new TextDecoder().decode(bytes);
  };
  assert.equal(await term.exited, 0);
  assert.equal(
    out,
    '/dev/stdin: stat chr, lstat lnk, link /proc/self/fd/0\r\n/proc/self/fd/0: stat chr, lstat lnk, link /dev/tty1\r\n'
  );
});

for (const users of ['off', 'enforce']) {
  test(`a trailing slash on a WASIX fd alias follows it to the directory it holds, as on Linux, and a descriptor that holds no directory is ENOTDIR, users ${users} (#1981)`, {
    timeout: 60_000,
  }, async (t) => {
    const { bash } = await kernelWith(t, users);
    const r = await bash(
      'mkdir -p /tmp/d && echo x > /tmp/f && fdalias /proc/self/fd/0/ /dev/fd/0/ /proc/self/fd/0 < /tmp/d && fdalias /proc/self/fd/0/ < /tmp/f'
    );
    assert.deepEqual(r, {
      status: 0,
      stdout: [
        '/proc/self/fd/0/: stat dir, lstat dir, link Invalid argument',
        '/dev/fd/0/: stat dir, lstat dir, link Invalid argument',
        '/proc/self/fd/0: stat dir, lstat lnk, link /tmp/d',
        '/proc/self/fd/0/: stat Not a directory, lstat Not a directory, link Not a directory',
        '',
      ].join('\n'),
      stderr: '',
    });
  });
}

const CHILDREN = [
  'import errno, os, stat',
  "fd = os.open('d', os.O_RDONLY | os.O_DIRECTORY)",
  "a = f'/proc/self/fd/{fd}'",
  'def result(f):',
  '    try: return f()',
  '    except OSError as e: return errno.errorcode[e.errno]',
  'def contents(p):',
  '    with open(p) as f: return f.read().strip()',
  "print('read', result(lambda: contents(a + '/child')))",
  "print('own pid', result(lambda: contents(f'/proc/{os.getpid()}/fd/{fd}/s/../child')))",
  "print('dot', result(lambda: stat.S_ISDIR(os.lstat(a + '/.').st_mode)), result(lambda: os.readlink(a + '/.')))",
  "print('entries', result(lambda: sorted(os.listdir(a + '/s'))))",
  "print('walk', result(lambda: contents(a + '/child/../child')))",
  "print('file', result(lambda: contents(f'/dev/fd/{os.open(\"d/child\", os.O_RDONLY)}/x')))",
  "print('mkdir', result(lambda: os.mkdir(a + '/new')))",
  "print('rename', result(lambda: os.rename(a + '/new', a + '/renamed')))",
  "print('remove', result(lambda: os.rmdir(a + '/renamed')))",
  "print('resolve', result(lambda: os.path.realpath(a + '/', strict=True)))",
  "print('chdir', result(lambda: os.chdir(a + '/')))",
  "print('cwd', result(os.getcwd))",
  "print('create', result(lambda: os.open(a + '/', os.O_CREAT | os.O_RDONLY)))",
  "print('name', result(lambda: os.mkdir(a + '/')), result(lambda: os.rmdir(a + '/')), result(lambda: os.unlink(a + '/')), result(lambda: os.rename(a + '/', '/tmp/moved-alias')))",
  'os.close(fd)',
  "print('closed', result(lambda: os.stat(a + '/child')))",
  "os.chdir('..')",
  "base = os.open('parent/held', os.O_RDONLY | os.O_DIRECTORY)",
  "held = f'/proc/self/fd/{base}'",
  "other = os.open('parent/other', os.O_RDONLY | os.O_DIRECTORY)",
  "dst = f'/proc/self/fd/{other}'",
  "os.chmod('parent', 0o600)",
  "print('parent search', result(lambda: stat.S_ISDIR(os.stat(held + '/').st_mode)), result(lambda: contents(held + '/inside')), result(lambda: contents('parent/held/inside')))",
  "print('rename through two fds', result(lambda: os.rename(held + '/rename-me', dst + '/renamed')))",
  "print('link through two fds', result(lambda: os.link(dst + '/renamed', held + '/hard')))",
  "print('symlink under fd', result(lambda: os.symlink('hard', held + '/soft')))",
  "print('fifo under fd', result(lambda: os.mkfifo(dst + '/fifo')))",
  'import ctypes',
  'raw_chdir = ctypes.CDLL(None).__wasi_chdir',
  'raw_chdir.argtypes = [ctypes.c_char_p, ctypes.c_size_t]',
  "absent = b'/proc/self/fd/9999'",
  "print('closed chdir', raw_chdir(absent, len(absent)))",
  "name = (held + '/sub').encode()",
  "print('chdir under fd', raw_chdir(name, len(name)), flush=True)",
  "os.chdir(os.environ['HOME_BASE'])",
  "os.chmod('parent', 0o700)",
  "os.chmod('parent/held', 0o600)",
  "print('held search', result(lambda: contents(held + '/inside')))",
  'os.close(base)',
  'os.close(other)',
  "print('closed entries', result(lambda: os.open(held + '/', os.O_CREAT | os.O_RDONLY)), result(lambda: os.mkdir(held + '/')), result(lambda: os.rename(held + '/', '/tmp/absent')))",
  "keep = os.open('d', flags := os.O_RDONLY | os.O_DIRECTORY)",
  "route = f'/proc/self/fd/{keep}'",
  "r = os.open(route + '/unread', os.O_RDONLY)",
  "w = os.open(route + '/written', os.O_WRONLY | os.O_CREAT, 0o600)",
  "also = os.open('d/unread', os.O_RDONLY)",
  'os.close(keep)',
  "print('after close', result(lambda: os.read(r, 3)), result(lambda: os.read(also, 3)), result(lambda: os.write(w, b'written')), result(lambda: os.close(w)))",
  'os.close(also)',
  'os.close(r)',
  "print('persisted', result(lambda: contents('d/written')))",
  "renamed = os.open('d', flags)",
  "os.rename('d', 'moved')",
  "os.mkdir('d')",
  "print('renamed route', result(lambda: contents(f'/proc/self/fd/{renamed}/child')))",
  'os.close(renamed)',
  "os.mkdir('gone')",
  "os.chdir('gone')",
  "home = os.environ['HOME_BASE']",
  "os.rmdir(home + '/gone')",
  "os.mkdir(home + '/gone')",
  "os.mkdir(home + '/gone/sub')",
  "print('deleted cwd', result(lambda: os.chdir('sub')))",
].join('\n');

for (const users of ['off', 'enforce']) {
  test(`names under a WASIX directory fd alias start at that directory, and a slash does not turn the alias into a removable entry, users ${users} (#1993)`, {
    timeout: 180_000,
  }, async (t) => {
    const { kernel } = await kernelWith(t, users);
    await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
    if (users === 'enforce') await kernel.users.add({ name: 'cone' });
    const cwd = users === 'enforce' ? '/home/cone' : '/home';
    const opts = { cwd, ...(users === 'enforce' && { user: 'cone' }) };
    const made = await kernel.run(
      [
        'bash',
        '-c',
        'mkdir -p d/s parent/held/sub parent/other && echo ok > d/child && echo ok > d/unread && touch d/s/mark parent/held/rename-me && echo held > parent/held/inside',
      ],
      opts
    );
    assert.equal(made.status, 0, made.stderr);
    const r = await kernel.run(['python3', '-c', CHILDREN], { ...opts, env: { HOME_BASE: cwd } });
    assert.deepEqual(
      r.stdout.trim().split('\n'),
      [
        'read ok',
        'own pid ok',
        'dot True EINVAL',
        "entries ['mark']",
        'walk ENOTDIR',
        'file ENOTDIR',
        'mkdir None',
        'rename None',
        'remove None',
        `resolve ${cwd}/d`,
        'chdir None',
        `cwd ${cwd}/d`,
        'create EISDIR',
        'name EEXIST ENOTDIR ENOTDIR EXDEV',
        'closed ENOENT',
        `parent search True held ${users === 'off' ? 'held' : 'EACCES'}`,
        'rename through two fds None',
        'link through two fds EPERM',
        'symlink under fd None',
        'fifo under fd None',
        'closed chdir 44',
        'chdir under fd 0',
        `held search ${users === 'off' ? 'held' : 'EACCES'}`,
        'closed entries EISDIR EPERM EXDEV',
        "after close b'ok\\n' b'ok\\n' 7 None",
        'persisted written',
        'renamed route ok',
        'deleted cwd ENOENT',
      ],
      r.stderr
    );
    assert.equal(r.status, 0, r.stderr);
  });
}

const OWN = [
  'import errno, os, stat',
  'def t(label, fn):',
  '    try:',
  '        print(label, fn(), flush=True)',
  '    except OSError as e:',
  '        print(label, errno.errorcode.get(e.errno, e.errno), flush=True)',
  "kind = lambda m: 'dir' if stat.S_ISDIR(m) else 'link' if stat.S_ISLNK(m) else 'other'",
  'flags = os.O_RDONLY | os.O_DIRECTORY',
  "d, l, f = os.open('d', flags), os.open('ld', flags), os.open('file', os.O_RDONLY)",
  "alias = lambda n: f'/proc/self/fd/{n}/'",
  "t('lstat d', lambda: kind(os.lstat(alias(d)).st_mode))",
  "t('readlink d', lambda: os.readlink(alias(d)))",
  "t('lstat ld', lambda: kind(os.lstat(alias(l)).st_mode))",
  "t('readlink ld', lambda: os.readlink(alias(l)))",
  "t('lstat file', lambda: kind(os.lstat(alias(f)).st_mode))",
  "t('chmod d', lambda: os.chmod(alias(d), 0o750))",
  "t('mode d', lambda: oct(os.stat('d').st_mode & 0o777))",
  "os.rename('d', 'old')",
  "os.mkdir('d')",
  'def which(ns):',
  "    return [n for n in ('old', 'd') if os.stat(n).st_mtime_ns == ns]",
  "t('utime alias', lambda: os.utime(alias(d), ns=(1000000000, 1000000000)) or which(1000000000))",
  "t('utime fd', lambda: os.utime(d, ns=(2000000000, 2000000000)) or which(2000000000))",
].join('\n');

test('a WASIX program reaches through its own directory descriptor N with a trailing slash what the fd calls on N reach: a directory opened through a symlink is that directory, a file is ENOTDIR, and a chmod or utime through the alias lands where futimens(N) lands, as a user with users enforced (#1981 review)', {
  timeout: 300_000,
}, async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
  await kernel.users.add({ name: 'cone' });
  const cone = { cwd: '/home/cone', user: 'cone' };
  const made = await kernel.run(
    ['bash', '-c', 'mkdir w w/d && cd w && ln -s d ld && echo f > file'],
    cone
  );
  assert.equal(made.status, 0, made.stderr);
  const r = await kernel.run(['python3', '-c', OWN], { ...cone, cwd: '/home/cone/w' });
  assert.deepEqual(
    r.stdout.trim().split('\n'),
    [
      'lstat d dir',
      'readlink d EINVAL',
      'lstat ld dir',
      'readlink ld EINVAL',
      'lstat file ENOTDIR',
      'chmod d None',
      'mode d 0o750',
      "utime alias ['old']",
      "utime fd ['old']",
    ],
    r.stderr
  );
  const orphan = [
    'import errno, os, stat',
    "os.unlink('file')",
    "os.mkdir('file')",
    'print(stat.S_ISREG(os.fstat(0).st_mode))',
    'try:',
    "    os.lstat('/proc/self/fd/0/')",
    "    print('not refused')",
    'except OSError as e:',
    '    print(errno.errorcode[e.errno])',
  ].join('\n');
  const replaced = await kernel.run(['bash', '-c', 'python3 -c "$1" < file', 'bash', orphan], {
    ...cone,
    cwd: '/home/cone/w',
  });
  assert.deepEqual(replaced, { status: 0, stdout: 'True\nENOTDIR\n', stderr: '' });
});

test('stat and timestamp operations through a slashed alias of a kernel-backed directory match the fd calls', async (t) => {
  const { kernel } = await kernelWith(t, 'enforce');
  await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
  const probe = [
    'import errno, os, stat',
    'fd = 42',
    "alias = f'/proc/self/fd/{fd}/'",
    'print(stat.S_ISDIR(os.fstat(fd).st_mode), os.lstat(alias) == os.fstat(fd))',
    'def changed(path, stamp):',
    '    os.utime(path, ns=(stamp - 1000000000, stamp))',
    "    return os.stat('d').st_mtime_ns",
    'print(changed(alias, 3000000000), changed(fd, 4000000000))',
    'try:',
    '    os.utime(43, ns=(1000000000, 1000000000))',
    'except OSError as e:',
    '    print(errno.errorcode[e.errno])',
  ].join('\n');
  const parent = [
    'import os, sys',
    "os.mkdir('d')",
    "action = (os.POSIX_SPAWN_OPEN, 42, 'd', os.O_RDONLY, 0)",
    "other = (os.POSIX_SPAWN_OPEN, 43, '/home', os.O_RDONLY, 0)",
    "child = os.posix_spawnp('python3', ['python3', '-c', sys.argv[1]], os.environ, file_actions=[action, other])",
    'sys.exit(os.waitstatus_to_exitcode(os.waitpid(child, 0)[1]))',
  ].join('\n');
  await kernel.users.add({ name: 'cone' });
  const result = await kernel.run(['python3', '-c', parent, probe], {
    user: 'cone',
    cwd: '/home/cone',
  });
  assert.deepEqual(result, {
    status: 0,
    stdout: 'True True\n3000000000 4000000000\nEPERM\n',
    stderr: '',
  });
  const times = await kernel.run(['stat', '-c', '%X %Y', '/home/cone/d'], { user: 'cone' });
  assert.deepEqual(times, { status: 0, stdout: '3 4\n', stderr: '' });
});

test('futimens stays on the held inode when its parent is renamed during the timestamp update', async (t) => {
  const meta = new MemoryMeta();
  const kernel = await createNodeKernel({ meta, users: 'off' });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
  const py = (code, ...args) => kernel.run(['python3', '-c', code, ...args], { cwd: '/tmp' });
  const setup = await py(
    "import os;os.makedirs('tree/d');os.symlink('tree','alias');open('tree/d/f','w').close()"
  );
  assert.equal(setup.status, 0, setup.stderr);
  const entered = Promise.withResolvers(),
    resume = Promise.withResolvers();
  const update = meta.update.bind(meta);
  let armed = true;
  meta.update = async (path, change) => {
    if (path === '/tmp/tree/d/f' && armed) {
      const [before] = await meta.get([path]);
      if (change(before)?.mtimeMs === 3000) {
        armed = false;
        entered.resolve();
        await resume.promise;
      }
    }
    return update(path, change);
  };
  const child = 'import os;os.utime(47,ns=(2000000000,3000000000))';
  const writer = py(
    "import os,sys; a=(os.POSIX_SPAWN_OPEN,47,'tree/d/f',os.O_RDONLY,0); p=os.posix_spawnp('python3',['python3','-c',sys.argv[1]],os.environ,file_actions=[a]);sys.exit(os.waitstatus_to_exitcode(os.waitpid(p,0)[1]))",
    child
  );
  let renamer;
  try {
    assert.equal(
      await Promise.race([entered.promise.then(() => true), writer.then(() => false)]),
      true
    );
    renamer = py(
      "import os;os.rename('alias/d','moved');os.mkdir('tree/d');open('tree/d/f','w').close()"
    );
    await Promise.race([
      renamer,
      new Promise((r) => {
        const timer = setTimeout(r, 750);
        timer.unref();
      }),
    ]);
  } finally {
    resume.resolve();
  }
  for (const task of [writer, renamer]) {
    const r = await task;
    assert.equal(r.status, 0, r.stderr);
  }
  const read = await py(
    "import os;print(os.stat('moved/f').st_mtime_ns,os.stat('tree/d/f').st_mtime_ns != 3000000000)"
  );
  assert.deepEqual(read, { status: 0, stdout: '3000000000 True\n', stderr: '' });
});

for (const users of ['off', 'enforce']) {
  test(`two omitted times do not resolve a bad fd or touch file or directory ctime, users ${users}`, async (t) => {
    const { kernel, bash } = await kernelWith(t, users);
    await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
    const setup = await bash('mkdir -p /tmp/keep-dir && touch /tmp/keep-file');
    assert.equal(setup.status, 0, setup.stderr);
    const ctimes = async () => (await bash("stat -c '%z' /tmp/keep-dir /tmp/keep-file")).stdout;
    const before = await ctimes();
    const run = await kernel.run([
      'python3',
      '-c',
      [
        'import os, ctypes',
        'change=ctypes.CDLL(None).__wasi_fd_filestat_set_times',
        'change.argtypes=[ctypes.c_int,ctypes.c_uint64,ctypes.c_uint64,ctypes.c_int]',
        "for fd in [9999,os.open('/tmp/keep-file',os.O_RDONLY),os.open('/tmp/keep-dir',os.O_RDONLY | os.O_DIRECTORY)]:",
        '    print(change(fd,0,0,0))',
      ].join('\n'),
    ]);
    assert.deepEqual(
      [run.status, run.stdout, await ctimes()],
      [0, '0\n0\n0\n', before],
      run.stderr
    );
  });
}

test('fstat describes the held FIFO after unlink, replacement, and loss of parent search permission', async (t) => {
  const { kernel } = await kernelWith(t, 'enforce');
  await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
  await kernel.users.add({ name: 'cone' });
  const probe = [
    'import os,stat,errno',
    'def test(tag):',
    "    path=tag+'/p'",
    '    os.mkdir(tag); os.mkfifo(path,0o640)',
    '    fd=os.open(path,os.O_RDWR); dup=os.dup(fd)',
    '    os.utime(dup,ns=(3000000000,4000000000)); original=os.stat(path)',
    "    if tag=='unlinked': os.unlink(path)",
    "    if tag=='replaced': os.rename(path,tag+'/q');open(path,'w').write('replacement')",
    "    if tag=='denied':",
    '        os.chmod(tag,0)',
    '        try: os.open(path,os.O_RDONLY|os.O_NONBLOCK)',
    "        except PermissionError: print('parent search denied',flush=True)",
    '    try:',
    '        st=os.fstat(fd)',
    '        print(tag,stat.S_ISFIFO(st.st_mode),st.st_ino==original.st_ino,st.st_size,',
    '              stat.S_IMODE(st.st_mode)==stat.S_IMODE(original.st_mode),st.st_uid==os.geteuid(),',
    '              st.st_atime_ns,st.st_mtime_ns,flush=True)',
    '    except OSError as e: print(tag,errno.errorcode.get(e.errno,e.errno),flush=True)',
    '    finally: os.close(fd);os.close(dup)',
    "for case in ('unlinked','replaced','denied'): test(case)",
  ].join('\n');
  const r = await kernel.run(['python3', '-c', probe], { cwd: '/home/cone', user: 'cone' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.trimEnd().split('\n'), [
    'unlinked True True 0 True True 3000000000 4000000000',
    'replaced True True 0 True True 3000000000 4000000000',
    'parent search denied',
    'denied True True 0 True True 3000000000 4000000000',
  ]);
});

test('JS and Emscripten stat of an inherited FIFO use its held identity after its name is replaced', async (t) => {
  for (const emscripten of ['glue', 'kernel']) {
    const kernel = await createNodeKernel({ users: 'enforce', emscripten });
    t.after(() => kernel.terminate());
    for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
    await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
    await kernel.writeFile(
      '/node_modules/fifo-stat/package.json',
      JSON.stringify({
        name: 'fifo-stat',
        slicc: { commands: { 'fifo-stat': { abi: 'js', module: 'main.mjs' } } },
      })
    );
    await kernel.writeFile(
      '/node_modules/fifo-stat/main.mjs',
      "export default async function main(ctx) { const st = await ctx.fs.stat('/dev/fd/53'); await ctx.write(1, [st.mode & 0o170000,st.ino,st.atimeMs,st.mtimeMs].join(' ') + '\\n'); }"
    );
    const probe = [
      'import os',
      "os.mkfifo('p',0o640)",
      "fd=os.open('p',os.O_RDWR)",
      'os.utime(fd,ns=(2000000000,3000000000))',
      "print(os.stat('p').st_ino,flush=True)",
      "os.rename('p','q');open('p','w').write('new')",
      "for argv in [['fifo-stat'], ['stat','-L','-c','%F %i %X %Y','/dev/fd/53']]:",
      '    p=os.posix_spawnp(argv[0],argv,os.environ,file_actions=[(os.POSIX_SPAWN_DUP2,fd,53)])',
      '    assert os.waitstatus_to_exitcode(os.waitpid(p,0)[1])==0',
    ].join('\n');
    const r = await kernel.run(['python3', '-c', probe], { cwd: '/tmp' });
    const [ino, js, em] = r.stdout.trimEnd().split('\n');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(js, [0o10000, ino, 2000, 3000].join(' '));
    assert.equal(em, ['fifo', ino, 2, 3].join(' '));
  }
});

test('futimens updates the inode read through a FIFO, device and terminal fd and their names', async (t) => {
  const { kernel } = await kernelWith(t, 'enforce');
  await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
  const body = [
    'import os',
    "os.mkfifo('pipe')",
    "for name,fd in [('pipe', os.open('pipe',os.O_RDWR)),('/dev/null',os.open('/dev/null',os.O_RDONLY)),('/dev/ptmx',47)]:",
    '    os.utime(fd,ns=(3000000000,4000000000))',
    '    def times(st): return (st.st_atime_ns,st.st_mtime_ns)',
    '    print(name,times(os.fstat(fd)),times(os.stat(name)),flush=True)',
    "print('slave unchanged',os.stat('/dev/pts/0').st_mtime_ns!=4000000000)",
    "ur=os.open('/dev/urandom',os.O_RDONLY);rd=os.open('/dev/random',os.O_RDONLY)",
    'os.utime(ur,ns=(5000000000,6000000000));os.utime(rd,ns=(7000000000,8000000000))',
    "print('distinct',os.fstat(ur).st_mtime_ns,os.stat('/dev/random').st_mtime_ns,len(os.read(rd,3)))",
  ].join('\n');
  const r = await kernel.run(
    ['bash', '-c', 'exec 47</dev/ptmx; exec python3 -c "$1"', 'test', body],
    { cwd: '/tmp' }
  );
  assert.deepEqual(r, {
    status: 0,
    stdout:
      ['pipe', '/dev/null', '/dev/ptmx']
        .map((n) => n + ' (3000000000, 4000000000) (3000000000, 4000000000)\n')
        .join('') + 'slave unchanged True\ndistinct 6000000000 8000000000 3\n',
    stderr: '',
  });
});

test('futimens on inherited kernel fds keeps buffered writes and uses the two-NOW permission rule', async (t) => {
  const { kernel } = await kernelWith(t, 'enforce');
  await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
  await kernel.users.add({ name: 'cone' });
  const prep = await kernel.run([
    'bash',
    '-c',
    'mkdir /tmp/wdir /tmp/rdir && chmod 777 /tmp/wdir && chmod 555 /tmp/rdir',
  ]);
  assert.equal(prep.status, 0, prep.stderr);
  const probe = [
    'import ctypes, errno, os',
    'set_times = ctypes.CDLL(None).__wasi_fd_filestat_set_times',
    'set_times.argtypes = [ctypes.c_int, ctypes.c_uint64, ctypes.c_uint64, ctypes.c_int]',
    'for fd, flags in [(42, 2), (42, 10), (43, 10)]:',
    '    rc = set_times(fd, 0, 0, flags)',
    '    print(errno.errorcode.get(rc, rc), flush=True)',
    "os.write(44, b'data')",
    'os.utime(44, ns=(2000000000, 3000000000))',
    'os.close(44)',
    "print(os.stat('written').st_mtime_ns, open('written').read(), flush=True)",
    "os.unlink('orphan')",
    'for fd in [45, 46]:',
    '    before = os.fstat(fd).st_mtime_ns',
    '    try: os.utime(fd, ns=(1000000000, 1000000000)); print(fd, os.fstat(fd).st_mtime_ns)',
    '    except OSError as e: print(fd, errno.errorcode.get(e.errno, e.errno), os.fstat(fd).st_mtime_ns == before)',
  ].join('\n');
  const parent = [
    'import os, sys',
    'entries = [(42, "/tmp/wdir", os.O_RDONLY), (43, "/tmp/rdir", os.O_RDONLY), (44, "written", os.O_WRONLY | os.O_CREAT), (45, "orphan", os.O_RDWR | os.O_CREAT), (46, "/proc/version", os.O_RDONLY)]',
    'actions = [(os.POSIX_SPAWN_OPEN, fd, path, flags, 0o600) for fd, path, flags in entries]',
    "child = os.posix_spawnp('python3', ['python3', '-c', sys.argv[1]], os.environ, file_actions=actions)",
    'sys.exit(os.waitstatus_to_exitcode(os.waitpid(child, 0)[1]))',
  ].join('\n');
  const result = await kernel.run(['python3', '-c', parent, probe], {
    user: 'cone',
    cwd: '/home/cone',
  });
  assert.deepEqual(result, {
    status: 0,
    stdout: 'EPERM\n0\nEACCES\n3000000000 data\n45 1000000000\n46 EROFS True\n',
    stderr: '',
  });
});
