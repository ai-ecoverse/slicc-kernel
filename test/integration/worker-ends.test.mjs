import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const JSPI = typeof WebAssembly.Suspending === 'function';
const script = fileURLToPath(new URL('worker-ends-run.mjs', import.meta.url));

function run(args, ms = 60_000) {
  const child = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', script, ...args],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  const out = { stdout: '', stderr: '' };
  for (const name of ['stdout', 'stderr'])
    child[name].setEncoding('utf8').on('data', (text) => {
      out[name] += text;
    });
  const late = setTimeout(() => child.kill('SIGKILL'), ms);
  return new Promise((resolve) => {
    child.on('close', (code, signal) => {
      clearTimeout(late);
      resolve({ code, signal, ...out });
    });
  });
}

function told({ stdout, stderr }) {
  assert.notEqual(stdout, '', stderr);
  return JSON.parse(stdout);
}

const ROUTES = [
  ['killspin', 'glue/sync', 'a WASI program', true],
  ['python3', 'glue/sync', 'a WASIX program with a pthread', false],
  ['bash', 'glue/sync', 'an Emscripten program with its glue', false],
  ['bash', 'kernel/sync', "an Emscripten program with emscripten: 'kernel'", false],
  ['rejects', 'glue/sync', 'a JS program', true],
  ['killspin', 'kernel/async', 'a WASI program on the async host', true],
  ['bash', 'kernel/async', 'an Emscripten program on the async host', false],
];
const NO_JSPI = JSPI ? false : 'this Node has no WebAssembly.Suspending (JSPI)';
const KILLED = { status: 137, signal: 'SIGKILL' };

for (const [name, host, what, always] of ROUTES) {
  const async = host.endsWith('/async');
  const how = { timeout: 90_000, skip: async ? NO_JSPI : false };

  test(
    `${what} that is killed is over only once its worker has ended, also when Node loses the first stop (#3097)`,
    how,
    async () => {
      const result = await run(['lost', name, host, '1']);
      const { ended, running } = told(result);
      assert.deepEqual({ ended, running }, { ended: KILLED, running: 0 });
      assert.deepEqual([result.code, result.stderr], [0, '']);
    }
  );

  if (!always) continue;
  if (!async)
    test(
      `${what} whose worker never stops is named in a warning and doesn't keep Node alive (#3097)`,
      how,
      async () => {
        const result = await run(['lost', name, host, '1000']);
        assert.match(
          result.stderr,
          new RegExp(
            `^\\(node:\\d+\\) \\[SLICC_WORKER_STAYS\\] SliccKernelWarning: the worker of ${name} \\(pid \\d+\\) still runs, \\d+ s after it was told to stop\\n`
          )
        );
        assert.deepEqual(told(result), { ended: KILLED, running: 1, stops: 5 });
        assert.equal(result.code, 0);
      }
    );
  else
    test(
      `${what} waits at its next call once it is killed, so its worker ends even when Node loses every stop (#3097)`,
      how,
      async () => {
        const result = await run(['lost', name, host, '1000']);
        const { ended, running } = told(result);
        assert.deepEqual({ ended, running }, { ended: KILLED, running: 0 });
        assert.deepEqual([result.code, result.stderr], [0, '']);
      }
    );
}

for (const [host, where] of [
  ['glue/sync', 'the default host'],
  ['kernel/async', 'the async host'],
])
  test(`a program killed while its exec loads the next image leaves no zombie, though its worker takes a second stop, on ${where} (#3097)`, {
    timeout: 90_000,
    skip: host.endsWith('/async') ? NO_JSPI : false,
  }, async () => {
    assert.deepEqual(told(await run(['execs', host])), {
      status: 137,
      signal: 'SIGKILL',
      zombies: 0,
    });
  });

test('users.remove resolves only once the workers of the programs it stopped have ended, also when Node loses the first stop (#3097)', {
  timeout: 90_000,
}, async () => {
  assert.deepEqual(told(await run(['removed', 'rejects'])), { running: 0 });
});

test('no worker is left of 200 killed JS programs that keep rejecting promises, though Node loses some of the stops (#3097)', {
  timeout: 90_000,
}, async (t) => {
  const { again, ...rest } = told(await run(['many', 'rejects', 'glue/sync', '200', '8']));
  assert.deepEqual(rest, { kills: 200, running: 0 });
  t.diagnostic(`${again} of 200 workers had to be told twice`);
});

for (const [host, where] of [
  ['glue/sync', 'the default host'],
  ['kernel/async', 'the async host'],
])
  test(`no worker is left of 48 killed WASI programs that ignore every error, on ${where} (#3097)`, {
    timeout: 90_000,
    skip: host.endsWith('/async') ? NO_JSPI : false,
  }, async (t) => {
    const { again, ...rest } = told(await run(['many', 'killspin', host, '48', '12']));
    assert.deepEqual(rest, { kills: 48, running: 0 });
    t.diagnostic(`${again} of 48 workers on ${where} had to be told twice`);
  });

test('SIGKILL ends a WASI program that ignores every error where its async host shares the thread of the kernel: the kernel goes on, and the program holds no lock, pipe or place in /proc (#3097)', {
  timeout: 90_000,
  skip: NO_JSPI,
}, async () => {
  const result = await run(['inline']);
  assert.equal(result.signal, null, 'the kernel still answers');
  assert.deepEqual(told(result), {
    before: 'taken',
    stdout: 'spinning\ncat ended\n',
    after: 'free',
    listed: 'gone',
  });
});
