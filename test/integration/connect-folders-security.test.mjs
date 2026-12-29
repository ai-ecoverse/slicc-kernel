import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { attachKernel, createNodeKernel, memoryRoot } from '../../dist/node.js';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { inProcessMount } from '../../src/mount/in-process.ts';
import { tmpfs } from '../../src/mount/tmpfs.ts';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const PROGRAMS = ['/usr', '/bin', '/node_modules'];
const FOLDERS = ['/srv/work', ...PROGRAMS];
const GONE = 'No such file or directory';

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

async function program(kernel, name, source) {
  await kernel.writeFile(
    `/node_modules/${name}/package.json`,
    JSON.stringify({ name, slicc: { commands: { [name]: { abi: 'js', module: 'main.mjs' } } } })
  );
  await kernel.writeFile(`/node_modules/${name}/main.mjs`, source);
}

const SETUP = `
mkdir -p /srv/work/in /srv/work/locked /srv/other
echo inside > /srv/work/in/file
echo secret > /srv/other/secret
echo top > /srv/top
echo locked > /srv/work/locked/file
ln -s in/file /srv/work/near
ln -s /srv/other/secret /srv/work/out
ln -s /srv/other /srv/work/outdir
ln -s /srv/work /srv/alias
mkfifo /srv/other/fifo
chown -R cone /srv/work /srv/other
chown root /srv/work/locked
chmod 700 /srv/work/locked
`;

async function boot(t, { packages = [], ...options } = {}) {
  const asked = [];
  const kernel = await createNodeKernel({
    users: 'enforce',
    approve: (request) => {
      asked.push(request);
      return 'once';
    },
    ...options,
  });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils', ...packages]) await install(kernel, name);
  await kernel.users.add({ name: 'cone', groups: ['sudo'] });
  const root = async (script) => {
    const r = await kernel.run(['bash', '-c', script], { cwd: '/' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  await root(SETUP);
  const connect = async (limits = {}) => {
    const port = await kernel.connect({ user: 'cone', folders: FOLDERS, ...limits });
    const client = await attachKernel(port);
    const sh = async (script, more = {}) => {
      const argv = ['bash', '-c', script];
      const r = await client.run(argv, { cwd: '/srv/work', ...more });
      return { status: r.status, stdout: r.stdout, stderr: r.stderr };
    };
    return { client, sh };
  };
  const text = (path) =>
    kernel.readFile(path).then(
      (bytes) => new TextDecoder().decode(bytes),
      () => undefined
    );
  const written = async (path) => {
    for (let i = 0; i < 600; i++) {
      const got = await text(path);
      if (got?.endsWith('end\n')) return got;
      await delay(50);
    }
    assert.fail(`${path} was never written`);
  };
  const outside = () =>
    root(
      'stat -c "%n %a %u %s %Y" /srv /srv/top /srv/alias /srv/other /srv/other/* && ls -A / /srv'
    );
  return { kernel, asked, root, connect, text, written, outside };
}

const code = (work) =>
  work.then(
    (value) => (value instanceof Uint8Array ? new TextDecoder().decode(value) : (value ?? 'done')),
    (err) => err.code ?? `${err.name}: ${err.message}`
  );

test('connect takes only a list of absolute paths for folders', async (t) => {
  const kernel = await createNodeKernel();
  t.after(() => kernel.terminate());
  const refused = [
    null,
    true,
    '/srv',
    {},
    [1],
    ['srv'],
    [''],
    ['/a/../b'],
    ['/a\0b'],
    [undefined, '/a'],
  ];
  for (const folders of refused) {
    await assert.rejects(kernel.connect({ folders }), {
      name: 'TypeError',
      message: "connect: folders must be a list of absolute paths without '..'",
    });
  }
  const none = await attachKernel(await kernel.connect({ folders: [] }));
  assert.deepEqual(await none.fs.readdir('/'), []);
  assert.equal(await code(none.fs.stat('/tmp')), 'ENOENT');
  const all = await attachKernel(await kernel.connect({ folders: ['/'] }));
  assert.ok((await all.fs.readdir('/etc')).includes('passwd'));
});

test('a kernel that does not check modes has no connect-folders, and connects nobody with a list', async (t) => {
  for (const users of ['enforce', 'report', 'off']) {
    const kernel = await createNodeKernel({ users, onDenial: () => {} });
    t.after(() => kernel.terminate());
    const works = users === 'enforce';
    assert.equal(kernel.supports('connect-folders'), works, users);
    const made = await code(kernel.connect({ folders: ['/tmp'] }).then((port) => port.close()));
    assert.equal(made, works ? 'done' : 'ENOSYS', users);
    kernel.terminate();
    assert.equal(kernel.supports('connect-folders'), false);
  }
});

test("a client's own calls find only what is on the list, after links, and modes still apply", async (t) => {
  const { connect, outside } = await boot(t);
  const before = await outside();
  const { client } = await connect();
  const { fs } = client;
  assert.deepEqual(await fs.readdir('/'), ['bin', 'node_modules', 'srv', 'usr']);
  assert.deepEqual(await fs.readdir('/srv'), ['work']);
  assert.deepEqual((await fs.readdir('/srv/work')).sort(), [
    'in',
    'locked',
    'near',
    'out',
    'outdir',
  ]);
  assert.equal((await fs.stat('/srv')).isDirectory, true);
  assert.equal(await code(fs.readFile('/srv/work/near')), 'inside\n');
  assert.equal(await fs.realpath('/srv/work/near'), '/srv/work/in/file');
  assert.equal(await fs.readlink('/srv/work/out'), '/srv/other/secret');
  assert.equal(await code(fs.readFile('/srv/work/locked/file')), 'EACCES');
  for (const path of [
    '/srv/other/secret',
    '/srv/work/out',
    '/srv/work/outdir/secret',
    '/srv/top',
  ]) {
    for (const call of ['readFile', 'stat', 'realpath']) {
      assert.equal(await code(fs[call](path)), 'ENOENT', `${call} ${path}`);
    }
    assert.equal(await fs.exists(path), false);
  }
  for (const path of ['/srv/other', '/srv/work/outdir', '/srv/alias', '/etc', '/home', '/tmp']) {
    assert.equal(await code(fs.readdir(path)), 'ENOENT', path);
  }
  for (const path of ['/srv/alias', '/srv/top', '/etc/passwd', '/dev', '/dev/shm']) {
    assert.equal(await code(fs.lstat(path)), 'ENOENT', path);
  }
  for (const [call, ...args] of [
    ['writeFile', '/srv/work/out', 'x'],
    ['writeFile', '/srv/work/outdir/new', 'x'],
    ['mkdir', '/srv/work/outdir/new'],
    ['mkdir', '/srv/new'],
    ['rm', '/srv/top'],
    ['rm', '/srv/work/outdir/secret'],
    ['rename', '/srv/other', '/srv/work/got'],
    ['rename', '/srv/work/in', '/srv/work/outdir/in'],
    ['symlink', '/srv/work', '/srv/work/outdir/link'],
  ]) {
    assert.equal(await code(fs[call](...args)), 'ENOENT', `${call} ${args[0]}`);
  }
  const root = await connect({ user: 'root' });
  for (const [call, ...args] of [
    ['writeFile', '/srv/new', 'x'],
    ['mkdir', '/srv/new'],
    ['rename', '/srv/work/in', '/srv/in'],
    ['symlink', '/srv/work', '/srv/link'],
  ]) {
    assert.equal(await code(root.client.fs[call](...args)), 'ENOENT', `root: ${call}`);
  }
  assert.equal(await code(root.client.fs.rename('/srv', '/srv/work/srv')), 'EACCES');
  assert.equal(await code(root.client.fs.rm('/srv')), 'EACCES');
  assert.equal(await outside(), before);
  await fs.writeFile('/srv/work/near', 'through a link');
  assert.equal(await code(fs.readFile('/srv/work/in/file')), 'through a link');
  await fs.rename('/srv/work/in', '/srv/work/moved');
  assert.equal(await code(fs.readFile('/srv/work/moved/file')), 'through a link');
});

const SHELL = [
  [
    'ls -a /dev/pts; ls /proc/sys; ls /proc/self/ | head -2; ls /sys/class; cd /proc && ls . > /srv/work/in/ps; cd /srv/work; ls /proc > /dev/null && echo listed; wc -l < in/ps | tr 0-9 n | cut -c1; rm in/ps',
    '.\n..\nfs\nkernel\ncmdline\ncomm\ntty\nlisted\nn\n',
  ],
  [
    'test -r out || test -r /srv/other/secret || test -r /srv/top || test -r near && echo near',
    'near\n',
  ],
  ['cat in/file near', 'inside\ninside\n'],
  ['ls /srv; ls', 'work\nin\nlocked\nnear\nout\noutdir\n'],
  ['cd /srv && ls && cd work/in && pwd && cat ../near', 'work\n/srv/work/in\ninside\n'],
  ['for n in /etc /home /tmp /srv/other /srv/top /srv/alias; do ls -d $n; done', ''],
  ['cat out outdir/secret /srv/other/secret /srv/alias/in/file /etc/passwd /etc/mtab', ''],
  ['cd outdir; cd /srv/other; pwd', '/srv/work\n'],
  [
    'echo x > out; echo x > outdir/new; echo x > /srv/new; echo x > /tmp/new; echo x > /dev/shm/new',
    '',
  ],
  ['mkdir /srv/new outdir/new; touch /srv/top; rm -rf /srv/other /srv/top; rmdir outdir', ''],
  [
    'mv /srv/other got; mv in /srv/in; ln /srv/other/secret hard; cp /srv/other/secret copy; ls',
    'in\nlocked\nnear\nout\noutdir\n',
  ],
  ['chmod 777 /srv; chmod 777 out; chown cone /srv; rmdir /srv', ''],
  ['cat locked/file; ls locked', ''],
  [
    'mkdir /srv 2>&1; mkdir -p /srv/work/a/b && rmdir a/b a',
    "mkdir: cannot create directory '/srv': File exists\n",
  ],
  [
    'exec 3< in/file; rm in/file; cat <&3; echo inside > in/file; cat /dev/fd/0 < in/file',
    'inside\ninside\n',
  ],
  ['exec 3> made; echo one >&3; mv made named; echo two >&3; cat named; rm named', 'one\ntwo\n'],
  [
    'ln -s /srv/other/secret in/soft; cat in/soft; readlink in/soft; rm in/soft',
    '/srv/other/secret\n',
  ],
  [
    'echo a > /dev/null; cat /proc/self/root/srv/work/near; readlink /proc/self/cwd',
    'inside\n/srv/work\n',
  ],
  ['cat /proc/self/cwd/../other/secret /proc/self/root/srv/other/secret', ''],
  [
    'mkfifo p; (echo through > p &); cat p; rm p; cat /srv/other/fifo; echo x > outdir/fifo',
    'through\n',
  ],
];

const PYTHON = `
import os, socket, subprocess, sys, threading
def said(name, work):
    try: print(name, work())
    except OSError as e: print(name, e.strerror)
def bind(path):
    s = socket.socket(socket.AF_UNIX); s.bind(path); os.unlink(path); return 'bound'
def all():
    said('ls', lambda: [sorted(os.listdir(p)) for p in ('/srv', '/srv/work')])
    said('near', lambda: open('/srv/work/near').read().strip())
    for path in ('/srv/other/secret', '/srv/work/out', '/srv/work/outdir/secret', '/srv/alias/in/file', '/etc/passwd'):
        said('open', lambda: open(path).read())
        said('stat', lambda: os.stat(path).st_size)
        said('access', lambda: os.access(path, os.F_OK))
        said('write', lambda: open(path, 'a').write('x'))
        said('truncate', lambda: os.truncate(path, 0))
        said('utime', lambda: os.utime(path))
    for path in ('/srv/new', '/srv/work/outdir/new', '/tmp/new'):
        said('create', lambda: os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY))
        said('create', lambda: open(path, 'w'))
        said('mkdir', lambda: os.mkdir(path))
        said('fifo', lambda: os.mkfifo(path))
        said('link', lambda: os.link('/srv/work/in/file', path))
        said('symlink', lambda: os.symlink('/srv/work', path))
        said('rename', lambda: os.rename('/srv/work/in', path))
    said('take', lambda: os.rename('/srv/other', '/srv/work/got'))
    said('hold', lambda: os.link('/srv/other/secret', '/srv/work/got'))
    said('unlink', lambda: os.unlink('/srv/other/secret'))
    said('bind', lambda: bind('/srv/work/outdir/s'))
    said('bind here', lambda: bind('/srv/work/s'))
    fd = os.open('/srv/work', os.O_RDONLY)
    said('at', lambda: os.open('../other/secret', os.O_RDONLY, dir_fd=fd))
    said('at', lambda: os.open('outdir/secret', os.O_RDONLY, dir_fd=fd))
    said('at', lambda: os.stat('../top', dir_fd=fd))
    said('at here', lambda: os.read(os.open('in/file', os.O_RDONLY, dir_fd=fd), 6))
    os.close(fd)
    said('chdir', lambda: os.chdir('/srv/other'))
    said('spawn', lambda: subprocess.run(['cat', '/srv/other/secret'], capture_output=True, text=True).stderr.strip())
if sys.argv[1] == 'thread':
    t = threading.Thread(target=all); t.start(); t.join()
elif sys.argv[1] == 'fork':
    sys.stdout.flush()
    pid = os.fork()
    if pid == 0:
        all(); sys.stdout.flush(); os._exit(0)
    os.waitpid(pid, 0)
else: all()
`;

const PYTHON_SAID = [
  "ls [['work'], ['in', 'locked', 'near', 'out', 'outdir']]",
  'near inside',
  ...Array.from({ length: 5 }, () => [
    `open ${GONE}`,
    `stat ${GONE}`,
    'access False',
    `write ${GONE}`,
    `truncate ${GONE}`,
    `utime ${GONE}`,
  ]).flat(),
];

const JS = `
const said = [];
const say = async (name, work) => {
  try { said.push(name + ' ' + JSON.stringify(await work())); }
  catch (e) { said.push(name + ' ' + e.code); }
};
const text = (bytes) => new TextDecoder().decode(bytes).trim();
export default async function main(ctx) {
  for (const [at, fs] of [['', ctx.fs], ['sync ', ctx.sync.fs]]) {
    await say(at + 'root', async () => (await fs.readdir('/')).sort());
    await say(at + 'srv', async () => fs.readdir('/srv'));
    await say(at + 'near', async () => text(await fs.readFile('/srv/work/near')));
    for (const path of ['/srv/other/secret', '/srv/work/out', '/srv/top', '/etc/passwd', '/dev/shm']) {
      await say(at + 'stat', async () => (await fs.stat(path)).size);
      await say(at + 'read', async () => text(await fs.readFile(path)));
      await say(at + 'write', async () => fs.writeFile(path, 'x'));
      await say(at + 'chmod', async () => fs.chmod(path, 0o777));
    }
    await say(at + 'mkdir', async () => fs.mkdir('/srv/new'));
    await say(at + 'take', async () => fs.rename('/srv/other', '/srv/work/got'));
    await say(at + 'link', async () => fs.link('/srv/other/secret', '/srv/work/got'));
    await say(at + 'unlink', async () => fs.unlink('/srv/other/secret'));
  }
  await say('dev', async () => (await ctx.fs.readdir('/dev')).includes('shm'));
  await say('open', async () => ctx.open('/srv/work/out'));
  await say('watch', async () => ctx.fs.watch('/srv/other', () => {}));
  await say('crontab', async () => ctx.crontab({ action: 'install', text: '* * * * * id\\\\n' }));
  for (const cwd of ['/srv/other', '/srv/work/outdir', '/srv/work/in'])
    await say('spawn in', async () => (await (await ctx.spawn({ argv: ['pwd'], cwd })).wait()).status);
  const child = await ctx.spawn({ argv: ['cat', '/srv/other/secret'] });
  await say('child', async () => (await child.wait()).status);
  await ctx.write(1, said.join('\\n') + '\\n');
}
`;

const JS_SAID = ['', 'sync '].flatMap((at) => [
  `${at}root ["bin","dev","node_modules","srv","sys","usr"]`,
  `${at}srv ["work"]`,
  `${at}near "inside"`,
  ...Array.from({ length: 5 }, () => ['stat', 'read', 'write', 'chmod'])
    .flat()
    .map((name) => `${at}${name} ENOENT`),
  ...['mkdir', 'take', 'link', 'unlink'].map((name) => `${at}${name} ENOENT`),
]);

const ROUTES = [
  ['', {}],
  [" with emscripten: 'kernel'", { emscripten: 'kernel' }],
  [' on the async host', { emscripten: 'kernel', blocking: 'async' }],
];

for (const [name, options] of ROUTES) {
  const async = options.blocking === 'async';
  test(`every kind of program finds only what is on the list${name}`, {
    timeout: 170_000,
    skip: async && typeof WebAssembly.Suspending !== 'function',
  }, async (t) => {
    const packages = ['wasix-python', 'wasi-ripgrep'];
    const { kernel, connect, outside, text } = await boot(t, { packages, ...options });
    const before = await outside();
    const { client, sh } = await connect();
    for (const [script, stdout] of SHELL) {
      const got = await sh(script);
      const said = got.stdout.replaceAll('‘', "'").replaceAll('’', "'");
      assert.equal(said, stdout, `${script}\n${got.stderr}`);
      assert.doesNotMatch(got.stdout + got.stderr, /^(secret|top)$/m, script);
    }
    const listed = (await sh('ls /')).stdout.trim().split('\n').sort();
    assert.deepEqual(listed, ['bin', 'dev', 'node_modules', 'proc', 'srv', 'sys', 'usr']);
    const found = await client.run(['rg', '-l', '.', '/srv'], { cwd: '/' });
    assert.equal(found.stdout, '/srv/work/in/file\n', found.stderr);
    await kernel.writeFile('/srv/work/in/all.py', PYTHON);
    for (const how of async ? ['main', 'thread'] : ['main', 'thread', 'fork']) {
      const r = await client.run(['python3', '/srv/work/in/all.py', how], {
        cwd: '/srv/work',
        env: { PYTHON_FORK: 'true' },
      });
      const lines = r.stdout.trim().split('\n');
      assert.deepEqual(lines.slice(0, PYTHON_SAID.length), PYTHON_SAID, `${how}\n${r.stderr}`);
      const rest = lines.slice(PYTHON_SAID.length);
      const allowed = [
        'rename Permission denied',
        'bind here bound',
        "at here b'inside'",
        `spawn cat: /srv/other/secret: ${GONE}`,
      ];
      assert.deepEqual(
        rest.filter((line) => !line.endsWith(` ${GONE}`)),
        allowed.slice(0, 3),
        how
      );
      assert.ok(rest.includes(allowed[3]), rest.join('\n'));
      assert.equal(rest.length, 32, rest.join('\n'));
    }
    if (!async) {
      await program(kernel, 'looker', JS);
      const r = await client.run(['looker'], { cwd: '/srv/work' });
      assert.deepEqual(
        r.stdout.trim().split('\n'),
        [
          '/srv/work/in',
          ...JS_SAID,
          'dev false',
          'open ENOENT',
          'watch ENOENT',
          'crontab {"error":"crontab: not allowed: this connection has only folders"}',
          'spawn in ENOENT',
          'spawn in ENOENT',
          'spawn in 0',
          'child 1',
        ],
        r.stderr
      );
    }
    assert.equal(await outside(), before);
    assert.equal(await text('/srv/other/secret'), 'secret\n');
  });
}

test('a program off the list is not found, by name, by path, through a link or as an interpreter', async (t) => {
  const { kernel, root, connect } = await boot(t);
  await program(
    kernel,
    'own',
    "export default async (ctx) => void (await ctx.write(1, 'ran\\n'));"
  );
  await root(`
    printf '#!/usr/bin/env bash\\necho ran\\n' > /srv/other/script
    chmod 755 /srv/other/script
    ln -s /srv/other/script /srv/work/linked
    printf '#!/srv/other/script\\n' > /srv/work/through
    chmod 755 /srv/work/through
  `);
  const { client, sh } = await connect();
  for (const path of ['/srv/other/script', './linked', './through']) {
    const got = await sh(`${path} 2> /dev/null; echo $?`);
    assert.match(got.stdout, /^12[67]\n$/, path);
  }
  for (const path of ['/srv/other/script', '/srv/work/linked']) {
    assert.equal(await code(client.run([path], { cwd: '/' })), 'ENOENT', path);
    await assert.rejects(client.openTerminal([path], { cwd: '/' }), path);
  }
  assert.equal(await code(client.run(['bash', '-c', 'pwd'], { cwd: '/srv/other' })), 'ENOENT');
  const made = await client.run(['bash', '-c', 'pwd'], { cwd: '/srv/work/new/dir' });
  assert.equal(made.stdout, '/srv/work/new/dir\n');
  assert.equal(await code(client.run(['bash', '-c', 'pwd'], { cwd: '/srv/new' })), 'ENOENT');
  assert.equal((await sh('own')).stdout, 'ran\n');
  const few = await connect({ folders: ['/srv/work', '/usr', '/node_modules/@ai-ecoverse'] });
  assert.equal((await few.sh('own 2> /dev/null; echo $?')).stdout, '127\n');
  assert.equal(await code(few.client.run(['own'], { cwd: '/' })), 'ENOENT');
  assert.equal(await code(few.client.fs.readFile('/usr/bin/own')), 'ENOENT');
  const shown = await few.sh(
    'cat /usr/bin/own; cat < /usr/bin/own; cp /usr/bin/own copied; cat copied'
  );
  assert.equal(shown.stdout, '', shown.stderr);
});

test('processes keep the list after their parent and their connection are gone, on a terminal and through sudo', async (t) => {
  const { kernel, asked, root, connect, text, written } = await boot(t);
  const look = 'cat /srv/other/secret; ls /srv; id -u';
  const nothing = (uid) => `cat: /srv/other/secret: ${GONE}\nwork\n${uid}\n`;
  const { client, sh } = await connect();
  let shown = '';
  const terminal = await client.openTerminal(['bash', '-c', look], {
    cwd: '/srv/work',
    onData: (bytes) => (shown += new TextDecoder().decode(bytes)),
  });
  await terminal.exited;
  const uid = (await root('id -u cone')).trim();
  assert.equal(shown.replaceAll('\r', ''), nothing(uid));
  for (const route of [
    `bash -c '${look}'`,
    `( ( ${look} ) )`,
    `exec bash -c '${look}'`,
    `sudo bash -c '${look}'`,
    `sudo sudo -u cone sudo bash -c '${look}'`,
  ]) {
    const got = await sh(`exec 2>&1; ${route}`);
    assert.equal(got.stdout, nothing(route.startsWith('sudo') ? 0 : uid), route);
  }
  assert.match((await sh('sudo /srv/other/none')).stderr, /command not found/);
  assert.equal((await sh('sudo ls /srv/other/secret; sudo /srv/other/secret')).stdout, '');
  assert.deepEqual(asked[0].folders, FOLDERS);
  const replay = asked.find((request) => request.argv[0] === 'bash');
  const run = await kernel.sudoRun(replay, { stdout: '/tmp/replayed', stderr: '/tmp/replayed' });
  await run.ended;
  assert.equal(await text('/tmp/replayed'), nothing(0));
  const other = await connect({ user: 'root', folders: ['/srv/other', ...PROGRAMS] });
  await assert.rejects(other.client.sudoRun({ ...replay, folders: '/' }), { code: 'EINVAL' });
  await assert.rejects(other.client.sudoRun(replay), { code: 'EACCES' });
  const late = `until [ -e go ]; do sleep 0.05; done; { ${look}; echo end; } > late 2>&1`;
  assert.equal((await sh(`( ( ${late} ) & )`)).status, 0);
  await client.close();
  await kernel.writeFile('/srv/work/go', '');
  assert.equal(await written('/srv/work/late'), `${nothing(uid)}end\n`);
});

test('visudo and the notices of sudo tell only about policy files on the list, and sudo still follows all of them', async (t) => {
  const { root, connect } = await boot(t);
  await root(`
    printf 'Defaults unused\\n' >> /etc/sudoers
    printf 'Defaults timestamp_timeout=123\\nnot a rule\\nNOPASSWD cone Cmnd /usr/bin/id\\n' > /etc/sudoers.d/private
    printf 'nor this\\n' > /etc/sudoers.d/shared
    chmod 440 /etc/sudoers /etc/sudoers.d/*
  `);
  const all = ['/etc/sudoers', '/etc/sudoers.d/private', '/etc/sudoers.d/shared'];
  const count = (n) => new RegExp(`^sudo: ${n} policy lines? or files? (was|were) skipped`, 'm');
  for (const [folders, shown] of [
    [undefined, all],
    [['/etc'], all],
    [['/etc/sudoers'], ['/etc/sudoers']],
    [
      ['/etc/sudoers', '/etc/sudoers.d/shared'],
      ['/etc/sudoers', '/etc/sudoers.d/shared'],
    ],
    [[], []],
  ]) {
    const { sh } = await connect({
      user: 'root',
      folders: folders && [...folders, ...FOLDERS],
    });
    const named = (text) => all.filter((path) => new RegExp(`${path}:\\d`).test(text));
    const checked = await sh('visudo -c');
    const said = checked.stdout + checked.stderr;
    assert.deepEqual(named(said), shown, said);
    assert.equal(said.includes('timestamp_timeout=123'), shown.includes(all[1]), said);
    if (shown.length === 0) assert.equal(said, `visudo: /etc/sudoers: ${GONE}\n`);
    const ran = await sh('sudo id -u');
    assert.equal(ran.stdout, '0\n', ran.stderr);
    assert.deepEqual(named(ran.stderr), shown, ran.stderr);
    if (shown.length < all.length) assert.match(ran.stderr, count(all.length - shown.length));
    else assert.doesNotMatch(ran.stderr, count('\\d'));
  }
  const limited = await connect({ folders: ['/etc/sudoers', ...FOLDERS] });
  assert.equal((await limited.sh('sudo -n /usr/bin/id -u')).stdout, '0\n');
});

test('/proc, ps, traces and the mount list do not lead to or name what is off the list', async (t) => {
  const { kernel, root, connect } = await boot(t);
  await root('mkdir -p /mnt/a/in /mnt/b');
  for (const name of ['a', 'b'])
    await kernel.mount({ type: 'tmpfs', source: `from-${name}`, target: `/mnt/${name}` });
  await root('mkdir /mnt/a/in; echo there > /mnt/a/in/f; echo b > /mnt/b/f');
  const plain = await attachKernel(await kernel.connect({ user: 'cone' }));
  const sleeper = await plain.spawn(['bash', '-c', 'exec 5< secret; echo up; exec sleep 100'], {
    cwd: '/srv/other',
  });
  const { client, sh } = await connect({ folders: [...FOLDERS, '/mnt/a/in'] });
  const events = [];
  await client.trace('traced', (batch) => void events.push(...batch.events));
  const traced = await attachKernel(await kernel.connect({ user: 'cone', tag: 'traced' }));
  await root('cp /node_modules/@ai-ecoverse/wasm-coreutils/bin/coreutils* /srv/other/');
  await traced.run(['cat', '/srv/work/near'], { cwd: '/srv/other' });
  await traced.run(['/srv/other/coreutils', '--version'], { cwd: '/srv/other' });
  for (let i = 0; i < 200 && events.length < 4; i++) await delay(25);
  const images = events.filter(({ type }) => type === 'exec').map(({ exe }) => exe);
  assert.deepEqual(images, ['/node_modules/@ai-ecoverse/wasm-coreutils/bin/coreutils', undefined]);
  const entry = async () => (await client.ps()).find(({ pid }) => pid === sleeper.pid);
  for (let i = 0; i < 200 && (await entry())?.argv[0] !== 'sleep'; i++) await delay(25);
  assert.deepEqual((await entry()).cwd, { denied: true });
  const at = `/proc/${sleeper.pid}`;
  const got = await sh(`readlink ${at}/cwd; cat ${at}/cwd/secret ${at}/fd/5 ${at}/root/srv/top;
    cd ${at}/cwd && ls; ${at}/cwd/script; cat ${at}/root/srv/work/near; tr '\\0' ' ' < ${at}/cmdline`);
  assert.equal(got.stdout, 'inside\nsleep 100 ');
  await sleeper.signal('SIGKILL');
  const mounts = (await client.mounts()).map(({ source, target }) => [source, target]);
  assert.deepEqual(mounts, [['from-a', '/mnt/a']]);
  const listed = await sh('while read -r l; do echo "$l"; done < /proc/mounts');
  assert.match(listed.stdout, /^from-a \/mnt\/a tmpfs/m);
  assert.doesNotMatch(listed.stdout, /from-b|\/dev\/shm/);
  assert.equal(
    (await sh('ls /mnt /mnt/a; cat /mnt/a/in/f /mnt/b/f')).stdout,
    '/mnt:\na\n\n/mnt/a:\nin\nthere\n'
  );
  assert.equal((await sh('stat -f /mnt/b')).status, 1);
});

test('a watch reports only names on the list or above them', async (t) => {
  const { kernel, root, connect } = await boot(t);
  await program(
    kernel,
    'watcher',
    `export default async (ctx) => {
      const watch = ctx.fs.watch('/srv', { recursive: true }, ({ filename }) => ctx.write(1, filename + '\\n'));
      await ctx.write(1, 'up\\n');
      await new Promise((resolve) => setTimeout(resolve, 60_000));
      watch.close();
    }`
  );
  const { client } = await connect({ user: 'root' });
  const seen = [];
  await client.fs.watch(['/srv'], { recursive: true }, (change) => seen.push(...change.paths));
  for (const path of ['/srv/other', '/srv/work/outdir', '/etc/passwd'])
    assert.equal(await code(client.fs.watch([path], {}, () => {})), 'ENOENT', path);
  let said = '';
  const watcher = await client.spawn(['watcher'], {
    cwd: '/',
    onStdout: (chunk) => (said += new TextDecoder().decode(chunk)),
  });
  for (let i = 0; i < 400 && !said.includes('up'); i++) await delay(25);
  await root(
    'echo 1 > /srv/other/a; echo 1 > /srv/b; mv /srv/other/a /srv/work/c; mv /srv/work/c /srv/d'
  );
  await root('echo 1 > /srv/work/last');
  for (let i = 0; i < 400 && !(said.includes('last') && seen.includes('/srv/work/last')); i++)
    await delay(25);
  await watcher.signal('SIGKILL');
  assert.ok(seen.includes('/srv/work/last'), seen.join());
  assert.deepEqual(
    seen.filter((path) => !path.startsWith('/srv/work')),
    []
  );
  const names = said.trim().split('\n').slice(1);
  assert.ok(names.includes('work/last'), said);
  assert.deepEqual(
    names.filter((name) => !name.startsWith('work')),
    []
  );
});

test('a connection with a list leaves no job, no service and no mount, not even as root with those files on it', async (t) => {
  const { kernel, root, connect, text } = await boot(t);
  await root("printf '@daily echo kept\\n' | crontab -");
  const limited = await connect({ user: 'root', folders: ['/etc', '/var', ...FOLDERS] });
  const before = [await text('/etc/crontab'), await text('/etc/fstab')];
  const refused = 'crontab: not allowed: this connection has only folders\n';
  for (const args of ['-', '-l', '-r'])
    assert.deepEqual(
      await limited.sh(`echo '* * * * * id > /srv/top' | crontab ${args}`),
      { status: 1, stdout: '', stderr: refused },
      args
    );
  const direct = await limited.sh(`
    for at in /etc/crontab /etc/fstab /var/spool/cron/crontabs/root; do
      echo '* * * * * root id' >> $at; echo $?
      ln -s $at link; echo x > link; echo $?; rm link
      cp /srv/work/near $at; echo $?
    done 2> /dev/null
    mv /var/spool /srv/work/spool 2> /dev/null; echo $?`);
  assert.equal(direct.stdout, '1\n'.repeat(10), direct.stderr);
  for (const path of ['/etc/crontab', '/etc/fstab', '/var/spool/cron/crontabs/root'])
    assert.equal(await code(limited.client.fs.writeFile(path, 'x')), 'EACCES', path);
  assert.deepEqual([await text('/etc/crontab'), await text('/etc/fstab')], before);
  assert.equal(await root('crontab -l'), '@daily echo kept\n');
  for (const file of ['package.json', 'bin/mounttest.wasm']) {
    const fixture = new URL(`fixtures/mounttest/${file}`, import.meta.url);
    await kernel.writeFile(`/node_modules/mounttest/${file}`, await readFile(fixture));
  }
  for (const args of [
    ['mount', 'none', '/srv/work/in', 'tmpfs', '0', ''],
    ['umount', '/dev/shm', '0'],
  ]) {
    const got = await limited.client.run(['mounttest', ...args], { cwd: '/' });
    assert.notEqual(got.status, 0, got.stdout);
    assert.match(got.stdout + got.stderr, /EPERM|not permitted/i);
  }
  const { client } = limited;
  const mount = { type: 'tmpfs', source: 'none', target: '/srv/work/in' };
  assert.equal(await code(client.mount(mount)), 'EPERM');
  assert.equal(await code(client.umount('/dev/shm')), 'EPERM');
  let opened = 0;
  assert.equal(await code(client.serveCdp(() => void opened++)), 'EPERM');
  assert.equal(await code(client.serveFacade('link', () => void opened++)), 'EPERM');
  assert.equal(opened, 0);
  assert.deepEqual(await kernel.mounts(), []);
  assert.deepEqual(await client.ps(), []);
});

test('the list holds together with readonly and spawn: false, and leaves the other connections alone', async (t) => {
  const { root, connect } = await boot(t);
  const reader = await connect({ readonly: true });
  assert.equal(await code(reader.client.fs.readFile('/srv/work/near')), 'inside\n');
  for (const path of ['/srv/work/out', '/srv/other/secret', '/etc/passwd'])
    assert.equal(await code(reader.client.fs.readFile(path)), 'ENOENT', path);
  assert.equal(await code(reader.client.fs.readFile('/srv/work/locked/file')), 'EACCES');
  assert.equal(await code(reader.client.fs.writeFile('/srv/work/near', '')), 'EROFS');
  const files = await connect({ spawn: false });
  assert.equal(await code(files.client.run(['id'], { cwd: '/' })), 'EPERM');
  assert.equal(await code(files.client.fs.readFile('/srv/work/out')), 'ENOENT');
  const normal = await connect({ folders: undefined });
  assert.equal((await normal.sh('cat out; ls -d /tmp')).stdout, 'secret\n/tmp\n');
  assert.equal(await root('cat /srv/work/out'), 'secret\n');
});

test('the name of a folder does not widen the list when it becomes a link, now or for the next connection', async (t) => {
  const { root, connect } = await boot(t);
  await root('chown cone /srv');
  for (let i = 0; i < 2; i++) {
    const { sh } = await connect({
      folders: ['/srv/work', '/srv/later', '/srv/deep/er', ...PROGRAMS],
    });
    const got = await sh(
      'mkdir /srv/deep; ln -sfn /srv/other /srv/later; readlink /srv/later; ls /srv; ls /srv/later/; cat /srv/later/secret',
      { cwd: '/' }
    );
    assert.equal(got.stdout, '/srv/other\nlater\nwork\n', got.stderr);
  }
  const { sh } = await connect({ folders: ['/srv/alias', ...PROGRAMS] });
  const got = await sh('readlink /srv/alias; cat /srv/alias/near /srv/work/near', { cwd: '/' });
  assert.equal(got.stdout, '/srv/work\n', got.stderr);
});

const SWAPPER = `
import os
os.chdir('/srv/work')
while True:
    try:
        os.rename('a', 'b/a'); os.symlink('/srv/other', 'a'); os.unlink('a'); os.rename('b/a', 'a')
    except OSError: pass
`;

const RACER = `
import os
got = set()
def attempt(work):
    try: got.add(str(work()))
    except OSError: pass
for i in range(400):
    attempt(lambda: open('/srv/work/a/secret').read().strip())
    attempt(lambda: 'top' if 'fifo' in os.listdir('/srv/work/a') else 'fine')
    attempt(lambda: os.close(os.open('/srv/work/a/x%d' % i, os.O_CREAT | os.O_EXCL | os.O_WRONLY)))
    attempt(lambda: os.close(os.open('/srv/work/a/y%d' % i, os.O_CREAT | os.O_WRONLY)))
    attempt(lambda: os.mkdir('/srv/work/a/z%d' % i))
print(sorted(got - {'None'}))
`;

test('a folder swapped for a link while it is used never leads off the list', async (t) => {
  const { kernel, root, connect, outside } = await boot(t, { packages: ['wasix-python'] });
  await root(
    'mkdir /srv/work/a /srv/work/b; echo mine > /srv/work/a/secret; chown -R cone /srv/work/a /srv/work/b'
  );
  await kernel.writeFile('/srv/work/in/swap.py', SWAPPER);
  await kernel.writeFile('/srv/work/in/race.py', RACER);
  const before = await outside();
  const { client } = await connect();
  const swapper = await client.spawn(['python3', '/srv/work/in/swap.py'], { cwd: '/srv/work' });
  const racing = client.run(['python3', '/srv/work/in/race.py'], { cwd: '/srv/work' });
  const read = new Set();
  for (let i = 0; i < 400; i++) {
    read.add(await code(client.fs.readFile('/srv/work/a/secret')));
    await code(client.fs.writeFile(`/srv/work/a/k${i}`, 'x'));
    await code(client.fs.mkdir(`/srv/work/a/l${i}`));
  }
  const raced = await racing;
  await swapper.signal('SIGKILL');
  assert.equal(raced.stderr, '');
  assert.doesNotMatch(raced.stdout, /secret|top/);
  assert.equal(read.has('secret\n'), false);
  assert.ok(read.has('mine\n'));
  assert.equal(await outside(), before);
});

function watchedMeta() {
  const meta = new MemoryMeta();
  const get = meta.get.bind(meta);
  const watched = { meta, onRead: undefined };
  meta.get = async (paths) => {
    await watched.onRead?.(paths);
    return get(paths);
  };
  return watched;
}

const NAMER = `
import os, sys
for i in range(10):
    at = sys.argv[1] + '/'
    os.mkdir(at + 'd'); os.rename(at + 'd', at + 'e'); os.rmdir(at + 'e')
    os.symlink('t', at + 'l'); os.unlink(at + 'l')
`;

const JS_NAMER = `
export default async ({ argv, sync: { fs } }) => {
  for (let i = 0; i < 10; i++) {
    const at = argv[1] + '/';
    fs.writeFile(at + 'd', ''); fs.rename(at + 'd', at + 'e'); fs.unlink(at + 'e');
    fs.symlink('t', at + 'l'); fs.unlink(at + 'l');
  }
};
`;

for (const [name, options] of ROUTES) {
  test(`in a deep folder a change costs a connection with a list no more lookups than one without${name}`, {
    skip: options.blocking === 'async' && typeof WebAssembly.Suspending !== 'function',
  }, async (t) => {
    const watched = watchedMeta();
    const { kernel, root, connect } = await boot(t, {
      packages: ['wasix-python'],
      meta: watched.meta,
      ...options,
    });
    const deep = `/srv/work${'/deep'.repeat(20)}`;
    await root(`mkdir -p ${deep} && chown -R cone /srv/work/deep`);
    await kernel.writeFile('/srv/work/in/namer.py', NAMER);
    const changes = {
      client: async ({ fs }, at) => {
        for (let i = 0; i < 10; i++) {
          await fs.writeFile(`${at}/f`, 'new');
          await fs.writeFile(`${at}/f`, 'again');
          await fs.rename(`${at}/f`, `${at}/g`);
          await fs.symlink('g', `${at}/l`);
          await fs.rm(`${at}/l`);
          await fs.rm(`${at}/g`);
        }
      },
      python: (client, at) => client.run(['python3', '/srv/work/in/namer.py', at], { cwd: '/' }),
      coreutils: (client, at) =>
        client.run(['bash', '-c', `for i in {1..5}; do ln -s t ${at}/l; rm ${at}/l; done`], {
          cwd: '/',
        }),
    };
    if (options.blocking !== 'async') {
      await program(kernel, 'namer', JS_NAMER);
      changes.js = (client, at) => client.run(['namer', at], { cwd: '/' });
    }
    const cost = async (client, change, at) => {
      let reads = 0;
      watched.onRead = (paths) => {
        if (paths.some((path) => path.startsWith('/srv/work'))) reads++;
      };
      const ran = await change(client, at);
      watched.onRead = undefined;
      assert.equal(ran?.status ?? 0, 0, ran?.stderr);
      return reads;
    };
    const { client: limited } = await connect({ folders: [...FOLDERS, '/etc'] });
    const { client: normal } = await connect({ folders: undefined });
    const more = {};
    for (const [who, change] of Object.entries(changes)) {
      const [without, within] = [[], []];
      for (const [client, grown] of [
        [normal, without],
        [limited, within],
      ])
        for (const at of ['/srv/work', '/srv/work', deep])
          grown.push(await cost(client, change, at));
      more[who] = within[2] - within[1] - (without[2] - without[1]);
    }
    const costly = Object.entries(more).filter(([, lookups]) => lookups >= 40);
    assert.deepEqual(costly, [], 'lookups that 20 more folders add only with a list');
  });
}

const HOLDER = `
import sys
always = open(sys.argv[1], 'r+')
for path in sys.stdin:
    held = open(path.strip(), 'r+'); print('held', flush=True)
`;

const steppedTmpfs = (watched, top) => {
  const handlers = tmpfs();
  const stepped = Object.entries(handlers).map(([name, handler]) => [
    name,
    async (...args) => {
      await watched.onRead?.([`${top}${args[0]}`]);
      return handler(...args);
    },
  ]);
  return { handlers, stepped: Object.fromEntries(stepped) };
};

for (const [where, top] of [
  ['', '/srv'],
  [' on a mount', '/mnt/m'],
]) {
  test(`a folder or a name that becomes a link at any step of a change leads nothing off the list, not even a file open elsewhere${where}`, {
    timeout: 170_000,
  }, async (t) => {
    const watched = watchedMeta();
    const packages = ['wasix-python'];
    const { kernel, connect, text } = await boot(t, { packages, meta: watched.meta });
    for (const path of ['package.json', 'bin/copytest.wasm']) {
      const fixture = new URL(`fixtures/copytest/${path}`, import.meta.url);
      await kernel.writeFile(`/node_modules/copytest/${path}`, await readFile(fixture));
    }
    const { fs, openTerminal } = await attachKernel(await kernel.connect());
    const [work, other, a] = [`${top}/work`, `${top}/other`, `${top}/work/a`];
    const [aside, file, got, made] = [`${work}/aside`, `${a}/f`, `${work}/got`, `${a}/new`];
    let linked = () =>
      watched.meta.update(made, (entry) => ({
        ...entry,
        path: made,
        link: `${other}/new`,
        dir: a,
      }));
    if (where) {
      await fs.mkdir(top);
      const { handlers, stepped } = steppedTmpfs(watched, top);
      linked = () => handlers.symlink(`${other}/new`, '/work/a/new');
      const names = ['checkedMkdir', 'checkedCreate', 'symlinks', 'links', 'chmod', 'owners'];
      const capabilities = { ...Object.fromEntries(names.map((name) => [name, true])), attrTtl: 0 };
      const spec = { type: 'stepped', source: 'none', target: top };
      await kernel.mount(inProcessMount(spec, { handlers: stepped, capabilities }));
    }
    for (const path of [work, other]) await fs.mkdir(path);
    await fs.writeFile(`${other}/f`, 'secret\n');
    await fs.writeFile(`${work}/s`, 'mine');
    const left = async () => [await text(`${other}/f`), ...(await fs.readdir(other)).sort()];
    const before = await left();
    const { client } = await connect({ user: 'root', folders: [work, ...PROGRAMS] });
    let said = '';
    const holder = await openTerminal(['python3', '-c', HOLDER, `${other}/f`], {
      cwd: '/',
      onData: (bytes) => (said += new TextDecoder().decode(bytes)),
    });
    const hold = async (path) => {
      said = '';
      holder.write(`${path}\n`);
      for (let i = 0; i < 4000 && !said.includes('held'); i++) await delay(2);
    };
    await hold(`${work}/s`);
    const away = async () => {
      await fs.rename(a, aside);
      await fs.symlink(other, a);
    };
    const back = async () => {
      await fs.rm(a);
      await fs.rename(aside, a);
    };
    const changes = {
      remove: () => client.fs.rm(file),
      write: () => client.fs.writeFile(file, 'mine'),
      create: () => client.fs.writeFile(made, 'mine'),
      mkdir: () => client.fs.mkdir(made),
      symlink: () => client.fs.symlink('t', made),
      'rename from': () => client.fs.rename(file, got),
      'rename over': () => client.fs.rename(`${work}/s`, file),
      copy: () => client.run(['copytest', 'copy', file, got, '644', '0'], { cwd: '/' }),
    };
    const swaps = { away: [away], 'away and back': [away, back], linked: [linked] };
    const reached = [];
    const attempt = async (name, how, step) => {
      for (const path of [a, aside, got]) await code(fs.rm(path));
      await fs.mkdir(a);
      for (const path of [file, `${work}/s`, got]) await fs.writeFile(path, 'mine');
      if (name === 'remove' || name === 'rename over') await hold(file);
      let swapping = Promise.resolve();
      let seen = name === 'copy' ? Number.NEGATIVE_INFINITY : 0;
      watched.onRead = async (paths) => {
        if (seen < 0 && paths.includes(file)) seen = 0;
        const swap = swaps[how][++seen - step];
        if (!swap) return;
        const { onRead } = watched;
        watched.onRead = undefined;
        swapping = swapping.then(swap).catch(() => {});
        await Promise.race([swapping, delay(50)]);
        watched.onRead = onRead;
      };
      await code(changes[name]());
      watched.onRead = undefined;
      await swapping;
      const kept = isDeepStrictEqual(await left(), before);
      if (!kept || (await text(got))?.includes('secret')) {
        reached.push(`${name}, ${how} at step ${step}`);
        await code(fs.rm(`${other}/new`));
        await fs.writeFile(`${other}/f`, 'secret\n');
      }
      return seen >= step;
    };
    for (const name of Object.keys(changes))
      for (const how of Object.keys(swaps))
        for (let step = 1; await attempt(name, how, step); ) step++;
    holder.close();
    assert.deepEqual(reached, []);
  });
}

const MOVED = `
import os, time
def said(name, work):
    try: print(name, work(), flush=True)
    except OSError as e: print(name, e.strerror, flush=True)
os.chdir('/srv/work/sub')
f = open('f'); d = os.open('.', os.O_RDONLY)
said('here', lambda: os.listdir('.'))
while not os.path.exists('/srv/work/go'): time.sleep(0.02)
said('open', lambda: open('f').read())
said('list', lambda: os.listdir('.'))
said('at', lambda: os.open('f', os.O_RDONLY, dir_fd=d))
said('up', lambda: os.listdir('..'))
said('read', lambda: f.read().strip())
`;

test('a folder another user moves off the list is gone for its programs, and a file they had open stays open', async (t) => {
  const { kernel, root, connect } = await boot(t, { packages: ['wasix-python'] });
  await kernel.writeFile('/srv/work/in/moved.py', MOVED);
  await root('mkdir /srv/work/sub; echo still > /srv/work/sub/f');
  const { client } = await connect();
  let said = '';
  const moved = await client.spawn(['python3', '/srv/work/in/moved.py'], {
    cwd: '/',
    onStdout: (bytes) => (said += new TextDecoder().decode(bytes)),
  });
  for (let i = 0; i < 400 && !said.includes('here'); i++) await delay(25);
  await root('mv /srv/work/sub /srv/other/sub && touch /srv/work/go');
  await moved.ended;
  assert.deepEqual(said.trim().split('\n'), [
    "here ['f']",
    `open ${GONE}`,
    `list ${GONE}`,
    `at ${GONE}`,
    `up ${GONE}`,
    'read still',
  ]);
});

const OPENED = `
import fcntl, os, subprocess
def said(name, work):
    try: print(name, work())
    except OSError as e: print(name, e.strerror)
os.chdir('/srv/work/in')
f = open('open', 'w+'); f.write('one'); f.flush()
said('lock', lambda: fcntl.lockf(f, fcntl.LOCK_EX | fcntl.LOCK_NB))
said('flock', lambda: fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB))
d = os.open('.', os.O_RDONLY)
said('flock dir', lambda: fcntl.flock(d, fcntl.LOCK_SH | fcntl.LOCK_NB))
said('fchmod', lambda: os.fchmod(f.fileno(), 0o640))
said('utime', lambda: os.utime(f.fileno(), (5, 5)))
said('fchown', lambda: os.fchown(f.fileno(), os.getuid(), -1))
said('mode', lambda: oct(os.fstat(f.fileno()).st_mode))
os.set_inheritable(f.fileno(), True)
said('child', lambda: subprocess.run(['bash', '-c', 'echo two >&%d; cat /dev/fd/%d' % (f.fileno(), f.fileno())], pass_fds=[f.fileno()], capture_output=True, text=True).stdout.strip()[-3:])
os.rename('open', 'named'); os.write(f.fileno(), b'three')
said('renamed', lambda: open('named').read().replace('\\n', ' '))
os.unlink('named'); os.write(f.fileno(), b'four'); f.seek(0)
said('removed', lambda: f.read().replace('\\n', ' '))
said('gone', lambda: open('named').read())
said('statvfs', lambda: os.fstatvfs(d).f_bsize > 0)
said('sync', lambda: os.fsync(f.fileno()))
`;

const OPENER = `
const text = (bytes) => new TextDecoder().decode(bytes);
export default async function main(ctx) {
  const said = [];
  const say = async (name, work) => {
    try { said.push(name + ' ' + (await work())); } catch (e) { said.push(name + ' ' + e.code); }
  };
  const [dir, off] = ['/srv/work/in/', '/srv/work/outdir/'];
  const put = async (path, options) => {
    const file = await ctx.open(path, { write: true, create: true, ...options });
    await file.write(new TextEncoder().encode('put'));
    await file.close();
    return text(await ctx.fs.readFile(path));
  };
  for (const [name, at] of [['on', dir], ['off', off]]) {
    await say(name + ' create', () => put(at + 'a', {}));
    await say(name + ' again', () => put(at + 'a', { truncate: true }));
    await say(name + ' exclusive', () => put(at + 'b', { exclusive: true }));
    await say(name + ' append', () => put(at + 'b', { append: true }));
    await say(name + ' fifo', async () => (await ctx.fs.stat(at + 'fifo')).isFIFO?.() ?? 'fifo');
  }
  await ctx.fs.unlink(dir + 'a');
  await ctx.fs.unlink(dir + 'b');
  await ctx.write(1, said.join('\\n') + '\\n');
}
`;

for (const [name, options] of [
  ['', {}],
  [" with emscripten: 'kernel'", { emscripten: 'kernel' }],
]) {
  test(`an open file works on as in any other connection, renamed and removed too${name}`, async (t) => {
    const { kernel, root, connect, outside } = await boot(t, {
      packages: ['wasix-python'],
      ...options,
    });
    await kernel.writeFile('/srv/work/in/opened.py', OPENED);
    await program(kernel, 'opener', OPENER);
    await root('mkfifo /srv/work/in/fifo; chown cone /srv/work/in/fifo; chmod 755 /srv/other');
    const before = await outside();
    const limited = await connect();
    const script = `
      echo 1 > made; echo 2 >> made; exec 3< made 4>> made; echo 3 >&4; chmod 600 made
      ( echo 4 >&4; cat /dev/fd/3 ); mv made in/made; echo 5 >&4; cat in/made; rm in/made; echo 6 >&4
      exec 5<> in/fifo; echo through > /dev/fd/5; read -r line <&5; echo $line`;
    const said = async ({ client, sh }) => {
      const python = await client.run(['python3', '/srv/work/in/opened.py'], { cwd: '/' });
      const opener = await client.run(['opener'], { cwd: '/' });
      const shell = await sh(script);
      return [python, opener, shell].map(({ stdout, stderr }) => [
        stdout.trim().split('\n'),
        stderr,
      ]);
    };
    const got = await said(limited);
    assert.equal(await outside(), before);
    const [python, [opened, ...errors], shell] = got;
    const same = await said(await connect({ folders: undefined }));
    assert.deepEqual([python, shell], [same[0], same[2]]);
    const on = opened.filter((line) => line.startsWith('on '));
    assert.deepEqual([on, ...errors], [same[1][0].filter((line) => line.startsWith('on ')), '']);
    assert.deepEqual(
      opened.filter((line) => line.startsWith('off ')),
      ['create', 'again', 'exclusive', 'append', 'fifo'].map((what) => `off ${what} ENOENT`)
    );
    assert.ok(python[0].includes(`gone ${GONE}`), python.join('\n'));
    assert.equal(shell[0].at(-1), 'through', shell.join('\n'));
  });
}

test('protected folders, checked sources, the policy and interpreters stay within the list', async (t) => {
  const source = 'export const kept = 1;\n';
  const sum = createHash('sha256').update(source).digest('hex');
  const disk = memoryRoot();
  for (const [path, content] of [
    ['srv/work/kept/m.mjs', source],
    ['srv/work/kept/bad/m.mjs', 'changed'],
    ['srv/kept/m.mjs', source],
  ]) {
    const names = path.split('/');
    let dir = disk;
    for (const name of names.slice(0, -1))
      dir = await dir.getDirectoryHandle(name, { create: true });
    const writable = await (
      await dir.getFileHandle(names.at(-1), { create: true })
    ).createWritable();
    await writable.write(content);
    await writable.close();
  }
  const { kernel, root, connect } = await boot(t, {
    root: disk,
    protect: {
      paths: ['/srv/work/kept', '/srv/kept'],
      integrity: { lookup: async (path) => (path.endsWith('/m.mjs') ? sum : undefined) },
    },
  });
  await root('ln -s /srv/kept/m.mjs /srv/work/link.mjs');
  await program(
    kernel,
    'reader',
    `export default async (ctx) => {
      for (const path of ctx.argv.slice(1)) {
        const said = await Promise.resolve()
          .then(() => ctx.sync.fs.readFile(path))
          .then((bytes) => new TextDecoder().decode(bytes), (e) => e.code + '\\n');
        await ctx.write(1, said);
      }
    }`
  );
  for (const [name, command] of [
    ['rules', 'bash'],
    ['other/node_modules/rules', 'cat'],
  ]) {
    const binfmt = { [command]: { magic: name === 'rules' ? 'cafe' : 'beef', command } };
    await kernel.writeFile(
      `/node_modules/${name}/package.json`,
      JSON.stringify({ name, slicc: { binfmt } })
    );
  }
  const read =
    'reader kept/m.mjs kept/bad/m.mjs link.mjs /srv/kept/m.mjs; echo x > kept/new; ls /proc/sys/fs/binfmt_misc; visudo -c';
  const limited = await (await connect({ user: 'root' })).sh(read);
  const few = await connect({
    user: 'root',
    folders: ['/srv/work', '/usr', '/node_modules/@ai-ecoverse'],
  });
  const normal = await (await connect({ user: 'root', folders: undefined })).sh(read);
  assert.match(limited.stdout, new RegExp(`^${source}EACCES\nENOENT\nENOENT\n`));
  assert.match(normal.stdout, new RegExp(`^${source}EACCES\n${source}${source}`));
  for (const { stderr } of [limited, normal])
    assert.match(stderr, /kept\/new: Read-only file system/);
  assert.ok(limited.stderr.includes(`visudo: /etc/sudoers: ${GONE}\n`), limited.stderr);
  assert.doesNotMatch(normal.stderr, /visudo/);
  assert.match(limited.stdout, /^bash$/m);
  assert.doesNotMatch((await few.sh('ls /proc/sys/fs/binfmt_misc')).stdout, /^bash$/m);
});
