import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { IN_PLACE_BYTES } from '../../src/fs/write-aside.ts';
import { install } from './cut-guests.mjs';
import { createKernelOn, webkitDisk } from './webkit-opfs.mjs';

const HIDDEN = '/.slicc-unlinked';
const TIMEOUT = { timeout: 300_000 };
const JSPI = typeof WebAssembly.Suspending === 'function';
const LARGE = 'n'.repeat(IN_PLACE_BYTES + 1);

const running = [];
after(() => Promise.all(running.map((kernel) => kernel.terminate())));

const JS = `export default async function main(ctx) {
  const bytes = new TextEncoder().encode('from js');
  await ctx.fs.writeFile('/tmp/out', bytes);
  await ctx.fs.writeFile('/tmp/out', bytes);
  const file = await ctx.open('/tmp/out', { write: true, append: true });
  await file.write(0, bytes);
  await file.close();
  await ctx.fs.rename('/tmp/out', '/tmp/js');
  return 0;
}`;
const PYTHON = `
import os, shutil, sys, threading
def work():
    for _ in range(2):
        with open('/tmp/out', 'w') as f: f.write('from python' * 9000)
    with open('/tmp/out', 'a') as f: f.write('.')
    os.replace('/tmp/out', '/tmp/py')
    shutil.copyfile('/tmp/py', '/tmp/copy')
    os.truncate('/tmp/copy', 4)
if sys.argv[1:]:
    t = threading.Thread(target=work); t.start(); t.join()
else: work()
`;
const SHELL =
  'echo one > out; echo two > out; echo three >> out; cp out copy; cp in copy; mv copy out; rm in; cat out';
const HOSTS = [
  ['Emscripten in its glue', {}],
  ["emscripten: 'kernel'", { emscripten: 'kernel' }],
  ['the async host', { blocking: 'async', emscripten: 'kernel' }],
];

for (const [host, options] of HOSTS)
  test(`${host}: programs of every kind write without a stream`, {
    ...TIMEOUT,
    skip: options.blocking === 'async' && !JSPI && 'this Node has no JSPI',
  }, async () => {
    const disk = webkitDisk();
    const kernel = await createKernelOn(disk, options);
    running.push(kernel);
    for (const name of ['wasm-bash', 'wasm-coreutils', 'wasix-python']) await install(kernel, name);
    await kernel.writeFile(
      '/node_modules/jw/package.json',
      JSON.stringify({ name: 'jw', slicc: { commands: { jw: { abi: 'js', module: 'm.mjs' } } } })
    );
    await kernel.writeFile('/node_modules/jw/m.mjs', JS);
    await kernel.writeFile('/tmp/in', LARGE);
    const run = async (argv) => {
      const r = await kernel.run(argv, { cwd: '/tmp' });
      assert.equal(r.status, 0, `${argv[0]}: ${r.stderr}`);
      return r.stdout;
    };
    assert.equal(await run(['bash', '-c', SHELL]), LARGE);
    if (options.blocking !== 'async') {
      await run(['jw']);
      assert.equal(disk.text('/tmp/js'), 'from jsfrom js');
    }
    for (const thread of [[], ['thread']]) {
      await run(['python3', '-c', PYTHON, ...thread]);
      assert.equal(disk.text('/tmp/py'), `${'from python'.repeat(9000)}.`);
      assert.equal(disk.text('/tmp/copy'), 'from');
    }
    assert.deepEqual(disk.names(HIDDEN), []);
    assert.deepEqual(disk.streams(), []);
  });

const FILES = 300;

async function packed() {
  const dir = await mkdtemp(join(tmpdir(), 'slicc-webkit-'));
  await mkdir(join(dir, 'package'));
  await writeFile(join(dir, 'package/package.json'), '{"name":"many","version":"1.0.0"}');
  for (let i = 0; i < FILES; i++) await writeFile(join(dir, `package/f${i}.js`), `// ${i}\n`);
  execFileSync('tar', ['czf', join(dir, 'm.tgz'), '-C', dir, 'package']);
  const bytes = await readFile(join(dir, 'm.tgz'));
  await rm(dir, { recursive: true, force: true });
  return bytes;
}

test(
  'pnpm installs a package without a stream, and does not move each file into place',
  TIMEOUT,
  async () => {
    const disk = webkitDisk();
    const tab = disk.tab();
    const kernel = await createKernelOn(disk, {}, tab);
    running.push(kernel);
    for (const name of ['wasm-bash', 'wasm-coreutils', 'wasm-tls-engine', 'wasi-pnpm'])
      await install(kernel, name);
    await kernel.writeFile('/srv/m.tgz', await packed());
    tab.state.names.length = 0;
    const add =
      'mkdir -p /home/a && cd /home/a && echo {} > package.json && pnpm add file:/srv/m.tgz';
    const r = await kernel.run(['bash', '-c', add], { cwd: '/' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const count = (step) => tab.state.names.filter((name) => name === step).length;
    const found = await kernel.run(['bash', '-c', 'cat node_modules/many/f*.js | wc -l'], {
      cwd: '/home/a',
    });
    assert.equal(found.stdout.trim(), String(FILES));
    assert.deepEqual(disk.names(HIDDEN), []);
    assert.deepEqual(disk.streams(), []);
    const steps = { makes: count('make'), writes: count('write'), moves: count('move') };
    assert.ok(steps.moves < FILES / 3, JSON.stringify(steps));
  }
);
