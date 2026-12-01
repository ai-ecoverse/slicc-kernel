import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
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

const SPAWN = [
  'import ctypes, errno, os',
  'libc = ctypes.CDLL(None)',
  'libc.posix_spawn_file_actions_addchdir_np.argtypes = [ctypes.c_void_p, ctypes.c_char_p]',
  'libc.posix_spawn_file_actions_addfchdir_np.argtypes = [ctypes.c_void_p, ctypes.c_int]',
  'libc.posix_spawn_file_actions_addopen.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_int]',
  "def spawn(label, *dirs, program=b'/bin/sh'):",
  '    actions = ctypes.create_string_buffer(256)',
  '    libc.posix_spawn_file_actions_init(actions)',
  '    for d in dirs:',
  '        if isinstance(d, tuple):',
  '            name = d[0] if isinstance(d[0], bytes) else d[0].encode()',
  '            libc.posix_spawn_file_actions_addopen(actions, 0, name, d[1] if len(d) > 1 else os.O_RDONLY, 0o644)',
  '        elif isinstance(d, int):',
  '            libc.posix_spawn_file_actions_addfchdir_np(actions, d)',
  '        else:',
  '            libc.posix_spawn_file_actions_addchdir_np(actions, d if isinstance(d, bytes) else d.encode())',
  '    pid = ctypes.c_int()',
  "    argv = (ctypes.c_char_p * 4)(b'/bin/sh', b'-c', b'echo \"  in $(pwd)\"', None)",
  '    envp = (ctypes.c_char_p * 1)(None)',
  '    print(label, flush=True)',
  '    rc = libc.posix_spawn(ctypes.byref(pid), program, actions, None, argv, envp)',
  "    print('  ' + (errno.errorcode.get(rc, str(rc)) if rc else 'exit %d' % (os.waitpid(pid.value, 0)[1] >> 8)), flush=True)",
  "spawn('missing then valid', 'missing', '/tmp')",
  "spawn('valid then relative', 'a', 'b')",
  "spawn('a file', 'file')",
  "spawn('noexec then valid', 'noexec', '/tmp')",
  "spawn('fchdir noexec', os.open('noexec', os.O_RDONLY | os.O_DIRECTORY))",
  "fd = os.open('a/b', os.O_RDONLY | os.O_DIRECTORY)",
  "spawn('chdir through fd', '/proc/self/fd/%d' % fd)",
  "spawn('alias after parent', '/tmp/../proc/self/fd/%d' % fd)",
  "spawn('alias after missing parent', '/missing/../proc/self/fd/%d' % fd)",
  "os.chmod('a', 0o600)",
  "spawn('fchdir below unsearchable parent', fd, '/tmp')",
  "os.chmod('a', 0o700)",
  'os.close(fd)',
  "for virtual in ['/proc', '/proc/self', '/sys', '/sys/class/tty', '/dev/pts']:",
  '    os.listdir(virtual)',
  "spawn('virtual directory', '/proc/self', '/tmp')",
  "spawn('through l', 'l/..')",
  "spawn('empty', '')",
  "spawn('boundary length', '/' * 4095)",
  "spawn('over length', '/' * 4096)",
  "spawn('over byte length', './' * 2047 + 'é')",
  "for prefix, count, target in [('first', 20, 'x/y'), ('last', 21, 'y')]:",
  '    for i in range(count):',
  "        at = '' if prefix == 'first' else 'x/'",
  '        os.symlink(prefix + str(i + 1) if i + 1 < count else target, at + prefix + str(i))',
  "spawn('40 links split by parent', 'first0/../last1')",
  "spawn('41 links split by parent', 'first0/../last0')",
  "spawn('open after chdir', 'a', ('private/f',))",
  "spawn('open 40 links', ('first0/../last1',))",
  "spawn('open 41 links', ('first0/../last0',))",
  "spawn('create after 41 links', ('first0/../last0/new', os.O_CREAT | os.O_WRONLY))",
  "spawn('exclusive truncate', ('file', os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_TRUNC))",
  "print('file after exclusive', open('file').read().strip(), flush=True)",
  "spawn('exclusive new', ('brand-new', os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_TRUNC))",
  "os.symlink('missing', 'dangling')",
  "spawn('exclusive on dangling link', ('a/../dangling', os.O_CREAT | os.O_EXCL | os.O_WRONLY))",
  "spawn('open file as directory', ('file', os.O_RDONLY | os.O_DIRECTORY))",
  "spawn('open directory', ('a', os.O_RDONLY | os.O_DIRECTORY))",
  "spawn('open directory for writing', ('a', os.O_WRONLY))",
  "spawn('open directory with truncate', ('a', os.O_RDONLY | os.O_TRUNC))",
  "spawn('chdir to tty', '/tmp/../dev/tty')",
  "spawn('missing action before long program', '/missing', program=b'/' * 4096)",
  "spawn('create before long program', ('early', os.O_CREAT | os.O_WRONLY), program=b'/' * 4096)",
  "print('early exists', os.path.exists('early'), flush=True)",
  "spawn('overlong stored component', b'\\xff' * 1366 + b'x')",
  "spawn('leading BOM is not stored', b'\\xef\\xbb\\xbf' + b'/' * 4093)",
].join('\n');

for (const users of ['off', 'enforce']) {
  test(`a WASIX spawn's chdir file actions run in order, each from the one before, and the first that fails fails the spawn with its errno, an empty one included, with users ${users} (#1978)`, {
    timeout: 180_000,
  }, async (t) => {
    const kernel = await createNodeKernel({ users });
    t.after(() => kernel.terminate());
    for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
    await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
    const as = users === 'off' ? {} : { user: 'cone' };
    if (users === 'off') await kernel.run(['mkdir', '-p', '/home/cone'], { cwd: '/' });
    else await kernel.users.add({ name: 'cone' });
    const setup =
      'mkdir -p w/a/b w/noexec w/x/y && cd w && echo f > file && ln -s x/y l && chmod 644 noexec && mkdir a/private && touch a/private/f && chmod 600 a/private';
    const made = await kernel.run(['bash', '-c', setup], { cwd: '/home/cone', ...as });
    assert.equal(made.status, 0, made.stderr);
    const r = await kernel.run(['python3', '-c', SPAWN], { cwd: '/home/cone/w', ...as });
    const refused = users === 'off' ? [] : ['  EACCES'];
    assert.deepEqual(r.stdout.trim().split('\n'), [
      'missing then valid',
      '  ENOENT',
      'valid then relative',
      '  in /home/cone/w/a/b',
      '  exit 0',
      'a file',
      '  ENOTDIR',
      'noexec then valid',
      ...(users === 'off' ? ['  in /tmp', '  exit 0'] : refused),
      'fchdir noexec',
      ...(users === 'off' ? ['  in /home/cone/w/noexec', '  exit 0'] : refused),
      'chdir through fd',
      '  in /home/cone/w/a/b',
      '  exit 0',
      'alias after parent',
      '  in /home/cone/w/a/b',
      '  exit 0',
      'alias after missing parent',
      '  ENOENT',
      'fchdir below unsearchable parent',
      '  in /tmp',
      '  exit 0',
      'virtual directory',
      '  in /tmp',
      '  exit 0',
      'through l',
      '  in /home/cone/w/x',
      '  exit 0',
      'empty',
      '  ENOENT',
      'boundary length',
      '  in /',
      '  exit 0',
      'over length',
      '  ENAMETOOLONG',
      'over byte length',
      '  ENAMETOOLONG',
      '40 links split by parent',
      '  in /home/cone/w/x/y',
      '  exit 0',
      '41 links split by parent',
      '  ELOOP',
      'open after chdir',
      ...(users === 'off' ? ['  in /home/cone/w/a', '  exit 0'] : refused),
      'open 40 links',
      '  in /home/cone/w',
      '  exit 0',
      'open 41 links',
      '  ELOOP',
      'create after 41 links',
      '  ELOOP',
      'exclusive truncate',
      '  EEXIST',
      'file after exclusive f',
      'exclusive new',
      '  in /home/cone/w',
      '  exit 0',
      'exclusive on dangling link',
      '  EEXIST',
      'open file as directory',
      '  ENOTDIR',
      'open directory',
      '  in /home/cone/w',
      '  exit 0',
      'open directory for writing',
      '  EISDIR',
      'open directory with truncate',
      '  EISDIR',
      'chdir to tty',
      '  ENOTDIR',
      'missing action before long program',
      '  ENOENT',
      'create before long program',
      '  ENAMETOOLONG',
      'early exists True',
      'overlong stored component',
      '  ENAMETOOLONG',
      'leading BOM is not stored',
      '  in /',
      '  exit 0',
    ]);
  });
}
