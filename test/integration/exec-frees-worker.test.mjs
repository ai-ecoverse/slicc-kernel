import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createNodeKernel } from '../../dist/node.js';
import { install } from './cut-guests.mjs';
import { HOSTS, program } from './packages.mjs';
import { held, MOUNT, picked } from './slow-saves.mjs';

const PACKAGES = ['wasm-bash', 'wasm-coreutils', 'wasix-python'];
const EXECS = 200;
const PYTHON_EXECS = 30;
const FEW = 8;

const workers = new Set();
process.on('worker', (worker) => workers.add(worker));

function alive() {
  for (const worker of workers) if (worker.threadId === -1) workers.delete(worker);
  return workers.size;
}

const SELF = `#!/bin/bash
[ $1 -gt 0 ] && exec "$0" $(($1 - 1))
echo $$
exit 7
`;

const PYTHON = {
  self: `import os, sys
n = int(sys.argv[1])
if n: os.execv('/usr/bin/python3', ['python3', '/s/self.py', str(n - 1)])
print(os.getpid())
sys.exit(7)
`,
  exits: `import os, sys
print(os.getpid(), os.getppid())
sys.exit(7)
`,
  execs: `import os
print(os.getpid(), os.getppid(), flush=True)
os.execv('/bin/bash', ['bash', '-c', 'echo $$ $PPID; exit 7'])
`,
  thread: `import os, threading
print(os.getpid(), flush=True)
threading.Thread(target=threading.Event().wait, daemon=True).start()
caller = threading.Thread(target=lambda: os.execv('/bin/bash', ['bash', '-c', 'echo $$; exit 7']))
caller.start()
caller.join()
`,
  files: `import os
def new(name, text):
    fd = os.open(name, os.O_WRONLY | os.O_CREAT)
    os.write(fd, text)
    return fd
new('/tmp/closed', b'x' * 70000)
kept = new('/tmp/kept', b'one ')
os.set_inheritable(kept, True)
os.execv('/bin/bash', ['bash', '-c', f'wc -c < /tmp/closed; echo two >&{kept}; cat /tmp/kept'])
`,
  save: `import os
fd = os.open('f', os.O_WRONLY | os.O_CREAT | os.O_TRUNC)
os.write(fd, b'new')
try: os.execv('/bin/bash', ['bash', '-c', 'cat f'])
except OSError as e: print('exec:', e.strerror, end='')
`,
};

const WATCHER = {
  bash: `trap 'echo "[size $(stty size)]"' WINCH
trap 'echo "[int]"; exit 3' INT
echo '[up]'
while :; do sleep 0.05; done
`,
  python: `import os, signal, sys, time
def size(*_):
    now = os.get_terminal_size()
    print(f'[size {now.lines} {now.columns}]', flush=True)
signal.signal(signal.SIGWINCH, size)
print('[up]', flush=True)
try:
    while True: time.sleep(0.05)
except KeyboardInterrupt:
    print('[int]', flush=True)
    sys.exit(3)
`,
};

const JS_IDS = `export default async (ctx) => {
  await ctx.write(1, ctx.pid + '\\n');
  return 7;
};`;
const JS_RUNS = `export default async (ctx) => {
  const child = await ctx.spawn({ argv: ['bash', '-c', 'echo $$; exec bash -c "echo \\\\$\\\\$; exit 7"'] });
  await ctx.write(1, child.pid + ' ' + (await child.wait()).status + '\\n');
};`;

async function booted(t, options) {
  const kernel = await createNodeKernel(options);
  t.after(() => kernel.terminate());
  for (const name of PACKAGES) await install(kernel, name);
  for (const [name, text] of Object.entries(PYTHON)) await kernel.writeFile(`/s/${name}.py`, text);
  await kernel.writeFile('/s/self', SELF);
  await kernel.chmod('/s/self', 0o755);
  await program(kernel, 'ids', JS_IDS);
  await program(kernel, 'runs', JS_RUNS);
  const run = async (script) => {
    const { stdout, stderr } = await kernel.run(['bash', '-c', script]);
    return `${stdout}${stderr}`.trim().split('\n');
  };
  return Object.assign(run, { kernel });
}

async function most(running) {
  let top = 0;
  const looking = setInterval(() => {
    top = Math.max(top, alive());
  }, 5);
  await running.finally(() => clearInterval(looking));
  return top;
}

const sameIds = ([before, after, status]) => {
  assert.equal(after, before);
  assert.equal(status, 'status 7');
};

for (const { name, options, js, skip } of HOSTS) {
  const row = (what, body) => test(`${what} (${name}, #3167)`, { timeout: 170_000, skip }, body);

  row('a program that execs again and again keeps one worker', async (t) => {
    const run = await booted(t, options);
    for (const [script, before] of [
      [`/s/self ${EXECS}; echo status $?`, alive()],
      [`python3 /s/self.py ${PYTHON_EXECS}; echo status $?`, alive()],
    ]) {
      let said;
      const top = await most(run(script).then((lines) => (said = lines)));
      assert.match(said[0], /^\d+$/);
      assert.deepEqual(said.slice(1), ['status 7']);
      assert.ok(top <= before + FEW, `${top} workers at once, ${before} before`);
    }
  });

  row('exec keeps the pid and the parent, and its parent gets the status', async (t) => {
    const run = await booted(t, options);
    const status = 'echo status $?';
    sameIds(await run(`bash -c 'echo $$ $PPID; exec python3 /s/exits.py'; ${status}`));
    sameIds(await run(`python3 /s/execs.py; ${status}`));
    sameIds(await run(`python3 /s/thread.py; ${status}`));
    if (!js) return;
    sameIds(await run(`bash -c 'echo $$; exec ids'; ${status}`));
    const [before, after, child] = await run('runs');
    assert.equal(after, before);
    assert.equal(child, `${before} 7`);
  });

  row('a signal after the exec goes to the new program', async (t) => {
    const run = await booted(t, options);
    const loop = 'trap \\"echo got; exit 3\\" USR1; echo up; while :; do sleep 0.05; done';
    const wait = 'read -r up < /tmp/up';
    const after = (sig) =>
      `mkfifo /tmp/up; bash -c 'exec bash -c "${loop}"' > >(tee /tmp/out > /tmp/up) & p=$!; ${wait}; kill -${sig} $p; wait $p; echo status $?; rm /tmp/up`;
    assert.deepEqual((await run(after('USR1'))).slice(-1), ['status 3']);
    assert.ok((await run(after('KILL'))).includes('status 137'));
    assert.deepEqual(
      (await run(`bash -c 'exec bash -c "kill -TERM \\$\\$"'; echo status $?`))[0],
      'status 143'
    );
  });

  row('exec while a child runs leaves the child alone', async (t) => {
    const run = await booted(t, options);
    const child = '(sleep 0.5; echo child) &';
    assert.deepEqual(await run(`bash -c '${child} exec bash -c "echo new; sleep 1"'`), [
      'new',
      'child',
    ]);
  });

  row(
    'on a terminal the new program is the one that ps, ^C, ^Z and fg and a new size reach',
    async (t) => {
      const { kernel } = await booted(t, options);
      await install(kernel, 'wasm-procps');
      await kernel.writeFile('/s/watch.sh', WATCHER.bash);
      await kernel.writeFile('/s/watch.py', WATCHER.python);
      let shown = '';
      const term = await kernel.openTerminal(['bash', '--norc', '-i'], {
        onData: (bytes) => {
          shown += new TextDecoder().decode(bytes);
        },
        env: { PS1: '[ready] ' },
        cols: 80,
        rows: 24,
      });
      const after = async (keys, text) => {
        const from = shown.length;
        term.write(keys);
        const until = Date.now() + 30_000;
        while (!shown.slice(from).includes(text)) {
          assert.ok(Date.now() < until, `no ${text} in ${JSON.stringify(shown.slice(from))}`);
          await sleep(20);
        }
        return shown.slice(from);
      };
      await after('', '');
      for (const [file, name] of [
        ['bash /s/watch.sh', 'bash'],
        ['python3 /s/watch.py', 'python3'],
      ]) {
        await kernel.writeFile('/s/wrapper', `#!/bin/bash\nexec ${file}\n`);
        await kernel.chmod('/s/wrapper', 0o755);
        await after('/s/wrapper\r', '[up]');
        const listed = await kernel.run(['ps', '-eo', 'pid=,ppid=,comm=,args=']);
        const all = listed.stdout.split('\n').map((line) => line.trim().split(/\s+/));
        const [shell] = all.find((words) => words.includes('--norc'));
        const jobs = all
          .filter(([, parent]) => parent === shell)
          .map((words) => words.slice(2).join(' '));
        assert.deepEqual(
          jobs.map((line) => line.replace(/ -X slicc_home=\S+/, '')),
          [`${name} ${file}`],
          listed.stdout
        );
        const from = shown.length;
        term.resize(100, 30);
        await after('', '');
        while (!shown.slice(from).includes('[size 30 100]')) await sleep(20);
        await after('\x1a', 'Stopped');
        await after('fg\r', '/s/wrapper');
        term.resize(80, 24);
        while (!shown.slice(from).includes('[size 24 80]')) await sleep(20);
        await after('\x03', '[int]');
        await after('echo "[status $?]"\r', '[status 3]');
      }
      term.write('exit\r');
      await term.exited;
    }
  );

  row('exec under sudo', async (t) => {
    if (!js) return t.skip('sudo is a JS program');
    const run = await booted(t, options);
    const lines = await run(`sudo bash -c 'exec bash -c "id -u; exit 6"'; echo status $?`);
    assert.deepEqual(lines, ['0', 'status 6']);
  });

  row('the new program sees what the old one wrote', async (t) => {
    const run = await booted(t, options);
    assert.deepEqual(await run('python3 /s/files.py'), ['70000', 'one two']);
    assert.deepEqual(await run(`x=$(bash -c 'exec bash -c "echo in; exit 5"'); echo "$x $?"`), [
      'in 5',
    ]);
  });

  row('exec waits until a file it closes is saved, and fails if it can’t be', async (t) => {
    const { kernel, disk, saves } = await picked(t, { ...options, packages: PACKAGES });
    await kernel.writeFile('/s/save.py', PYTHON.save);
    const start = (onStdout) =>
      kernel.run(['python3', '/s/save.py'], { cwd: MOUNT, ...(onStdout ? { onStdout } : {}) });
    const save = held(saves);
    let said = '';
    const running = start((text) => {
      said += text;
    });
    await save.started;
    await sleep(400);
    assert.equal(said, '');
    save.end();
    await running;
    assert.deepEqual([said, disk.tree().f], ['new', 'new']);
    saves.fail = 'QuotaExceededError';
    assert.equal((await start()).stdout, 'exec: No space left on device');
    saves.fail = undefined;
  });
}
