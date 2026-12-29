import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createNodeKernel, serveHostfsPort } from '../../dist/node.js';
import { install } from './cut-guests.mjs';
import { memoryHost } from './hostfs-memory-host.mjs';

const MODES = [
  ['with Emscripten glue', {}],
  ["with emscripten: 'kernel'", { emscripten: 'kernel' }],
  ['on the async (JSPI) host', { emscripten: 'kernel', blocking: 'async' }],
];
const RLIMIT = ['package.json', 'bin/rlimit-em', 'bin/rlimit-em.wasm', 'bin/rlimit-wasix.wasm'];
const python = (before) => [
  'python3',
  '-c',
  `import os, signal\n${before}\nos.execv('$NEXT', ['next'])`,
];
const pythonThread = (before) => [
  'python3',
  '-c',
  `import os, signal, threading
signal.signal(signal.SIGTERM, lambda *_: print('handler', flush=True))
signal.pthread_sigmask(signal.SIG_BLOCK, [signal.SIGTERM])
def run():
    ${before || 'pass'}
    os.execv('$NEXT', ['next'])
thread = threading.Thread(target=run)
thread.start()
thread.join()`,
];
const STAYS = `#!/usr/bin/bash
echo next
while :; do sleep 0.05; done
`;
const UNBLOCKS = `#!/usr/bin/python3
import signal
print('blocked', flush=True)
signal.pthread_sigmask(signal.SIG_UNBLOCK, [signal.SIGTERM])
print('unblocked', flush=True)
`;
const FINISHES = '#!/usr/bin/bash\necho next\n';
const KILLED = { status: 143, signal: 'SIGTERM', stderr: '' };

const CASES = [
  ['a WASIX program without a handler', ['rlimit-wasix', 'exec', '$NEXT'], STAYS, KILLED],
  ['a python program without a handler', python(''), STAYS, KILLED],
  [
    'a python program with a handler, which the exec resets',
    python("signal.signal(signal.SIGTERM, lambda *_: print('handler', flush=True))"),
    STAYS,
    KILLED,
  ],
  ['bash', ['bash', '-c', 'exec $NEXT'], STAYS, KILLED],
  [
    'a program that blocks it, whose new image unblocks it',
    python('signal.pthread_sigmask(signal.SIG_BLOCK, [signal.SIGTERM])'),
    UNBLOCKS,
    { ...KILLED, stdout: 'blocked\n' },
  ],
  [
    'a thread of a program with a handler, whose first thread blocks it',
    pythonThread('signal.pthread_sigmask(signal.SIG_UNBLOCK, [signal.SIGTERM])'),
    FINISHES,
    KILLED,
  ],
  [
    'a thread that blocks it as the first thread does, whose new image unblocks it',
    pythonThread(''),
    UNBLOCKS,
    { ...KILLED, stdout: 'blocked\n' },
  ],
  [
    'a program that ignores it',
    python('signal.signal(signal.SIGTERM, signal.SIG_IGN)'),
    FINISHES,
    { status: 0, stdout: 'next\n', stderr: '' },
  ],
];

for (const [mode, options] of MODES)
  test(`a signal sent while an exec loads its new image ends that image, and the exit names the signal, ${mode}`, {
    timeout: 180_000,
    skip:
      options.blocking && typeof WebAssembly.Suspending !== 'function'
        ? 'this Node has no WebAssembly.Suspending (JSPI)'
        : false,
  }, async (t) => {
    const host = memoryHost(serveHostfsPort);
    t.after(() => host.close());
    const kernel = await createNodeKernel({
      users: 'enforce',
      ...options,
      hostfs: async () => host.grant(),
    });
    t.after(() => kernel.terminate());
    for (const name of ['wasm-bash', 'wasm-coreutils', 'wasix-python']) await install(kernel, name);
    for (const file of RLIMIT)
      await kernel.writeFile(
        `/node_modules/rlimit/${file}`,
        await readFile(new URL(`fixtures/rlimit/${file}`, import.meta.url))
      );
    await kernel.writeFile('/mnt/h/.keep', '');
    await kernel.mount({ type: 'hostfs', source: 'h', target: '/mnt/h' });
    const running = async (pid) => {
      const script = `for f in /proc/[0-9]*/status; do
        while read -r key value; do [ "$key" = NSpgid: ] && [ "$value" = ${pid} ] && echo "$f"; done < $f
      done 2>/dev/null; true`;
      return (await kernel.run(['bash', '-c', script], { cwd: '/' })).stdout;
    };
    for (const [i, [name, argv, next, want]] of CASES.entries())
      await t.test(name, async () => {
        const path = `/mnt/h/next${i}`;
        await kernel.writeFile(path, next, { mode: 0o755 });
        let pid;
        let sent;
        host.during(async ({ op }) => {
          if (op !== 'open' || pid === undefined || sent) return;
          sent = kernel.run(['bash', '-c', `kill -TERM ${pid}`], { cwd: '/' });
          await sent;
        });
        const command = argv.map((arg) => arg.replace('$NEXT', path));
        const got = await kernel.run(command, {
          cwd: '/',
          onStarted: (started) => {
            pid = started;
          },
        });
        assert.deepEqual(await sent, { status: 0, stdout: '', stderr: '' });
        assert.deepEqual(got, { stdout: '', ...want });
        assert.equal(await running(pid), '');
      });
  });
