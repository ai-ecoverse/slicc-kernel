import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { after, before, test } from 'node:test';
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

const TREE = [
  'mkdir -p noexec dir a/b',
  "printf '#!/bin/sh\\nexit 3\\n' > x && chmod 755 x",
  "printf '#!/bin/sh\\nexit 5\\n' > a/c && chmod 755 a/c",
  "printf '#!/bin/sh\\nexit 6\\n' > c && chmod 755 c",
  'echo plain > file',
  'ln -s a/b l && ln -s dir ld',
  'chmod 644 noexec',
].join(' && ');

const HELPERS = [
  'import errno, os, stat',
  'def t(label, fn):',
  '    try:',
  '        r = fn()',
  '        print(label, r, flush=True)',
  '    except OSError as e:',
  '        print(label, errno.errorcode.get(e.errno, e.errno), flush=True)',
  'def last(p):',
  '    fd = os.open(p, os.O_RDONLY)',
  '    try:',
  "        return os.read(fd, 100).decode().strip().split('\\n')[-1]",
  '    finally:',
  '        os.close(fd)',
  'def run(p, opened=None):',
  '    acts = [(os.POSIX_SPAWN_OPEN, 0, opened, os.O_RDONLY, 0)] if opened else []',
  '    pid = os.posix_spawn(p, [p], dict(os.environ), file_actions=acts)',
  '    return os.waitpid(pid, 0)[1] >> 8',
  'def kind(m):',
  "    return 'dir' if stat.S_ISDIR(m) else 'link' if stat.S_ISLNK(m) else 'file'",
  'def opened(p, flags=os.O_RDONLY):',
  '    os.close(os.open(p, flags, 0o644))',
  "    return 'ok'",
  'def creates(p):',
  '    acts = [(os.POSIX_SPAWN_OPEN, 1, p, os.O_CREAT | os.O_WRONLY, 0o644)]',
  "    pid = os.posix_spawn('/usr/bin/true', ['true'], dict(os.environ), file_actions=acts)",
  '    return os.waitpid(pid, 0)[1] >> 8',
].join('\n');

let kernel;

before(async () => {
  kernel = await createNodeKernel({ users: 'enforce' });
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
  await kernel.users.add({ name: 'cone' });
});

after(() => kernel?.terminate());

async function python(name, lines, user = 'cone') {
  const dir = `/home/cone/${name}`;
  const made = await kernel.run(['bash', '-c', `mkdir ${name} && cd ${name} && ${TREE}`], {
    cwd: '/home/cone',
    user: 'cone',
  });
  assert.equal(made.status, 0, made.stderr);
  await kernel.writeFile(`/tmp/${name}.py`, `${HELPERS}\n${lines.join('\n')}\n`);
  const as = user === 'root' ? { cwd: dir } : { cwd: dir, user };
  const r = await kernel.run(['python3', `/tmp/${name}.py`], as);
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim().split('\n');
}

const SEARCH = [
  "t('stat noexec/../x', lambda: os.stat('noexec/../x').st_size)",
  "t('open noexec/../x', lambda: last('noexec/../x'))",
  "t('spawn noexec/../x', lambda: run('noexec/../x'))",
  "t('spawn reading noexec/../x', lambda: run('/bin/sh', 'noexec/../x'))",
  "t('stat absolute', lambda: os.stat(os.getcwd() + '/noexec/../x').st_size)",
  "t('stat x', lambda: os.stat('x').st_size)",
  "t('open x', lambda: last('x'))",
  "t('spawn x', lambda: run('./x'))",
];

test('a WASIX program needs search permission on a directory it names before ..: noexec/../x is EACCES for stat, open and posix_spawn when noexec is 0644, and x itself is still reachable (#1960)', {
  timeout: 300_000,
}, async () => {
  assert.deepEqual(await python('search', SEARCH), [
    'stat noexec/../x EACCES',
    'open noexec/../x EACCES',
    'spawn noexec/../x EACCES',
    'spawn reading noexec/../x EACCES',
    'stat absolute EACCES',
    'stat x 17',
    'open x exit 3',
    'spawn x 3',
  ]);
});

test('root passes the search check before .. as on Linux, and walks the rest of the path as a user does: noexec/../x is reachable, x/ is ENOTDIR, and l/../c runs a/c (#1960)', {
  timeout: 300_000,
}, async () => {
  const lines = [
    ...SEARCH.slice(0, 4),
    "t('spawn x/', lambda: run('x/'))",
    "t('spawn l/../c', lambda: run('l/../c'))",
    "t('create noexec/new/', lambda: opened('noexec/new/', os.O_CREAT | os.O_WRONLY))",
    "t('spawn creating noexec/new/', lambda: creates('noexec/new/'))",
  ];
  assert.deepEqual(await python('root', lines, 'root'), [
    'stat noexec/../x 17',
    'open noexec/../x exit 3',
    'spawn noexec/../x 3',
    'spawn reading noexec/../x 3',
    'spawn x/ ENOTDIR',
    'spawn l/../c 5',
    'create noexec/new/ EISDIR',
    'spawn creating noexec/new/ EISDIR',
  ]);
});

test('a trailing slash keeps its directory requirement through to the WASIX call: file/ is ENOTDIR for stat, lstat, open, exec, unlink and rename, a create of a non-directory there fails, while dir/ works and ld/ follows the link to its directory (#1960)', {
  timeout: 300_000,
}, async () => {
  const lines = [
    "t('stat file/', lambda: os.stat('file/').st_size)",
    "t('lstat file/', lambda: os.lstat('file/').st_size)",
    "t('open file/', lambda: opened('file/'))",
    "t('stat file/.', lambda: os.stat('file/.').st_size)",
    "t('spawn x/', lambda: run('x/'))",
    "t('spawn reading file/', lambda: run('/bin/sh', 'file/'))",
    "t('unlink file/', lambda: os.unlink('file/'))",
    "t('rename file/', lambda: os.rename('file/', 'moved'))",
    "t('rename to new/', lambda: os.rename('file', 'new/'))",
    "t('create new/', lambda: opened('new/', os.O_CREAT | os.O_WRONLY))",
    "t('symlink new/', lambda: os.symlink('file', 'new/'))",
    "t('rmdir ld/', lambda: os.rmdir('ld/'))",
    "t('unlink ld/', lambda: os.unlink('ld/'))",
    "t('file', lambda: kind(os.lstat('file').st_mode))",
    "t('stat dir/', lambda: kind(os.stat('dir/').st_mode))",
    "t('open dir/', lambda: opened('dir/'))",
    "t('lstat ld/', lambda: kind(os.lstat('ld/').st_mode))",
    "t('lstat ld', lambda: kind(os.lstat('ld').st_mode))",
    "t('readlink ld/', lambda: os.readlink('ld/'))",
    "t('mkdir made/', lambda: os.mkdir('made/'))",
    "t('made', lambda: kind(os.stat('made').st_mode))",
  ];
  assert.deepEqual(await python('slash', lines), [
    'stat file/ ENOTDIR',
    'lstat file/ ENOTDIR',
    'open file/ ENOTDIR',
    'stat file/. ENOTDIR',
    'spawn x/ ENOTDIR',
    'spawn reading file/ ENOTDIR',
    'unlink file/ ENOTDIR',
    'rename file/ ENOTDIR',
    'rename to new/ ENOTDIR',
    'create new/ EISDIR',
    'symlink new/ ENOENT',
    'rmdir ld/ ENOTDIR',
    'unlink ld/ ENOTDIR',
    'file file',
    'stat dir/ dir',
    'open dir/ ok',
    'lstat ld/ dir',
    'lstat ld link',
    'readlink ld/ EINVAL',
    'mkdir made/ None',
    'made dir',
  ]);
});

test('a create with a trailing slash resolves the directory it names first, in open and in a spawn file action: a missing one is ENOENT, a file ENOTDIR, one the caller cannot search EACCES, and only a directory it can reach gives EISDIR (#1960 review)', {
  timeout: 300_000,
}, async () => {
  const names = ['missing/new/', 'file/new/', 'noexec/new/', 'dir/new/', 'ld/new/', 'new/'];
  const lines = names.flatMap((name) => [
    `t('create ${name}', lambda: opened('${name}', os.O_CREAT | os.O_WRONLY))`,
    `t('spawn creating ${name}', lambda: creates('${name}'))`,
  ]);
  const errors = ['ENOENT', 'ENOTDIR', 'EACCES', 'EISDIR', 'EISDIR', 'EISDIR'];
  assert.deepEqual(
    await python('creates', lines),
    names.flatMap((name, i) => [
      `create ${name} ${errors[i]}`,
      `spawn creating ${name} ${errors[i]}`,
    ])
  );
});

test('one walk counts symlinks on both sides of .. and does not follow a final lstat entry', {
  timeout: 180_000,
}, async () => {
  const lines = [
    "for i in range(40): os.symlink('h' + str(i+1) if i < 39 else 'a/b', 'h' + str(i))",
    "os.symlink('c', 'a/last')",
    "os.symlink('b', 'a/again')",
    "t('40', lambda: last('h1/../last'))",
    "t('stat 41', lambda: kind(os.stat('h0/../last').st_mode))",
    "t('open 41', lambda: last('h0/../last'))",
    "t('lstat 40', lambda: kind(os.lstat('h0/../last').st_mode))",
    "t('parent 41', lambda: os.mkdir('h0/../again/new'))",
    "t('missing', lambda: os.stat('missing/../last'))",
    "os.symlink('x'*256,'longlink')",
    "t('long link', lambda: os.stat('a/../longlink'))",
    "t('long link child', lambda: os.stat('a/../longlink/f'))",
    "t('long link create', lambda: opened('a/../longlink', os.O_CREAT|os.O_WRONLY))",
    "t('dot after 41', lambda: os.mkdir('h0/../again/.'))",
    "t('long after 41', lambda: os.stat('h0/../again/'+'x'*256))",
  ];
  assert.deepEqual(await python('hops', lines), [
    '40 exit 5',
    'stat 41 ELOOP',
    'open 41 ELOOP',
    'lstat 40 link',
    'parent 41 ELOOP',
    'missing ENOENT',
    'long link ENAMETOOLONG',
    'long link child ENAMETOOLONG',
    'long link create ENAMETOOLONG',
    'dot after 41 ELOOP',
    'long after 41 ELOOP',
  ]);
});

test('real-ID access searches intermediate directories with the real IDs, not the effective IDs', {
  timeout: 180_000,
}, async () => {
  const lines = [
    "C = os.stat('.').st_uid",
    "os.makedirs('private/d')",
    "open('private/file','w').close()",
    "os.symlink('/dev/null', 'dn')",
    "os.symlink('/proc/self', 'ps')",
    "t('device link', lambda: os.access('dn', os.W_OK))",
    "t('proc link child', lambda: os.access('ps/status', os.R_OK))",
    "os.symlink('/dev/null','private/target')",
    "os.symlink('private/','trailing')",
    "os.makedirs('dev/q')",
    "os.chmod('dev', 0o700)",
    "os.chmod('private', 0o700)",
    'os.seteuid(C)',
    "t('slash', lambda: os.access('private/', os.F_OK, effective_ids=True))",
    "t('link slash', lambda: os.access('trailing', os.F_OK, effective_ids=True))",
    "t('explicit dot', lambda: os.access('private/.', os.F_OK, effective_ids=True))",
    "t('ordinary dev component', lambda: os.access('dev/q/../q', os.F_OK))",
    "t('real across device link', lambda: os.access('private/d/../target', os.F_OK))",
    "t('access', lambda: os.access('private/d/../file', os.F_OK))",
    "t('eaccess', lambda: os.access('private/d/../file', os.F_OK, effective_ids=True))",
    "t('stat', lambda: os.stat('private/d/../file').st_size)",
  ];
  assert.deepEqual(await python('realwalk', lines, 'root'), [
    'device link True',
    'proc link child True',
    'slash True',
    'link slash True',
    'explicit dot False',
    'ordinary dev component True',
    'real across device link True',
    'access True',
    'eaccess False',
    'stat EACCES',
  ]);
});

test('access walks .. with the ids it checks with: the real ids without AT_EACCESS, the effective ones with it, as stat does (#1960 review)', {
  timeout: 300_000,
}, async () => {
  const lines = [
    "C = os.stat('.').st_uid",
    'os.setresuid(C, 0, 0)',
    "t('real cone access', lambda: os.access('noexec/../x', os.F_OK))",
    "t('real cone eaccess', lambda: os.access('noexec/../x', os.F_OK, effective_ids=True))",
    "t('real cone stat', lambda: os.stat('noexec/../x').st_size)",
    'os.setresuid(0, 0, 0)',
    'os.seteuid(C)',
    "t('effective cone access', lambda: os.access('noexec/../x', os.F_OK))",
    "t('effective cone eaccess', lambda: os.access('noexec/../x', os.F_OK, effective_ids=True))",
    "t('effective cone stat', lambda: os.stat('noexec/../x').st_size)",
    "t('effective cone access x', lambda: os.access('x', os.F_OK, effective_ids=True))",
  ];
  assert.deepEqual(await python('ids', lines, 'root'), [
    'real cone access False',
    'real cone eaccess True',
    'real cone stat 17',
    'effective cone access True',
    'effective cone eaccess False',
    'effective cone stat EACCES',
    'effective cone access x True',
  ]);
});

test('a WASIX program resolves .. after a symlink physically: with l -> a/b, l/../c is a/c for stat and open, for posix_spawn and for a spawn file action, not the c beside l (#1960)', {
  timeout: 300_000,
}, async () => {
  const lines = [
    "t('open l/../c', lambda: last('l/../c'))",
    "t('spawn l/../c', lambda: run('l/../c'))",
    "t('spawn reading l/../c', lambda: run('/bin/sh', 'l/../c'))",
    "t('spawn c', lambda: run('./c'))",
  ];
  assert.deepEqual(await python('physical', lines), [
    'open l/../c exit 5',
    'spawn l/../c 5',
    'spawn reading l/../c 5',
    'spawn c 6',
  ]);
});

async function shell(t, options, packages, script) {
  const own = await createNodeKernel({ users: 'enforce', ...options });
  t.after(() => own.terminate());
  for (const name of packages) await install(own, name);
  await own.users.add({ name: 'cone' });
  const r = await own.run(['bash', '-c', `mkdir w && cd w && ${TREE} && ${script}`], {
    cwd: '/home/cone',
    user: 'cone',
  });
  return { status: r.status, stdout: r.stdout.trim().split('\n'), stderr: r.stderr.trim() };
}

test('a WASI program shares the walk: ripgrep gets EACCES for noexec/../x and ENOTDIR for file/, and still reads x (#1960)', {
  timeout: 300_000,
}, async (t) => {
  const script = ['noexec/../x', 'file/', 'x'].map((p) => `rg -c exit ${p}; echo "${p} $?"`);
  const r = await shell(t, {}, ['wasm-bash', 'wasm-coreutils', 'wasi-ripgrep'], script.join('; '));
  assert.deepEqual(r.stdout, ['noexec/../x 2', 'file/ 2', '1', 'x 0'], r.stderr);
  assert.match(r.stderr, /noexec\/\.\.\/x: .*Permission denied/);
  assert.match(r.stderr, /file\/: .*Not a directory/);
});

test('an Emscripten program run by the kernel shares the walk: noexec/../x is EACCES for stat and cat, and x is still read (#1960)', {
  timeout: 300_000,
}, async (t) => {
  const script = 'stat -c %s noexec/../x; cat noexec/../x; stat -c %s x; true';
  const r = await shell(t, { emscripten: 'kernel' }, ['wasm-bash', 'wasm-coreutils'], script);
  assert.deepEqual(r.stdout, ['17'], r.stderr);
  assert.match(r.stderr, /stat: cannot statx 'noexec\/\.\.\/x': Permission denied/);
  assert.match(r.stderr, /cat: noexec\/\.\.\/x: Permission denied/);
});

test('a WASIX dlopen walks its path as written: with l -> a/b, l/../m.so loads a/m.so, noexec/../a/m.so is EACCES, a/m.so/ is ENOTDIR, and an LD_LIBRARY_PATH entry the walk refuses is skipped (#1980)', {
  timeout: 300_000,
}, async (t) => {
  const own = await createNodeKernel({ users: 'enforce' });
  t.after(() => own.terminate());
  const fixture = new URL('fixtures/dlfork/', import.meta.url);
  const entries = await readdir(fixture, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    await own.writeFile(
      `/node_modules/dlfork/${relative(fileURLToPath(fixture), file)}`,
      await readFile(file)
    );
  }
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(own, name);
  await own.users.add({ name: 'cone' });
  await own.writeFile('/tmp/side.so', await readFile(new URL('lib/libdlside.so', fixture)));
  const setup = [
    'mkdir -p w/noexec w/a/b w/lib && cd w',
    'cp /tmp/side.so a/m.so && cp /tmp/side.so lib/m.so && echo junk > m.so',
    'ln -s a/b l && chmod 644 noexec',
  ].join(' && ');
  const made = await own.run(['bash', '-c', setup], { cwd: '/home/cone', user: 'cone' });
  assert.equal(made.status, 0, made.stderr);
  const first = async (name, env, user = 'cone') => {
    const as = user === 'root' ? {} : { user };
    const r = await own.run(['dlfork', name], {
      cwd: '/home/cone/w',
      ...as,
      ...(env ? { env } : {}),
    });
    return `${name} ${r.stdout.split('\n')[0]}`;
  };
  const loaded = 'parent: add=47 count=42 inits=1';
  assert.deepEqual(
    [
      await first('l/../m.so'),
      await first('/home/cone/w/l/../m.so'),
      await first('noexec/../a/m.so'),
      await first('a/m.so/'),
      await first('a/m.so'),
      await first('m.so', { LD_LIBRARY_PATH: 'l/..' }),
      await first('m.so', { LD_LIBRARY_PATH: 'noexec/..:lib' }),
      await first('noexec/../a/m.so', undefined, 'root'),
    ],
    [
      `l/../m.so ${loaded}`,
      `/home/cone/w/l/../m.so ${loaded}`,
      'noexec/../a/m.so dlopen: noexec/../a/m.so: cannot open shared object file: Permission denied',
      'a/m.so/ dlopen: a/m.so/: cannot open shared object file: Not a directory',
      `a/m.so ${loaded}`,
      `m.so ${loaded}`,
      `m.so ${loaded}`,
      `noexec/../a/m.so ${loaded}`,
    ]
  );
});

const ONCE = [
  'import ctypes',
  'def load(p):',
  '    try:',
  '        return ctypes.CDLL(p)',
  '    except OSError as e:',
  '        return str(e)',
  "a = load('alias/d/../m.so')",
  "b = load('alias/m.so')",
  "print('same handle', a._handle == b._handle)",
  "inits = [ctypes.c_int.in_dll(lib, 'side_inits') for lib in (a, b)]",
  "print('inits', inits[0].value, ctypes.addressof(inits[0]) == ctypes.addressof(inits[1]))",
  'a.side_bump()',
  "print('count seen through b', ctypes.c_int.in_dll(b, 'side_count').value)",
  "print('x/d/../y/m.so', load('x/d/../y/m.so'))",
  "print('x1/d/../y/m.so', type(load('x1/d/../y/m.so')).__name__)",
].join('\n');

test('a WASIX dlopen keys a library by its real path, so two spellings of one file give one handle and one constructor run, and its symlinks share one budget of 40 across the whole path (#1980 review)', {
  timeout: 300_000,
}, async () => {
  const fixture = new URL('fixtures/dlfork/', import.meta.url);
  await kernel.writeFile('/tmp/side.so', await readFile(new URL('lib/libdlside.so', fixture)));
  const setup = [
    'mkdir -p once/real/d once/real/yy && cd once',
    'cp /tmp/side.so real/m.so && cp /tmp/side.so real/yy/m.so && ln -s real alias',
    'for i in $(seq 1 19); do ln -s x$((i + 1)) x$i; done && ln -s real x20 && ln -s x1 x',
    'for i in $(seq 1 18); do ln -s y$((i + 1)) real/y$i; done && ln -s yy real/y19 && ln -s y1 real/y',
  ].join(' && ');
  const made = await kernel.run(['bash', '-c', setup], { cwd: '/home/cone', user: 'cone' });
  assert.equal(made.status, 0, made.stderr);
  const r = await kernel.run(['python3', '-c', ONCE], { cwd: '/home/cone/once', user: 'cone' });
  assert.deepEqual(
    r.stdout.trim().split('\n'),
    [
      'same handle True',
      'inits 1 True',
      'count seen through b 41',
      'x/d/../y/m.so x/d/../y/m.so: cannot open shared object file: Too many levels of symbolic links',
      'x1/d/../y/m.so CDLL',
    ],
    r.stderr
  );
});

test('a WASIX dlopen keeps the errno of the step that failed, and an empty LD_LIBRARY_PATH entry searches the cwd while an empty LD_LIBRARY_PATH searches nothing (#1989)', {
  timeout: 300_000,
}, async (t) => {
  const own = await createNodeKernel({ users: 'enforce' });
  t.after(() => own.terminate());
  const fixture = new URL('fixtures/dlfork/', import.meta.url);
  const entries = await readdir(fixture, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    await own.writeFile(
      `/node_modules/dlfork/${relative(fileURLToPath(fixture), file)}`,
      await readFile(file)
    );
  }
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(own, name);
  await own.users.add({ name: 'cone' });
  await own.writeFile('/tmp/side.so', await readFile(new URL('lib/libdlside.so', fixture)));
  const setup = [
    'mkdir -p w/denied && cd w',
    'cp /tmp/side.so m.so && cp /tmp/side.so unread.so && cp /tmp/side.so denied/m.so',
    'chmod 200 unread.so && chmod 600 denied',
  ].join(' && ');
  const made = await own.run(['bash', '-c', setup], { cwd: '/home/cone', user: 'cone' });
  assert.equal(made.status, 0, made.stderr);
  const first = async (name, env) => {
    const r = await own.run(['dlfork', name], {
      cwd: '/home/cone/w',
      user: 'cone',
      ...(env ? { env } : {}),
    });
    return `${name} ${JSON.stringify(env ?? {})} ${r.stdout.split('\n')[0]}`;
  };
  const loaded = 'parent: add=47 count=42 inits=1';
  assert.deepEqual(
    [
      await first('./unread.so'),
      await first('./denied/m.so'),
      await first('m.so', { LD_LIBRARY_PATH: ':/nowhere' }),
      await first('m.so', { LD_LIBRARY_PATH: '/nowhere:' }),
      await first('m.so', { LD_LIBRARY_PATH: '/nowhere::/none' }),
      await first('m.so', { LD_LIBRARY_PATH: '' }),
      await first('m.so'),
    ],
    [
      './unread.so {} dlopen: ./unread.so: cannot open shared object file: Permission denied',
      './denied/m.so {} dlopen: ./denied/m.so: cannot open shared object file: Permission denied',
      `m.so {"LD_LIBRARY_PATH":":/nowhere"} ${loaded}`,
      `m.so {"LD_LIBRARY_PATH":"/nowhere:"} ${loaded}`,
      `m.so {"LD_LIBRARY_PATH":"/nowhere::/none"} ${loaded}`,
      'm.so {"LD_LIBRARY_PATH":""} dlopen: m.so: cannot open shared object file: No such file or directory',
      'm.so {} dlopen: m.so: cannot open shared object file: No such file or directory',
    ]
  );
});
