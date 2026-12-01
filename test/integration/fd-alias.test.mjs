import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';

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
    '/dev/stdin: stat chr, lstat lnk, link /proc/self/fd/0\r\n/proc/self/fd/0: stat chr, lstat lnk, link /dev/tty\r\n'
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
  "os.chmod('parent', 0o600)",
  "print('parent search', result(lambda: stat.S_ISDIR(os.stat(held + '/').st_mode)), result(lambda: contents(held + '/inside')), result(lambda: contents('parent/held/inside')))",
  "os.chmod('parent', 0o700)",
  "os.chmod('parent/held', 0o600)",
  "print('held search', result(lambda: contents(held + '/inside')))",
  'os.close(base)',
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
        'mkdir -p d/s parent/held && echo ok > d/child && touch d/s/mark && echo held > parent/held/inside',
      ],
      opts
    );
    assert.equal(made.status, 0, made.stderr);
    const r = await kernel.run(['python3', '-c', CHILDREN], opts);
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
        `held search ${users === 'off' ? 'held' : 'EACCES'}`,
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
    'import os, stat',
    'fd = 42',
    "alias = f'/proc/self/fd/{fd}/'",
    'print(stat.S_ISDIR(os.fstat(fd).st_mode), os.lstat(alias) == os.fstat(fd))',
    'def changed(path, stamp):',
    '    os.utime(path, ns=(stamp, stamp))',
    "    return os.stat('d').st_mtime_ns == stamp",
    'print(changed(alias, 3000000000) == changed(fd, 4000000000))',
  ].join('\n');
  const parent = [
    'import os, sys',
    "os.mkdir('d')",
    "action = (os.POSIX_SPAWN_OPEN, 42, 'd', os.O_RDONLY, 0)",
    "child = os.posix_spawnp('python3', ['python3', '-c', sys.argv[1]], os.environ, file_actions=[action])",
    'sys.exit(os.waitstatus_to_exitcode(os.waitpid(child, 0)[1]))',
  ].join('\n');
  await kernel.users.add({ name: 'cone' });
  const result = await kernel.run(['python3', '-c', parent, probe], {
    user: 'cone',
    cwd: '/home/cone',
  });
  assert.deepEqual(result, { status: 0, stdout: 'True True\nTrue\n', stderr: '' });
});
