import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';
import { install } from './cut-guests.mjs';

const jspi = typeof WebAssembly.Suspending === 'function';

const hosts = [
  ['the default host', {}],
  ["emscripten: 'kernel'", { emscripten: 'kernel' }],
  ["blocking: 'async'", { emscripten: 'kernel', blocking: 'async' }, !jspi],
];

const OPENER = `export default async function main(ctx) {
  const f = await ctx.open(ctx.argv[1], { read: true, write: true, truncate: true });
  await f.close();
  return 0;
}`;

const python = (setup, op) =>
  [
    'import os, time',
    "name = 'stamp'",
    'os.close(os.open(name, os.O_CREAT | os.O_WRONLY, 0o644))',
    ...setup,
    'os.utime(name, (1577934245, 1577934245))',
    'was = os.stat(name)',
    'time.sleep(0.05)',
    ...op,
    'now = os.stat(name)',
    'print(now.st_size, now.st_mtime_ns > was.st_mtime_ns, now.st_ctime_ns > was.st_ctime_ns)',
  ].join('\n');

const wasi = [
  ['ftruncate', [], ['fd = os.open(name, os.O_RDWR)', 'os.ftruncate(fd, 0)']],
  ['O_RDWR|O_TRUNC', [], ['fd = os.open(name, os.O_RDWR | os.O_TRUNC)']],
  ['O_WRONLY|O_TRUNC', [], ['fd = os.open(name, os.O_WRONLY | os.O_TRUNC)']],
  ['O_WRONLY|O_CREAT|O_TRUNC', [], ['fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_TRUNC)']],
  ['O_RDONLY|O_TRUNC', [], ['fd = os.open(name, os.O_RDONLY | os.O_TRUNC)']],
  [
    'O_TRUNC with another descriptor open',
    ['a = os.open(name, os.O_RDWR)'],
    ['fd = os.open(name, os.O_RDWR | os.O_TRUNC)'],
  ],
  [
    'O_TRUNC by its /dev/fd name',
    ['a = os.open(name, os.O_RDWR)'],
    ["fd = os.open(f'/dev/fd/{a}', os.O_RDWR | os.O_TRUNC)"],
  ],
  ['O_TRUNC then close', [], ['os.close(os.open(name, os.O_RDWR | os.O_TRUNC))']],
  [
    'O_TRUNC through a symlink',
    ["os.symlink(name, 'link')"],
    ["fd = os.open('link', os.O_RDWR | os.O_TRUNC)"],
  ],
];

for (const [host, options, skip] of hosts) {
  const booted = async (t) => {
    const kernel = await createNodeKernel(options);
    t.after(() => kernel.terminate());
    return kernel;
  };
  for (const [label, setup, op] of wasi)
    test(`WASI ${label} on an empty file moves its mtime and ctime, with ${host}`, {
      skip,
    }, async (t) => {
      const kernel = await booted(t);
      await install(kernel, 'wasix-python');
      const r = await kernel.run(['python3', '-c', python(setup, op)], { cwd: '/tmp' });
      assert.deepEqual([r.stdout.trim(), r.stderr], ['0 True True', '']);
    });
  const redirect = ['bash redirect', ['bash', '-c', ': > /tmp/stamp']];
  const js = ['JS open', ['opener', '/tmp/stamp']];
  for (const [label, op] of options.blocking === 'async' ? [redirect] : [redirect, js])
    test(`${label} on an empty file moves its mtime and ctime, with ${host}`, {
      skip,
    }, async (t) => {
      const kernel = await booted(t);
      for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
      await kernel.writeFile(
        '/node_modules/opener/package.json',
        JSON.stringify({
          name: 'opener',
          slicc: { commands: { opener: { abi: 'js', module: 'main.mjs' } } },
        })
      );
      await kernel.writeFile('/node_modules/opener/main.mjs', OPENER);
      const look = async () =>
        (await kernel.run(['stat', '-c', '%s %.3Y %.3Z', '/tmp/stamp'])).stdout
          .trim()
          .split(' ')
          .map(Number);
      await kernel.writeFile('/tmp/stamp', '');
      await kernel.run(['touch', '-d', '@1577934245', '/tmp/stamp']);
      const was = await look();
      const r = await kernel.run(op);
      assert.equal(r.status, 0, r.stderr);
      const now = await look();
      assert.deepEqual(
        [now[0], now[1] > was[1], now[2] > was[2]],
        [0, true, true],
        `${was} -> ${now}`
      );
    });
}
