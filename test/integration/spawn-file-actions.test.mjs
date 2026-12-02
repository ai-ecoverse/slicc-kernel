import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';

const packages = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);

async function install(kernel, name) {
  const base = new URL(`${name}/`, packages);
  for (const entry of await readdir(base, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || entry.name.endsWith('.a')) continue;
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(
      `/node_modules/@ai-ecoverse/${name}/${relative(fileURLToPath(base), file)}`,
      await readFile(file)
    );
  }
}

const probe = `import ctypes as c, errno, os
lib = c.CDLL(None)
C, D, F, P, O = ('addclose', 'adddup2', 'addfchdir_np', 'addchdir_np', 'addopen')
def spawn(program, *ops, args=()):
    actions = c.create_string_buffer(256)
    assert lib.posix_spawn_file_actions_init(actions) == 0
    try:
        for name, *operands in ops:
            assert getattr(lib, 'posix_spawn_file_actions_' + name)(actions, *operands) == 0
        pid = c.c_int()
        argv = (c.c_char_p * (len(args) + 2))(program, *args, None)
        err = lib.posix_spawn(c.byref(pid), program, actions, None, argv, None)
        return errno.errorcode[err] if err else os.waitpid(pid.value, 0)[1] >> 8
    finally:
        lib.posix_spawn_file_actions_destroy(actions)
d = os.open('sub', os.O_RDONLY | os.O_DIRECTORY)
f = os.open('parent.txt', os.O_RDONLY)
hole = os.dup(f)
os.close(hole)
os.mkdir('removed')
gone = os.open('removed', os.O_RDONLY | os.O_DIRECTORY)
os.rmdir('removed')
print('close removed dir:', spawn(b'/bin/true', (C,gone)), os.fstat(gone).st_nlink)
os.close(gone)
null_input = b"import os, stat; assert stat.S_ISCHR(os.fstat(0).st_mode) and os.read(0,1) == b''"
print('null stdin:', spawn(b'/usr/bin/python3', (O,0,b'/dev/null',os.O_RDONLY,0), args=(b'-c', null_input)))
print('parent stdin:', os.read(0,4).decode())
print('closed dir:', spawn(b'/bin/true', (C,d), (F,d)))
print('closed file:', spawn(b'/bin/true', (C,f), (D,f,1)))
print('relative:', spawn(b'./tool', (P,b'sub')))
print('dup dir:', spawn(b'./tool', (D,d,91), (C,d), (F,91), (C,91)))
print('replaced dir:', spawn(b'/bin/true', (D,f,d), (F,d)))
print('opened dir:', spawn(b'./tool', (O,92,b'sub',os.O_RDONLY | os.O_DIRECTORY,0), (F,92), (C,92)))
print('reuse fd after chdir:', spawn(b'./tool', (P,b'sub'), (D,f,hole), (C,hole)))
print('closed alias:', spawn(b'/bin/true', (C,d), (P,('/proc/self/fd/%d' % d).encode())))
print('inherited dir:', spawn(b'/usr/bin/python3', (D,d,91), args=(b'-c', b'import os, stat; assert stat.S_ISDIR(os.fstat(91).st_mode)')))
print('parent:', os.getcwd(), os.fstat(d).st_ino == os.stat('sub').st_ino, os.read(f,4).decode())`;

test('each WASIX spawn action sees the previous descriptor and cwd changes; a relative program uses the resulting cwd', async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils', 'wasix-python']) await install(kernel, name);
  const cwd = '/tmp/actions';
  await kernel.writeFile(`${cwd}/tool`, '#!/bin/sh\nexit 11\n', { mode: 0o755 });
  await kernel.writeFile(`${cwd}/sub/tool`, '#!/bin/sh\nexit 22\n', { mode: 0o755 });
  await kernel.writeFile(`${cwd}/parent.txt`, 'kept');
  const r = await kernel.run(['python3', '-c', probe], { cwd, stdin: 'kept' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(
    r.stdout.trim().split('\n'),
    [
      'close removed dir: 0 0',
      'null stdin: 0',
      'parent stdin: kept',
      'closed dir: EBADF',
      'closed file: EBADF',
      'relative: 22',
      'dup dir: 22',
      'replaced dir: ENOTDIR',
      'opened dir: 22',
      'reuse fd after chdir: 22',
      'closed alias: ENOENT',
      'inherited dir: 0',
      'parent: /tmp/actions True kept',
    ],
    r.stderr
  );
});
