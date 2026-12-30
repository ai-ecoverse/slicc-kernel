import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import 'fake-indexeddb/auto';
import { attachKernel } from '../../dist/node.js';
import { lastingRoot } from '../../src/fs/lasting-meta.ts';
import { IN_PLACE_BYTES } from '../../src/fs/write-aside.ts';
import { install } from './cut-guests.mjs';
import { cutStorage } from './cut-storage.mjs';
import { createKernelOn, webkitDisk } from './webkit-opfs.mjs';

const TIMEOUT = { timeout: 300_000 };
const JSPI = typeof WebAssembly.Suspending === 'function';
const LARGE = 'n'.repeat(IN_PLACE_BYTES + 1);
const ROUNDS = 6;

const running = [];
after(() => Promise.all(running.map((kernel) => kernel.terminate())));

async function cutKernel(options = {}) {
  const disk = webkitDisk();
  const storage = cutStorage(disk.tab().root);
  const name = `cut-${crypto.randomUUID()}`;
  const { storage: lasting, meta } = await lastingRoot(
    { top: storage.top, locks: navigator.locks, factory: storage.factory },
    name
  );
  const kernel = await createKernelOn(disk, { ...options, root: lasting.root(), meta });
  running.push(kernel);
  return { kernel, disk, storage };
}

const JS = `
const bytes = (text) => new TextEncoder().encode(text);
export default async function main(ctx) {
  for (let i = 0; i < ${ROUNDS}; i++) {
    await ctx.fs.writeFile('/tmp/out', bytes('js ' + i));
    const file = await ctx.open('/tmp/out', { write: true, append: true });
    await file.write(0, bytes('.'));
    await file.close();
    await ctx.fs.rename('/tmp/out', '/tmp/js' + i);
    ctx.sync.fs.writeFile('/tmp/sync', bytes('sync ' + i));
    ctx.sync.fs.rename('/tmp/sync', '/tmp/jssync' + i);
    const back = new TextDecoder().decode(await ctx.fs.readFile('/tmp/js' + i));
    if (back !== 'js ' + i + '.') throw new Error(back);
    if (i > 0) await ctx.fs.rm('/tmp/js' + (i - 1));
  }
  return 0;
}`;
const PYTHON = `
import os, sys, threading
def work():
    for i in range(${ROUNDS}):
        with open('/tmp/out', 'w') as f: f.write('python' * 12000)
        with open('/tmp/out', 'a') as f: f.write(str(i))
        with open('/tmp/out', 'r+') as f:
            f.seek(0); f.write('P'); f.flush(); os.fsync(f.fileno())
        os.replace('/tmp/out', '/tmp/py%d' % i)
        with open('/tmp/py%d' % i) as f:
            assert f.read() == 'P' + ('python' * 12000)[1:] + str(i)
        os.makedirs('/tmp/dir%d/in' % i); os.rename('/tmp/dir%d' % i, '/tmp/pydir%d' % i)
        if i > 0: os.unlink('/tmp/py%d' % (i - 1))
if sys.argv[1:]:
    t = threading.Thread(target=work); t.start(); t.join()
else: work()
`;
const SHELL = `
set -e
for i in $(seq ${ROUNDS}); do
  echo one > out; echo two > out; echo three >> out; cp in copy; mv copy sh$i; cat sh$i > /dev/null
  mkdir -p tree$i/in; mv out tree$i/in/f; mv tree$i shtree$i
  test $i = 1 || rm sh$((i - 1))
done
cat shtree*/in/f`;
const HOSTS = [
  ['Emscripten in its glue', {}],
  ["emscripten: 'kernel'", { emscripten: 'kernel' }],
  ['the async host', { blocking: 'async', emscripten: 'kernel' }],
];
const LAST = ROUNDS - 1;

for (const [host, options] of HOSTS)
  test(`${host}: programs of every kind go on while the storage breaks again and again`, {
    ...TIMEOUT,
    skip: options.blocking === 'async' && !JSPI && 'this Node has no JSPI',
  }, async () => {
    const { kernel, disk, storage } = await cutKernel(options);
    for (const name of ['wasm-bash', 'wasm-coreutils', 'wasix-python']) await install(kernel, name);
    await kernel.writeFile(
      '/node_modules/jw/package.json',
      JSON.stringify({ name: 'jw', slicc: { commands: { jw: { abi: 'js', module: 'm.mjs' } } } })
    );
    await kernel.writeFile('/node_modules/jw/m.mjs', JS);
    await kernel.writeFile('/tmp/in', LARGE);
    let cuts = 0;
    const run = async (argv, every, plan) => {
      storage.plan({ at: every, every, grows: 3, ...plan });
      const r = await kernel.run(argv, { cwd: '/tmp' });
      assert.equal(r.status, 0, `${argv[0]}: ${r.stderr}`);
      assert.ok(storage.state.cuts > 0, `${argv[0]}: ${storage.state.steps} steps`);
      cuts += storage.state.cuts;
      storage.plan();
      return r.stdout;
    };
    for (const [every, plan] of [
      [61, { done: false }],
      [67, { done: true, late: 3 }],
    ]) {
      const out = await run(['bash', '-c', SHELL], every, plan);
      assert.equal(out, 'two\nthree\n'.repeat(ROUNDS));
      assert.equal(disk.text(`/tmp/sh${ROUNDS}`), LARGE);
      assert.equal(disk.text(`/tmp/sh${LAST}`), undefined);
      for (const thread of [[], ['thread']]) {
        await run(['python3', '-c', PYTHON, ...thread], every, plan);
        assert.equal(disk.text(`/tmp/py${LAST}`), `P${'python'.repeat(12000).slice(1)}${LAST}`);
        assert.equal(disk.text(`/tmp/py${LAST - 1}`), undefined);
        await kernel.run(['bash', '-c', 'rm -r pydir* py*'], { cwd: '/tmp' });
      }
      if (options.blocking !== 'async') {
        await run(['jw'], every, plan);
        assert.equal(disk.text(`/tmp/js${LAST}`), `js ${LAST}.`);
        assert.equal(disk.text(`/tmp/jssync${LAST}`), `sync ${LAST}`);
        assert.equal(disk.text(`/tmp/js${LAST - 1}`), undefined);
      }
      await kernel.run(['bash', '-c', 'rm -r sh*'], { cwd: '/tmp' });
    }
    assert.ok(cuts > 15, `${cuts} losses`);
    assert.deepEqual(disk.names('/.slicc-unlinked'), []);
  });

test('a client goes on while the storage breaks again and again', TIMEOUT, async () => {
  const { kernel, disk, storage } = await cutKernel();
  const client = await attachKernel(await kernel.connect());
  for (const every of [41, 43]) {
    storage.plan({ at: every, every, grows: 3, done: every === 43 });
    for (let i = 0; i < ROUNDS; i++) {
      await client.fs.writeFile('/tmp/c', `client ${i}`);
      await client.fs.rename('/tmp/c', `/tmp/c${i}`);
      assert.equal(new TextDecoder().decode(await client.fs.readFile(`/tmp/c${i}`)), `client ${i}`);
      await client.fs.mkdir(`/tmp/d${i}`);
      await client.fs.writeFile(`/tmp/d${i}/f`, LARGE);
      if (i > 0) await client.fs.rm(`/tmp/d${i - 1}`, { recursive: true });
    }
    assert.ok(storage.state.cuts > 3, `${storage.state.cuts} losses`);
    storage.plan();
    assert.equal(disk.text(`/tmp/d${LAST}/f`), LARGE);
    assert.equal(disk.text(`/tmp/d${LAST - 1}/f`), undefined);
    await client.fs.rm(`/tmp/d${LAST}`, { recursive: true });
  }
  await client.close();
});
