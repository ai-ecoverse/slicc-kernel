import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import wabtInit from 'wabt';
import { createNodeKernel } from '../../dist/node.js';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const fixture = new URL('./fixtures/fdalias/', import.meta.url);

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

async function kernelWith(t, users) {
  const kernel = await createNodeKernel({ users });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  for (const file of ['package.json', 'bin/fdalias.wasm']) {
    await kernel.writeFile(`/node_modules/fdalias/${file}`, await readFile(new URL(file, fixture)));
  }
  const bash = (script) => kernel.run(['bash', '-c', script], { cwd: '/home' });
  return { kernel, bash };
}

for (const users of ['off', 'enforce']) {
  test(`a WASIX stat of /dev/stdin and /proc/self/fd/N describes the fd's object, users ${users} (#894)`, {
    timeout: 60_000,
  }, async (t) => {
    const { bash } = await kernelWith(t, users);
    assert.deepEqual(
      await bash('echo x | fdalias /dev/stdin /proc/self/fd/0 /dev/fd/0 /proc/self/fd/50'),
      {
        status: 0,
        stdout: [
          '/dev/stdin: stat fifo, lstat lnk, link /proc/self/fd/0',
          '/proc/self/fd/0: stat fifo, lstat lnk, link pipe:[',
          '/dev/fd/0: stat fifo, lstat lnk, link pipe:[',
          '/proc/self/fd/50: stat No such file or directory, lstat No such file or directory, link No such file or directory',
          '',
        ].join('\n'),
        stderr: '',
      }
    );
    assert.deepEqual(
      await bash(
        'echo hi > /tmp/f; fdalias /dev/stdin /proc/self/fd/0 < /tmp/f; fdalias cat /proc/self/fd/0 < /tmp/f; echo piped | fdalias cat /proc/self/fd/0; fdalias /dev/stdin < /dev/null'
      ),
      {
        status: 0,
        stdout: [
          '/dev/stdin: stat reg, lstat lnk, link /proc/self/fd/0',
          '/proc/self/fd/0: stat reg, lstat lnk, link /tmp/f',
          'read /proc/self/fd/0: hi',
          'read /proc/self/fd/0: piped',
          '/dev/stdin: stat chr, lstat lnk, link /proc/self/fd/0',
          '',
        ].join('\n'),
        stderr: '',
      }
    );
  });
}

for (const users of ['off', 'enforce']) {
  test(`a WASIX program's own open of a FIFO reads back as its path through /proc/self/fd/N, a pipe as pipe:[ino], users ${users} (#909)`, {
    timeout: 60_000,
  }, async (t) => {
    const { bash } = await kernelWith(t, users);
    assert.deepEqual(
      await bash('mkfifo /tmp/f; fdalias open /tmp/f; echo x | fdalias /proc/self/fd/0'),
      {
        status: 0,
        stdout: 'opened /tmp/f: link /tmp/f\n/proc/self/fd/0: stat fifo, lstat lnk, link pipe:[\n',
        stderr: '',
      }
    );
  });
}

test('on a terminal, /dev/stdin and /proc/self/fd/0 stat as a character device (#894)', {
  timeout: 60_000,
}, async (t) => {
  const { kernel } = await kernelWith(t, 'enforce');
  const term = await kernel.openTerminal(['fdalias', '/dev/stdin', '/proc/self/fd/0'], {
    cwd: '/',
  });
  let out = '';
  term.onData = (bytes) => {
    out += new TextDecoder().decode(bytes);
  };
  assert.equal(await term.exited, 0);
  assert.equal(
    out,
    '/dev/stdin: stat chr, lstat lnk, link /proc/self/fd/0\r\n/proc/self/fd/0: stat chr, lstat lnk, link /dev/tty\r\n'
  );
});

for (const users of ['off', 'enforce']) {
  test(`a trailing slash on a WASIX fd alias follows it to the directory it holds, as on Linux, and a descriptor that holds no directory is ENOTDIR, users ${users} (#1981)`, {
    timeout: 60_000,
  }, async (t) => {
    const { bash } = await kernelWith(t, users);
    const r = await bash(
      'mkdir -p /tmp/d && echo x > /tmp/f && fdalias /proc/self/fd/0/ /dev/fd/0/ /proc/self/fd/0 < /tmp/d && fdalias /proc/self/fd/0/ < /tmp/f'
    );
    assert.deepEqual(r, {
      status: 0,
      stdout: [
        '/proc/self/fd/0/: stat dir, lstat dir, link Invalid argument',
        '/dev/fd/0/: stat dir, lstat dir, link Invalid argument',
        '/proc/self/fd/0: stat dir, lstat lnk, link /tmp/d',
        '/proc/self/fd/0/: stat Not a directory, lstat Not a directory, link Not a directory',
        '',
      ].join('\n'),
      stderr: '',
    });
  });
}

const OWN = [
  'import errno, os, stat',
  'def t(label, fn):',
  '    try:',
  '        print(label, fn(), flush=True)',
  '    except OSError as e:',
  '        print(label, errno.errorcode.get(e.errno, e.errno), flush=True)',
  "kind = lambda m: 'dir' if stat.S_ISDIR(m) else 'link' if stat.S_ISLNK(m) else 'other'",
  'flags = os.O_RDONLY | os.O_DIRECTORY',
  "d, l, f = os.open('d', flags), os.open('ld', flags), os.open('file', os.O_RDONLY)",
  "alias = lambda n: f'/proc/self/fd/{n}/'",
  "t('lstat d', lambda: kind(os.lstat(alias(d)).st_mode))",
  "t('readlink d', lambda: os.readlink(alias(d)))",
  "t('lstat ld', lambda: kind(os.lstat(alias(l)).st_mode))",
  "t('readlink ld', lambda: os.readlink(alias(l)))",
  "t('lstat file', lambda: kind(os.lstat(alias(f)).st_mode))",
  "t('chmod d', lambda: os.chmod(alias(d), 0o750))",
  "t('mode d', lambda: oct(os.stat('d').st_mode & 0o777))",
  "os.rename('d', 'old')",
  "os.mkdir('d')",
  'def which(ns):',
  "    return [n for n in ('old', 'd') if os.stat(n).st_mtime_ns == ns]",
  "t('utime alias', lambda: os.utime(alias(d), ns=(1000000000, 1000000000)) or which(1000000000))",
  "t('utime fd', lambda: os.utime(d, ns=(2000000000, 2000000000)) or which(2000000000))",
].join('\n');

test('a WASIX program reaches through its own directory descriptor N with a trailing slash what the fd calls on N reach: a directory opened through a symlink is that directory, a file is ENOTDIR, and a chmod or utime through the alias lands where futimens(N) lands, as a user with users enforced (#1981 review)', {
  timeout: 300_000,
}, async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  const base = new URL('wasix-python/', modules);
  for (const entry of (await readdir(base, { recursive: true, withFileTypes: true })).filter((e) =>
    e.isFile()
  )) {
    const rel = relative(fileURLToPath(base), join(entry.parentPath, entry.name));
    if (/^lib\/libpython[^/]*\.a$/.test(rel)) continue;
    await kernel.writeFile(
      `/node_modules/@ai-ecoverse/wasix-python/${rel}`,
      await readFile(join(entry.parentPath, entry.name))
    );
  }
  await kernel.users.add({ name: 'cone' });
  const cone = { cwd: '/home/cone', user: 'cone' };
  const made = await kernel.run(
    ['bash', '-c', 'mkdir w w/d && cd w && ln -s d ld && echo f > file'],
    cone
  );
  assert.equal(made.status, 0, made.stderr);
  const r = await kernel.run(['python3', '-c', OWN], { ...cone, cwd: '/home/cone/w' });
  assert.deepEqual(
    r.stdout.trim().split('\n'),
    [
      'lstat d dir',
      'readlink d EINVAL',
      'lstat ld dir',
      'readlink ld EINVAL',
      'lstat file ENOTDIR',
      'chmod d None',
      'mode d 0o750',
      "utime alias ['d']",
      "utime fd ['d']",
    ],
    r.stderr
  );
  const orphan = [
    'import errno, os, stat',
    "os.unlink('file')",
    "os.mkdir('file')",
    'print(stat.S_ISREG(os.fstat(0).st_mode))',
    'try:',
    "    os.lstat('/proc/self/fd/0/')",
    "    print('not refused')",
    'except OSError as e:',
    '    print(errno.errorcode[e.errno])',
  ].join('\n');
  const replaced = await kernel.run(['bash', '-c', 'python3 -c "$1" < file', 'bash', orphan], {
    ...cone,
    cwd: '/home/cone/w',
  });
  assert.deepEqual(replaced, { status: 0, stdout: 'True\nENOTDIR\n', stderr: '' });
});

test('setting times through a slashed alias of a kernel-backed directory has the same effect as the fd call', async (t) => {
  const { kernel, bash } = await kernelWith(t, 'enforce');
  const wabt = await wabtInit();
  const wasi = 'wasi_snapshot_preview1';
  for (const which of ['fd', 'path']) {
    const path = which === 'path';
    const name = `time-${which}`;
    const wat = `(module
      (import "${wasi}" "${which}_filestat_set_times" (func $set (param ${path ? 'i32 i32 i32 i32' : 'i32'} i64 i64 i32) (result i32)))
      (import "${wasi}" "proc_exit" (func $exit (param i32)))
      (memory (export "memory") 1)
      (data (i32.const 0) "/dev/fd/0/")
      (func (export "_start") (call $exit (call $set
        ${path ? '(i32.const 3) (i32.const 0) (i32.const 0) (i32.const 10)' : '(i32.const 0)'}
        (i64.const 123000000000) (i64.const 123000000000) (i32.const 5)))))`;
    const mod = wabt.parseWat(name, wat);
    await kernel.writeFile(`/node_modules/${name}/main.wasm`, mod.toBinary({}).buffer);
    mod.destroy();
    await kernel.writeFile(
      `/node_modules/${name}/package.json`,
      JSON.stringify({ slicc: { abi: 'wasi', commands: { [name]: { wasm: 'main.wasm' } } } })
    );
  }
  const result = await bash(
    'mkdir d && touch -d @10 d && time-fd < d && stat -c %Y d && touch -d @10 d && time-path < d && stat -c %Y d'
  );
  assert.equal(result.status, 0, result.stderr);
  const [fd, alias] = result.stdout.trim().split('\n');
  assert.ok(fd === '10' || fd === '123', result.stdout);
  assert.equal(alias, fd);
});
