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

const OPEN_DEV = `import errno, os, sys
which = sys.argv[1]
def spawn(path, flags, cmd, extra=()):
    args = ['sh', '-c', cmd]
    pid = os.posix_spawn('/bin/sh', args, os.environ, file_actions=[*extra, (os.POSIX_SPAWN_OPEN, 80, path, flags, 0o600)])
    assert os.waitpid(pid, 0)[1] == 0, path
if which == 'tty':
    spawn('/dev/tty', os.O_RDWR, 'test -t 80 && echo terminal >&80')
elif which == 'detached':
    try: spawn('/dev/tty', os.O_RDWR, 'exit 0')
    except OSError as e: assert e.errno == errno.ENXIO, e
    else: raise AssertionError('opened a nonexistent controlling terminal')
else:
    spawn('/dev/zero', os.O_RDONLY, 'dd bs=1 count=1 <&80 2>/dev/null | od -An -tu1')
    spawn('/dev/urandom', os.O_RDONLY, 'dd bs=1 count=8 <&80 2>/dev/null | wc -c')
    for path in ('/dev/stdout', '/dev/fd/1', '/proc/self/fd/1'):
        spawn(path, os.O_WRONLY, 'echo alias >&80')
    spawn('/dev/stderr', os.O_WRONLY, 'echo err >&80')
    pid = os.posix_spawn('/bin/sh',['sh','-c','echo self'],os.environ,file_actions=[(os.POSIX_SPAWN_OPEN,1,'/dev/stdout',os.O_WRONLY,0)])
    assert os.waitpid(pid,0)[1] == 0
    os.symlink('/dev/zero', '/tmp/zero-link')
    spawn('/tmp/zero-link', os.O_RDONLY, 'dd bs=1 count=1 <&80 2>/dev/null | od -An -tu1')
    local = os.open('/dev/zero', os.O_RDONLY)
    spawn('/proc/self/fd/%d' % local, os.O_RDONLY, 'dd bs=1 count=1 <&80 2>/dev/null | od -An -tu1')
    spawn('/dev/fd/81', os.O_RDONLY, 'dd bs=1 count=1 <&80 2>/dev/null | od -An -tu1', [(os.POSIX_SPAWN_OPEN, 81, '/dev/zero', os.O_RDONLY, 0)])`;

for (const users of ['off', 'enforce']) {
  test(`WASIX spawn opens devices and fd aliases in the child's action table, users ${users}`, {
    timeout: 90000,
  }, async (t) => {
    const kernel = await createNodeKernel({ users });
    t.after(() => kernel.terminate());
    for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
    await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
    const program = ['python3', '-c', OPEN_DEV];
    const result = await kernel.run([...program, 'devices']);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.trim().split(/\s+/), [
      '0',
      '8',
      'alias',
      'alias',
      'alias',
      'self',
      '0',
      '0',
      '0',
    ]);
    assert.equal(result.stderr, 'err\n');
    const detached = await kernel.run([...program, 'detached']);
    assert.equal(detached.status, 0, detached.stderr);
    const term = await kernel.openTerminal([...program, 'tty']);
    let out = '';
    term.onData = (b) => {
      out += new TextDecoder().decode(b);
    };
    assert.equal(await term.exited, 0, out);
    assert.match(out, /terminal/);
  });
}

for (const blocking of ['sync', 'async']) {
  test(`posix_spawn fchdir retains a removed directory after closing the fd (${blocking}, #2317)`, {
    timeout: 90000,
    skip: blocking === 'async' && typeof WebAssembly.Suspending !== 'function',
  }, async (t) => {
    const kernel = await createNodeKernel({ users: 'enforce', blocking });
    t.after(() => kernel.terminate());
    await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
    await kernel.users.add({ name: 'cone' });
    for (const file of ['package.json', 'bin/cwdfd.wasm'])
      await kernel.writeFile(
        '/node_modules/cwdfd/' + file,
        await readFile(new URL('fixtures/cwdfd/' + file, import.meta.url))
      );
    await kernel.writeFile('/tmp/input', 'go\n');
    const src = [
      'import ctypes, errno, os',
      'libc=ctypes.CDLL(None)',
      'os.makedirs("/tmp/p/d")',
      'd=os.open("/tmp/p/d",os.O_RDONLY|os.O_DIRECTORY)',
      'os.rmdir("/tmp/p/d")',
      'os.rename("/tmp/p","/tmp/moved")',
      'os.makedirs("/tmp/p/d")',
      'argv=(ctypes.c_char_p*2)(b"/bin/cwdfd",None)',
      'envp=(ctypes.c_char_p*1)(None)',
      'acts=ctypes.create_string_buffer(256)',
      'assert libc.posix_spawn_file_actions_init(acts)==0',
      'assert libc.posix_spawn_file_actions_addfchdir_np(acts,d)==0',
      'assert libc.posix_spawn_file_actions_addclose(acts,d)==0',
      'assert libc.posix_spawn_file_actions_addopen(acts,0,b"/tmp/input",os.O_RDONLY,0)==0',
      'pid=ctypes.c_int()',
      'rc=libc.posix_spawn(ctypes.byref(pid),argv[0],acts,None,argv,envp)',
      'assert rc==0,os.strerror(rc)',
      'assert os.waitpid(pid.value,0)[1]==0',
      'assert not os.path.exists("/tmp/p/d/made")',
      'os.symlink("/bin/cwdfd","/tmp/p/d/local")',
      'assert libc.posix_spawn(ctypes.byref(pid),b"./local",acts,None,argv,envp)==errno.ENOENT',
      'assert libc.posix_spawn_file_actions_addopen(acts,1,b"marker",os.O_WRONLY|os.O_CREAT,0o644)==0',
      'assert libc.posix_spawn(ctypes.byref(pid),argv[0],acts,None,argv,envp)==errno.ENOENT',
      'assert not os.path.exists("/tmp/p/d/marker")',
      'os.close(d)',
      'print(os.getcwd())',
    ].join('\n');
    const r = await kernel.run(['python3', '-c', src], { cwd: '/tmp', user: 'cone' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(
      r.stdout,
      [
        'before error No such file or directory',
        'getcwd ENOENT',
        'after error No such file or directory',
        'create ENOENT',
        'stat ENOENT',
        'getcwd ENOENT',
        'chdir ok',
        'then /tmp/moved',
        'parent []',
        '/tmp',
        '',
      ].join('\n')
    );
    assert.equal(r.stderr, '');
  });
}

for (const blocking of ['sync', 'async']) {
  test(`WASIX spawn resolves dot actions and parent operands from the held directory (${blocking}, #2356)`, {
    timeout: 90000,
    skip: blocking === 'async' && typeof WebAssembly.Suspending !== 'function',
  }, async (t) => {
    const kernel = await createNodeKernel({ users: 'enforce', blocking, emscripten: 'kernel' });
    t.after(() => kernel.terminate());
    await install(kernel, 'wasm-coreutils');
    await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
    await kernel.users.add({ name: 'cone' });
    await kernel.writeFile(
      '/tmp/src-probe.wasm',
      await readFile(new URL('fixtures/exetest/bin/exetest.wasm', import.meta.url))
    );
    const src = [
      'import ctypes,errno,os,shutil',
      'libc=ctypes.CDLL(None)',
      'os.makedirs("/tmp/p/d")',
      'fd=os.open("/tmp/p/d",os.O_RDONLY|os.O_DIRECTORY)',
      'os.rmdir("/tmp/p/d")',
      'os.rename("/tmp/p","/tmp/real")',
      'shutil.copyfile("/tmp/src-probe.wasm","/tmp/real/tool.wasm"); os.chmod("/tmp/real/tool.wasm",0o755)',
      'with open("/tmp/real/input","w") as f: f.write("original\\n")',
      'def spawn(file,cd=None,opened=None,search=False):',
      ' a=ctypes.create_string_buffer(256); pid=ctypes.c_int()',
      ' assert libc.posix_spawn_file_actions_init(a)==0',
      ' assert libc.posix_spawn_file_actions_addfchdir_np(a,fd)==0',
      ' assert libc.posix_spawn_file_actions_addclose(a,fd)==0',
      ' if cd is not None: assert libc.posix_spawn_file_actions_addchdir_np(a,cd)==0',
      ' if opened is not None: assert libc.posix_spawn_file_actions_addopen(a,0,opened,os.O_RDONLY,0)==0',
      ' argv=(ctypes.c_char_p*2)(file,None); envp=(ctypes.c_char_p*1)(None)',
      ' fn=libc.posix_spawnp if search else libc.posix_spawn',
      ' rc=fn(ctypes.byref(pid),file,a,None,argv,envp)',
      ' libc.posix_spawn_file_actions_destroy(a)',
      ' return errno.errorcode[rc] if rc else os.waitstatus_to_exitcode(os.waitpid(pid.value,0)[1])',
      'results=[spawn(b"/bin/true",cd=b"."),spawn(b"/bin/true",opened=b"."),spawn(b"/bin/pwd",cd=b".."),spawn(b"/bin/cat",opened=b"../input"),spawn(b"../tool.wasm",search=True),spawn(b"/bin/true",opened=b"absent")]',
      'os.mkdir("/tmp/g")',
      'os.makedirs("/tmp/g/p/d")',
      'os.close(fd); fd=os.open("/tmp/g/p/d",os.O_DIRECTORY|os.O_RDONLY)',
      'os.rmdir("/tmp/g/p/d"); os.rmdir("/tmp/g/p"); os.rename("/tmp/g","/tmp/grand")',
      'results.append(spawn(b"/bin/pwd",cd=b"./..//../."))',
      'print(results,flush=True)',
    ].join('\n');
    const r = await kernel.run(['python3', '-c', src], { cwd: '/tmp', user: 'cone' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, '');
    assert.match(r.stdout, /\/tmp\/grand\n\[0, 0, 0, 0, 0, 'ENOENT', 0\]\n$/);
    assert.match(r.stdout, /^\/tmp\/real\noriginal\nexe=\/tmp\/real\/tool.wasm /);
  });
}

for (const blocking of ['sync', 'async']) {
  test(`WASIX spawn binds a relative FIFO before waiting for its writer (${blocking}, #2423)`, {
    timeout: 90000,
    skip: blocking === 'async' && typeof WebAssembly.Suspending !== 'function',
  }, async (t) => {
    const kernel = await createNodeKernel({ users: 'enforce', blocking, emscripten: 'kernel' });
    t.after(() => kernel.terminate());
    await install(kernel, 'wasm-coreutils');
    await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
    await kernel.users.add({ name: 'cone' });
    const opts = { cwd: '/tmp', user: 'cone' };
    const ok = { status: 0, stdout: '', stderr: '' };
    assert.deepEqual(await kernel.run(['mkdir', 'd'], opts), ok);
    assert.deepEqual(await kernel.run(['mkfifo', 'd/f'], opts), ok);
    let waiting = Promise.withResolvers();
    let parent;
    setTestSyscallHook((call) => {
      if (call.pid === parent && call.op === 'fd-open-vfs') call.onBlock(waiting.resolve);
    });
    t.after(() => setTestSyscallHook(undefined));
    const src = `import ctypes, errno, os
libc=ctypes.CDLL(None)
d=os.open('d',os.O_DIRECTORY|os.O_RDONLY)
def spawn(flags, program):
    a=ctypes.create_string_buffer(256); pid=ctypes.c_int()
    assert libc.posix_spawn_file_actions_init(a)==0
    assert libc.posix_spawn_file_actions_addfchdir_np(a,d)==0
    assert libc.posix_spawn_file_actions_addopen(a,0,b'f',flags,0)==0
    argv=(ctypes.c_char_p*2)(program,None); envp=(ctypes.c_char_p*1)(None)
    rc=libc.posix_spawn(ctypes.byref(pid),program,a,None,argv,envp)
    libc.posix_spawn_file_actions_destroy(a)
    if not rc: assert os.waitpid(pid.value,0)[1]==0
    return rc
assert spawn(os.O_RDONLY,b'/bin/cat')==0
assert spawn(os.O_WRONLY|os.O_NONBLOCK,b'/bin/true')==errno.ENXIO
assert spawn(os.O_RDONLY|os.O_NONBLOCK,b'/bin/cat')==0
assert spawn(os.O_RDWR,b'/bin/true')==0`;
    const startReader = () =>
      kernel.run(['python3', '-c', src], {
        ...opts,
        onStarted: (pid) => {
          parent = pid;
        },
      });
    const reader = startReader();
    assert.equal(await Promise.race([waiting.promise.then(() => 'waiting'), reader]), 'waiting');
    assert.deepEqual(await kernel.run(['mv', 'd/f', 'd/original'], opts), ok);
    assert.deepEqual(await kernel.run(['mkfifo', 'd/f'], opts), ok);
    const noReader = `import errno,os
try: os.open('d/f',os.O_WRONLY|os.O_NONBLOCK)
except OSError as e: assert e.errno==errno.ENXIO,e
else: raise AssertionError('unexpected reader at d/f')`;
    const write = `${noReader}
w=os.open('d/original',os.O_WRONLY|os.O_NONBLOCK); os.write(w,b'original\\n'); os.close(w)`;
    assert.deepEqual(await kernel.run(['python3', '-c', write], opts), ok);
    assert.deepEqual(await reader, { ...ok, stdout: 'original\n' });
    waiting = Promise.withResolvers();
    const killed = startReader();
    assert.equal(await Promise.race([waiting.promise.then(() => 'waiting'), killed]), 'waiting');
    assert.deepEqual(
      await kernel.run(['python3', '-c', `import os; os.kill(${parent},9)`], opts),
      ok
    );
    assert.equal((await killed).status, 137);
    assert.deepEqual(await kernel.run(['python3', '-c', noReader], opts), ok);
  });
}

test('a relative open file action follows the held directory when it is renamed before open (#2356)', {
  timeout: 90000,
}, async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
  await install(kernel, 'wasm-coreutils');
  await kernel.users.add({ name: 'cone' });
  const opts = { cwd: '/tmp', user: 'cone' };
  let parent,
    armed = false,
    moved = false;
  setTestSyscallHook(async (c) => {
    if (c.pid !== parent) return;
    if (c.op === 'proc-alarm') armed = true;
    if (armed && !moved && c.op === 'fd-open-vfs') {
      moved = true;
      const rename = await kernel.run(['mv', 'action-dir', 'renamed-dir'], opts);
      assert.equal(rename.status, 0, rename.stderr);
    }
  });
  t.after(() => setTestSyscallHook(undefined));
  const src = [
    'import ctypes,os,signal',
    'os.mkdir("action-dir")',
    'with open("action-dir/input","w") as f: f.write("hello\\n")',
    'fd=os.open("action-dir",os.O_DIRECTORY|os.O_RDONLY)',
    'libc=ctypes.CDLL(None); a=ctypes.create_string_buffer(256); pid=ctypes.c_int()',
    'assert libc.posix_spawn_file_actions_init(a)==0',
    'assert libc.posix_spawn_file_actions_addfchdir_np(a,fd)==0',
    'assert libc.posix_spawn_file_actions_addopen(a,0,b"input",os.O_RDONLY,0)==0',
    'argv=(ctypes.c_char_p*2)(b"/bin/cat",None); envp=(ctypes.c_char_p*1)(None)',
    'signal.alarm(0)',
    'rc=libc.posix_spawn(ctypes.byref(pid),argv[0],a,None,argv,envp)',
    'assert rc==0,os.strerror(rc)',
    'assert os.waitpid(pid.value,0)[1]==0',
  ].join('\n');
  const r = await kernel.run(['python3', '-c', src], {
    ...opts,
    onStarted: (pid) => {
      parent = pid;
    },
  });
  assert.equal(moved, true, r.stderr);
  assert.deepEqual(r, { status: 0, stdout: 'hello\n', stderr: '' });
});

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
