import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';
import { install } from './cut-guests.mjs';

const JSPI = typeof WebAssembly.Suspending === 'function';
const JS = `export default async (ctx) => {
  for (const n of [1, 2]) {
    const { dev, ino, mode, isFifo } = ctx.sync.fs.stat('/dev/fd/' + n);
    await ctx.write(1, [dev, ino, mode, isFifo ? 'fifo' : 'other'].join(' ') + '\\n');
  }
  return 0;
};`;
const PYTHON = `import os, stat
for fd in 1, 2:
    s = os.fstat(fd)
    print(s.st_dev, s.st_ino, s.st_mode, 'fifo' if stat.S_ISFIFO(s.st_mode) else 'other')`;
const PROGRAMS = {
  'an Emscripten program': "stat -L -c '%d %i %f %F' /dev/fd/1 /dev/fd/2",
  'a WASIX program': `python3 -c "${PYTHON}"`,
  'a JS program': 'jsstat',
};

for (const [where, options] of [
  ['with the glue', {}],
  ["with emscripten: 'kernel'", { emscripten: 'kernel' }],
  ['on the async (JSPI) host', { emscripten: 'kernel', blocking: 'async' }],
])
  test(`fstat(1) and fstat(2) of a program whose output is captured show one pipe after 2>&1 and two without it, ${where}, in Emscripten, WASIX and JS programs (#2781)`, {
    timeout: 120_000,
    skip: options.blocking && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false,
  }, async (t) => {
    const kernel = await createNodeKernel({ users: 'enforce', ...options });
    t.after(() => kernel.terminate());
    for (const name of ['wasm-bash', 'wasm-coreutils', 'wasix-python']) await install(kernel, name);
    const slicc = { commands: { jsstat: { abi: 'js', module: 'main.mjs' } } };
    await kernel.writeFile('/node_modules/jsstat/package.json', JSON.stringify({ slicc }));
    await kernel.writeFile('/node_modules/jsstat/main.mjs', JS);
    const seen = async (script) => {
      const r = await kernel.run(['bash', '-c', script], { cwd: '/tmp' });
      assert.deepEqual([r.status, r.stderr], [0, ''], script);
      return r.stdout.trimEnd().split('\n');
    };
    const programs = Object.entries(PROGRAMS).filter(
      ([name]) => !options.blocking || name !== 'a JS program'
    );
    for (const [name, command] of programs) {
      const [out, err] = await seen(`${command} 2>&1`);
      assert.equal(out, err, name);
      assert.match(out, / fifo$/, name);
      const [first, second] = await seen(command);
      assert.notEqual(first, second, name);
      assert.match(second, / fifo$/, name);
    }
    const both = 'exec 2>&1; [ /dev/stdout -ef /dev/stderr ] && echo same; echo to > /dev/stdout';
    assert.deepEqual(await seen(both), ['same', 'to']);
    await kernel.users.add({ name: 'cone' });
    const cone = await kernel.run(
      ['bash', '-c', 'echo out > /dev/stdout; echo err > /dev/stderr'],
      {
        cwd: '/tmp',
        user: 'cone',
      }
    );
    assert.deepEqual(cone, { status: 0, stdout: 'out\n', stderr: 'err\n' });
  });
