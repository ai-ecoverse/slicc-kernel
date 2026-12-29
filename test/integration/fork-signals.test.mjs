import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';

const packages = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const fixtures = new URL('fixtures/', import.meta.url);
const NO_JSPI = typeof WebAssembly.Suspending !== 'function';

async function boot(t, options) {
  const kernel = await createNodeKernel(options);
  t.after(() => kernel.terminate());
  for (const [base, name, at] of [
    [packages, 'wasm-bash', '@ai-ecoverse/wasm-bash'],
    [fixtures, 'forksig', 'forksig'],
    [fixtures, 'rlimit', 'rlimit'],
  ]) {
    const root = fileURLToPath(new URL(`${name}/`, base));
    for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = join(entry.parentPath, entry.name);
      await kernel.writeFile(`/node_modules/${at}/${relative(root, file)}`, await readFile(file));
    }
  }
  return kernel;
}

async function signalled(t, kernel, argv, signals) {
  let parent;
  let child;
  let sent;
  t.after(() => setTestSyscallHook(undefined));
  setTestSyscallHook(async ({ pid }) => {
    parent ??= pid;
    if (pid === parent || child !== undefined) return;
    child = pid;
    const kill = signals.map((signal) => `kill -${signal} ${pid}`).join(' && ');
    sent = await kernel.run(['bash', '-c', kill], { cwd: '/tmp' });
  });
  const got = await kernel.run(argv, { cwd: '/tmp' });
  setTestSyscallHook(undefined);
  assert.deepEqual(sent, { status: 0, stdout: '', stderr: '' });
  return got;
}

for (const [route, argv, options] of [
  ['WASIX', ['forksig'], {}],
  ['a WASIX pthread', ['forksig', 'thread'], {}],
  ['WASIX on the async host', ['forksig'], { emscripten: 'kernel', blocking: 'async' }],
]) {
  test(`a child forked by ${route} keeps ignoring, catching and blocking signals from its first instruction, as on Linux (#2974)`, {
    timeout: 60_000,
    skip: options.blocking === 'async' && NO_JSPI,
  }, async (t) => {
    const kernel = await boot(t, options);
    assert.deepEqual(await signalled(t, kernel, argv, ['USR1', 'USR2', 'TERM']), {
      status: 0,
      stdout:
        'child: USR1 caught 1, USR2 ignored, TERM blocked and pending\nparent: exited 0, signal 0\n',
      stderr: '',
    });
  });
}

for (const [route, options] of [
  ['with its glue', { emscripten: 'glue' }],
  ['run by the kernel', { emscripten: 'kernel' }],
  ['on the async host', { emscripten: 'kernel', blocking: 'async' }],
]) {
  test(`a child forked by bash, ${route}, keeps ignoring signals from its first instruction, as on Linux (#2974)`, {
    timeout: 60_000,
    skip: options.blocking === 'async' && NO_JSPI,
  }, async (t) => {
    const kernel = await boot(t, options);
    const signals = ['USR1', 'XCPU', 'PIPE', 'TERM'];
    const script = `trap '' ${signals.join(' ')}; (exit 7); echo $?`;
    const got = await signalled(t, kernel, ['bash', '-c', script], signals);
    assert.deepEqual(got, { status: 0, stdout: '7\n', stderr: '' });
  });
}

for (const [route, options] of [
  ['the sync host', {}],
  ['the async host', { emscripten: 'kernel', blocking: 'async' }],
]) {
  test(`a WASIX program whose libc reports no dispositions keeps the signals it was started with ignored, forked or not, and hands them on, on ${route} (#2974)`, {
    timeout: 60_000,
    skip: options.blocking === 'async' && NO_JSPI,
  }, async (t) => {
    const kernel = await boot(t, options);
    const alive = `bash -c 'kill -USR1 $$; kill -XCPU $$; echo alive'`;
    const script = [
      "trap '' USR1 XCPU",
      'rlimit-wasix set 0 1 inf spinfor 1300; echo $?',
      'rlimit-wasix set 0 1 inf fork spinfor 1300',
      `rlimit-wasix exec ${alive}`,
      `rlimit-wasix spawn ${alive}`,
      `rlimit-wasix fork exec ${alive}`,
      'trap - XCPU',
      'rlimit-wasix set 0 1 inf busy > /dev/null; echo $?',
    ].join('\n');
    const got = await kernel.run(['bash', '-c', script], { cwd: '/tmp' });
    assert.equal(
      got.stdout,
      'set ok\n0\nset ok\nfork 0\nalive\nalive\nspawn 0\nalive\nfork 0\n152\n',
      got.stderr
    );
  });
}

async function interrupted(t, kernel, argv, by, at, signal) {
  const marked = new Set();
  const { promise: sent, resolve } = Promise.withResolvers();
  let due = true;
  t.after(() => setTestSyscallHook(undefined));
  setTestSyscallHook(async ({ pid, op, onBlock }) => {
    if (op === by) marked.add(pid);
    if (at === 'proc-wait' && marked.has(pid - 1) && !marked.has(pid)) await sent;
    if (op !== at || !marked.has(pid) || !due) return;
    due = false;
    const kill = () =>
      resolve(kernel.run(['bash', '-c', `kill -${signal} ${pid}`], { cwd: '/tmp' }));
    if (at === 'proc-wait') return onBlock(kill);
    kill();
    await sent;
  });
  const got = await kernel.run(argv, { cwd: '/tmp' });
  setTestSyscallHook(undefined);
  assert.deepEqual(await sent, { status: 0, stdout: '', stderr: '' });
  return got;
}

for (const [route, options] of [
  ['the sync host', {}],
  ['the async host', { emscripten: 'kernel', blocking: 'async' }],
]) {
  const row = { timeout: 60_000, skip: options.blocking === 'async' && NO_JSPI };

  test(
    `a signal a WASIX program was started with ignored ends neither its fork nor its waitpid, though its libc reports no dispositions, on ${route}`,
    row,
    async (t) => {
      const kernel = await boot(t, options);
      for (const [run, at, forks] of [
        ['get 7 fork spinfor 50', 'proc-fork', 1],
        ['get 7 fork spinfor 50', 'proc-wait', 1],
        ['fork get 7 fork spinfor 50', 'proc-wait', 2],
      ])
        for (const signal of ['XCPU', 'USR1']) {
          const argv = ['bash', '-c', `trap '' XCPU USR1; rlimit-wasix ${run}; echo $?`];
          const got = await interrupted(t, kernel, argv, 'proc-prlimit', at, signal);
          assert.match(
            got.stdout,
            new RegExp(`^get .*\\n(fork 0\\n){${forks}}0\\n$`),
            `${run}, ${signal} in ${at}`
          );
        }
    }
  );

  test(
    `a handler with SA_RESTART runs during a WASIX program's waitpid, which goes on waiting, as on Linux, on ${route}`,
    row,
    async (t) => {
      const kernel = await boot(t, options);
      assert.deepEqual(
        await interrupted(t, kernel, ['forksig'], 'proc-fork', 'proc-wait', 'USR1'),
        {
          status: 0,
          stdout:
            'child: USR1 caught 0, USR2 ignored, TERM blocked and not pending\nparent: exited 0, signal 0\n',
          stderr: '',
        }
      );
    }
  );
}
