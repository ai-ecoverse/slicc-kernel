import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';

const MODES = [
  ['kernel', { emscripten: 'kernel' }],
  ['JSPI', { emscripten: 'kernel', blocking: 'async' }],
];
const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);

async function install(kernel, name) {
  const base = new URL(`${name}/`, modules);
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    const rel = relative(fileURLToPath(base), file);
    await kernel.writeFile(`/node_modules/@ai-ecoverse/${name}/${rel}`, await readFile(file));
  }
}

async function shell(t, options, extra = []) {
  const kernel = await createNodeKernel({ users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils', ...extra]) await install(kernel, name);
  await kernel.users.add({ name: 'cone' });
  return async (script, more = {}) => {
    const run = await kernel.run(['bash', '-c', `export PATH=/usr/bin:/bin\n${script}`], {
      user: 'cone',
      cwd: '/home/cone',
      ...more,
    });
    assert.equal(run.status, 0, run.stderr);
    return run;
  };
}

function sections(stdout) {
  const out = {};
  let key;
  for (const line of stdout.trimEnd().split('\n')) {
    const head = /^== (\S+)$/.exec(line);
    if (head) out[(key = head[1])] = [];
    else out[key].push(line);
  }
  return out;
}

function named(stat) {
  const [dev, ino] = stat.split(':');
  assert.equal(dev, '14', `${stat} is a pipe`);
  return `pipe:[${ino}]`;
}

const PIPELINE = `{ (exec readlink /proc/self/fd/3 /dev/fd/3 /proc/$BASHPID/fd/3 3>&1 > w.l); stat -L -c %d:%i /proc/self/fd/3 3>&1 > w.s; echo data; } |
{ (exec readlink /proc/self/fd/0 /dev/fd/0 /proc/$BASHPID/fd/0 /proc/self/fd/5 /dev/fd/5 /proc/self/fd/3 /dev/fd/3 5<&0 3>&1 > m.l); stat -L -c %d:%i /proc/self/fd/0 /proc/self/fd/5 /proc/self/fd/3 5<&0 3>&1 > m.s; cat; } |
{ exec 5<&0; readlink /proc/self/fd/0 /proc/self/fd/5 > e.l; exec 5<&-; readlink -v /proc/self/fd/5 2>> e.l; stat -c %d:%i - > e.s; stat -c '%F %s %a' /proc/self/fd/0 >> e.s; cat > e.d; }
for f in w.l w.s m.l m.s e.l e.s e.d; do echo "== $f"; cat $f; done`;

for (const [name, options] of MODES) {
  const skip = options.blocking !== undefined && typeof WebAssembly.Suspending !== 'function';

  test(`readlink of a pipe end names the inode fstat gives, for both ends and duplicates, and another pipe's differs, in ${name} mode`, {
    skip,
    timeout: 120000,
  }, async (t) => {
    const sh = await shell(t, options);
    const out = sections((await sh(PIPELINE)).stdout);
    const first = named(out['w.s'][0]);
    const [m0, m5, m3] = out['m.s'].map(named);
    const e0 = named(out['e.s'][0]);
    assert.equal(m0, first);
    assert.equal(m5, first);
    assert.notEqual(m3, first);
    assert.equal(e0, m3);
    assert.deepEqual(out['w.l'], [first, first, first]);
    assert.deepEqual(out['m.l'], [first, first, first, first, first, m3, m3]);
    assert.deepEqual(out['e.l'], [m3, m3, 'readlink: /proc/self/fd/5: Bad file descriptor']);
    assert.deepEqual(out['e.s'].slice(1), ['symbolic link 0 700']);
    assert.deepEqual(out['e.d'], ['data']);
  });

  test(`readlink of a pipe end costs one fd-info call in ${name} mode`, {
    skip,
    timeout: 120000,
  }, async (t) => {
    const sh = await shell(t, options);
    const count = async (n) => {
      let calls = 0;
      setTestSyscallHook(({ op }) => {
        if (op === 'fd-info') calls++;
      });
      try {
        const links = Array.from({ length: n }, () => '/proc/self/fd/0').join(' ');
        const run = await sh(`echo | readlink ${links}`);
        assert.equal(run.stdout.trim().split('\n').length, n);
      } finally {
        setTestSyscallHook(undefined);
      }
      return calls;
    };
    const one = await count(1);
    assert.equal(await count(5), one + 4);
  });

  test(`a pipe end reads the name a WASIX program on the same pipe reads, in ${name} mode`, {
    skip,
    timeout: 180000,
  }, async (t) => {
    const sh = await shell(t, options, ['wasix-python']);
    const run = await sh(
      `{ readlink /proc/self/fd/3 3>&1 > w.l; echo x; } | python3 -c 'import os; print(os.readlink("/proc/self/fd/0"), os.fstat(0).st_ino)'; cat w.l`
    );
    const [python, own] = run.stdout.trim().split('\n');
    const [link, ino] = python.split(' ');
    assert.equal(link, `pipe:[${ino}]`);
    assert.equal(own, link);
  });

  test(`stdin fed from bytes and descriptors that are no pipe keep their names, and captured output is named as the pipe it is, one for both after 2>&1, in ${name} mode`, {
    skip,
    timeout: 120000,
  }, async (t) => {
    const sh = await shell(t, options);
    const run = await sh(
      `echo data > f; mkfifo ff
exec 4< f 6< /dev/null 8> /dev/null
readlink -v /proc/self/fd/4 /proc/self/fd/6 /proc/self/fd/8 /proc/self/fd/9 /dev/fd/9 2>&1
cat ff > /dev/null &
{ readlink -v /proc/self/fd/8; stat -L -c '%F %d' /proc/self/fd/8; } 8> ff
wait
exec 5<&0
readlink -v /proc/self/fd/0 /proc/self/fd/1 /proc/self/fd/2 /dev/fd/0 /dev/stdin /proc/self/fd/5 2>&1
stat -L -c '%F %d' - /proc/self/fd/1 /proc/self/fd/2
stat -L -c 'pipe:[%i]' /proc/self/fd/1 /proc/self/fd/2 2>&1
cat`,
      { stdin: 'bytes in\n' }
    );
    const lines = run.stdout.trimEnd().split('\n');
    const [out, err] = lines.splice(-3, 2);
    assert.match(out, /^pipe:\[\d+\]$/);
    assert.equal(err, out);
    assert.deepEqual(lines, [
      '/home/cone/f',
      '/dev/null',
      '/dev/null',
      'readlink: /proc/self/fd/9: Bad file descriptor',
      'readlink: /dev/fd/9: Bad file descriptor',
      '/home/cone/ff',
      'fifo 1',
      'pipe:[0]',
      out,
      out,
      'pipe:[0]',
      '/proc/self/fd/0',
      'pipe:[5]',
      'fifo 1',
      'fifo 14',
      'fifo 14',
      'bytes in',
    ]);
  });
}
