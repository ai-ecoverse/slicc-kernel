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
  'def spawn(label, *dirs):',
  '    actions = ctypes.create_string_buffer(256)',
  '    libc.posix_spawn_file_actions_init(actions)',
  '    for d in dirs:',
  '        if isinstance(d, int):',
  '            libc.posix_spawn_file_actions_addfchdir_np(actions, d)',
  '        else:',
  '            libc.posix_spawn_file_actions_addchdir_np(actions, d.encode())',
  '    pid = ctypes.c_int()',
  "    argv = (ctypes.c_char_p * 4)(b'/bin/sh', b'-c', b'echo \"  in $(pwd)\"', None)",
  '    envp = (ctypes.c_char_p * 1)(None)',
  '    print(label, flush=True)',
  "    rc = libc.posix_spawn(ctypes.byref(pid), b'/bin/sh', actions, None, argv, envp)",
  "    print('  ' + (errno.errorcode.get(rc, str(rc)) if rc else 'exit %d' % (os.waitpid(pid.value, 0)[1] >> 8)), flush=True)",
  "spawn('missing then valid', 'missing', '/tmp')",
  "spawn('valid then relative', 'a', 'b')",
  "spawn('a file', 'file')",
  "spawn('noexec then valid', 'noexec', '/tmp')",
  "spawn('fchdir noexec', os.open('noexec', os.O_RDONLY | os.O_DIRECTORY))",
  "fd = os.open('a/b', os.O_RDONLY | os.O_DIRECTORY)",
  "spawn('chdir through fd', '/proc/self/fd/%d' % fd)",
  "os.chmod('a', 0o600)",
  "spawn('fchdir below unsearchable parent', fd, '/tmp')",
  "os.chmod('a', 0o700)",
  'os.close(fd)',
  "for virtual in ['/proc', '/proc/self', '/sys', '/sys/class/tty', '/dev/pts']:",
  '    os.listdir(virtual)',
  "spawn('virtual directory', '/proc/self', '/tmp')",
  "spawn('through l', 'l/..')",
  "spawn('empty', '')",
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
      'mkdir -p w/a/b w/noexec w/x/y && cd w && echo f > file && ln -s x/y l && chmod 644 noexec';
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
    ]);
  });
}
