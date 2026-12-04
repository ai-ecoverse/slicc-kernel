import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';

const MODES = [
  ['glue', {}],
  ['kernel', { emscripten: 'kernel' }],
  ['JSPI', { emscripten: 'kernel', blocking: 'async' }],
];
const fixture = new URL('./fixtures/pipeend/', import.meta.url);
const FILES = ['package.json', 'bin/pipeend', 'bin/pipeend.wasm'];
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
    await kernel.writeFile(`/node_modules/pipeend/${file}`, await readFile(new URL(file, fixture)));
  }
  for (const name of packages) await installPackage(kernel, name);
  await kernel.users.add({ name: 'cone' });
  return kernel;
}

async function measured(t, kernel, argv, extra = {}) {
  const calls = { 'proc-fork': 0, 'proc-exec': 0, 'proc-spawn': 0 };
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
    const end = /^(\S+ \d+) (.+) \/ (.+) \/ (.+)$/.exec(line);
    if (end) ends.set(end[1], { own: end[2], proc: end[3], dev: end[4] });
    else data.push(line);
  }
  return { ends, data, calls, stdout: run.stdout };
}

function identity(ends, name, glue) {
  const end = ends.get(name);
  assert.ok(end, name);
  assert.match(end.own, /^fifo \d+:\d+$/, name);
  assert.equal(end.dev, end.own, `${name} through /dev/fd`);
  if (glue || Number(name.split(' ')[1]) > 2)
    assert.equal(end.proc, end.own, `${name} through /proc/self/fd`);
  return end.own;
}

function sameAs(ends, names, glue) {
  const [first, ...rest] = names.map((name) => identity(ends, name, glue));
  for (const [i, other] of rest.entries()) assert.equal(other, first, names[i + 1]);
  return first;
}

for (const [name, options] of MODES) {
  const skip = options.blocking !== undefined && typeof WebAssembly.Suspending !== 'function';
  const glue = options.emscripten === undefined;

  test(`the ends of a bash pipeline's pipes report each pipe's st_dev and st_ino, also through an O_PATH reopen, in ${name} mode`, {
    skip,
    timeout: 120000,
  }, async (t) => {
    const kernel = await boot(t, options, ['wasm-bash']);
    const run = await measured(t, kernel, [
      'bash',
      '-c',
      'pipeend write w | pipeend relay m | pipeend read r',
    ]);
    assert.equal(run.calls['proc-fork'], 3, 'bash forks each command of the pipeline');
    assert.equal(run.calls['proc-exec'], 3, 'and each fork execs pipeend');
    const first = sameAs(run.ends, ['w 1', 'm 0'], glue);
    const second = sameAs(run.ends, ['m 1', 'r 0'], glue);
    assert.notEqual(first, second);
    assert.deepEqual(run.data, ['r data through the pipe']);
  });

  for (const how of ['fork', 'exec', 'spawn']) {
    test(`a pipe's ends passed through ${how} report the parent's pipe st_dev and st_ino, also through an O_PATH reopen, in ${name} mode`, {
      skip,
      timeout: 120000,
    }, async (t) => {
      const kernel = await boot(t, options);
      const run = await measured(t, kernel, ['pipeend', 'parent', how]);
      assert.equal(run.calls['proc-fork'], how === 'fork' ? 1 : 0);
      assert.equal(run.calls['proc-exec'], how === 'exec' ? 1 : 0);
      if (how === 'spawn') assert.equal(run.calls['proc-spawn'], 1);
      const ends = [`${how} 0`, `${how} 7`, `${how} 3`];
      const parent = how === 'exec' ? [] : ['after 0'];
      const pipe = sameAs(run.ends, ['parent 0', 'parent 7', ...ends, ...parent], glue);
      const others = how === 'exec' ? [] : ['after 8'];
      const other = sameAs(run.ends, ['parent 8', `${how} 8`, ...others], glue);
      assert.notEqual(pipe, other);
      assert.deepEqual(run.data, [`${how} data x eof`]);
    });
  }

  test(`an end on stdin the kernel feeds from bytes still reads them in ${name} mode`, {
    skip,
  }, async (t) => {
    const kernel = await boot(t, options);
    const run = await measured(t, kernel, ['pipeend', 'read', 'b'], { stdin: 'bytes in\n' });
    assert.match(run.ends.get('b 0').own, /^fifo \d+:\d+$/);
    assert.match(run.ends.get('b 0').dev, /^fifo \d+:\d+$/);
    assert.deepEqual(run.data, ['b data bytes in']);
  });
}

test('a glue pipeline writer reports the st_dev and st_ino a WASIX reader of its pipe sees', {
  timeout: 180000,
}, async (t) => {
  const kernel = await boot(t, {}, ['wasm-bash', 'wasix-python']);
  const run = await measured(t, kernel, [
    'bash',
    '-c',
    'pipeend write w | python3 -c "import os; s = os.fstat(0); print(s.st_dev, s.st_ino)"',
  ]);
  const [dev, ino] = run.stdout.trim().split(' ');
  assert.equal(identity(run.ends, 'w 1', true), `fifo ${dev}:${ino}`);
});
