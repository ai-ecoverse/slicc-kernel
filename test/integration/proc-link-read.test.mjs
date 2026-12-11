import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const TIMEOUT = { timeout: 300_000 };
const NO_JSPI = typeof WebAssembly.Suspending !== 'function';
const AT = '/home/cone/w';

async function install(kernel, name) {
  const base = fileURLToPath(new URL(`${name}/`, modules));
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(
      `/node_modules/@ai-ecoverse/${name}/${relative(base, file)}`,
      await readFile(file)
    );
  }
}

const SHAPES = [
  ['no physical /proc', async () => {}],
  ['a physical /proc', (kernel) => kernel.writeFile('/proc/version', 'PHYSICAL\n')],
];

const SETUP = [
  'import os',
  `os.mkdir('${AT}')`,
  `os.symlink('/proc/version', '${AT}/l')`,
  `os.symlink('/proc/self/comm', '${AT}/c')`,
  `open('${AT}/reg', 'w').write('regular\\n')`,
].join('\n');

const CLOSED = "import os; os.chmod('/home/cone', 0o700)";

async function booted(t, options, make, packages) {
  const kernel = await createNodeKernel({ ...options, users: 'enforce' });
  t.after(() => kernel.terminate());
  for (const name of packages) await install(kernel, name);
  await kernel.users.add({ name: 'cone' });
  await kernel.users.add({ name: 'dot' });
  await make(kernel);
  const cone = (argv, o = {}) => kernel.run(argv, { cwd: AT, user: 'cone', ...o });
  return { kernel, cone };
}

async function backing(kernel) {
  const proc = await kernel.root.getDirectoryHandle('proc').catch(() => undefined);
  const names = [];
  if (proc) for await (const [name] of proc.entries()) names.push(name);
  const file = proc && (await (await proc.getFileHandle('version')).getFile());
  const version = file ? await file.text() : null;
  const reg = new TextDecoder().decode(await kernel.readFile(`${AT}/reg`));
  return { names, version, reg };
}

function untouched(shape) {
  return shape === 'a physical /proc'
    ? { names: ['version'], version: 'PHYSICAL\n', reg: 'regular\n' }
    : { names: [], version: null, reg: 'regular\n' };
}

const PY_READS = [
  'import errno, os, sys, threading',
  "if 'thread' in sys.argv[1:]:",
  '    threading.Thread(target=lambda: None).start()',
  'def fails(step):',
  '    try:',
  '        step()',
  "        return 'ok'",
  '    except OSError as e:',
  '        return errno.errorcode[e.errno]',
  'def reads(x):',
  '    a = os.open(x, os.O_RDONLY)',
  '    b = os.open(x, os.O_RDONLY)',
  '    first = os.read(a, 6)',
  '    d = os.dup(a)',
  '    mid = os.read(d, 4)',
  '    at = [os.lseek(f, 0, os.SEEK_CUR) for f in (a, d, b)]',
  '    ranged = os.pread(a, 7, 6)',
  '    os.lseek(a, 0, os.SEEK_SET)',
  '    whole = os.read(a, 4096)',
  '    st = os.fstat(a)',
  '    os.close(d)',
  '    again = os.pread(a, 5, 0)',
  "    refused = [fails(lambda: os.write(a, b'x')), fails(lambda: os.ftruncate(a, 0))]",
  '    os.close(a)',
  '    refused.append(fails(lambda: os.read(a, 1)))',
  '    rest = os.read(b, 4096)',
  '    os.close(b)',
  '    return [first, mid, at, ranged, whole, rest, oct(st.st_mode), st.st_size, again, refused]',
  "for x, y in (('l', '/proc/version'), ('c', '/proc/self/comm')):",
  '    via, direct = reads(x), reads(y)',
  '    print(x, via == direct, *via[:4], via[9], via[4][:14])',
  '    if via != direct:',
  '        print(via, direct)',
  'writes = (os.O_WRONLY, os.O_RDWR, os.O_WRONLY | os.O_TRUNC, os.O_WRONLY | os.O_CREAT)',
  "print(*[fails(lambda: os.close(os.open('l', f, 0o644))) for f in writes], fails(lambda: os.open('l', os.O_RDONLY | os.O_NOFOLLOW)))",
  "print(oct(os.stat('l').st_mode), oct(os.lstat('l').st_mode), os.readlink('l'), os.readlink('c'), open('reg').read().strip())",
].join('\n');

const PY_SEEN = [
  "b'Linux ' b'vers' [10, 10, 0] b'version' ['EBADF', 'EBADF', 'EBADF'] b'Linux version '",
  "b'python' b'3\\n' [8, 8, 0] b'3\\n' ['EBADF', 'EBADF', 'EBADF'] b'python3\\n'",
];

const PY_SHOWN = [
  `l True ${PY_SEEN[0]}`,
  `c True ${PY_SEEN[1]}`,
  'EROFS EROFS EROFS EROFS ELOOP',
  '0o100444 0o120777 /proc/version /proc/self/comm regular',
  '',
];

const PY_PROBE = [
  'import errno, os, sys, threading',
  "if sys.argv[1] == 'thread':",
  '    threading.Thread(target=lambda: None).start()',
  'for x in sys.argv[2:]:',
  '    try:',
  '        print(open(x).read()[:13])',
  '    except OSError as e:',
  '        print(errno.errorcode[e.errno])',
].join('\n');

const PROBED = [`${AT}/l`, `${AT}/c`, '/proc/version', `${AT}/reg`];

async function wasix(t, options, [shape, make], threads) {
  const { kernel, cone } = await booted(t, options, make, ['wasix-python']);
  await kernel.writeFile('/tmp/reads.py', PY_READS);
  await kernel.writeFile('/tmp/probe.py', PY_PROBE);
  assert.equal((await cone(['python3', '-c', SETUP], { cwd: '/' })).status, 0, shape);
  for (const thread of threads) {
    const r = await cone(['python3', '/tmp/reads.py', ...thread]);
    assert.deepEqual([r.stderr, r.stdout.split('\n')], ['', PY_SHOWN], `${shape} ${thread.join()}`);
  }
  assert.deepEqual(await backing(kernel), untouched(shape), shape);
  assert.equal((await cone(['python3', '-c', CLOSED])).status, 0, shape);
  for (const thread of threads) {
    const probe = ['python3', '/tmp/probe.py', thread.length ? 'thread' : '-', ...PROBED];
    const dot = await kernel.run(probe, { cwd: '/', user: 'dot' });
    assert.deepEqual(
      dot,
      { status: 0, stdout: 'EACCES\nEACCES\nLinux version\nEACCES\n', stderr: '' },
      `${shape} ${thread.join()}`
    );
    const own = await cone(probe, { cwd: '/' });
    assert.deepEqual(
      own,
      { status: 0, stdout: 'Linux version\npython3\n\nLinux version\nregular\n\n', stderr: '' },
      `${shape} ${thread.join()}`
    );
  }
}

const READS =
  "a file read through an own link to /proc/version or /proc/self/comm gives the direct path's bytes, offsets, descriptors and refusals";

for (const [name, options] of [
  ['WASIX', {}],
  ['WASIX on the async host', { blocking: 'async' }],
]) {
  const skip = options.blocking !== undefined && NO_JSPI;
  test(`${name}: ${READS}, with no physical /proc (#2556)`, { ...TIMEOUT, skip }, (t) =>
    wasix(t, options, SHAPES[0], [[]])
  );
  test(`${name}, a control: ${READS} with a physical /proc, and from a program that started a thread`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    await wasix(t, options, SHAPES[1], [[], ['thread']]);
    await wasix(t, options, SHAPES[0], [['thread']]);
  });
}

const SH_READS = [
  'reads() { local IFS=; exec 3<"$1" 4<"$1"; read -r -n 6 a <&3; exec 5<&3; read -r -n 4 b <&5; exec 5<&-; read -r -n 3 c <&3; read -r d <&4; exec 3<&- 4<&-; echo "$a|$b|$c|${d:0:14}"; }',
  'reads l; reads /proc/version',
  'reads c; reads /proc/self/comm',
  'cat c /proc/self/comm',
  'head -c 14 l; echo',
  'stat -L -c %a l /proc/version',
  'read -r r <reg; echo "$r"',
];

const SH_READ = [
  'Linux |vers|ion|Linux version ',
  'Linux |vers|ion|Linux version ',
  'bash|||bash',
  'bash|||bash',
  'cat',
  'cat',
  'Linux version ',
  '444',
  '444',
  'regular',
];

const SH_REFUSALS = [
  'stat -L -c "%a %F" l /proc/version',
  'echo x >l; : <>l; : >>l',
  'stat -c %F l; readlink l c; read -r r <reg; echo "$r"',
];

const SH_PROBE = 'for x in "$@"; do if read -r v <"$x"; then echo "${v:0:13}"; fi; done';

async function emscripten(t, options, [shape, make]) {
  const { kernel, cone } = await booted(t, options, make, [
    'wasm-bash',
    'wasm-coreutils',
    'wasix-python',
  ]);
  assert.equal((await cone(['python3', '-c', SETUP], { cwd: '/' })).status, 0, shape);
  const r = await cone(['bash', '-c', [...SH_READS, ...SH_REFUSALS].join('\n')]);
  assert.deepEqual(
    [r.stdout.split('\n'), r.stderr.split('\n')],
    [
      [
        ...SH_READ,
        '444 regular file',
        '444 regular file',
        'symbolic link',
        '/proc/version',
        '/proc/self/comm',
        'regular',
        '',
      ],
      [
        'bash: line 9: l: Read-only file system',
        'bash: line 9: l: Read-only file system',
        'bash: line 9: l: Read-only file system',
        '',
      ],
    ],
    shape
  );
  assert.deepEqual(await backing(kernel), untouched(shape), shape);
  assert.equal((await cone(['python3', '-c', CLOSED])).status, 0, shape);
  const dot = await kernel.run(['bash', '-c', SH_PROBE, 'bash', ...PROBED], {
    cwd: '/',
    user: 'dot',
  });
  assert.deepEqual(
    [dot.stdout, dot.stderr.match(/Permission denied/g)?.length],
    ['Linux version\n', 3],
    shape
  );
  const own = await cone(['bash', '-c', SH_PROBE, 'bash', ...PROBED], { cwd: '/' });
  assert.deepEqual(
    own,
    { status: 0, stdout: 'Linux version\nbash\nLinux version\nregular\n', stderr: '' },
    shape
  );
}

for (const [mode, options] of [
  ['kernel', { emscripten: 'kernel' }],
  ['JSPI', { emscripten: 'kernel', blocking: 'async' }],
]) {
  const skip = options.blocking !== undefined && NO_JSPI;
  test(
    `Emscripten in ${mode} mode: ${READS}, with no physical /proc (#2556)`,
    { ...TIMEOUT, skip },
    (t) => emscripten(t, options, SHAPES[0])
  );
  test(
    `Emscripten in ${mode} mode, a control: ${READS} with a physical /proc`,
    { ...TIMEOUT, skip },
    (t) => emscripten(t, options, SHAPES[1])
  );
}

test(
  'bash in its glue, a control: the same links read as their /proc files, with and without a physical /proc',
  TIMEOUT,
  async (t) => {
    for (const [shape, make] of SHAPES) {
      const { kernel, cone } = await booted(t, {}, make, [
        'wasm-bash',
        'wasm-coreutils',
        'wasix-python',
      ]);
      assert.equal((await cone(['python3', '-c', SETUP], { cwd: '/' })).status, 0, shape);
      const r = await cone(['bash', '-c', SH_READS.join('\n')]);
      assert.deepEqual(r, { status: 0, stdout: `${SH_READ.join('\n')}\n`, stderr: '' }, shape);
      assert.deepEqual(await backing(kernel), untouched(shape), shape);
    }
  }
);

function requests(t) {
  const seen = [];
  t.after(() => setTestSyscallHook(undefined));
  setTestSyscallHook(({ op, path, request, holdMode }) => {
    if (op !== 'path-request' || ![`${AT}/l`, `${AT}/reg`].includes(path)) return;
    seen.push([path.slice(AT.length + 1), request, holdMode]);
  });
  return seen;
}

for (const [route, options, argv, regular] of [
  [
    'WASIX',
    {},
    ['python3', '-c', "open('l').read(); open('reg').read()"],
    ['stat', 'stat', 'hold', 'pread', 'hold'],
  ],
  [
    'Emscripten in kernel mode',
    { emscripten: 'kernel' },
    ['bash', '-c', 'read -r v <l; read -r r <reg'],
    ['lstat', 'stat', 'stat', 'hold', 'pread', 'hold'],
  ],
]) {
  test(
    `${route}: an open through the link binds the generated file without a hold on the root file system, and a regular file's open asks what it asked before (#2556)`,
    TIMEOUT,
    async (t) => {
      const { cone } = await booted(t, options, SHAPES[0][1], [
        'wasm-bash',
        'wasm-coreutils',
        'wasix-python',
      ]);
      assert.equal((await cone(['python3', '-c', SETUP], { cwd: '/' })).status, 0);
      const seen = requests(t);
      const r = await cone(argv);
      setTestSyscallHook(undefined);
      assert.deepEqual(r, { status: 0, stdout: '', stderr: '' });
      const of = (name) => seen.filter(([at]) => at === name).map(([, request]) => request);
      assert.deepEqual(
        of('l').filter((request) => ['hold', 'read', 'pread'].includes(request)),
        [],
        JSON.stringify(seen)
      );
      assert.deepEqual(of('reg'), regular, JSON.stringify(seen));
      assert.deepEqual(
        seen.filter(([at, request]) => at === 'reg' && request === 'hold').map(([, , m]) => m & 1),
        [1, 0]
      );
    }
  );
}
