import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';

const fixture = new URL('./fixtures/pipelink/', import.meta.url);
const FILES = ['package.json', 'bin/pipelink', 'bin/pipelink.wasm'];

async function boot(t, options = {}) {
  const kernel = await createNodeKernel({ users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  for (const file of FILES) {
    await kernel.writeFile(
      `/node_modules/pipelink/${file}`,
      await readFile(new URL(file, fixture))
    );
  }
  await kernel.users.add({ name: 'cone' });
  return kernel;
}

async function measured(t, kernel, argv) {
  const calls = { 'proc-fork': 0, 'proc-exec': 0, 'proc-spawn': 0, 'fd-info': 0 };
  setTestSyscallHook(({ op }) => {
    if (op in calls) calls[op]++;
  });
  t.after(() => setTestSyscallHook(undefined));
  const run = await kernel.run(argv, { user: 'cone', cwd: '/home/cone' });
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
  return { ends, data, calls };
}

function named(ends, name) {
  const end = ends.get(name);
  assert.ok(end, name);
  assert.equal(end.type, 'fifo', name);
  const link = `pipe:[${end.ino}]`;
  assert.deepEqual(end.names, [link, link, link], name);
  return link;
}

test("both ends of a pipe a glue program makes name that pipe's inode through /proc/self/fd, /dev/fd and /proc/<pid>/fd, and another pipe's differ", async (t) => {
  const kernel = await boot(t);
  const run = await measured(t, kernel, ['pipelink', 'self']);
  const pipe = named(run.ends, 'self 7');
  assert.equal(named(run.ends, 'self 8'), pipe);
  assert.notEqual(named(run.ends, 'self 9'), pipe);
});

for (const how of ['fork', 'exec', 'spawn']) {
  test(`a glue program's own pipe ends are named as the ${how} child names the ends it inherits`, {
    timeout: 120000,
  }, async (t) => {
    const kernel = await boot(t);
    const run = await measured(t, kernel, ['pipelink', how]);
    assert.equal(run.calls['proc-fork'], how === 'fork' ? 1 : 0);
    assert.equal(run.calls['proc-exec'], how === 'exec' ? 1 : 0);
    if (how === 'spawn') assert.equal(run.calls['proc-spawn'], 1);
    const pipe = named(run.ends, 'self 7');
    const other = named(run.ends, 'self 9');
    for (const end of ['self 8', `${how} 7`, `${how} 8`, `${how} 3`, `${how} path 4`])
      assert.equal(named(run.ends, end), pipe, end);
    assert.equal(named(run.ends, `${how} 9`), other);
    if (how !== 'exec') {
      assert.equal(named(run.ends, 'after 7'), pipe);
      assert.equal(named(run.ends, 'after 9'), other);
    }
    assert.deepEqual(run.data, [`${how} data x eof`]);
  });
}

test("naming a glue program's own pipe ends asks the kernel once per pipe, shared with fstat", async (t) => {
  const kernel = await boot(t);
  const none = await measured(t, kernel, ['pipelink', 'show', 'none', '99']);
  const run = await measured(t, kernel, ['pipelink', 'self']);
  for (const end of ['self 7', 'self 8', 'self 9']) named(run.ends, end);
  assert.equal(run.calls['fd-info'] - none.calls['fd-info'], 2);
});
