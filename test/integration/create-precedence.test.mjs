import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import wabtInit from 'wabt';
import { inProcessMount } from '../../dist/driver.js';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);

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

const JS_APP = `export default async function main(ctx) {
  const src = ctx.argv[1];
  const ops = {
    mkdir: (p) => ctx.fs.mkdir(p, { recursive: false }),
    'sync-mkdir': (p) => ctx.sync.fs.mkdir(p, { recursive: false }),
    'mkdir-p': (p) => ctx.fs.mkdir(p),
    symlink: (p) => ctx.fs.symlink('/tmp', p),
    'sync-symlink': (p) => ctx.sync.fs.symlink('/tmp', p),
    link: (p) => ctx.fs.link(src, p),
    'sync-link': (p) => ctx.sync.fs.link(src, p),
    excl: (p) => ctx.open(p, { write: true, create: true, exclusive: true }),
    'sync-excl': (p) => ctx.sync.open(p, { write: true, create: true, exclusive: true }),
    remove: (p)=>ctx.fs.rm(p),
    rename: (p) => ctx.fs.rename(src, p),
    'sync-rename': (p) => ctx.sync.fs.rename(src, p),
  };
  const names = ctx.argv[2].split(',');
  const out = [];
  for (const path of ctx.argv.slice(3)) {
    const row = [];
    for (const name of names) {
      const op = ops[name];
      try {
        await op(path);
        row.push(name + '=ok');
      } catch (err) {
        row.push(name + '=' + err.code);
      }
    }
    out.push(path + ' ' + row.join(' '));
  }
  await ctx.write(1, out.join('\\n') + '\\n');
  return 0;
}`;

const PY = `import errno, os, sys
src = sys.argv[1]
names = sys.argv[2].split(',')
ops = [
    ('mkdir', lambda p: os.mkdir(p)),
    ('mkfifo', lambda p: os.mkfifo(p)),
    ('symlink', lambda p: os.symlink('/tmp', p)),
    ('link', lambda p: os.link(src, p)),
    ('excl', lambda p: os.open(p, os.O_CREAT | os.O_EXCL | os.O_WRONLY)),
    ('rename', lambda p: os.rename(src, p)),
]
for path in sys.argv[3:]:
    row = []
    for name, op in ops:
        if name not in names:
            continue
        try:
            op(path)
            row.append(name + '=ok')
        except OSError as e:
            row.append(name + '=' + errno.errorcode[e.errno])
    print(path, ' '.join(row))
`;

const SH = `said() { case $1 in *'Permission denied'*) echo EACCES;; *'File exists'*|*'cannot overwrite'*) echo EEXIST;; *) echo "$1";; esac; }
src=$1; shift; for p in "$@"; do
  for op in "mkdir $p" "mkdir -p $p" "mkfifo $p" "mknod $p p" "ln -s /tmp $p" "ln -T $src $p" "mv -T $src $p"; do
    err=$($op 2>&1 >/dev/null); rc=$?; echo "$op rc=$rc $(said "$err")"
  done
  err=$( (set -C; : > "$p") 2>&1); rc=$?; echo "set -C $p rc=$rc $(said "$err")"
done`;

async function setup(t, options = {}) {
  const kernel = await createNodeKernel({ users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils', 'wasix-python']) await install(kernel, name);
  await kernel.users.add({ name: 'alice' });
  await kernel.users.add({ name: 'bob' });
  await kernel.writeFile(
    '/node_modules/jsapp/package.json',
    JSON.stringify({
      name: 'jsapp',
      slicc: { commands: { jsapp: { abi: 'js', module: 'main.mjs' } } },
    })
  );
  await kernel.writeFile('/node_modules/jsapp/main.mjs', JS_APP);
  const made = await kernel.run(
    [
      'bash',
      '-c',
      'mkdir -p /home/alice/x /home/pub && echo > /home/alice/f && echo > /home/alice/x/f && chmod 755 /home/alice/x && mkdir /home/pub/dir && ln -s dir /home/pub/to-dir && echo > /home/pub/f && ln -s missing /home/pub/dangling && ln -s /home/pub /home/via && chown -R alice:alice /home/alice /home/pub && chmod 700 /home/alice && chmod 755 /home/pub && for u in alice bob root; do echo s > /tmp/src-$u && chown $u /tmp/src-$u; done',
    ],
    { cwd: '/' }
  );
  assert.equal(made.status, 0, made.stderr);
  const as = async (user, argv) => {
    const r = await kernel.run(argv, { cwd: '/', ...(user === 'root' ? {} : { user }) });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  return {
    kernel,
    as,
    py: (user, ops, ...paths) =>
      as(user, ['python3', '-c', PY, `/tmp/src-${user}`, ops.join(','), ...paths]),
    js: (user, ops, ...paths) => as(user, ['jsapp', `/tmp/src-${user}`, ops.join(','), ...paths]),
    sh: (user, ...paths) => as(user, ['bash', '-c', SH, 'sh', `/tmp/src-${user}`, ...paths]),
  };
}

const PY_OPS = ['mkdir', 'mkfifo', 'symlink', 'link', 'excl', 'rename'];
const JS_OPS = [
  'mkdir',
  'sync-mkdir',
  'mkdir-p',
  'symlink',
  'sync-symlink',
  'link',
  'sync-link',
  'excl',
  'sync-excl',
  'rename',
  'sync-rename',
];

const rows = (ops, paths, code) =>
  paths
    .map(
      (p) =>
        `${p} ${ops.map((op) => `${op}=${typeof code === 'function' ? code(op) : code}`).join(' ')}\n`
    )
    .join('');

const shRows = (paths, src, rc, msg, moveMsg = msg) =>
  paths
    .map((p) =>
      [
        `mkdir ${p} rc=${rc} ${msg}`,
        `mkdir -p ${p} rc=${rc} ${msg}`,
        `mkfifo ${p} rc=${rc} ${msg}`,
        `mknod ${p} p rc=${rc} ${msg}`,
        `ln -s /tmp ${p} rc=${rc} ${msg}`,
        `ln -T ${src} ${p} rc=${rc} ${msg}`,
        `mv -T ${src} ${p} rc=${rc} ${moveMsg}`,
        `set -C ${p} rc=${rc} ${msg}`,
      ]
        .map((line) => `${line}\n`)
        .join('')
    )
    .join('');

const HIDDEN = [
  '/home/alice/x',
  '/home/alice/f',
  '/home/alice/nx',
  '/home/alice/x/f',
  '/home/alice/x/y',
  '/home/alice/nx/y',
];
const EXISTING = ['/home/alice/x', '/home/alice/f'];
const NO_RENAME_PY = PY_OPS.filter((op) => op !== 'rename');
const NO_RENAME_JS = JS_OPS.filter((op) => !op.endsWith('rename'));

for (const [runtime, check] of [
  [
    'bash',
    ({ sh }) =>
      sh('bob', ...HIDDEN).then((out) => [out, shRows(HIDDEN, '/tmp/src-bob', 1, 'EACCES')]),
  ],
  [
    'WASI',
    ({ py }) => py('bob', PY_OPS, ...HIDDEN).then((out) => [out, rows(PY_OPS, HIDDEN, 'EACCES')]),
  ],
  [
    'JS',
    ({ js }) => js('bob', JS_OPS, ...HIDDEN).then((out) => [out, rows(JS_OPS, HIDDEN, 'EACCES')]),
  ],
]) {
  test(`a user gets EACCES, not EEXIST, creating any name in another user's 0700 directory, existing or not, in ${runtime} (#1696)`, {
    timeout: 300_000,
  }, async (t) => {
    const [actual, expected] = await check(await setup(t));
    assert.equal(actual, expected);
  });
}

test('the owner and root still get EEXIST creating an existing name in a 0700 directory (#1696)', {
  timeout: 300_000,
}, async (t) => {
  const { py, js } = await setup(t);
  const jsOps = NO_RENAME_JS.filter((op) => op !== 'mkdir-p');
  for (const user of ['alice', 'root']) {
    assert.equal(await py(user, NO_RENAME_PY, ...EXISTING), rows(NO_RENAME_PY, EXISTING, 'EEXIST'));
    assert.equal(await js(user, jsOps, ...EXISTING), rows(jsOps, EXISTING, 'EEXIST'));
  }
});

for (const [runtime, ops] of [
  ['py', NO_RENAME_PY],
  ['js', NO_RENAME_JS.filter((op) => op !== 'mkdir-p')],
]) {
  test(`exclusive creates in a searchable, unwritable parent distinguish existing and missing names in ${runtime} (#1699)`, {
    timeout: 300_000,
  }, async (t) => {
    const run = (await setup(t))[runtime];
    const existing = ['/home/pub/f', '/home/via/dangling'];
    assert.equal(await run('bob', ops, ...existing), rows(ops, existing, 'EEXIST'));
    const missing = ['/home/pub/new'];
    assert.equal(await run('bob', ops, ...missing), rows(ops, missing, 'EACCES'));
  });
}

test('recursive mkdir distinguishes files from directories without write permission (#2230)', async (t) => {
  const { js } = await setup(t);
  const ops = ['mkdir-p'];
  for (const [p, code] of [
    ['/home/pub/f', 'EEXIST'],
    ['/home/pub/dir', 'ok'],
    ['/home/pub/to-dir', 'ok'],
    ['/home/pub/dangling', 'ENOENT'],
    ['/home/pub/new', 'EACCES'],
  ]) {
    assert.equal(await js('bob', ops, p), rows(ops, [p], code));
  }
});

test('exclusive copy and Unix socket bind report a name collision before parent write permission (#2230)', async (t) => {
  const { kernel, as } = await setup(t);
  await kernel.writeFile(
    '/tmp/copy.wasm',
    await readFile(new URL('fixtures/copytest/bin/copytest.wasm', import.meta.url)),
    { mode: 0o755 }
  );
  const bind =
    'import errno,socket,sys\nwith socket.socket(socket.AF_UNIX) as s:\n try: s.bind(sys.argv[1]); print("bound")\n except OSError as e: print(errno.errorcode[e.errno])';
  for (const [p, copy, socket] of [
    ['/home/pub/f', 'File exists', 'EADDRINUSE'],
    ['/home/pub/new', 'Permission denied', 'EACCES'],
  ]) {
    const got = [
      await as('bob', ['/tmp/copy.wasm', 'copy', '/tmp/src-bob', p, '640', '1']),
      await as('bob', ['python3', '-c', bind, p]),
    ];
    assert.deepEqual(got, [`copy ${p}: ${copy}\n`, socket + '\n']);
  }
});

test('a missing create in a searchable unwritable directory on a read-only mount gives EROFS (#2230)', async (t) => {
  const { kernel, js, py } = await setup(t);
  await kernel.mount({
    type: 'tmpfs',
    source: 'none',
    target: '/home/pub/dir',
    options: { ro: '', mode: '0555' },
  });
  const p = '/home/pub/dir/new';
  for (const [run, ops] of [
    [js, ['mkdir', 'sync-mkdir', 'mkdir-p', 'symlink', 'sync-symlink']],
    [py, ['mkdir', 'mkfifo', 'symlink', 'link', 'excl']],
  ])
    assert.equal(await run('bob', ops, p), rows(ops, [p], 'EROFS'));
});

test('Emscripten create commands distinguish occupied and missing names in a searchable unwritable directory (#2230)', async (t) => {
  const { sh } = await setup(t);
  for (const [p, code] of [
    ['/home/pub/f', 'EEXIST'],
    ['/home/pub/new', 'EACCES'],
  ])
    assert.equal(await sh('bob', p), shRows([p], '/tmp/src-bob', 1, code, 'EACCES'));
});

test('create errors under an unsearchable ancestor do not depend on path protection (#2230)', async (t) => {
  const visible = '/home/pub/dir/reserved';
  const hidden = ['/home/alice/x/reserved', '/home/alice/x/other'];
  const { js, py } = await setup(t, { protect: { paths: [visible, hidden[0]] } });
  const visibleOps = ['mkdir', 'sync-mkdir', 'symlink', 'sync-symlink'];
  assert.equal(await js('bob', visibleOps, visible), rows(visibleOps, [visible], 'EROFS'));
  const jsOps = [...visibleOps, 'link', 'sync-link', 'excl', 'sync-excl'];
  assert.equal(await js('bob', jsOps, ...hidden), rows(jsOps, hidden, 'EACCES'));
  assert.equal(await py('bob', NO_RENAME_PY, ...hidden), rows(NO_RENAME_PY, hidden, 'EACCES'));
});

test('exclusive creation and recursive mkdir distinguish existing read-only entries from a write (#2261)', async (t) => {
  const path = '/home/pub/dir';
  const { as, js, py, kernel } = await setup(t);
  await kernel.mount({
    type: 'tmpfs',
    source: 'none',
    target: path,
    options: { ro: '', mode: '0555' },
  });
  const ops = ['mkdir', 'mkfifo', 'symlink', 'excl'];
  assert.equal(await py('bob', ops, path), rows(ops, [path], 'EEXIST'));
  assert.equal(await js('bob', ['mkdir-p'], path), rows(['mkdir-p'], [path], 'ok'));
  assert.equal(
    await as('bob', ['bash', '-c', 'test -d "$1" && echo directory', 'sh', path]),
    'directory\n'
  );
});

test('an existing protected directory is a no-op for recursive mkdir and a collision for exclusive create (#2261)', async (t) => {
  const { kernel, js, py } = await setup(t, { protect: { paths: ['/tmp/kept2261'] } });
  const dir = '/tmp/kept2261';
  await kernel.root
    .getDirectoryHandle('tmp')
    .then((parent) => parent.getDirectoryHandle('kept2261', { create: true }));
  assert.equal(await js('bob', ['mkdir-p'], dir), rows(['mkdir-p'], [dir], 'ok'));
  for (const [run, ops] of [
    [js, ['mkdir', 'sync-mkdir', 'symlink', 'sync-symlink', 'excl', 'sync-excl']],
    [py, ['mkdir', 'mkfifo', 'symlink', 'excl']],
  ])
    assert.equal(await run('bob', ops, dir), rows(ops, [dir], 'EEXIST'));
});

test('guest removals and copy into existing entries on a read-only mount report EROFS (#2261)', async (t) => {
  const { kernel, as, js, py } = await setup(t);
  const path = '/home/pub/dir';
  const kind = new Map([
    ['/', 'directory'],
    ['/file', 'file'],
    ['/empty', 'directory'],
    ['/wbits', 'directory'],
    ['/wbits/present', 'file'],
  ]);
  const handlers = {
    getattr: async (p) => {
      if (!kind.has(p)) throw Object.assign(new Error(p), { code: 'ENOENT' });
      return {
        kind: kind.get(p),
        size: 0,
        mtime: 0,
        mode: p === '/wbits' ? 0o777 : kind.get(p) === 'directory' ? 0o555 : 0o444,
      };
    },
    readdir: async (p) =>
      p === '/'
        ? [
            { name: 'file', kind: 'file' },
            { name: 'empty', kind: 'directory' },
          ]
        : [],
  };
  await kernel.mount(
    inProcessMount(
      { type: 'readonly', source: 'none', target: path, options: { ro: '' } },
      { handlers }
    )
  );
  await kernel.writeFile(
    '/tmp/copy2261.wasm',
    await readFile(new URL('fixtures/copytest/bin/copytest.wasm', import.meta.url)),
    { mode: 0o755 }
  );
  const check =
    'import os,sys,errno\np=sys.argv[1]\nfor fn,args in [(os.unlink,[p+"/file"]),(os.rmdir,[p+"/empty"]),(os.rename,[p+"/file",p+"/new"])]:\n try: fn(*args);print("changed")\n except OSError as e: print(errno.errorcode[e.errno])';
  assert.equal(await as('bob', ['python3', '-c', check, path]), 'EROFS\n'.repeat(3));
  const exclusive = ['mkdir', 'mkfifo', 'symlink', 'excl'];
  assert.equal(
    await py('bob', exclusive, path + '/wbits/present'),
    rows(exclusive, [path + '/wbits/present'], 'EEXIST')
  );
  const absent = path + '/missing';
  assert.equal(await js('bob', ['remove'], absent), rows(['remove'], [absent], 'EROFS'));
  assert.equal(await js('bob', ['remove'], path), rows(['remove'], [path], 'EACCES'));
  assert.equal(
    await js('bob', ['remove'], path + '/empty'),
    rows(['remove'], [path + '/empty'], 'EROFS')
  );
  assert.equal(
    await py('bob', ['rename'], path + '/missing'),
    rows(['rename'], [path + '/missing'], 'EROFS')
  );
  assert.equal(
    await as('bob', ['/tmp/copy2261.wasm', 'copy', '/tmp/src-bob', path + '/file', '600', '0']),
    'copy ' + path + '/file: Read-only file system\n'
  );
});

test('single mkdir carries the checked parent to storage from JS, WASI and coreutils (#2310)', async (t) => {
  const { kernel, js, py, as } = await setup(t);
  const at = '/home/pub/dir';
  const dirs = new Map([
    ['/', { kind: 'directory', size: 0, mtime: 0, ino: 42, mode: 0o777, uid: 0, gid: 0 }],
  ]);
  const made = [];
  const handlers = {
    getattr: async (p) => {
      if (!dirs.has(p)) throw Object.assign(Error(p), { code: 'ENOENT' });
      return dirs.get(p);
    },
    mkdir: async (p, owner, id) => {
      made.push([p, id]);
      if (id !== 42) throw Object.assign(Error(p), { code: 'ESTALE' });
      dirs.set(p, { ...dirs.get('/'), ...owner, ino: 42 + made.length });
    },
  };
  await kernel.mount(
    inProcessMount(
      { type: 'checked-single', source: 'none', target: at },
      { handlers, capabilities: { checkedMkdir: true, owners: true, attrTtl: 0 } }
    )
  );
  for (const op of ['mkdir', 'sync-mkdir'])
    assert.equal(await js('bob', [op], at + '/' + op), rows([op], [at + '/' + op], 'ok'));
  assert.equal(await py('bob', ['mkdir'], at + '/wasi'), rows(['mkdir'], [at + '/wasi'], 'ok'));
  await as('bob', ['mkdir', at + '/coreutils']);
  assert.deepEqual(made, [
    ['/mkdir', 42],
    ['/sync-mkdir', 42],
    ['/wasi', 42],
    ['/coreutils', 42],
  ]);
  assert.equal(await js('bob', ['mkdir'], at + '/wasi'), rows(['mkdir'], [at + '/wasi'], 'EEXIST'));
  assert.equal(made.length, 4);
});

for (const collision of ['EEXIST', 'success'])
  test(`recursive mkdir checks the created parent when the driver returns ${collision} (#2286)`, async (t) => {
    const { js, as, kernel } = await setup(t);
    const p = '/tmp/tree2261/a/b';
    assert.equal(await js('bob', ['mkdir-p'], p), rows(['mkdir-p'], [p], 'ok'));
    const result = await as('bob', [
      'python3',
      '-c',
      'import os,sys; print([os.stat(p).st_uid == os.geteuid() for p in sys.argv[1:]])',
      '/tmp/tree2261',
      '/tmp/tree2261/a',
      p,
    ]);
    assert.equal(result, '[True, True, True]\n');
    const parent = '/home/bob/collision';
    await as('bob', ['mkdir', parent]);
    const dir = { kind: 'directory', ino: 1, size: 0, mtime: 0, mode: 0o777, uid: 0, gid: 0 };
    const nodes = new Map([['/', dir]]);
    const driver = {
      getattr: async (name) => {
        if (!nodes.has(name)) throw Object.assign(new Error(name), { code: 'ENOENT' });
        return nodes.get(name);
      },
      mkdir: async (name, owner, parentIno) => {
        const parent = name.slice(0, name.lastIndexOf('/')) || '/';
        assert.equal(parentIno, nodes.get(parent).ino);
        if (name === '/first') {
          nodes.set(name, { ...dir, ino: 2, mode: 0o755 });
          if (collision === 'EEXIST')
            throw Object.assign(new Error('directory already created'), { code: 'EEXIST' });
          return;
        }
        nodes.set(name, { ...dir, ino: 3, ...owner });
      },
    };
    await kernel.mount(
      inProcessMount(
        { type: 'contended', source: 'none', target: parent },
        { handlers: driver, capabilities: { owners: true, checkedMkdir: true, attrTtl: 0 } }
      )
    );
    const target = parent + '/first/second';
    assert.equal(await js('bob', ['mkdir-p'], target), rows(['mkdir-p'], [target], 'EACCES'));
    assert.deepEqual([...nodes.keys()], ['/', '/first']);
  });

test('exclusive creation through a directory alias preserves the rights of the initial open', async (t) => {
  const { as, kernel } = await setup(t);
  const script = [
    'import errno,os',
    "os.symlink('x','/home/alice/alias-file-parent')",
    "p='/home/alice/alias-file-parent/new-file'",
    'fd=os.open(p,os.O_CREAT|os.O_EXCL|os.O_WRONLY,0)',
    "os.write(fd,b'created')",
    'os.close(fd)',
    "try: os.close(os.open(p,os.O_WRONLY)); print('reopened')",
    'except OSError as e: print(errno.errorcode[e.errno])',
  ].join('\n');
  assert.equal(await as('alice', ['python3', '-c', script]), 'EACCES\n');
  assert.equal(
    new TextDecoder().decode(await kernel.readFile('/home/alice/x/new-file')),
    'created'
  );
});

test('a protected entry in a searchable unwritable parent gets the parent removal error (#2286)', async (t) => {
  const entry = '/home/pub/kept2286';
  const { kernel, as } = await setup(t, { protect: { paths: [entry] } });
  const home = await kernel.root.getDirectoryHandle('home'),
    pub = await home.getDirectoryHandle('pub');
  await pub.getFileHandle('kept2286', { create: true });
  const result = await as('bob', [
    'python3',
    '-c',
    'import os,sys,errno\ntry: os.unlink(sys.argv[1]);print("removed")\nexcept OSError as e: print(errno.errorcode[e.errno])',
    entry,
  ]);
  assert.equal(result, 'EACCES\n');
});

test('a guest mkdir or symlink reports a detached portable OPFS parent without making a child', async (t) => {
  const root = memoryRoot();
  root.directoryIdAt = undefined;
  const { js } = await setup(t, { root });
  const dir = await (await root.getDirectoryHandle('tmp')).getDirectoryHandle('held2286', {
    create: true,
  });
  const resolve = root.resolve.bind(root);
  t.mock.method(root, 'resolve', (handle) =>
    handle === dir ? Promise.resolve(null) : resolve(handle)
  );
  const path = '/tmp/held2286/child';
  const ops = ['mkdir', 'sync-mkdir', 'mkdir-p', 'symlink', 'sync-symlink'];
  assert.equal(await js('root', ops, path), rows(ops, [path], 'ESTALE'));
  await assert.rejects(dir.getDirectoryHandle('child'), { name: 'NotFoundError' });
});

test('a guest must be able to search the parent before opening an alias or a protected file', async (t) => {
  const visible = '/home/pub/readonly2286',
    hidden = '/home/alice/x/readonly2286',
    alias = '/home/alice/x/version2286';
  const { kernel, as } = await setup(t, { protect: { paths: [visible, hidden] } });
  const home = await kernel.root.getDirectoryHandle('home');
  await (await home.getDirectoryHandle('pub')).getFileHandle('readonly2286', { create: true });
  await (await (await home.getDirectoryHandle('alice')).getDirectoryHandle('x')).getFileHandle(
    'readonly2286',
    { create: true }
  );
  await kernel.root.getDirectoryHandle('proc', { create: true });
  await as('alice', ['ln', '-s', '/proc/version', alias]);
  const wabt = await wabtInit();
  const mod = wabt.parseWat(
    'named-open.wat',
    '(module (import "probe" "open" (func $open)) (memory (export "memory") 1) (func (export "_start") (call $open)))'
  );
  const pkg = '/node_modules/named-open';
  await kernel.writeFile(pkg + '/probe.wasm', mod.toBinary({}).buffer);
  mod.destroy();
  await kernel.writeFile(
    pkg + '/package.json',
    JSON.stringify({
      slicc: {
        abi: 'wasi',
        commands: { 'named-open': { wasm: 'probe.wasm', imports: 'probe.mjs' } },
      },
    })
  );
  await kernel.writeFile(
    pkg + '/probe.mjs',
    `export function createImports(ctx){return {probe:{open(){let result='ok';try {const fd=ctx.syscall({op:'fd-open-vfs',path:ctx.argv[1],flags:Number(ctx.argv[2]),position:0});ctx.syscall({op:'fd-close',fd});}catch(e){result=e.code;}ctx.syscall({op:'fd-write',fd:1,body:new TextEncoder().encode(result)});}}};}`
  );
  for (const [user, path, flags, want] of [
    ['bob', alias, '0', 'EACCES'],
    ['alice', alias, '0', 'ok'],
    ['bob', hidden, '1', 'EACCES'],
    ['bob', visible, '1', 'EROFS'],
  ])
    assert.equal(await as(user, ['named-open', path, flags]), want, user + ' ' + path);
});

test('under the sudo links policy FIFO and exclusive creates leave a dangling entry intact', async (t) => {
  const { as, kernel } = await setup(t);
  await kernel.writeFile('/etc/sudoers.d/bob', 'NOPASSWD bob Cmnd /usr/bin/python3\n', {
    mode: 0o440,
  });
  const path = '/home/pub/dangling';
  const ops = ['mkfifo', 'excl'];
  const out = await as('bob', [
    'bash',
    '-c',
    'sudo python3 -c "$1" /tmp/src-bob mkfifo,excl "$2"',
    'sh',
    PY,
    path,
  ]);
  assert.equal(out, rows(ops, [path], 'EEXIST'));
  assert.equal(await as('root', ['readlink', path]), 'missing\n');
  assert.equal(
    await as('root', ['bash', '-c', 'test ! -e /home/pub/missing && echo absent']),
    'absent\n'
  );
});

test('legacy driver mkdir is allowed in private directory trees but not across another writer', async (t) => {
  const { kernel, js, as } = await setup(t);
  const uid = Number((await as('bob', ['id', '-u'])).trim());
  const alice = Number((await as('alice', ['id', '-g'])).trim());
  const shared = 42000;
  await kernel.groups.add('shared2286', { gid: shared });
  await kernel.groups.addMember('shared2286', 'alice');
  const nodes = new Map([
    ['/', 0o755],
    ['/private', 0o755],
    ['/group', 0o775],
    ['/primary', 0o775],
    ['/supplementary', 0o775],
    ['/shared', 0o777],
    ['/shared/private', 0o700],
    ['/foreign', 0o755],
    ['/foreign/sub', 0o755],
    ['/primary/sub', 0o755],
    ['/supplementary/sub', 0o755],
  ]);
  const calls = [];
  const target = '/home/pub/dir';
  const handlers = {
    getattr: async (p) => {
      if (!nodes.has(p)) throw Object.assign(Error(p), { code: 'ENOENT' });
      return {
        kind: 'directory',
        size: 0,
        mtime: 0,
        uid: p === '/' ? 0 : p === '/foreign' ? uid + 1 : uid,
        gid: p === '/primary' ? alice : p === '/supplementary' ? shared : uid,
        mode: nodes.get(p),
      };
    },
    mkdir: async (p, owner, parentId) => {
      assert.equal(parentId, undefined);
      calls.push(p);
      nodes.set(p, owner?.mode ?? 0o755);
    },
  };
  await kernel.mount(
    inProcessMount(
      { type: 'legacy', source: 'none', target },
      { handlers, capabilities: { owners: true, attrTtl: 0 } }
    )
  );
  for (const [user, rel, want] of [
    ['bob', '/private/a/b', 'ok'],
    ['root', '/foreign/new', 'ok'],
    ['root', '/foreign/sub/new', 'EACCES'],
    ['bob', '/group/new', 'ok'],
    ['bob', '/primary/new', 'ok'],
    ['bob', '/primary/sub/new', 'EACCES'],
    ['bob', '/supplementary/new', 'ok'],
    ['bob', '/supplementary/sub/new', 'EACCES'],
    ['bob', '/shared/private/new', 'EACCES'],
    ['bob', '/shared/private', 'ok'],
  ]) {
    const path = target + rel;
    assert.equal(await js(user, ['mkdir-p'], path), rows(['mkdir-p'], [path], want));
  }
  assert.deepEqual(calls, [
    '/private/a',
    '/private/a/b',
    '/foreign/new',
    '/group/new',
    '/primary/new',
    '/supplementary/new',
  ]);
});

test('report-mode path checks emit one denial per guest operation (#2286)', async (t) => {
  const seen = [];
  const { js } = await setup(t, {
    users: 'report',
    protect: { paths: ['/tmp/reserved2286'] },
    onDenial: (d) => seen.push(d),
  });
  const p = '/home/alice/x/report2286';
  const ops = ['symlink'];
  assert.equal(await js('bob', ops, p), rows(ops, [p], 'ok'));
  assert.deepEqual(
    seen.filter((d) => d.op === 'symlink' && d.path === p).map((d) => d.errno),
    ['EACCES']
  );
});

test('rename into a non-directory parent returns ENOTDIR for root and an ordinary user (#1699)', {
  timeout: 300_000,
}, async (t) => {
  const { py, js } = await setup(t);
  const file = ['/home/pub/f/y'];
  for (const user of ['root', 'bob']) {
    assert.equal(await py(user, ['rename'], ...file), rows(['rename'], file, 'ENOTDIR'));
    assert.equal(
      await js(user, ['rename', 'sync-rename'], ...file),
      rows(['rename', 'sync-rename'], file, 'ENOTDIR')
    );
  }
});

test('a create under a missing parent is ENOENT ahead of the write check, in WASI and JS (#1696)', {
  timeout: 300_000,
}, async (t) => {
  const { py, js } = await setup(t);
  const missing = ['/home/pub/nx/y', '/nope/y'];
  assert.equal(
    await js('bob', JS_OPS, ...missing),
    rows(JS_OPS, missing, (op) => (op === 'mkdir-p' ? 'EACCES' : 'ENOENT'))
  );
  assert.equal(await py('bob', PY_OPS, ...missing), rows(PY_OPS, missing, 'ENOENT'));
});

test('a create under a file is ENOTDIR ahead of the write check, in WASI and JS (#1696)', {
  timeout: 300_000,
}, async (t) => {
  const { py, js } = await setup(t);
  const file = ['/home/pub/f/y'];
  assert.equal(await py('bob', NO_RENAME_PY, ...file), rows(NO_RENAME_PY, file, 'ENOTDIR'));
  assert.equal(await js('bob', NO_RENAME_JS, ...file), rows(NO_RENAME_JS, file, 'ENOTDIR'));
});
