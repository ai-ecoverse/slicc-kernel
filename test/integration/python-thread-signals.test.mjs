import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';
import { install } from './packages.mjs';

const JSPI = typeof WebAssembly.Suspending === 'function';
const BUILDS = [
  ['python.wasm', {}],
  ['python-fork.wasm', { PYTHON_FORK: 'true' }],
];

const TO_THE_FIRST_THREAD = `
import signal, sys, threading, time
U = signal.SIGUSR1
ran = []
signal.signal(U, lambda *a: ran.append(1))
if sys.argv[1] == 'other':
    threading.Thread(target=time.sleep, args=(2,), daemon=True).start()
    time.sleep(0.3)
signal.pthread_sigmask(signal.SIG_BLOCK, [U])
signal.pthread_kill(threading.main_thread().ident, U)
time.sleep(0.3)
print('pending', U in signal.sigpending(), 'handled while blocked', len(ran))
signal.pthread_sigmask(signal.SIG_UNBLOCK, [U])
time.sleep(0.1)
print('handled after unblocking', len(ran))
`;

const JOINING = `
import sys, threading, time
first = threading.main_thread().ident
stop = threading.Event()
def work():
    while sys._current_frames()[first].f_code.co_name != 'join':
        time.sleep(0.01)
    print('joining', flush=True)
    stop.wait(30)
thread = threading.Thread(target=work)
thread.start()
try:
    thread.join()
    print('the join returned')
except KeyboardInterrupt:
    print('KeyboardInterrupt while the thread runs:', thread.is_alive())
stop.set()
thread.join()
print('the thread ended:', not thread.is_alive())
`;

async function joined(kernel, env) {
  const joining = Promise.withResolvers();
  const decoder = new TextDecoder();
  let screen = '';
  const terminal = await kernel.openTerminal(['python3', '-c', JOINING], { cwd: '/', env });
  terminal.onData = (bytes) => {
    screen += decoder.decode(bytes, { stream: true });
    if (screen.includes('joining\r\n')) joining.resolve();
  };
  await Promise.race([joining.promise, terminal.exited]);
  terminal.write('\x03');
  return { status: await terminal.exited, screen };
}

for (const [host, options] of [
  ['sync', {}],
  ['async', { blocking: 'async' }],
]) {
  const how = {
    timeout: 120_000,
    skip: host === 'async' && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false,
  };

  test(
    `Python: a signal that pthread_kill sends to the first thread, which blocks it, stays pending for it until it unblocks, with and without another thread, on the ${host} host (#3016)`,
    how,
    async (t) => {
      const kernel = await createNodeKernel(options);
      t.after(() => kernel.terminate());
      await install(kernel, 'wasix-python');
      for (const [build, env] of BUILDS)
        for (const threads of ['alone', 'other'])
          assert.deepEqual(
            await kernel.run(['python3', '-c', TO_THE_FIRST_THREAD, threads], { cwd: '/', env }),
            {
              status: 0,
              stdout: 'pending True handled while blocked 0\nhandled after unblocking 1\n',
              stderr: '',
            },
            `${build}, ${threads}`
          );
    }
  );

  test(
    `Python: ^C ends thread.join() at once, while the thread still runs, on the ${host} host (#3016)`,
    how,
    async (t) => {
      const kernel = await createNodeKernel(options);
      t.after(() => kernel.terminate());
      await install(kernel, 'wasix-python');
      for (const [build, env] of BUILDS)
        assert.deepEqual(
          await joined(kernel, env),
          {
            status: 0,
            screen:
              'joining\r\n^CKeyboardInterrupt while the thread runs: True\r\nthe thread ended: True\r\n',
          },
          build
        );
    }
  );
}
