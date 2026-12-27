import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createNodeKernel } from '../../dist/node.js';

const fixture = new URL('fixtures/rlimit/', import.meta.url);
const FILES = [
  'package.json',
  'rlimit.mjs',
  'bin/rlimit-em',
  'bin/rlimit-em.wasm',
  'bin/rlimit-wasix.wasm',
  'bin/rlimit-wasi.wasm',
];
const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const NO_JSPI = typeof WebAssembly.Suspending !== 'function';
const CPU = 0;
const NOFILE = 7;

async function install(kernel, name) {
  const base = new URL(`${name}/`, modules);
  for (const entry of await readdir(base, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(
      `/node_modules/@ai-ecoverse/${name}/${relative(fileURLToPath(base), file)}`,
      await readFile(file)
    );
  }
}

async function boot(t, options = {}, packages = []) {
  const kernel = await createNodeKernel(options);
  t.after(() => kernel.terminate());
  for (const file of FILES)
    await kernel.writeFile(`/node_modules/rlimit/${file}`, await readFile(new URL(file, fixture)));
  for (const name of packages) await install(kernel, name);
  return kernel;
}

const lines = (...rows) => `${rows.join('\n')}\n`;

const ROUTES = [
  ['WASIX', 'rlimit-wasix', {}],
  ['WASIX on the async host', 'rlimit-wasix', { blocking: 'async' }],
  ['WASI', 'rlimit-wasi', {}],
  ['Emscripten with its glue', 'rlimit-em', { emscripten: 'glue' }],
  ['Emscripten run by the kernel', 'rlimit-em', { emscripten: 'kernel' }],
  ['Emscripten on the async host', 'rlimit-em', { emscripten: 'kernel', blocking: 'async' }],
  ['JS', 'rlimit-js', {}],
];

const asyncOnly = (options) => options.blocking === 'async' && NO_JSPI;

for (const [route, command, options] of ROUTES) {
  test(`${route} reads and sets its resource limits in the kernel, with Linux's numbering, defaults and EINVAL (#2729)`, {
    timeout: 120_000,
    skip: asyncOnly(options),
  }, async (t) => {
    const kernel = await boot(t, options);
    const wasm = command !== 'rlimit-js';
    const argv = [
      command,
      ...['get', NOFILE, 'get', CPU, 'set', NOFILE, 64, 4096, 'get', NOFILE],
      ...['set', NOFILE, 100, 50, 'set', 16, 1, 1, 'get', NOFILE],
      ...['pget', 0, NOFILE, 'pget', 99999, NOFILE],
      ...(wasm
        ? ['bad', NOFILE]
        : ['sset', NOFILE, 32, 64, 'sget', NOFILE, 'get', 'RLIMIT_NOFILE']),
    ].map(String);
    assert.deepEqual(await kernel.run(argv, { cwd: '/tmp' }), {
      status: 0,
      stdout: lines(
        'get 4096 4096',
        'get inf inf',
        'set ok',
        'get 64 4096',
        'set EINVAL',
        'set EINVAL',
        'get 64 4096',
        'pget 64 4096',
        'pget ESRCH',
        ...(wasm ? ['bad EFAULT'] : ['sset ok', 'sget 32 64', 'get 32 64'])
      ),
      stderr: '',
    });
  });
}

test("a child gets a copy of its parent's limits, a lowered hard limit too, through spawn, fork and exec from bash, WASIX and JS (#2729)", {
  timeout: 300_000,
}, async (t) => {
  const kernel = await boot(t, {}, ['wasm-bash', 'wasm-coreutils']);
  const script = [
    'rlimit-wasi get 7',
    'rlimit-em get 7',
    'echo "$(rlimit-wasix get 7)"',
    'rlimit-wasix fork get 7',
    'rlimit-wasix spawn rlimit-wasi get 7',
    'rlimit-wasix set 7 32 80 exec rlimit-em get 7',
    'rlimit-js get 7',
    'bash -c "rlimit-wasi get 7"',
    'exec rlimit-wasix get 7',
  ].join('; ');
  const run = ['rlimit-js', 'set', '7', '64', '100', 'run', 'bash', '-c', script];
  const got = await kernel.run(run, { cwd: '/tmp' });
  assert.equal(got.stderr, '');
  assert.match(
    got.stdout,
    new RegExp(
      `^${[
        'set ok',
        'get 64 100',
        'get 64 100',
        'get 64 100',
        'get 64 100',
        'fork 0',
        'get 64 100',
        'spawn 0',
        'set ok',
        'get 32 80',
        'get 64 100',
        'get 64 100',
        'get 64 100',
        'run 0 0 \\d+',
      ].join('\\n')}\\n$`
    )
  );
});

function nofileRows(command, first) {
  const limit = first + 4;
  const at = (n) => String(n);
  const top = limit - 1;
  const lowered = limit - 2;
  if (command === 'rlimit-wasi')
    return {
      argv: [
        'set',
        '7',
        at(limit),
        '4096',
        'fill',
        'set',
        '7',
        at(lowered),
        '4096',
        'valid',
        at(top),
      ],
      rest: ['close', at(top), 'open', 'set', '7', '4096', '4096', 'open'],
      out: [
        'set ok',
        `fill ${top} EMFILE`,
        'set ok',
        `valid ${top}`,
        'close 0',
        'open EMFILE',
        'set ok',
        `open ${top}`,
      ],
    };
  if (command === 'rlimit-js')
    return {
      argv: ['set', '7', at(limit), '4096', 'fill', 'pipe', 'set', '7', at(lowered), '4096'],
      rest: [
        ...['valid', at(top), 'close', at(top), 'open', 'close', at(lowered), 'pipe'],
        ...['set', '7', '4096', '4096', 'open'],
      ],
      out: [
        'set ok',
        `fill ${top} EMFILE`,
        'pipe EMFILE',
        'set ok',
        `valid ${top}`,
        'close 0',
        'open EMFILE',
        'close 0',
        'pipe EMFILE',
        'set ok',
        `open ${lowered}`,
      ],
    };
  const socket = command === 'rlimit-wasix';
  return {
    argv: [
      ...['set', '7', at(limit), '4096', 'fill', 'pipe', ...(socket ? ['socket'] : [])],
      ...['dup', '0', 'dupfd', '0', at(first), 'dupfd', '0', at(limit), 'dup2', '0', at(limit)],
    ],
    rest: [
      ...['close', at(top), 'dup2', '0', at(top), 'set', '7', at(lowered), '4096'],
      ...['valid', at(top), 'close', at(top), 'open', 'dup2', '0', at(lowered)],
      ...['set', '7', '4096', '4096', 'dup2', '0', at(limit), 'open'],
    ],
    out: [
      'set ok',
      `fill ${top} EMFILE`,
      'pipe EMFILE',
      ...(socket ? ['socket EMFILE'] : []),
      'dup EMFILE',
      'dupfd EMFILE',
      'dupfd EINVAL',
      'dup2 EBADF',
      'close 0',
      `dup2 ${top}`,
      'set ok',
      `valid ${top}`,
      'close 0',
      'open EMFILE',
      'dup2 EBADF',
      'set ok',
      `dup2 ${limit}`,
      `open ${top}`,
    ],
  };
}

async function firstFree(kernel, command) {
  const got = await kernel.run([command, 'open'], { cwd: '/tmp' });
  const [, fd] = /^open (\d+)\n$/.exec(got.stdout) ?? [];
  assert.ok(fd, got.stdout + got.stderr);
  return Number(fd);
}

for (const [route, command, options] of ROUTES) {
  test(`${route} gets EMFILE for a new descriptor at or above its soft RLIMIT_NOFILE and EBADF for dup2 there, and keeps descriptors above a lowered limit (#2729)`, {
    timeout: 120_000,
    skip: asyncOnly(options),
  }, async (t) => {
    const kernel = await boot(t, options);
    const { argv, rest, out } = nofileRows(command, await firstFree(kernel, command));
    assert.deepEqual(await kernel.run([command, ...argv, ...rest], { cwd: '/tmp' }), {
      status: 0,
      stdout: lines(...out),
      stderr: '',
    });
  });
}

test("bash under a soft RLIMIT_NOFILE of 12 gets EMFILE, musl's No file descriptors available, opening a thirteenth descriptor and Bad file descriptor redirecting to fd 12 (#2729)", {
  timeout: 300_000,
}, async (t) => {
  const kernel = await boot(t, {}, ['wasm-bash', 'wasm-coreutils']);
  const opens = [3, 4, 5, 6, 7, 8, 9, 10, 11].map((fd) => `exec ${fd}</dev/null`).join('; ');
  const script = `${opens}; echo full; : </dev/null; echo "open $?"; exec 11<&-; exec 12</dev/null; echo "dup2 $?"`;
  const got = await kernel.run(
    ['rlimit-js', 'set', '7', '12', '4096', 'run', 'bash', '-c', script],
    {
      cwd: '/tmp',
    }
  );
  assert.match(got.stdout, /^set ok\nfull\nopen 1\ndup2 1\nrun 0 0 \d+\n$/);
  assert.match(
    got.stderr,
    /^bash: line 1: \/dev\/null: No file descriptors available\n[\s\S]*bash: line 1: 12: Bad file descriptor\n$/
  );
});

test("a soft RLIMIT_NOFILE that another process lowers applies to the target's next descriptor, with its glue, run by the kernel and in WASIX (#2729)", {
  timeout: 300_000,
}, async (t) => {
  for (const [command, options] of [
    ['rlimit-em', { emscripten: 'glue' }],
    ['rlimit-em', { emscripten: 'kernel' }],
    ['rlimit-wasix', {}],
  ]) {
    const kernel = await createNodeKernel(options);
    try {
      for (const file of FILES)
        await kernel.writeFile(
          `/node_modules/rlimit/${file}`,
          await readFile(new URL(file, fixture))
        );
      await install(kernel, 'wasm-coreutils');
      const first = await firstFree(kernel, command);
      assert.equal((await kernel.run(['mkfifo', '/tmp/go'], { cwd: '/' })).status, 0);
      let pid;
      const started = Promise.withResolvers();
      const target = kernel.run([command, 'await', '/tmp/go', 'fill'], {
        cwd: '/tmp',
        onStarted: (p) => {
          pid = p;
          started.resolve();
        },
      });
      await started.promise;
      const pset = ['rlimit-wasix', 'pset', String(pid), '7', String(first + 4), '4096'];
      const set = await kernel.run(pset, { cwd: '/tmp' });
      assert.deepEqual(set, { status: 0, stdout: 'pset 4096 4096\n', stderr: '' }, command);
      const go = await kernel.run(['tee', '/tmp/go'], { cwd: '/tmp', stdin: new Uint8Array([10]) });
      assert.equal(go.status, 0, go.stderr);
      assert.deepEqual(
        await target,
        { status: 0, stdout: `await ok\nfill ${first + 3} EMFILE\n`, stderr: '' },
        command
      );
    } finally {
      await kernel.terminate();
    }
  }
});

for (const [route, command, options, loop] of [
  ['WASIX, in a loop that calls the kernel,', 'rlimit-wasix', {}, 'busy'],
  ['WASI', 'rlimit-wasi', {}, 'spin'],
  ['Emscripten with its glue', 'rlimit-em', { emscripten: 'glue' }, 'spin'],
  ['Emscripten run by the kernel', 'rlimit-em', { emscripten: 'kernel' }, 'spin'],
]) {
  test(`${route} spinning past a soft RLIMIT_CPU of one second ends by SIGXCPU (#2729)`, {
    timeout: 120_000,
  }, async (t) => {
    const kernel = await boot(t, options);
    const started = Date.now();
    const got = await kernel.run([command, 'set', '0', '1', 'inf', loop], { cwd: '/tmp' });
    const took = Date.now() - started;
    assert.deepEqual(got, { status: 152, signal: 'SIGXCPU', stdout: 'set ok\n', stderr: '' });
    assert.ok(took >= 900 && took < 6000, `ended after ${took} ms`);
  });
}

test('bash spinning under ulimit-style limits set by its parent ends by SIGXCPU within about a second of the soft limit, and by SIGKILL at the hard limit when it ignores SIGXCPU or the limits are equal (#2729)', {
  timeout: 300_000,
}, async (t) => {
  const kernel = await boot(t, {}, ['wasm-bash', 'wasm-coreutils']);
  const spin = 'while :; do :; done';
  const soft = await kernel.run(['rlimit-js', 'set', '0', '1', '10', 'run', 'bash', '-c', spin], {
    cwd: '/tmp',
  });
  const [, softTook] = /^set ok\nrun 152 24 (\d+)\n$/.exec(soft.stdout) ?? [];
  assert.ok(softTook, soft.stdout + soft.stderr);
  assert.ok(Number(softTook) >= 900 && Number(softTook) < 2500, `SIGXCPU after ${softTook} ms`);
  const ignored = `trap '' XCPU; echo ignoring; ${spin}`;
  const hard = await kernel.run(['rlimit-js', 'set', '0', '1', '2', 'run', 'bash', '-c', ignored], {
    cwd: '/tmp',
  });
  const [, hardTook] = /^set ok\nignoring\nrun 137 9 (\d+)\n$/.exec(hard.stdout) ?? [];
  assert.ok(hardTook, hard.stdout + hard.stderr);
  assert.ok(Number(hardTook) >= 1900 && Number(hardTook) < 3500, `SIGKILL after ${hardTook} ms`);
  const equal = await kernel.run(['rlimit-js', 'set', '0', '1', '1', 'run', 'bash', '-c', spin], {
    cwd: '/tmp',
  });
  const [, equalTook] = /^set ok\nrun 137 9 (\d+)\n$/.exec(equal.stdout) ?? [];
  assert.ok(equalTook, equal.stdout + equal.stderr);
  assert.ok(Number(equalTook) >= 900 && Number(equalTook) < 2500, `SIGKILL after ${equalTook} ms`);
});

for (const [route, options] of [
  ['WASIX', {}],
  ['JS', {}],
]) {
  test(`with users on, ${route} as a user can lower a hard limit but not raise it again (EPERM), root can, RLIMIT_NOFILE stops at 4096, and prlimit on another process follows the same-uid-or-root rule (#2729)`, {
    timeout: 300_000,
  }, async (t) => {
    const kernel = await boot(t, { users: 'enforce', ...options }, ['wasm-coreutils']);
    await kernel.users.add({ name: 'cone' });
    const command = route === 'JS' ? 'rlimit-js' : 'rlimit-wasix';
    const raise = [
      'set',
      '7',
      '64',
      '100',
      'set',
      '7',
      '64',
      '200',
      'get',
      '7',
      'set',
      '7',
      '64',
      '5000',
    ];
    assert.deepEqual(await kernel.run([command, ...raise], { cwd: '/tmp', user: 'cone' }), {
      status: 0,
      stdout: lines('set ok', 'set EPERM', 'get 64 100', 'set EPERM'),
      stderr: '',
    });
    assert.deepEqual(await kernel.run([command, ...raise], { cwd: '/tmp' }), {
      status: 0,
      stdout: lines('set ok', 'set ok', 'get 64 200', 'set EPERM'),
      stderr: '',
    });
    for (const fifo of ['/tmp/go-a', '/tmp/go-r'])
      assert.equal((await kernel.run(['mkfifo', fifo], { cwd: '/' })).status, 0);
    const sleeper = async (user, fifo) => {
      const started = Promise.withResolvers();
      const run = kernel.run(['rlimit-wasix', 'await', fifo], {
        cwd: '/tmp',
        ...(user ? { user } : {}),
        onStarted: started.resolve,
      });
      return { pid: await started.promise, run };
    };
    const mine = await sleeper('cone', '/tmp/go-a');
    const roots = await sleeper(undefined, '/tmp/go-r');
    const other = (pid) => ['pset', String(pid), '4', '10', '20', 'pget', String(pid), '4'];
    assert.deepEqual(
      await kernel.run([command, ...other(mine.pid), ...other(roots.pid)], {
        cwd: '/tmp',
        user: 'cone',
      }),
      {
        status: 0,
        stdout: lines('pset inf inf', 'pget 10 20', 'pset EPERM', 'pget EPERM'),
        stderr: '',
      }
    );
    assert.deepEqual(await kernel.run([command, ...other(roots.pid)], { cwd: '/tmp' }), {
      status: 0,
      stdout: lines('pset inf inf', 'pget 10 20'),
      stderr: '',
    });
    const go = new Uint8Array([10]);
    assert.equal(
      (await kernel.run(['tee', '/tmp/go-a', '/tmp/go-r'], { cwd: '/', stdin: go })).status,
      0
    );
    for (const ended of await Promise.all([mine.run, roots.run]))
      assert.deepEqual(ended, { status: 0, stdout: 'await ok\n', stderr: '' });
  });
}

test('with users off, every process may raise a hard limit it lowered (#2729)', {
  timeout: 120_000,
}, async (t) => {
  const kernel = await boot(t, { users: 'off' });
  assert.deepEqual(
    await kernel.run(
      ['rlimit-wasix', 'set', '7', '64', '100', 'set', '7', '64', '200', 'get', '7'],
      {
        cwd: '/tmp',
      }
    ),
    { status: 0, stdout: lines('set ok', 'set ok', 'get 64 200'), stderr: '' }
  );
});

for (const users of ['enforce', 'off']) {
  test(`sudo runs its command with the caller's limits, a lowered hard limit too, with users ${users} (#2729)`, {
    timeout: 300_000,
  }, async (t) => {
    const kernel = await boot(t, { users, approve: () => 'once' }, ['wasm-bash', 'wasm-coreutils']);
    const as = users === 'enforce' ? { user: 'cone' } : {};
    if (users === 'enforce') {
      await kernel.users.add({ name: 'cone', groups: ['sudo'] });
      const rule =
        "printf 'NOPASSWD cone Cmnd *\\n' > /etc/sudoers.d/cone && chmod 440 /etc/sudoers.d/cone";
      assert.equal((await kernel.run(['bash', '-c', rule], { cwd: '/' })).status, 0);
    }
    const script = 'sudo rlimit-wasix get 7 get 4; sudo rlimit-js get 7; sudo rlimit-em get 4';
    const got = await kernel.run(
      ['rlimit-js', 'set', '7', '64', '100', 'set', '4', '5', '6', 'run', 'bash', '-c', script],
      { cwd: '/tmp', ...as }
    );
    assert.equal(got.stderr, '');
    assert.match(
      got.stdout,
      /^set ok\nset ok\nget 64 100\nget 5 6\nget 64 100\nget 5 6\nrun 0 0 \d+\n$/
    );
  });
}

const SPIN_MS = (ms) =>
  `t=\${EPOCHREALTIME/./}; while (( \${EPOCHREALTIME/./} - t < ${ms * 1000} )); do :; done`;

async function atSomeScale(check) {
  const scales = [1, 4, 16];
  for (const scale of scales) {
    try {
      return await check(scale);
    } catch (error) {
      if (!(error instanceof assert.AssertionError) || scale === scales.at(-1)) throw error;
    }
  }
}

test("the CPU time a process spent carries across exec into the new image, which ends by SIGXCPU at the chain's total, through one and two execs from bash and WASIX (#2737)", {
  timeout: 300_000,
}, async (t) => {
  const kernel = await boot(t, {}, ['wasm-bash', 'wasm-coreutils']);
  const inTime = (took, scale, what) =>
    assert.ok(took >= 1800 * scale && took < 3000 * scale, `${what}: SIGXCPU after ${took} ms`);
  for (const [what, script] of [
    ['bash, then an exec', (n) => `${SPIN_MS(1500 * n)}; exec rlimit-em spin`],
    [
      'bash, then two execs',
      (n) => `${SPIN_MS(700 * n)}; exec rlimit-wasix spinfor ${700 * n} exec rlimit-em spin`,
    ],
  ])
    await atSomeScale(async (scale) => {
      const limit = String(2 * scale);
      const got = await kernel.run(
        ['rlimit-js', 'set', '0', limit, 'inf', 'run', 'bash', '-c', script(scale)],
        { cwd: '/tmp' }
      );
      const [, took] = /^set ok\nrun 152 24 (\d+)\n$/.exec(got.stdout) ?? [];
      assert.ok(took, `${what}: ${got.stdout}${got.stderr}`);
      inTime(Number(took), scale, what);
    });
  await atSomeScale(async (scale) => {
    const argv = ['set', '0', String(2 * scale), 'inf', 'spinfor', String(1500 * scale)];
    const started = Date.now();
    const wasix = await kernel.run(['rlimit-wasix', ...argv, 'exec', 'rlimit-em', 'spin'], {
      cwd: '/tmp',
    });
    const took = Date.now() - started;
    assert.deepEqual(wasix, { status: 152, signal: 'SIGXCPU', stdout: 'set ok\n', stderr: '' });
    inTime(took, scale, 'WASIX, then an exec');
  });
});

const READ_LIMIT =
  'ulimit -S -t >/tmp/soft; read -r soft </tmp/soft; read -r -a stat </proc/self/stat; cpu=$((stat[13] + stat[14]))';
const earned = ({ soft, cpu }) => (soft - 1) * 100 <= cpu + 2;

test('each SIGXCPU raises the soft RLIMIT_CPU by a second, as on Linux, so a process that ignores it sees the raised limit and its children get it (#2737)', {
  timeout: 300_000,
}, async (t) => {
  const kernel = await boot(t, {}, ['wasm-bash']);
  const script = `
    trap '' XCPU
    ulimit -S -t 1
    soft=1 last=1 cpu=0 want=3
    while :; do
      while (( soft < want && cpu < soft * 100 + 6000 )); do
        ${READ_LIMIT}
        if (( soft != last )); then echo "own $soft $cpu"; last=$soft; fi
      done
      bash -c "$1"
      (( $? == 152 )) || break
      want=$((soft + 1))
    done
    ${READ_LIMIT}
    echo "own $soft $cpu"`;
  const child = `${READ_LIMIT}; echo "child $soft $cpu"`;
  const got = await kernel.run(['bash', '-c', script, 'bash', child], { cwd: '/tmp' });
  const said = got.stdout + got.stderr;
  assert.equal(got.status, 0, said);
  assert.match(got.stdout, /^(own \d+ \d+\n)+child \d+ \d+\nown \d+ \d+\n$/, said);
  const rows = [...got.stdout.matchAll(/^(own|child) (\d+) (\d+)$/gm)].map(
    ([, who, soft, cpu]) => ({
      who,
      soft: Number(soft),
      cpu: Number(cpu),
    })
  );
  const [before, inherited, after] = rows.slice(-3);
  assert.ok(before.soft >= 3, `not raised twice:\n${said}`);
  for (const row of rows)
    if (row.who === 'own') assert.ok(earned(row), `raised by more than a second:\n${said}`);
  assert.ok(inherited.soft >= before.soft, `the child did not get the raised limit:\n${said}`);
  assert.ok(
    inherited.soft <= after.soft || earned(inherited),
    `the child got more than the raised limit:\n${said}`
  );
});

test("a child forked after an exec starts its CPU time at zero, as on Linux, while the exec'd image keeps the time its chain spent (#2737)", {
  timeout: 300_000,
}, async (t) => {
  const kernel = await boot(t);
  await atSomeScale(async (scale) => {
    const limit = String(2 * scale);
    const argv = [
      ...['set', '0', limit, limit, 'spinfor', String(1400 * scale)],
      ...['exec', 'rlimit-wasix', 'fork', 'spinfor', String(1000 * scale)],
    ];
    assert.deepEqual(await kernel.run(['rlimit-wasix', ...argv], { cwd: '/tmp' }), {
      status: 0,
      stdout: 'set ok\nfork 0\n',
      stderr: '',
    });
  });
});

test('Node exits after a program that had used up its RLIMIT_CPU before an exec was ended by SIGXCPU as the new image started (#2973)', {
  timeout: 60_000,
}, async () => {
  const script = fileURLToPath(new URL('fixtures/rlimit/spent-before-exec.mjs', import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [script], { timeout: 30_000 });
  assert.equal(stdout, 'SIGXCPU, terminated\n');
});

const BASH_ROUTES = [
  ['with its glue', { emscripten: 'glue' }],
  ['run by the kernel', { emscripten: 'kernel' }],
  ['on the async host', { emscripten: 'kernel', blocking: 'async' }],
];

for (const [route, options] of BASH_ROUTES) {
  test(`bash's ulimit, ${route}, sets the limits its children get, a lowered hard limit too (#2729)`, {
    timeout: 120_000,
    skip: asyncOnly(options),
  }, async (t) => {
    const kernel = await boot(t, options, ['wasm-bash']);
    const script = [
      'ulimit -S -n 64',
      "bash -c 'ulimit -n; ulimit -H -n'",
      'ulimit -H -n 100',
      "bash -c 'ulimit -n; ulimit -H -n'",
      'rlimit-wasi get 7',
    ].join('; ');
    assert.deepEqual(await kernel.run(['bash', '-c', script], { cwd: '/tmp' }), {
      status: 0,
      stdout: lines('64', '4096', '64', '100', 'get 64 100'),
      stderr: '',
    });
  });

  test(`bash, ${route}, reports musl's No file descriptors available once ulimit -S -n leaves no descriptor free, and opens again when it is raised (#2729)`, {
    timeout: 120_000,
    skip: asyncOnly(options),
  }, async (t) => {
    const kernel = await boot(t, options, ['wasm-bash']);
    const open = ': </dev/null; echo "open $?"';
    const script = [3, 64].map((n) => `ulimit -S -n ${n}; ${open}`).join('; ');
    assert.deepEqual(await kernel.run(['bash', '-c', script], { cwd: '/tmp' }), {
      status: 0,
      stdout: lines('open 1', 'open 0'),
      stderr: 'bash: line 1: /dev/null: No file descriptors available\n',
    });
  });

  if (options.blocking === 'async') continue;

  test(`ulimit -S -t 1 in bash, ${route}, ends its busy loop by SIGXCPU, and ulimit -t 1, which lowers the hard limit too, by SIGKILL, as on Linux (#2729)`, {
    timeout: 120_000,
  }, async (t) => {
    const kernel = await boot(t, options, ['wasm-bash']);
    const spin = `${SPIN_MS(10_000)}; echo survived`;
    for (const [ulimit, ended] of [
      ['ulimit -S -t 1', { status: 152, signal: 'SIGXCPU' }],
      ['ulimit -t 1', { status: 137, signal: 'SIGKILL' }],
    ]) {
      const got = await kernel.run(['bash', '-c', `${ulimit}; ${spin}`], { cwd: '/tmp' });
      assert.deepEqual(got, { ...ended, stdout: '', stderr: '' }, ulimit);
    }
  });
}
