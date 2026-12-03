import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';
import { messageWasm } from './cf/message-wasm.mjs';
import { hostfsProxy } from './hostfs-proxy.mjs';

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

const TOO_LONG_ENTRY = '/tmp/' + 'é/'.repeat(1364);

const PATH_ERRORS = [
  ['/tmp/no-such-dir/x', '/usr/bin', 'ENOENT'],
  ['no-such-cmd', '/nope:/usr/bin', 'ENOENT'],
  ['/tmp/no-such-file', '/usr/bin', 'ENOENT'],
  ['/tmp/plain/x', '/usr/bin', 'ENOTDIR'],
  ['/tmp/blocked/x', '/usr/bin', 'EACCES'],
  ['/tmp/loop/x', '/usr/bin', 'ELOOP'],
  ['/tmp/' + 'x'.repeat(256), '/usr/bin', 'ENAMETOOLONG'],
  ['localcmd', '/tmp/plain:/nope:/tmp/good', 0],
  ['absent', '/tmp/plain:/nope', 'ENOENT'],
  ['absent', '/nope:/tmp/plain', 'ENOTDIR'],
  ['localcmd', TOO_LONG_ENTRY + ':/tmp/good', 0],
  ['localcmd', '/'.repeat(4096) + ':/tmp/good', 0],
  ['localcmd', '/'.repeat(4095 - '/localcmd'.length) + ':/tmp/good', 0],
  ['localcmd', '/'.repeat(4096 - '/localcmd'.length) + ':/tmp/good', 'ENAMETOOLONG'],
  ['absent', '/tmp/plain:' + TOO_LONG_ENTRY, 'ENOTDIR'],
  ['absent', '/tmp/blocked:' + TOO_LONG_ENTRY, 'EACCES'],
  ['absent', TOO_LONG_ENTRY, 'ENOENT'],
  ['absent', '/tmp/blocked:/tmp/plain:/nope', 'EACCES'],
  ['localcmd', '/tmp/blocked:/tmp/good', 0],
  ['localcmd', '/tmp/loop:/tmp/good', 'ELOOP'],
];

for (const api of ['JS sync.run', 'WASIX posix_spawn']) {
  test(`${api} reports exec directory errors and searches past unusable PATH entries (#2269)`, {
    timeout: 120000,
  }, async (t) => {
    const kernel = await createNodeKernel({ users: 'enforce' });
    t.after(() => kernel.terminate());
    await kernel.users.add({ name: 'cone' });
    await install(kernel, 'wasm-coreutils');
    await kernel.writeFile('/tmp/plain', 'file');
    await kernel.writeFile('/tmp/blocked/x', 'inaccessible');
    await kernel.chmod('/tmp/blocked', 0o700);
    await kernel.writeFile('/tmp/good/localcmd', messageWasm('').head, { mode: 0o755 });
    assert.equal((await kernel.run(['ln', '-s', 'loop', '/tmp/loop'])).status, 0);
    const cases = JSON.stringify(PATH_ERRORS.map(([file, path]) => [file, path]));
    let argv;
    if (api === 'JS sync.run') {
      await kernel.writeFile(
        '/node_modules/spawnprobe/package.json',
        JSON.stringify({ slicc: { commands: { spawnprobe: { abi: 'js', module: 'probe.mjs' } } } })
      );
      await kernel.writeFile(
        '/node_modules/spawnprobe/probe.mjs',
        `export default async function main(ctx) {
        for (const [file, PATH] of JSON.parse(ctx.argv[1])) {
          try {
            const r = ctx.sync.run({argv:[file], env:{...ctx.env, PATH}});
            await ctx.write(1, JSON.stringify([r.status, r.error?.code ?? null]) + '\\n');
          } catch(e) { await ctx.write(1, JSON.stringify(['threw', e.code]) + '\\n'); }
        }
      }`
      );
      argv = ['spawnprobe', cases];
    } else {
      await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
      argv = [
        'python3',
        '-c',
        [
          'import errno,json,os,sys',
          'for file,path in json.loads(sys.argv[1]):',
          ' os.environ["PATH"]=path',
          ' try:',
          '  spawn=os.posix_spawn if "/" in file else os.posix_spawnp',
          '  pid=spawn(file,[file],dict(os.environ))',
          '  row=[os.waitstatus_to_exitcode(os.waitpid(pid,0)[1]),None]',
          ' except OSError as e: row=[None,errno.errorcode[e.errno]]',
          ' print(json.dumps(row),flush=True)',
        ].join('\n'),
        cases,
      ];
    }
    const r = await kernel.run(argv, { cwd: '/tmp', user: 'cone' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(
      r.stdout
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
      PATH_ERRORS.map(([, , want]) => (typeof want === 'number' ? [want, null] : [null, want])),
      r.stderr
    );
  });
}

test('a searched bare program name is limited by bytes before checking the cwd (#2281)', {
  timeout: 120000,
}, async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  await kernel.users.add({ name: 'cone' });
  const opts = { cwd: '/home/cone', user: 'cone' };
  await kernel.writeFile(
    '/node_modules/name-limit/package.json',
    JSON.stringify({ slicc: { commands: { namelimit: { abi: 'js', module: 'probe.mjs' } } } })
  );
  await kernel.writeFile(
    '/node_modules/name-limit/probe.mjs',
    `export default async function(ctx) {
    ctx.sync.fs.chmod(ctx.cwd, 0o600);
    try {
      for (const name of ctx.argv.slice(1)) {
        const r = ctx.sync.run({argv:[name], env:{PATH:'.'}});
        await ctx.write(1,r.error.code+'\\n');
      }
    } finally { ctx.sync.fs.chmod(ctx.cwd,0o700); }
  }`
  );
  const names = ['é'.repeat(127) + 'x', 'é'.repeat(128)];
  const expected = { status: 0, stdout: 'EACCES\nENAMETOOLONG\n', stderr: '' };
  const js = await kernel.run(['namelimit', ...names], opts);
  await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
  const probe = [
    'import errno,os,sys',
    'os.chmod(".",0o600)',
    'os.environ["PATH"]="."',
    'try:',
    ' for name in sys.argv[1:]:',
    '  try: os.posix_spawnp(name,[name],dict(os.environ))',
    '  except OSError as e: print(errno.errorcode[e.errno])',
    'finally: os.chmod("/home/cone",0o700)',
  ].join('\n');
  const wasix = await kernel.run(['python3', '-c', probe, ...names], opts);
  assert.deepEqual([js, wasix], [expected, expected]);
});

test('WASIX posix_spawn and execv check cwd search permission before NAME_MAX for an unsearched bare name (#2281)', {
  timeout: 120000,
}, async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  await kernel.users.add({ name: 'cone' });
  await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
  const probe = [
    'import errno,os',
    'name = "x" * 256',
    'for mode in (0o600, 0o700):',
    ' os.chmod("/home/cone", mode)',
    ' for fn in (lambda: os.posix_spawn(name,[name],{}), lambda: os.execv(name,[name])):',
    '  try: fn()',
    '  except OSError as e: print(errno.errorcode[e.errno])',
  ].join('\n');
  const r = await kernel.run(['python3', '-c', probe], { cwd: '/home/cone', user: 'cone' });
  assert.deepEqual(r, {
    status: 0,
    stdout: 'EACCES\nEACCES\nENAMETOOLONG\nENAMETOOLONG\n',
    stderr: '',
  });
});

const SETUP = [
  'mkdir -p /tmp/pbin /tmp/later',
  "printf '#!/bin/sh\\necho script ran\\n' > /tmp/pbin/myscript",
  'chmod 755 /tmp/pbin/myscript',
  "printf '#!/bin/sh\\necho never\\n' > /tmp/pbin/noexec",
  'chmod 644 /tmp/pbin/noexec',
  "printf '#!/bin/sh\\necho shadowed\\n' > /tmp/later/seq",
  'chmod 755 /tmp/later/seq',
  'export PATH="/nowhere::/tmp/pbin:$PATH:/tmp/later"',
].join('; ');

test('timeout (posix_spawnp) finds a command by name in the PATH it was given when the catalog has none: a script and a copied WASI binary; a missing name is 127, a non-executable one 126, and a catalog command still wins (#1165)', {
  timeout: 180_000,
}, async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  await kernel.writeFile(
    '/tmp/myrg.wasm',
    await readFile(new URL('wasi-ripgrep/bin/rg.wasm', modules))
  );
  const r = await kernel.run(
    [
      'bash',
      '-c',
      `${SETUP}; cp /tmp/myrg.wasm /tmp/pbin/myrg; chmod 755 /tmp/pbin/myrg; cd /tmp; for c in myscript "myrg --version" missing noexec "seq 2"; do out=$(timeout 5 $c 2>&1); rc=$?; echo "$c => rc $rc $(printf %s "$out" | head -1)"; done`,
    ],
    { cwd: '/' }
  );
  const lines = r.stdout.trim().split('\n');
  assert.equal(lines.length, 5, r.stdout + r.stderr);
  assert.match(lines[0], /^myscript => rc 0 script ran$/);
  assert.match(lines[1], /^myrg --version => rc 0 ripgrep \d/);
  assert.match(lines[2], /^missing => rc 127 .*No such file or directory/);
  assert.match(lines[3], /^noexec => rc 126 .*Permission denied/);
  assert.match(lines[4], /^seq 2 => rc 0 1$/);
});

const PY = [
  'import os',
  'env = dict(os.environ)',
  "for name, fn in (('spawn', os.posix_spawn), ('spawnp', os.posix_spawnp)):",
  '    try:',
  "        pid = fn('pyfound', ['pyfound'], env)",
  "        print(name, 'ran', os.waitpid(pid, 0)[1] >> 8, flush=True)",
  '    except OSError as e:',
  '        print(name, type(e).__name__, flush=True)',
].join('\n');

test('a WASIX posix_spawn that asks for no PATH search keeps its bare name: absent from the cwd it is ENOENT even though PATH has it; posix_spawnp still finds it (#1165)', {
  timeout: 180_000,
}, async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
  const script = `mkdir -p /tmp/pbin /tmp/empty; printf '#!/bin/sh\\nexit 7\\n' > /tmp/pbin/pyfound; chmod 755 /tmp/pbin/pyfound; export PATH="/tmp/pbin:$PATH"; cd /tmp/empty; python3 -c "$(echo ${Buffer.from(PY).toString('base64')} | base64 -d)"`;
  const r = await kernel.run(['bash', '-c', script], { cwd: '/' });
  assert.equal(r.stdout, 'spawn FileNotFoundError\nspawnp ran 7\n', r.stderr);
});

test('a bare name spawned by timeout (posix_spawnp) never runs a file of that name in the cwd when PATH has no empty or . entry: 127 as on Linux, for a user, while an empty PATH entry still finds it (#1234, homescoop#1362)', {
  timeout: 180_000,
}, async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  await kernel.users.add({ name: 'cone' });
  const r = await kernel.run(
    [
      'bash',
      '-c',
      [
        'mkdir -p /tmp/e && cd /tmp/e',
        "printf '#!/bin/sh\\necho cwd-ran\\n' > hscwd && chmod 755 hscwd",
        'out=$(timeout 5 hscwd 2>&1); echo "timeout rc=$? $out"',
        'hscwd 2>/dev/null; echo "bash rc=$?"',
        'out=$(PATH="$PATH:" timeout 5 hscwd 2>&1); echo "empty entry rc=$? $out"',
      ].join('; '),
    ],
    { cwd: '/home/cone', user: 'cone' }
  );
  const lines = r.stdout.trim().split('\n');
  assert.equal(lines.length, 3, r.stdout + r.stderr);
  assert.match(lines[0], /^timeout rc=127 .*No such file or directory/);
  assert.equal(lines[1], 'bash rc=127');
  assert.equal(lines[2], 'empty entry rc=0 cwd-ran');
});

test("a user's own pnpm-global command run by a bare name through timeout (posix_spawnp) is the user's, also when a system command has the same name (#1241 review)", {
  timeout: 180_000,
}, async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  await kernel.users.add({ name: 'cone' });
  const sh = (script, user) =>
    kernel.run(['bash', '-c', script], user ? { cwd: '/home/cone', user } : { cwd: '/' });
  const pkg = (name, text) =>
    `mkdir -p ${name}/bin && printf '#!/bin/sh\\necho ${text}\\n' > ${name}/bin/run && chmod 755 ${name}/bin/run`;
  const g = '/home/cone/.local/share/pnpm/global/5/g/node_modules';
  await sh(
    [
      `${pkg(`${g}/mine`, 'mine ran')} && echo '{"name":"mine","slicc":{"commands":{"mine":{"script":"bin/run"},"both":{"script":"bin/run"}}}}' > ${g}/mine/package.json`,
      `${pkg('/node_modules/sys', 'system ran')} && echo '{"name":"sys","slicc":{"commands":{"both":{"script":"bin/run"}}}}' > /node_modules/sys/package.json`,
      'chown -R cone:cone /home/cone/.local',
    ].join(' && ')
  );
  const r = await sh('timeout 5 mine; timeout 5 both; echo done', 'cone');
  assert.equal(r.stdout, 'mine ran\nmine ran\ndone\n', r.stderr);
});

const BARE = [
  'import errno, os',
  'env = dict(os.environ)',
  'def go(name):',
  '    try:',
  '        pid = os.posix_spawn(name, [name], env)',
  "        print(name, 'ran', os.waitpid(pid, 0)[1] >> 8, flush=True)",
  '    except OSError as e:',
  '        print(name, errno.errorcode.get(e.errno, e.errno), flush=True)',
  "for name in ('noexec', 'nox', 'unread', 'unread.bsh', 'ok', 'ok.bsh', 'plain', 'true', 'missing'):",
  '    go(name)',
  "os.chdir('d')",
  "os.chmod('/home/cone/w/d', 0o600)",
  "go('inner')",
  "os.chmod('/home/cone/w/d', 0o700)",
  "go('inner')",
  "os.chdir('..')",
  'try:',
  "    os.execv('noexec', ['noexec'])",
  'except OSError as e:',
  "    print('execv noexec', errno.errorcode.get(e.errno, e.errno), flush=True)",
  "os.execv('ok', ['ok'])",
].join('\n');

test('a bare name that asks for no PATH search and names a file in the cwd is checked as ./name would be: no x, no r on a #! or binfmt script, or no search on the cwd is EACCES; a permitted one runs, and a catalog command still wins (#1955)', {
  timeout: 180_000,
}, async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
  await kernel.writeFile(
    '/node_modules/bsh/package.json',
    JSON.stringify({ name: 'bsh', version: '1.0.0', slicc: { binfmt: { '.bsh': 'sh' } } })
  );
  await kernel.users.add({ name: 'cone' });
  const sh = "'#!/bin/sh\\nexit 7\\n'";
  const setup = [
    'mkdir -p w/d && cd w',
    `printf ${sh} > noexec && chmod 644 noexec`,
    'cp /usr/bin/true nox && chmod 644 nox',
    `printf ${sh} > unread && chmod 311 unread`,
    "printf 'exit 7\\n' > unread.bsh && chmod 311 unread.bsh",
    `printf ${sh} > ok && chmod 755 ok`,
    "printf 'exit 7\\n' > ok.bsh && chmod 755 ok.bsh",
    "printf 'exit 7\\n' > plain && chmod 755 plain",
    `printf ${sh} > true && chmod 644 true`,
    `printf ${sh} > d/inner && chmod 755 d/inner`,
  ].join(' && ');
  const user = { cwd: '/home/cone', user: 'cone' };
  const made = await kernel.run(['bash', '-c', setup], user);
  assert.equal(made.status, 0, made.stderr);
  const py = `python3 -c "$(echo ${Buffer.from(BARE).toString('base64')} | base64 -d)"`;
  const r = await kernel.run(['bash', '-c', `cd w && ${py}`], user);
  assert.deepEqual(
    { status: r.status, stdout: r.stdout.trim().split('\n') },
    {
      status: 7,
      stdout: [
        'noexec EACCES',
        'nox EACCES',
        'unread EACCES',
        'unread.bsh EACCES',
        'ok ran 7',
        'ok.bsh ran 7',
        'plain ENOEXEC',
        'true ran 0',
        'missing ENOENT',
        'inner EACCES',
        'inner ran 7',
        'execv noexec EACCES',
      ],
    },
    r.stderr
  );
  const cwd = { cwd: '/home/cone/w', user: 'cone' };
  await assert.rejects(kernel.run(['noexec'], cwd), { code: 'EACCES' });
  await assert.rejects(kernel.run(['unread.bsh'], cwd), { code: 'EACCES' });
  assert.equal((await kernel.run(['ok.bsh'], cwd)).status, 7);
});

const RACE = [
  'import errno, os',
  "os.chdir('w')",
  'try:',
  "    pid = os.posix_spawn('later', ['later'], dict(os.environ))",
  "    print('ran', os.waitpid(pid, 0)[1] >> 8, flush=True)",
  'except OSError as e:',
  '    print(errno.errorcode.get(e.errno, e.errno), flush=True)',
].join('\n');

async function fileHandle(kernel, path) {
  const parts = path.split('/').filter(Boolean);
  const name = parts.pop();
  let dir = kernel.root;
  for (const part of parts) dir = await dir.getDirectoryHandle(part);
  return dir.getFileHandle(name);
}

function held(handle) {
  const reached = Promise.withResolvers();
  const release = Promise.withResolvers();
  const getFile = handle.getFile.bind(handle);
  handle.getFile = async () => {
    const file = await getFile();
    file.arrayBuffer = async () => {
      delete handle.getFile;
      reached.resolve('held');
      await release.promise;
      return (await getFile()).arrayBuffer();
    };
    return file;
  };
  return { reached: reached.promise, release: () => release.resolve() };
}

test('a bare name whose plan chose the file in the cwd is checked as that file even when the catalog gains the name before the check: kernel.run and a WASIX posix_spawn are EACCES, and the next exec runs the new command (#1955 review)', {
  timeout: 180_000,
}, async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
  await kernel.users.add({ name: 'cone' });
  const user = { cwd: '/home/cone', user: 'cone' };
  const inW = { cwd: '/home/cone/w', user: 'cone' };
  const script = "'#!/bin/sh\\necho cwd ran\\n'";
  const made = await kernel.run(
    [
      'bash',
      '-c',
      `mkdir w && printf ${script} > w/late && printf ${script} > w/later && chmod 644 w/late w/later`,
    ],
    user
  );
  assert.equal(made.status, 0, made.stderr);
  const race = async (name, start) => {
    const hold = held(await fileHandle(kernel, `/home/cone/w/${name}`));
    const running = start();
    const settled = running.then(
      () => 'settled',
      () => 'settled'
    );
    assert.equal(await Promise.race([hold.reached, settled]), 'held');
    const manifest = { name, slicc: { commands: { [name]: { script: 'run' } } } };
    await kernel.writeFile(`/node_modules/${name}/package.json`, JSON.stringify(manifest));
    await kernel.writeFile(`/node_modules/${name}/run`, '#!/bin/sh\necho catalog ran\n');
    assert.equal((await kernel.run(['true'])).status, 0);
    hold.release();
    return running;
  };
  await assert.rejects(
    race('late', () => kernel.run(['late'], inW)),
    { code: 'EACCES' }
  );
  assert.deepEqual(await race('later', () => kernel.run(['python3', '-c', RACE], user)), {
    status: 0,
    stdout: 'EACCES\n',
    stderr: '',
  });
  assert.equal((await kernel.run(['late'], inW)).stdout, 'catalog ran\n');
  assert.equal((await kernel.run(['python3', '-c', RACE], user)).stdout, 'catalog ran\nran 0\n');
});

test('a real file under /usr/bin or /bin that no catalog command provides needs x like any other file: kernel.run, a spawn by its path and a PATH search that reaches it are EACCES (126) without it, while root with x, a permitted one and a catalog entry still run (#1955 review)', {
  timeout: 180_000,
}, async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  await kernel.users.add({ name: 'cone' });
  await kernel.writeFile('/usr/bin/realx', '#!/bin/sh\necho real ran\n', { mode: 0o744 });
  await kernel.writeFile('/usr/bin/realnox', '#!/bin/sh\necho never\n', { mode: 0o644 });
  await kernel.writeFile('/bin/realok', '#!/bin/sh\necho ok ran\n', { mode: 0o755 });
  const cone = { cwd: '/home/cone', user: 'cone' };
  await assert.rejects(kernel.run(['/usr/bin/realx'], cone), { code: 'EACCES' });
  await assert.rejects(kernel.run(['/usr/bin/realnox'], { cwd: '/' }), { code: 'EACCES' });
  assert.deepEqual(await kernel.run(['/usr/bin/realx'], { cwd: '/' }), {
    status: 0,
    stdout: 'real ran\n',
    stderr: '',
  });
  const r = await kernel.run(
    [
      'bash',
      '-c',
      'for c in /usr/bin/realx realx /bin/realok realok /usr/bin/true; do out=$(timeout 5 $c 2>&1); rc=$?; echo "$c => rc $rc${out:+ $out}"; done',
    ],
    cone
  );
  const lines = r.stdout.trim().split('\n');
  assert.equal(lines.length, 5, r.stdout + r.stderr);
  assert.match(lines[0], /^\/usr\/bin\/realx => rc 126 .*Permission denied$/);
  assert.match(lines[1], /^realx => rc 126 .*Permission denied$/);
  assert.equal(lines[2], '/bin/realok => rc 0 ok ran');
  assert.equal(lines[3], 'realok => rc 0 ok ran');
  assert.equal(lines[4], '/usr/bin/true => rc 0');
});

const ENTRIES = [
  'import errno, os',
  "for p in ['missing/..', 'file/..', 'missing/..:a', 'l/..', 'missing/..:', 'noexec/..:a', 'noexec/..']:",
  "    os.environ['PATH'] = p",
  '    try:',
  "        pid = os.posix_spawnp('prog', ['prog'], dict(os.environ))",
  "        print(p, 'ran', os.waitpid(pid, 0)[1] >> 8, flush=True)",
  '    except OSError as e:',
  '        print(p, errno.errorcode.get(e.errno, e.errno), flush=True)',
].join('\n');

for (const users of ['off', 'enforce']) {
  test(`a WASIX posix_spawnp tries each PATH entry as written, with users ${users}: an entry through a missing name or a file is skipped, the last attempted errno is retained, never to the prog in the cwd, l/.. reaches a/prog through the link, and an empty entry is the cwd, and a .. after the catalog's /usr/bin or /bin still reaches the other (#1979)`, {
    timeout: 180_000,
  }, async (t) => {
    const kernel = await createNodeKernel({ users });
    t.after(() => kernel.terminate());
    for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
    await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
    const as = users === 'off' ? {} : { user: 'cone' };
    if (users === 'off') await kernel.run(['mkdir', '-p', '/home/cone'], { cwd: '/' });
    else await kernel.users.add({ name: 'cone' });
    const setup = [
      'mkdir -p w/noexec w/a/b && cd w',
      "printf '#!/bin/sh\\nexit 9\\n' > prog && chmod 755 prog",
      "printf '#!/bin/sh\\nexit 5\\n' > a/prog && chmod 755 a/prog",
      'echo f > file && ln -s a/b l && chmod 644 noexec',
    ].join(' && ');
    const made = await kernel.run(['bash', '-c', setup], { cwd: '/home/cone', ...as });
    assert.equal(made.status, 0, made.stderr);
    const r = await kernel.run(['python3', '-c', ENTRIES], { cwd: '/home/cone/w', ...as });
    assert.deepEqual(
      r.stdout.trim().split('\n'),
      [
        'missing/.. ENOENT',
        'file/.. ENOTDIR',
        'missing/..:a ran 5',
        'l/.. ran 5',
        'missing/..: ran 9',
        `noexec/..:a ran ${users === 'off' ? 9 : 5}`,
        `noexec/.. ${users === 'off' ? 'ran 9' : 'EACCES'}`,
      ],
      r.stderr
    );
    assert.equal((await kernel.run(['/usr/bin/../bin/true'], { cwd: '/', ...as })).status, 0);
    const virtual = await kernel.run(['bash', '-c', '/bin/../usr/bin/echo ok'], {
      cwd: '/',
      ...as,
    });
    assert.equal(virtual.stdout, 'ok\n', virtual.stderr);
    const throughProc = await kernel.run(
      [
        'python3',
        '-c',
        [
          'import os',
          "os.environ['PATH'] = '/proc/../home/cone/w/a'",
          "pid = os.posix_spawnp('prog', ['prog'], dict(os.environ))",
          'print(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))',
        ].join('\n'),
      ],
      { cwd: '/home/cone/w', ...as }
    );
    assert.deepEqual(throughProc, { status: 0, stdout: '5\n', stderr: '' });
    const cwd = '/home/cone/new';
    assert.equal((await kernel.run(['../../../../usr/bin/true'], { cwd, ...as })).status, 0);
    assert.equal((await kernel.run(['test', '-d', cwd], as)).status, 0);
    const absent = await kernel.run(['missing/../absent'], { cwd, ...as });
    assert.equal(absent.status, 127);
    assert.match(absent.stderr, /command not found/);
  });
}

test('the exec directory walk observes search permission on each directory it traverses through a link and ..', async (t) => {
  const denials = [];
  const kernel = await createNodeKernel({ users: 'report', onDenial: (d) => denials.push(d) });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  await kernel.users.add({ name: 'cone' });
  const as = { cwd: '/home/cone', user: 'cone' };
  const setup = 'mkdir -p a/b && ln -s a/b l && chmod 600 a/b a';
  assert.equal((await kernel.run(['bash', '-c', setup], as)).status, 0);
  denials.length = 0;
  const r = await kernel.run(['l/../../../../usr/bin/true'], as);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(
    denials.filter((d) => d.op === 'exec').map((d) => d.path),
    ['/home/cone/a', '/home/cone/a/b']
  );
});

test('a dangling PATH entry cannot reach a cwd Wasm through a missing directory followed by ..', async (t) => {
  const kernel = await createNodeKernel({ users: 'off' });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-coreutils', 'wasix-python'])
    await install(kernel, name, /^lib\/libpython[^/]*\.a$/);
  await kernel.writeFile(
    '/work/prog',
    await readFile(new URL('./fixtures/exetest/bin/exetest.wasm', import.meta.url)),
    { mode: 0o755 }
  );
  await kernel.run(['mkdir', 'bin'], { cwd: '/work' });
  const made = await kernel.run(['ln', '-s', '../missing/../prog', 'bin/prog'], { cwd: '/work' });
  assert.equal(made.status, 0, made.stderr);
  const code =
    'import os\nos.environ["PATH"] = "bin"\ntry:\n p = os.posix_spawnp("prog", ["prog"], {})\nexcept FileNotFoundError:\n print("ENOENT")\nelse:\n print("ran", os.waitpid(p, 0)[1])';
  const run = () => kernel.run(['python3', '-c', code], { cwd: '/work' });
  assert.deepEqual(await run(), { status: 0, stdout: 'ENOENT\n', stderr: '' });
  assert.equal((await kernel.run(['mkdir', 'missing'], { cwd: '/work' })).status, 0);
  assert.match((await run()).stdout, /ran 0\n$/);
});

const ORDERED = [
  'import ctypes, errno, os',
  'libc = ctypes.CDLL(None)',
  'libc.posix_spawn_file_actions_addchdir_np.argtypes = [ctypes.c_void_p, ctypes.c_char_p]',
  'def spawn(label, name, path, dirs=(), p=True, envpath=None):',
  '    if path is None:',
  "        os.environ.pop('PATH', None)",
  '    else:',
  "        os.environ['PATH'] = path",
  '    actions = ctypes.create_string_buffer(256)',
  '    libc.posix_spawn_file_actions_init(actions)',
  '    for d in dirs:',
  '        libc.posix_spawn_file_actions_addchdir_np(actions, d.encode())',
  '    pid = ctypes.c_int()',
  '    argv = (ctypes.c_char_p * 2)(name.encode() or b"x", None)',
  "    env = [] if envpath is None else [b'PATH=' + envpath.encode()]",
  '    envp = (ctypes.c_char_p * (len(env) + 1))(*env, None)',
  '    fn = libc.posix_spawnp if p else libc.posix_spawn',
  '    rc = fn(ctypes.byref(pid), name.encode(), actions, None, argv, envp)',
  "    out = errno.errorcode.get(rc, str(rc)) if rc else 'ran %d' % (os.waitpid(pid.value, 0)[1] >> 8)",
  '    print(label, out, flush=True)',
  "spawn('empty first', 'prog', ':a')",
  "spawn('empty last', 'prog', 'c:')",
  "spawn('unrunnable then b', 'prog', 'n:b')",
  "spawn('unrunnable only', 'prog', 'n')",
  "spawn('loop then b', 'prog', 'lp:b')",
  "spawn('no program then b', 'prog', 't:b')",
  "spawn('missing', 'prog', 'c')",
  "spawn('chdir, relative entry', 'prog', 'rel', ['sub'])",
  "spawn('chdir, empty entry', 'prog', ':b', ['sub/rel'])",
  "spawn('chdir, name with a slash', './prog', 'a', ['sub/rel'], p=False)",
  "spawn('earlier true', 'true', 'e:/usr/bin')",
  "spawn('catalog true', 'true', '/usr/bin')",
  "spawn('no true on PATH', 'true', 'c')",
  "spawn('unset PATH', 'true', None)",
  "spawn('the caller PATH', 'prog', 'a', envpath='b')",
  "spawn('empty name', '', 'a')",
  "spawn('links then b', 'prog', 'lk:b')",
  "spawn('interpreter loop then b', 'prog', 'il:b')",
].join('\n');

for (const users of ['off', 'enforce']) {
  test(`a WASIX posix_spawnp searches its PATH in order with no catalog first, with users ${users}: an empty entry is the cwd wherever it is, EACCES is remembered while the search goes on, ELOOP and ENOEXEC end it, and relative entries and names resolve from the directory the chdir actions leave (#2006)`, {
    timeout: 180_000,
  }, async (t) => {
    const kernel = await createNodeKernel({ users });
    t.after(() => kernel.terminate());
    for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
    await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
    await kernel.writeFile(
      '/tmp/rg.wasm',
      await readFile(new URL('wasi-ripgrep/bin/rg.wasm', modules))
    );
    const as = users === 'off' ? {} : { user: 'cone' };
    if (users === 'off') await kernel.run(['mkdir', '-p', '/home/cone'], { cwd: '/' });
    else await kernel.users.add({ name: 'cone' });
    const script = (path, status, mode = 755) =>
      `printf '#!/bin/sh\\nexit ${status}\\n' > ${path} && chmod ${mode} ${path}`;
    const setup = [
      'mkdir -p w/a w/b w/n w/c w/e w/t w/rel w/sub/rel w/lk/sub/dir w/il && cd w',
      script('prog', 9),
      script('a/prog', 5),
      script('b/prog', 7),
      script('n/prog', 8, 644),
      script('e/true', 3),
      script('rel/prog', 6),
      script('sub/rel/prog', 4),
      "printf 'echo plain\\n' > t/prog && chmod 755 t/prog",
      'ln -s lp lp',
      'cp /tmp/rg.wasm lk/tool.wasm && chmod 755 lk/tool.wasm',
      'ln -s via/../tool.wasm lk/prog && ln -s sub/dir lk/via',
      "printf '#!/home/cone/w/lp\\n' > il/prog && chmod 755 il/prog",
    ].join(' && ');
    const made = await kernel.run(['bash', '-c', setup], { cwd: '/home/cone', ...as });
    assert.equal(made.status, 0, made.stderr);
    const r = await kernel.run(['python3', '-c', ORDERED], { cwd: '/home/cone/w', ...as });
    const on = users !== 'off';
    assert.deepEqual(
      r.stdout.trim().split('\n'),
      [
        'empty first ran 9',
        'empty last ran 9',
        `unrunnable then b ran ${on ? 7 : 8}`,
        `unrunnable only ${on ? 'EACCES' : 'ran 8'}`,
        'loop then b ELOOP',
        'no program then b ENOEXEC',
        'missing ENOENT',
        'chdir, relative entry ran 4',
        'chdir, empty entry ran 4',
        'chdir, name with a slash ran 4',
        'earlier true ran 3',
        'catalog true ran 0',
        'no true on PATH ENOENT',
        'unset PATH ran 0',
        'the caller PATH ran 5',
        'empty name ENOENT',
        'links then b ran 7',
        'interpreter loop then b ELOOP',
      ],
      r.stderr
    );
    const loop = await kernel.run(['bash', '-c', './lp/prog'], { cwd: '/home/cone/w', ...as });
    assert.equal(loop.status, 126, loop.stderr);
    assert.match(loop.stderr, /lp\/prog: Symbolic link loop/);
  });
}

const LIMITS = `import errno, os

def spawn(label, name, path=None):
    try:
        if path is not None:
            os.environ['PATH'] = path
        fn = os.posix_spawn if path is None else os.posix_spawnp
        pid = fn(name, ['true'], dict(os.environ))
        print(label, os.waitpid(pid, 0)[1] >> 8)
    except OSError as e:
        print(label, errno.errorcode[e.errno])

suffix = 'usr/bin/true'
for size in (4095, 4096):
    spawn(size, '/' * (size - len(suffix)) + suffix)
for size in (255, 256):
    spawn(size, 'true', 'a' * size + ':/usr/bin')
for size in (4095, 4096):
    directory = '/' * (size - len(suffix)) + 'usr/bin'
    spawn('candidate' + str(size), 'true', directory)
    spawn('later' + str(size), 'true', directory + ':/usr/bin')
spawn('first', 'true', '/usr/bin:' + 'a' * 256)
spawn('prefix missing', 'true', '/missing/' + 'a' * 256 + ':/usr/bin')
os.mkdir('/tmp/roundtrip')
os.chdir('/tmp/roundtrip')
os.mkdir(bytes([255]) * 85)
name, = os.listdir(b'.')
print('stored', len(name), os.path.isdir(name))
os.rmdir(name)
try:
    os.mkdir(bytes([255]) * 86)
except OSError as e:
    print('create', errno.errorcode[e.errno])
os.mkdir(bytes.fromhex('efbbbf') + b'x')
print('BOM', os.listdir(b'.') == [b'x'])
try:
    os.execv('/' * 4096 + 'absent', ['absent'])
except OSError as e:
    print('exec', errno.errorcode[e.errno])`;

test('spawn and exec count bytes before stripping slashes: a short PATH entry that makes a candidate reach PATH_MAX ends the search (#2035, #2281)', {
  timeout: 180_000,
}, async (t) => {
  const kernel = await createNodeKernel({ users: 'off' });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
  const r = await kernel.run(['python3', '-c', LIMITS], { cwd: '/' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.trim().split('\n'), [
    '4095 0',
    '4096 ENAMETOOLONG',
    '255 0',
    '256 ENAMETOOLONG',
    'candidate4095 0',
    'later4095 0',
    'candidate4096 ENAMETOOLONG',
    'later4096 ENAMETOOLONG',
    'first 0',
    'prefix missing 0',
    'stored 255 True',
    'create ENAMETOOLONG',
    'BOM True',
    'exec ENAMETOOLONG',
  ]);
});

const UNSEARCHED = [
  'import errno, os',
  "os.environ['PATH'] = '/usr/bin:b'",
  'try:',
  "    pid = os.posix_spawnp('true', ['true'], dict(os.environ))",
  "    print('ran', os.waitpid(pid, 0)[1] >> 8, flush=True)",
  'except OSError as e:',
  '    print(errno.errorcode.get(e.errno, e.errno), flush=True)',
].join('\n');

test('a PATH entry gets its search check before anything in it is run, a catalog command included: with a real /usr/bin cone cannot search, a WASIX posix_spawnp of true on PATH=/usr/bin:b runs b/true, while root still runs the catalog one (#2006 review)', {
  timeout: 180_000,
}, async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
  await kernel.users.add({ name: 'cone' });
  const made = await kernel.run(
    [
      'bash',
      '-c',
      "mkdir -p w/b && printf '#!/bin/sh\\nexit 3\\n' > w/b/true && chmod 755 w/b/true",
    ],
    { cwd: '/home/cone', user: 'cone' }
  );
  assert.equal(made.status, 0, made.stderr);
  await kernel.writeFile('/usr/bin/real', 'x');
  assert.equal((await kernel.run(['chmod', '700', '/usr/bin'], { cwd: '/' })).status, 0);
  const cwd = '/home/cone/w';
  const cone = await kernel.run(['python3', '-c', UNSEARCHED], { cwd, user: 'cone' });
  assert.equal(cone.stdout, 'ran 3\n', cone.stderr);
  const root = await kernel.run(['python3', '-c', UNSEARCHED], { cwd });
  assert.equal(root.stdout, 'ran 0\n', root.stderr);
});

const FAILED_READ = [
  'import errno, os',
  "os.environ['PATH'] = '/mnt/h:/tmp/b'",
  'try:',
  "    pid = os.posix_spawnp('prog', ['prog'], dict(os.environ))",
  "    print('ran', os.waitpid(pid, 0)[1] >> 8, flush=True)",
  'except OSError as e:',
  '    print(errno.errorcode.get(e.errno, e.errno), flush=True)',
].join('\n');

test('a PATH search stops at a candidate whose read fails with an errno glibc does not pass over: an EIO from a hostfs read of /mnt/h/prog ends a WASIX posix_spawnp with EIO, never running /tmp/b/prog (#2006 review)', {
  timeout: 180_000,
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'slicc-spawn-eio-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'prog'), '#!/bin/sh\nexit 5\n', { mode: 0o755 });
  const proxy = await hostfsProxy({ folders: { project: dir } });
  t.after(() => proxy.close());
  let failing = false;
  const hostfsFetch = (url, init) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    if (!failing || body?.op !== 'read') return fetch(url, init);
    const headers = { 'X-Hostfs-Errno': 'EIO', 'Content-Type': 'application/json' };
    return Promise.resolve(new Response('{"errno":"EIO"}', { status: 500, headers }));
  };
  const kernel = await createNodeKernel({
    users: 'off',
    hostfs: async (source, { readonly }) => proxy.grant(source, readonly),
    hostfsFetch,
  });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
  await kernel.writeFile('/mnt/h/.keep', '');
  await kernel.mount({ type: 'hostfs', source: 'project', target: '/mnt/h' });
  await kernel.writeFile('/tmp/b/prog', '#!/bin/sh\nexit 7\n', { mode: 0o755 });
  assert.equal((await kernel.run(['ls', '/mnt/h'], { cwd: '/' })).stdout, 'prog\n');
  failing = true;
  const r = await kernel.run(['python3', '-c', FAILED_READ], { cwd: '/' });
  failing = false;
  assert.equal(r.stdout, 'EIO\n', r.stderr);
});
