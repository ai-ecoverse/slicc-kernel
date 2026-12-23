import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';

const fixture = new URL('./fixtures/pipepath/', import.meta.url);
const FILES = ['package.json', 'bin/pipepath', 'bin/pipepath.wasm'];
const MODES = [
  ['kernel', { emscripten: 'kernel' }],
  ['JSPI', { emscripten: 'kernel', blocking: 'async' }],
];
const OPS = ['proc-fork', 'proc-exec', 'proc-spawn', 'fd-info', 'fd-vfs-stat'];

async function run(t, options, argv, extra = {}) {
  const kernel = await createNodeKernel({ users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  for (const file of FILES) {
    await kernel.writeFile(
      `/node_modules/pipepath/${file}`,
      await readFile(new URL(file, fixture))
    );
  }
  await kernel.users.add({ name: 'cone' });
  const calls = { all: 0, ...Object.fromEntries(OPS.map((op) => [op, 0])) };
  setTestSyscallHook(({ op }) => {
    calls.all++;
    if (op in calls) calls[op]++;
  });
  t.after(() => setTestSyscallHook(undefined));
  const result = await kernel.run(argv, { user: 'cone', cwd: '/home/cone', ...extra });
  setTestSyscallHook(undefined);
  assert.equal(result.status, 0, result.stderr);
  const ends = new Map();
  const data = new Map();
  for (const line of result.stderr.trimEnd().split('\n')) {
    const end = /^(.+?) (\S+) \| (\S+) \| (\S+) \| (\S+) (\d+):(\d+) \| (\S+)$/.exec(line);
    const read = /^(.+) data (.+)$/.exec(line);
    const counted = /^count (\d+) (.+)$/.exec(line);
    if (counted) data.set(`count ${counted[1]}`, counted[2]);
    else if (end) {
      const [, label, proc, dev, pid, type, st, ino, access] = end;
      ends.set(label, { names: [proc, dev, pid], type, id: `${st}:${ino}`, ino, access });
    } else if (read) data.set(read[1], read[2]);
    else assert.fail(`unexpected line ${line}`);
  }
  return { ends, data, calls, stderr: result.stderr };
}

function end(ends, label) {
  const found = ends.get(label);
  assert.ok(found, label);
  return found;
}

function named(ends, label) {
  const found = end(ends, label);
  assert.equal(new Set(found.names).size, 1, `${label} reads one name through every spelling`);
  return found.names[0];
}

function namesPipe(ends, label, pipe) {
  const found = end(ends, label);
  assert.equal(found.type, 'fifo', label);
  assert.equal(found.id, pipe.id, `${label} is the original pipe`);
  assert.equal(named(ends, label), `pipe:[${pipe.ino}]`, label);
  assert.equal(found.access, 'inert', `${label} stays path-only`);
}

for (const [name, options] of MODES) {
  const skip = !!options.blocking && typeof WebAssembly.Suspending !== 'function';

  test(`readlink of an O_PATH reopen of a pipe end names the pipe it holds, also after the end is closed and its number reused, in ${name} mode`, {
    skip,
    timeout: 120000,
  }, async (t) => {
    const run1 = await run(t, options, ['pipepath', 'refs', '.'], { stdin: 'bytes in\n' });
    const { ends, data } = run1;
    const pipe = end(ends, 'source 7');
    const other = end(ends, 'source 9');
    assert.notEqual(pipe.id, other.id);
    assert.equal(end(ends, 'source 8').id, pipe.id);
    for (const label of ['ref proc 7', 'ref dev 8', 'ref pid 7', 'ref dup', 'ref of ref'])
      namesPipe(ends, label, pipe);
    namesPipe(ends, 'ref other 9', other);
    for (const label of [
      'closed 7',
      'reused pipe 7',
      'reused pipe dup',
      'reused pipe ref of ref',
      'reused file 7',
      'ends closed',
      'ends closed dup',
    ])
      namesPipe(ends, label, pipe);
    assert.equal(end(ends, 'reused pipe source 7').id, other.id);
    assert.equal(named(ends, 'reused pipe source 7'), `pipe:[${other.ino}]`);
    assert.equal(named(ends, 'reused file source 7'), '/home/cone/plain');
    assert.equal(named(ends, 'ref file 11'), '/home/cone/plain');
    assert.equal(end(ends, 'ref file 11').id, end(ends, 'source 11').id);
    namesPipe(ends, 'ref stdout 1', end(ends, 'ref stdout 1'));
    for (const label of ['ref fifo 10', 'ref stdin 0']) {
      assert.doesNotMatch(named(ends, label), /^pipe:/, label);
      assert.equal(end(ends, label).access, 'inert', label);
    }
    assert.equal(end(ends, 'ref fifo 10').id, end(ends, 'source 10').id);
    for (const label of ['ref live', 'reused pipe', 'ends closed']) {
      const read = data.get(label);
      assert.ok(read, label);
      assert.ok(
        read.startsWith('error ') || read.startsWith(`opened ${pipe.ino} `),
        `${label}: ${read}`
      );
      assert.doesNotMatch(read, /read q$/, `${label} reads no other pipe`);
    }
  });

  for (const how of ['fork', 'exec', 'spawn']) {
    test(`an O_PATH reopen of a pipe end passed through ${how} names the pipe it holds after its source number is reused, in ${name} mode`, {
      skip,
      timeout: 120000,
    }, async (t) => {
      const { ends, calls } = await run(t, options, ['pipepath', 'inherit', how]);
      assert.equal(calls['proc-fork'], how === 'fork' ? 1 : 0);
      assert.equal(calls['proc-exec'], how === 'exec' ? 1 : 0);
      if (how === 'spawn') assert.equal(calls['proc-spawn'], 1);
      const pipe = end(ends, 'parent ref');
      assert.equal(pipe.type, 'fifo');
      assert.equal(named(ends, 'parent ref'), `pipe:[${pipe.ino}]`);
      namesPipe(ends, `${how} ref`, pipe);
      if (how !== 'exec') namesPipe(ends, 'after ref', pipe);
      const reused = end(ends, `${how} 7`);
      assert.notEqual(reused.id, pipe.id);
      assert.equal(named(ends, `${how} 7`), `pipe:[${reused.ino}]`);
    });
  }

  test(`each readlink of an O_PATH reopen asks the kernel twice, of a pipe end once, in ${name} mode`, {
    skip,
    timeout: 180000,
  }, async (t) => {
    const asked = async (fd, times) => {
      const counted = await run(t, options, ['pipepath', 'count', '.', String(fd), String(times)], {
        stdin: 'x',
      });
      const link = counted.data.get(`count ${fd}`);
      if (times === 0) assert.equal(link, 'none');
      else if (fd === 7) assert.match(link, /^pipe:\[\d+\]$/);
      else if (fd !== 20) assert.doesNotMatch(link, /^pipe:/);
      return counted.calls;
    };
    for (const [fd, per] of [
      [7, { 'fd-info': 1, 'fd-vfs-stat': 0 }],
      [20, { 'fd-info': 1, 'fd-vfs-stat': 1 }],
      [24, { 'fd-info': 1, 'fd-vfs-stat': 1 }],
      [25, { 'fd-info': 1, 'fd-vfs-stat': 1 }],
      [28, { 'fd-info': 1, 'fd-vfs-stat': 1 }],
    ]) {
      const none = await asked(fd, 0);
      const eight = await asked(fd, 8);
      for (const op of ['fd-info', 'fd-vfs-stat'])
        assert.equal(eight[op] - none[op], 8 * per[op], `fd ${fd} ${op}`);
      assert.equal(eight.all - none.all, 8 * (per['fd-info'] + per['fd-vfs-stat']), `fd ${fd}`);
    }
  });
}

test('an O_PATH reopen of a pipe end names the pipe in glue mode too', {
  timeout: 120000,
}, async (t) => {
  const { ends } = await run(t, {}, ['pipepath', 'refs', '.'], { stdin: 'bytes in\n' });
  const pipe = end(ends, 'source 7');
  for (const label of ['ref proc 7', 'ref dup', 'closed 7', 'reused file 7', 'ends closed'])
    namesPipe(ends, label, pipe);
});
