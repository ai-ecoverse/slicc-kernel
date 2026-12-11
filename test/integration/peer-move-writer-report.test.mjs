import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';
import { LATE, WRITER } from './peer-move-writer.mjs';

const base = fileURLToPath(
  new URL('../../node_modules/@ai-ecoverse/wasix-python/', import.meta.url)
);

async function python(t) {
  const kernel = await createNodeKernel();
  t.after(() => kernel.terminate());
  for (const entry of await readdir(base, { recursive: true, withFileTypes: true })) {
    const name = relative(base, join(entry.parentPath, entry.name));
    if (!entry.isFile() || /^lib\/libpython[^/]*\.a$/.test(name)) continue;
    await kernel.writeFile(
      `/node_modules/@ai-ecoverse/wasix-python/${name}`,
      await readFile(join(base, name))
    );
  }
  const text = async (path) => new TextDecoder().decode(await kernel.readFile(path));
  const run = (script, dir, { pwrite = [], fsync = [], short = [], stop = 0, go = false } = {}) =>
    kernel.run(
      [
        'python3',
        '-c',
        [
          'import os, shutil',
          `shutil.rmtree('${dir}', ignore_errors=True); os.makedirs('${dir}')`,
          go ? `open('${dir}/go', 'w').close()` : '',
          "open('/root/ctl', 'w').close()",
          "ro = os.open('/root/ctl', os.O_RDONLY)",
          'real = os.pwrite, os.fsync',
          'k = [0]',
          'def pwrite(fd, data, at):',
          '    i = k[0]; k[0] += 1',
          `    if i + 1 == ${stop}: open('${dir}/stop', 'w').close()`,
          `    if i in ${JSON.stringify(pwrite)}: fd = ro`,
          `    if i in ${JSON.stringify(short)}: data = b''`,
          '    return real[0](fd, data, at)',
          'def fsync(fd):',
          `    if k[0] - 1 in ${JSON.stringify(fsync)}:`,
          "        fd = os.open('/root/ctl', os.O_RDONLY); os.close(fd)",
          '    return real[1](fd)',
          'os.pwrite, os.fsync = pwrite, fsync',
          script,
        ].join('\n'),
      ],
      { cwd: '/' }
    );
  return { run, text };
}

test("the moving tabs' writer reports which call failed, its errno and iteration, and a short write, and nothing when every call succeeds (#2534)", {
  timeout: 300_000,
}, async (t) => {
  const { run, text } = await python(t);
  const clean = await run(WRITER, '/root/rc', { stop: 6 });
  assert.deepEqual(clean, { status: 0, stdout: '6 {}\n', stderr: '' });
  assert.equal(await text('/root/rc/f'), 'xld');
  const pwrite = await run(WRITER, '/root/rc', { pwrite: [2], stop: 6 });
  const fsync = await run(WRITER, '/root/rc', { fsync: [2], short: [4], stop: 6 });
  assert.equal(pwrite.stdout, '6 {8: 1}\n');
  assert.equal(fsync.stdout, pwrite.stdout);
  assert.deepEqual([pwrite.status, fsync.status], [0, 0]);
  assert.deepEqual(JSON.parse(pwrite.stderr), {
    calls: { 'pwrite 8': 1 },
    first: [{ i: 2, call: 'pwrite', errno: 8, name: 'EBADF', pwrite: null }],
  });
  assert.deepEqual(JSON.parse(fsync.stderr), {
    calls: { 'fsync 8': 1, 'short 0': 1 },
    first: [
      { i: 2, call: 'fsync', errno: 8, name: 'EBADF', pwrite: 1 },
      { i: 4, call: null, errno: null, name: null, pwrite: 0 },
    ],
  });
});

test('the late-move writer reports which of its pwrite and fsync failed, with the errno, and a short write, and nothing when both succeed (#2582)', {
  timeout: 300_000,
}, async (t) => {
  const { run, text } = await python(t);
  const seen = async (opts) => {
    const r = await run(LATE, '/root/rl', { go: true, ...opts });
    return { ...r, stderr: r.stderr && JSON.parse(r.stderr), f: await text('/root/rl/f') };
  };
  const failed = (call, pwrite) => ({ i: 0, call, errno: 8, name: 'EBADF', pwrite });
  assert.deepEqual(await seen(), { status: 0, stdout: 'wrote\n', stderr: '', f: 'xld' });
  assert.deepEqual(await seen({ pwrite: [0] }), {
    status: 0,
    stdout: 'errno 8\n',
    stderr: failed('pwrite', null),
    f: 'old',
  });
  assert.deepEqual(await seen({ fsync: [0] }), {
    status: 0,
    stdout: 'errno 8\n',
    stderr: failed('fsync', 1),
    f: 'xld',
  });
  assert.deepEqual(await seen({ short: [0] }), {
    status: 0,
    stdout: 'wrote\n',
    stderr: { i: 0, call: null, errno: null, name: null, pwrite: 0 },
    f: 'old',
  });
});
