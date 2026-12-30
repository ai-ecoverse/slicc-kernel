import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attachKernel, createNodeKernel } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';
import { HOSTS, install } from './packages.mjs';

const FEW = 400;
const STARTS = {
  'started by a shell': ['python3', '-c', '1'],
  'started by an exec': ['bash', '-c', 'exec python3 -c 1'],
};

async function booted(t, options) {
  const kernel = await createNodeKernel(options);
  t.after(() => kernel.terminate());
  t.after(() => setTestSyscallHook(undefined));
  await install(kernel, 'wasm-bash', 'wasm-coreutils', 'wasix-python');
  await kernel.run(['python3', '-c', '1']);
  return attachKernel(await kernel.connect({ user: 'root' }));
}

async function killedWhen(kernel, argv, due) {
  const calls = new Map();
  let after;
  let kill;
  const spawned = Promise.withResolvers();
  setTestSyscallHook((call) => {
    if (after) after.set(call.pid, (after.get(call.pid) ?? 0) + 1);
    const count = (calls.get(call.pid) ?? 0) + 1;
    calls.set(call.pid, count);
    if (after || !due(call, count, calls)) return;
    after = new Map();
    kill = spawned.promise.then((handle) => handle.signal('SIGKILL'));
  });
  const handle = await kernel.spawn(argv, { cwd: '/' });
  spawned.resolve(handle);
  const status = await handle.exited;
  setTestSyscallHook(undefined);
  await kill;
  return { status, most: Math.max(0, ...(after?.values() ?? [])), killed: after !== undefined };
}

for (const { name, options, skip } of HOSTS) {
  test(`kill -9 ends a program at once, at whichever of its calls it comes (${name})`, {
    timeout: 170_000,
    skip,
  }, async (t) => {
    const kernel = await booted(t, options);
    for (const [how, argv] of Object.entries(STARTS))
      for (let at = 1; at < 300; at += 4) {
        let library = 0;
        const due = ({ op, path }) =>
          op === 'path-request' && path.includes('python3') && ++library === at;
        const { status, most, killed } = await killedWhen(kernel, argv, due);
        if (!killed) break;
        assert.equal(status, 137, `${how}, killed at call ${at}`);
        assert.ok(most < FEW, `${how}, killed at call ${at}: ${most} calls after that`);
      }
  });

  test(`kill -9 while a program is replaced by an exec ends both, before and after the new one takes over (${name})`, {
    timeout: 170_000,
    skip,
  }, async (t) => {
    const kernel = await booted(t, options);
    const argv = ['bash', '-c', 'exec python3 -c "import time; time.sleep(60)"'];
    for (const op of ['proc-spawn', 'proc-exec', 'sig-mask', 'fd-reserve']) {
      const execs = new Set();
      const due = (call) => {
        if (call.op === 'proc-spawn') execs.add(call.pid);
        return (
          call.op === op && (op.startsWith('proc-') || (execs.size > 0 && !execs.has(call.pid)))
        );
      };
      const { status, killed } = await killedWhen(kernel, argv, due);
      assert.deepEqual([op, killed, status], [op, true, 137]);
      const left = (await kernel.ps()).filter(({ argv }) => argv.join(' ').includes('python'));
      assert.deepEqual(left, [], op);
    }
  });
}
