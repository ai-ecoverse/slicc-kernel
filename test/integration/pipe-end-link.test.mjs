import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';

const fixture = new URL('./fixtures/pipelink/', import.meta.url);
const FILES = ['package.json', 'bin/pipelink', 'bin/pipelink.wasm'];
const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);

async function installPackage(kernel, name) {
  const base = new URL(`${name}/`, modules);
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    const rel = relative(fileURLToPath(base), file);
    await kernel.writeFile(`/node_modules/@ai-ecoverse/${name}/${rel}`, await readFile(file));
  }
}

async function boot(t, options, packages = []) {
  const kernel = await createNodeKernel({ users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  for (const file of FILES) {
    await kernel.writeFile(
      `/node_modules/pipelink/${file}`,
      await readFile(new URL(file, fixture))
    );
  }
  for (const name of packages) await installPackage(kernel, name);
  await kernel.users.add({ name: 'cone' });
  return kernel;
}

async function measured(t, kernel, argv, extra = {}) {
  const calls = { 'proc-fork': 0, 'proc-exec': 0, 'proc-spawn': 0, 'fd-info': 0 };
  setTestSyscallHook(({ op }) => {
    if (op in calls) calls[op]++;
  });
  t.after(() => setTestSyscallHook(undefined));
  const run = await kernel.run(argv, { user: 'cone', cwd: '/home/cone', ...extra });
  setTestSyscallHook(undefined);
  assert.equal(run.status, 0, run.stderr);
  const ends = new Map();
  const data = [];
  for (const line of run.stderr.trimEnd().split('\n')) {
    const end = /^(.+ \d+) (.+) \| (.+) \| (.+) \| (\S+) (\d+):(\d+)$/.exec(line);
    if (end) {
      const [, name, proc, dev, pid, type, st, ino] = end;
      ends.set(name, { names: [proc, dev, pid], type, dev: st, ino });
    } else data.push(line);
  }
  return { ends, data, calls, stdout: run.stdout };
}

function named(ends, name) {
  const end = ends.get(name);
  assert.ok(end, name);
  assert.equal(end.type, 'fifo', name);
  const link = `pipe:[${end.ino}]`;
  assert.deepEqual(end.names, [link, link, link], name);
  return link;
}

function sameName(ends, names) {
  const [first, ...rest] = names.map((name) => named(ends, name));
  for (const [i, other] of rest.entries()) assert.equal(other, first, names[i + 1]);
  return first;
}

test("the ends of a bash pipeline's pipes name each pipe's inode through /proc/self/fd, /dev/fd and /proc/<pid>/fd in glue mode", {
  timeout: 120000,
}, async (t) => {
  const kernel = await boot(t, {}, ['wasm-bash']);
  const run = await measured(t, kernel, [
    'bash',
    '-c',
    'pipelink show w 1 | pipelink show m 0 1 | pipelink show r 0',
  ]);
  assert.equal(run.calls['proc-fork'], 3, 'bash forks each command of the pipeline');
  assert.equal(run.calls['proc-exec'], 3, 'and each fork execs pipelink');
  const first = sameName(run.ends, ['w 1', 'm 0']);
  const second = sameName(run.ends, ['m 1', 'r 0']);
  assert.notEqual(first, second);
});

for (const how of ['fork', 'exec', 'spawn']) {
  test(`a pipe's ends passed through ${how} name the parent's pipe inode, also for a dup and an O_PATH reopen, in glue mode`, {
    timeout: 120000,
  }, async (t) => {
    const kernel = await boot(t, {});
    const run = await measured(t, kernel, ['pipelink', how]);
    assert.equal(run.calls['proc-fork'], how === 'fork' ? 1 : 0);
    assert.equal(run.calls['proc-exec'], how === 'exec' ? 1 : 0);
    if (how === 'spawn') assert.equal(run.calls['proc-spawn'], 1);
    const pipe = sameName(run.ends, [`${how} 7`, `${how} 8`, `${how} 3`, `${how} path 4`]);
    const other = named(run.ends, `${how} 9`);
    assert.notEqual(pipe, other);
    assert.equal(run.ends.get(`${how} 7`).ino, run.ends.get('self 7').ino);
    assert.equal(run.ends.get(`${how} 9`).ino, run.ends.get('self 9').ino);
    assert.deepEqual(run.data, [`${how} data x eof`]);
  });
}

test('a glue pipeline writer names its pipe as a WASIX reader of that pipe does', {
  timeout: 180000,
}, async (t) => {
  const kernel = await boot(t, {}, ['wasm-bash', 'wasix-python']);
  const run = await measured(t, kernel, [
    'bash',
    '-c',
    `pipelink show w 1 | python3 -c 'import os; print(os.readlink("/proc/self/fd/0"), os.fstat(0).st_ino)'`,
  ]);
  const [link, ino] = run.stdout.trim().split(' ');
  assert.equal(link, `pipe:[${ino}]`);
  assert.equal(named(run.ends, 'w 1'), link);
});

test('stdin fed from bytes and captured output keep the names the glue gives them', async (t) => {
  const kernel = await boot(t, {});
  const run = await measured(t, kernel, ['pipelink', 'show', 'b', '0', '1', '2'], {
    stdin: 'bytes in\n',
  });
  const names = ['b 0', 'b 1', 'b 2'].map((name) => named(run.ends, name));
  assert.equal(new Set(names).size, 3);
});

test("an inherited end's name costs at most one kernel lookup, at its first readlink, and none at startup", {
  timeout: 180000,
}, async (t) => {
  const kernel = await boot(t, {}, ['wasm-bash']);
  const lookups = async (count) => {
    const run = await measured(t, kernel, [
      'bash',
      '-c',
      `pipelink show w 1 | pipelink links ${count} 0`,
    ]);
    const link = named(run.ends, 'w 1');
    assert.deepEqual(run.data, [`links 0 ${count ? link : 'none'}`]);
    return run.calls['fd-info'];
  };
  const none = await lookups(0);
  const one = await lookups(1);
  const many = await lookups(32);
  assert.ok(one - none <= 1, `${one} after one readlink, ${none} without`);
  assert.equal(many, one);
});

for (const [name, options] of [
  ['kernel', { emscripten: 'kernel' }],
  ['JSPI', { emscripten: 'kernel', blocking: 'async' }],
]) {
  test(`a pipe's ends passed through fork keep their identity, data and end-of-file in ${name} mode`, {
    skip: !!options.blocking && typeof WebAssembly.Suspending !== 'function',
    timeout: 120000,
  }, async (t) => {
    const kernel = await boot(t, options);
    const run = await measured(t, kernel, ['pipelink', 'fork']);
    assert.equal(run.calls['proc-fork'], 1);
    const ino = (end) => run.ends.get(end).ino;
    for (const end of ['fork 8', 'fork 3', 'fork path 4', 'self 7'])
      assert.equal(ino(end), ino('fork 7'), end);
    assert.notEqual(ino('fork 9'), ino('fork 7'));
    assert.deepEqual(run.data, ['fork data x eof']);
  });
}
