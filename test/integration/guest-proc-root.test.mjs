import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';

async function install(kernel, dir, name) {
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(
      `/node_modules/${name}/${relative(fileURLToPath(dir), file)}`,
      await readFile(file)
    );
  }
}

const python = [
  'python3',
  '-c',
  `import os,errno,signal
assert os.path.isdir('/proc/self/root')
signal.alarm(0)
try:
 f=open('/proc/self/root/walk-marker','rb')
except OSError as e:
 assert e.errno==errno.ENOENT
 print('gone')
else:
 with f: print('original' if f.read(1)==b'a' else 'wrong file')`,
];
const jspi = typeof WebAssembly.Suspending === 'function';
for (const [mode, options] of [
  ['WASI', {}],
  ['glue', {}],
  ['kernel', { emscripten: 'kernel' }],
  ['JSPI', { emscripten: 'kernel', blocking: 'async' }],
]) {
  test(`a ${mode} lookup cannot cross a replacement root after following the proc link`, {
    timeout: 60000,
    skip: mode === 'JSPI' && !jspi,
  }, async (t) => {
    const kernel = await createNodeKernel({ ...options, users: 'off' });
    t.after(() => kernel.terminate());
    if (mode === 'WASI')
      await install(
        kernel,
        new URL('../../node_modules/@ai-ecoverse/wasix-python/', import.meta.url),
        '@ai-ecoverse/wasix-python'
      );
    else
      for (const file of ['package.json', 'bin/slashcalls', 'bin/slashcalls.wasm'])
        await kernel.writeFile(
          '/node_modules/slashcalls/' + file,
          await readFile(new URL('fixtures/slashcalls/' + file, import.meta.url))
        );
    const argv = mode === 'WASI' ? python : ['slashcalls', 'proc-root'];
    await kernel.writeFile('/walk-marker', 'a');
    const original = await kernel.run(argv, { cwd: '/' });
    assert.deepEqual([original.status, original.stdout], [0, 'original\n'], original.stderr);
    let pid,
      armed = false,
      changed = false;
    setTestSyscallHook(async (c) => {
      if (c.pid !== pid) return;
      if (c.op === 'proc-alarm') armed = true;
      if (armed && c.op === 'path-request' && c.path === '/walk-marker' && !changed) {
        changed = true;
        await kernel.mount({ type: 'tmpfs', source: 'tmpfs', target: '/' });
        await kernel.writeFile('/walk-marker', 'b');
      }
    });
    t.after(() => setTestSyscallHook(undefined));
    const raced = await kernel.run(argv, {
      cwd: '/',
      onStarted: (p) => {
        pid = p;
      },
    });
    assert.equal(changed, true, raced.stderr);
    assert.deepEqual([raced.status, raced.stdout], [0, 'gone\n'], raced.stderr);
  });
}

test('JS readlink marks a replaced proc root deleted in the sync and async APIs', async (t) => {
  const kernel = await createNodeKernel({ users: 'off' });
  t.after(() => kernel.terminate());
  await kernel.writeFile(
    '/node_modules/rootread/package.json',
    JSON.stringify({ slicc: { commands: { rootread: { abi: 'js', module: 'main.mjs' } } } })
  );
  await kernel.writeFile(
    '/node_modules/rootread/main.mjs',
    `export default async function(ctx) {
      const path='/proc/self/root';
      const refused=async fn=>{try {await fn();return 'found';} catch(e){return e.code;}};
      const lookup=()=>refused(()=>ctx.fs.stat(path+'/../../../walk-marker'));
      const first=[await ctx.fs.readlink(path), await lookup(), await refused(()=>ctx.open(path+'/walk-marker'))];
      ctx.sync.cred();
      await ctx.write(1,[...first,await ctx.fs.readlink(path),ctx.sync.fs.readlink(path),await lookup(),await refused(()=>ctx.sync.fs.stat(path+'/../../../walk-marker'))].join('\\n'));
    }`
  );
  await kernel.writeFile('/walk-marker', 'a');
  let swapped = false,
    pid;
  setTestSyscallHook(async (c) => {
    if (c.pid === pid && c.op === 'proc-cred' && !swapped) {
      swapped = true;
      await kernel.mount({ type: 'tmpfs', source: 'tmpfs', target: '/' });
      await kernel.writeFile('/walk-marker', 'b');
    }
  });
  t.after(() => setTestSyscallHook(undefined));
  const got = await kernel.run(['rootread'], {
    cwd: '/',
    onStarted: (p) => {
      pid = p;
    },
  });
  assert.equal(swapped, true);
  assert.deepEqual(
    [got.status, got.stdout],
    [0, ['/', 'ENOENT', 'ENOENT', '/ (deleted)', '/ (deleted)', 'ENOENT', 'ENOENT'].join('\n')],
    got.stderr
  );
});
