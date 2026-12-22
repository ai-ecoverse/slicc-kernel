import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';
import { LATE, lostWrites, WRITER } from './peer-move-writer.mjs';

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
  const run = (
    script,
    dir,
    { pwrite = [], fsync = [], short = [], stop = 0, go = false, readlink = false } = {}
  ) =>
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
          ...(readlink
            ? [
                'real_readlink = os.readlink',
                'def readlink(path):',
                "    fd = os.open('/root/ctl', os.O_RDONLY); os.close(fd)",
                "    return real_readlink('/proc/self/fd/%d' % fd)",
                'os.readlink = readlink',
              ]
            : []),
          script,
        ].join('\n'),
      ],
      { cwd: '/' }
    );
  return { kernel, run, text };
}

test("the moving tabs' writer reports which call failed, its errno and iteration, and a short write, and nothing when every call succeeds, and its file shows each write that did not land (#2534, #2738)", {
  timeout: 300_000,
}, async (t) => {
  const { run, text } = await python(t);
  const clean = await run(WRITER, '/root/rc', { stop: 6 });
  assert.deepEqual(clean, { status: 0, stdout: '6 {}\n', stderr: '' });
  const lost = async () => lostWrites(await text('/root/rc/f'), 6);
  assert.equal(await text('/root/rc/f'), 'oldxxxxxx');
  assert.deepEqual(await lost(), []);
  const pwrite = await run(WRITER, '/root/rc', { pwrite: [2], stop: 6 });
  assert.deepEqual(await lost(), [2]);
  const fsync = await run(WRITER, '/root/rc', { fsync: [2], short: [4], stop: 6 });
  assert.deepEqual(await lost(), [4]);
  await run(WRITER, '/root/rc', { short: [0, 5], stop: 6 });
  assert.deepEqual(await lost(), [0, 5]);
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

test("the late-move writer reports which of its pwrite and fsync failed, with the errno, and a short write, and then its descriptor's name, or why reading the name failed without changing that report (#2582)", {
  timeout: 300_000,
}, async (t) => {
  const { run, text } = await python(t);
  const seen = async (opts) => {
    const r = await run(LATE, '/root/rl', { go: true, ...opts });
    return {
      ...r,
      stderr: r.stderr
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
      f: await text('/root/rl/f'),
    };
  };
  const failed = (call, pwrite) => ({ i: 0, call, errno: 8, name: 'EBADF', pwrite });
  const named = { target: '/root/rl/f' };
  const unnamed = { target: null, errno: 44, name: 'ENOENT' };
  for (const [opts, stdout, report, f] of [
    [{}, 'wrote\n', [], 'xld'],
    [{ pwrite: [0] }, 'errno 8\n', [failed('pwrite', null)], 'old'],
    [{ fsync: [0] }, 'errno 8\n', [failed('fsync', 1)], 'xld'],
    [{ short: [0] }, 'wrote\n', [{ i: 0, call: null, errno: null, name: null, pwrite: 0 }], 'old'],
  ]) {
    assert.deepEqual(await seen(opts), { status: 0, stdout, stderr: [...report, named], f });
    assert.deepEqual(await seen({ ...opts, readlink: true }), {
      status: 0,
      stdout,
      stderr: [...report, unnamed],
      f,
    });
  }
});

test("the late-move writer names the file another process moved its descriptor's file to, where its byte lands, and the file itself when nothing moved (#2582)", {
  timeout: 300_000,
}, async (t) => {
  const { kernel, run, text } = await python(t);
  const writer = run(LATE, '/root/rl');
  const mover = await kernel.run(
    [
      'python3',
      '-c',
      [
        'import os, time',
        "while not os.path.exists('/root/rl/ready'): time.sleep(0.01)",
        "os.rename('/root/rl/f', '/root/rl/g')",
        "open('/root/rl/go', 'w').close()",
        "print('moved')",
      ].join('\n'),
    ],
    { cwd: '/' }
  );
  assert.deepEqual(mover, { status: 0, stdout: 'moved\n', stderr: '' });
  assert.deepEqual(await writer, {
    status: 0,
    stdout: 'wrote\n',
    stderr: '{"target": "/root/rl/g"}\n',
  });
  assert.equal(await text('/root/rl/g'), 'xld');
  await assert.rejects(text('/root/rl/f'), { code: 'ENOENT' });
  assert.deepEqual(await run(LATE, '/root/rl', { go: true }), {
    status: 0,
    stdout: 'wrote\n',
    stderr: '{"target": "/root/rl/f"}\n',
  });
  assert.equal(await text('/root/rl/f'), 'xld');
  await assert.rejects(text('/root/rl/g'), { code: 'ENOENT' });
});
