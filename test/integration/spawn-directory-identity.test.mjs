import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import wabt from 'wabt';
import { attachKernel, createNodeKernel } from '../../dist/node.js';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const fixture = new URL('./fixtures/dirspawn/', import.meta.url);
const TIMEOUT = 300_000;
const MODES = [
  ['glue', { emscripten: 'glue' }],
  ['kernel', { emscripten: 'kernel' }],
  ['JSPI', { emscripten: 'kernel', blocking: 'async' }],
];
const skip = (mode) => mode === 'JSPI' && typeof WebAssembly.Suspending !== 'function';

const SHOW = `(module
  (import "wasi_snapshot_preview1" "fd_filestat_get" (func $stat (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  WASIX
  (memory (export "memory") 1)
  (global $at (mut i32) (i32.const 1024))
  (func $put (param $c i32)
    (i32.store8 (global.get $at) (local.get $c))
    (global.set $at (i32.add (global.get $at) (i32.const 1))))
  (func $num (param $v i64) (local $s i32) (local $e i32) (local $t i32)
    (local.set $s (global.get $at))
    (loop $digits
      (call $put (i32.add (i32.const 48) (i32.wrap_i64 (i64.rem_u (local.get $v) (i64.const 10)))))
      (local.set $v (i64.div_u (local.get $v) (i64.const 10)))
      (br_if $digits (i64.ne (local.get $v) (i64.const 0))))
    (local.set $e (i32.sub (global.get $at) (i32.const 1)))
    (block $done (loop $swap
      (br_if $done (i32.ge_u (local.get $s) (local.get $e)))
      (local.set $t (i32.load8_u (local.get $s)))
      (i32.store8 (local.get $s) (i32.load8_u (local.get $e)))
      (i32.store8 (local.get $e) (local.get $t))
      (local.set $s (i32.add (local.get $s) (i32.const 1)))
      (local.set $e (i32.sub (local.get $e) (i32.const 1)))
      (br $swap))))
  (func $show (param $fd i32) (local $r i32)
    (local.set $r (call $stat (local.get $fd) (i32.const 0)))
    (if (local.get $r)
      (then (call $put (i32.const 69)) (call $num (i64.extend_i32_u (local.get $r))))
      (else
        (if (i32.ne (i32.load8_u offset=16 (i32.const 0)) (i32.const 3))
          (then (call $put (i32.const 33))))
        (call $num (i64.load (i32.const 0)))
        (call $put (i32.const 32))
        (call $num (i64.load offset=8 (i32.const 0)))
        (call $put (i32.const 32))
        (call $num (i64.load offset=24 (i32.const 0)))))
    (call $put (i32.const 10)))
  (func (export "_start")
    (call $show (i32.const 0))
    (call $show (i32.const 80))
    (i32.store (i32.const 512) (i32.const 1024))
    (i32.store (i32.const 516) (i32.sub (global.get $at) (i32.const 1024)))
    (drop (call $write (i32.const 1) (i32.const 512) (i32.const 1) (i32.const 520)))))`;

const RELAY = `export default async function main(ctx) {
  for (const argv of [['/usr/bin/dirspawn', 'show', '0', '80'], ['/tmp/wshow.wasm']]) {
    const child = await ctx.spawn({ argv, fds: { 80: 80 } });
    if ((await child.wait()).status !== 0) throw new Error(argv[0]);
  }
}`;

async function install(kernel, name) {
  const base = new URL(`${name}/`, modules);
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    const rel = relative(fileURLToPath(base), file);
    if (/^lib\/libpython[^/]*\.a$/.test(rel)) continue;
    await kernel.writeFile(`/node_modules/@ai-ecoverse/${name}/${rel}`, await readFile(file));
  }
}

async function booted(t, options) {
  const kernel = await createNodeKernel({ ...options, users: 'enforce' });
  t.after(() => kernel.terminate());
  await kernel.users.add({ name: 'cone' });
  await kernel.users.add({ name: 'bee' });
  for (const name of ['wasm-bash', 'wasm-coreutils', 'wasix-python']) await install(kernel, name);
  for (const file of ['package.json', 'bin/dirspawn', 'bin/dirspawn.wasm']) {
    await kernel.writeFile(
      `/node_modules/dirspawn/${file}`,
      await readFile(new URL(file, fixture))
    );
  }
  const tools = await wabt();
  const wasix = '(import "wasix_32v1" "proc_id" (func $pid (param i32) (result i32)))';
  for (const [name, imports] of [
    ['wshow', ''],
    ['xshow', wasix],
  ]) {
    const mod = tools.parseWat(`${name}.wat`, SHOW.replace('WASIX', imports));
    await kernel.writeFile(`/tmp/${name}.wasm`, mod.toBinary({}).buffer, { mode: 0o755 });
    mod.destroy();
  }
  const js = { name: 'jsrelay', slicc: { commands: { jsrelay: { abi: 'js', module: 'r.mjs' } } } };
  await kernel.writeFile('/node_modules/jsrelay/package.json', JSON.stringify(js));
  await kernel.writeFile('/node_modules/jsrelay/r.mjs', RELAY);
  const bee = await attachKernel(await kernel.connect({ user: 'bee' }));
  return { kernel, bee };
}

const SWAPS = {
  rename: async (bee, dir) => {
    await bee.fs.rename(dir, `${dir}.moved`);
    await bee.fs.symlink('/etc', dir);
  },
  replace: async (bee, dir) => {
    await bee.fs.rm(dir);
    await bee.fs.mkdir(dir);
  },
};

const LINKS = { rename: 1, replace: 0 };

const awaitGo = (dir) => `until [ -e ${dir}.go ]; do sleep 0.05; done`;

async function swapped(kernel, bee, dir, swap, argv, user) {
  let out = '';
  const ready = Promise.withResolvers();
  const ran = kernel.run(argv, {
    cwd: '/tmp',
    user,
    onStdout: (text) => {
      out += text;
      if (out.includes('ready\n')) ready.resolve();
    },
  });
  await Promise.race([ready.promise, ran]);
  await SWAPS[swap](bee, dir);
  await kernel.writeFile(`${dir}.go`, '');
  return ran;
}

function original(stdout, links, count) {
  const [dev, ino] = stdout.split(' ');
  return `${dev} ${ino} 1\nready\n${`${dev} ${ino} ${links}\n`.repeat(count)}`;
}

const CHILDREN = ['dirspawn show 0 80', '/tmp/wshow.wasm', '/tmp/xshow.wasm'];

const children = (mode) => (mode === 'JSPI' ? CHILDREN : [...CHILDREN, 'jsrelay']);

const shown = (text) =>
  text
    .split('\n')
    .map((line) => (/^[!E]/.test(line) ? line : line.split(' ').slice(1).join(' ')))
    .join('\n');

for (const [mode, options] of MODES) {
  for (const user of ['root', 'cone']) {
    test(`a directory a ${mode} shell run by ${user} holds on stdin and fd 80 reaches each spawned and exec'd child as itself after another user swaps its name (#2370)`, {
      timeout: TIMEOUT,
      skip: skip(mode),
    }, async (t) => {
      const { kernel, bee } = await booted(t, options);
      for (const swap of ['rename', 'replace']) {
        const dir = `/tmp/${swap}`;
        await bee.fs.mkdir(dir);
        const script = [
          `exec 0<${dir} 80<&0`,
          'dirspawn show 0',
          'echo ready',
          awaitGo(dir),
          ...children(mode).flatMap((child) => [child, `/bin/bash -c "exec ${child}"`]),
        ].join('\n');
        const r = await swapped(kernel, bee, dir, swap, ['bash', '-c', script], user);
        const lines = mode === 'JSPI' ? 12 : 20;
        assert.deepEqual(r, {
          status: 0,
          stdout: original(r.stdout, LINKS[swap], lines),
          stderr: '',
        });
      }
    });
  }

  test(`a WASIX parent hands a removed directory to ${mode} children through dup2 file actions, plain inheritance and exec, and keeps close-on-exec slots closed (#2370)`, {
    timeout: TIMEOUT,
    skip: skip(mode),
  }, async (t) => {
    const { kernel, bee } = await booted(t, options);
    const dir = '/tmp/replace';
    await bee.fs.mkdir(dir);
    const parent = `import os, time
d = os.open('${dir}', os.O_RDONLY | os.O_DIRECTORY)
s = os.fstat(d)
print(s.st_dev, s.st_ino, 1)
print('ready', flush=True)
while not os.path.exists('${dir}.go'):
    time.sleep(0.05)
children = [['/usr/bin/dirspawn', 'show', '0', '80'], ['/tmp/wshow.wasm'], ['/tmp/xshow.wasm']]
def run(argv, actions=()):
    pid = os.posix_spawn(argv[0], argv, os.environ, file_actions=list(actions))
    assert os.waitpid(pid, 0)[1] == 0, argv
for argv in children:
    run(argv, [(os.POSIX_SPAWN_DUP2, d, 0), (os.POSIX_SPAWN_DUP2, d, 80)])
os.dup2(d, 0)
os.dup2(d, 80)
os.set_inheritable(80, True)
for argv in children:
    run(argv)
os.dup2(d, 81)
os.set_inheritable(81, False)
os.set_inheritable(2, False)
run(['/usr/bin/dirspawn', 'show', '81', '2'])
os.execv(children[0][0], children[0])`;
    const r = await swapped(kernel, bee, dir, 'replace', ['python3', '-c', parent], 'cone');
    const [dev, ino] = r.stdout.split(' ');
    const seen = `${dev} ${ino} 0\n`;
    const stdout = `${dev} ${ino} 1\nready\n${seen.repeat(12)}E8\nE8\n${seen.repeat(2)}`;
    assert.deepEqual(r, { status: 0, stdout, stderr: '' });
  });

  test(`a ${mode} program hands a removed directory to its child through dup2 file actions, plain inheritance and exec (#2370)`, {
    timeout: TIMEOUT,
    skip: skip(mode),
  }, async (t) => {
    const { kernel, bee } = await booted(t, options);
    const dir = '/tmp/replace';
    await bee.fs.mkdir(dir);
    const argv = ['dirspawn', 'actions', dir, '/usr/bin/dirspawn', 'show', '0', '80'];
    const r = await swapped(kernel, bee, dir, 'replace', argv, 'cone');
    const [, dev, ino] = r.stdout.split(/[ \n]/);
    const stdout = `P ${dev} ${ino}\nready\n${`${dev} ${ino} 0\n`.repeat(6)}`;
    assert.deepEqual(r, { status: 0, stdout, stderr: '' });
  });

  test(`a ${mode} program's close-on-exec descriptors, stdio among them, stay closed in what it spawns and execs (#2370)`, {
    timeout: TIMEOUT,
    skip: skip(mode),
  }, async (t) => {
    const { kernel } = await booted(t, options);
    const script = [
      'mkdir /tmp/c && exec 0</tmp/c 80<&0 81<&0',
      'dirspawn show 0',
      'dirspawn cloexec 81 /usr/bin/dirspawn show 80 81',
      'dirspawn cloexec 0 /usr/bin/dirspawn show 0 80',
      'dirspawn cloexec 2 /usr/bin/dirspawn show 2',
      '{ dirspawn show 0 10; } 0</dev/null',
    ].join('\n');
    const r = await kernel.run(['bash', '-c', script], { cwd: '/tmp', user: 'cone' });
    const lines = r.stdout.split('\n');
    const [held] = lines;
    const stdout = [
      held,
      ...[held, 'E8', held, 'E8'],
      ...['E8', held, 'E8', held],
      ...['E8', 'E8'],
      lines.at(-3),
      'E8',
      '',
    ].join('\n');
    assert.deepEqual(r, { status: 0, stdout, stderr: '' });
    assert.match(lines.at(-3), /^!/);
  });

  test(`a ${mode} shell's closed stdio stays closed in the commands it runs, as on Linux (#2370)`, {
    timeout: TIMEOUT,
    skip: skip(mode),
  }, async (t) => {
    const { kernel } = await booted(t, options);
    const run = (script) => kernel.run(['bash', '-c', script], { cwd: '/tmp', stdin: 'input\n' });
    assert.deepEqual(await run('/bin/echo hi; echo rc=$?'), {
      status: 0,
      stdout: 'hi\nrc=0\n',
      stderr: '',
    });
    assert.deepEqual(await run('/bin/echo hi >&-; echo rc=$?'), {
      status: 0,
      stdout: 'rc=1\n',
      stderr: 'echo: write error\n',
    });
    assert.deepEqual(await run('exec /bin/echo hi >&-'), {
      status: 1,
      stdout: '',
      stderr: 'echo: write error\n',
    });
    assert.deepEqual(await run('/tmp/wshow.wasm <&-; /tmp/xshow.wasm <&-; echo rc=$?'), {
      status: 0,
      stdout: 'E8\nE8\nE8\nE8\nrc=0\n',
      stderr: '',
    });
    assert.deepEqual(await run('/bin/cat <&-; echo rc=$?'), {
      status: 0,
      stdout: 'rc=1\n',
      stderr: 'cat: -: Bad file descriptor\ncat: closing standard input: Bad file descriptor\n',
    });
  });

  test(`kernel-generated directories a ${mode} shell or WASIX parent holds on stdio or fd 80 still reach its children by name (#2370)`, {
    timeout: TIMEOUT,
    skip: skip(mode),
  }, async (t) => {
    const { kernel } = await booted(t, options);
    const named = "stat -L -c '%d %i %h' /sys/class /dev/shm";
    const script = [
      named,
      'dirspawn show 0 80 0</sys/class 80</dev/shm',
      '/tmp/wshow.wasm 0</sys/class 80</dev/shm',
    ].join('\n');
    const r = await kernel.run(['bash', '-c', script], { cwd: '/tmp', user: 'cone' });
    const want = shown(r.stdout.split('\n').slice(0, 2).join('\n'));
    assert.deepEqual(
      { ...r, stdout: shown(r.stdout) },
      {
        status: 0,
        stdout: `${want}\n`.repeat(3),
        stderr: '',
      }
    );
    const parent = `import os
for fd, path in ((0, '/sys/class'), (80, '/dev/shm')):
    os.dup2(os.open(path, os.O_RDONLY | os.O_DIRECTORY), fd)
os.set_inheritable(80, True)
for argv in (['/usr/bin/dirspawn', 'show', '0', '80'], ['/tmp/wshow.wasm']):
    assert os.waitpid(os.posix_spawn(argv[0], argv, os.environ), 0)[1] == 0`;
    const py = await kernel.run(['python3', '-c', parent], { cwd: '/tmp', user: 'cone' });
    assert.deepEqual(
      { ...py, stdout: shown(py.stdout) },
      {
        status: 0,
        stdout: `${want}\n`.repeat(2),
        stderr: '',
      }
    );
  });
}
