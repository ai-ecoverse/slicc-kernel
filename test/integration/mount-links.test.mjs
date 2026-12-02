import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';
import { inProcessMount } from '../../src/mount/in-process.ts';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);

async function install(kernel, name) {
  const base = new URL(`${name}/`, modules);
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(
      `/node_modules/@ai-ecoverse/${name}/${relative(fileURLToPath(base), file)}`,
      await readFile(file)
    );
  }
}

for (const users of ['off', 'enforce']) {
  test(`kernel Emscripten rmdir protects fixed roots through linked parents, users ${users}`, async (t) => {
    const k = await createNodeKernel({ users, emscripten: 'kernel' });
    t.after(() => k.terminate());
    for (const pkg of ['wasm-coreutils', 'wasm-bash']) await install(k, pkg);
    const cmd = async (script) => k.run(['bash', '-c', script], { cwd: '/' });
    const ready = await cmd('ln -s / /r && ln -s /r/tmp /tmp-link');
    assert.equal(ready.status, 0, ready.stderr);
    const removed = await k.run(['rmdir', '/r/tmp']);
    assert.equal(removed.status, 1);
    assert.match(removed.stderr, /Resource busy/);
    const leaf = await k.run(['rmdir', '/tmp-link']);
    assert.equal(leaf.status, 1);
    assert.match(leaf.stderr, /Not a directory/);
    assert.equal((await cmd('test -d /tmp && test -L /tmp-link')).status, 0);
  });
}

test('kernel Emscripten rename protects the source and destination mount roots behind a linked parent', async (t) => {
  const k = await createNodeKernel({ emscripten: 'kernel', users: 'enforce' });
  t.after(() => k.terminate());
  for (const pkg of ['wasm-coreutils', 'wasm-bash']) await install(k, pkg);
  for (const file of ['package.json', 'bin/slashcalls', 'bin/slashcalls.wasm'])
    await k.writeFile(
      '/node_modules/slashcalls/' + file,
      await readFile(new URL('fixtures/slashcalls/' + file, import.meta.url))
    );
  assert.equal((await k.run(['bash', '-ec', 'mkdir /tmp/empty && ln -s / /r'])).status, 0);
  const rename = (a, b) => k.run(['slashcalls', 'rename-entry', a, b]);
  assert.equal((await rename('/r/tmp', '/x')).status, 10);
  assert.equal((await rename('/tmp/empty', '/r/tmp')).status, 10);
  assert.equal(
    (await k.run(['bash', '-ec', 'test -d /tmp && test -d /tmp/empty && test ! -e /x'])).status,
    0
  );
});

test('a mount target cannot be removed while its driver is attaching', {
  timeout: 60000,
}, async (t) => {
  const k = await createNodeKernel({ users: 'off' });
  t.after(() => k.terminate());
  await install(k, 'wasm-coreutils');
  await k.writeFile(
    '/node_modules/remove/package.json',
    JSON.stringify({ slicc: { commands: { remove: { abi: 'js', module: 'main.mjs' } } } })
  );
  await k.writeFile(
    '/node_modules/remove/main.mjs',
    `export default async ctx=>{try {if(ctx.argv[2])await ctx.fs.rename(ctx.argv[1],ctx.argv[2]);else await ctx.fs.rm(ctx.argv[1]);await ctx.write(1,'changed')} catch(e){await ctx.write(1,e.code)}}`
  );
  assert.equal((await k.run(['mkdir', '-p', '/tree/disk'])).status, 0);
  assert.equal((await k.run(['ln', '-s', '/tree', '/tree-link'])).status, 0);
  assert.equal((await k.run(['mkdir', '/empty'])).status, 0);
  const entered = Promise.withResolvers(),
    resume = Promise.withResolvers();
  const handlers = {
    mount: async () => {
      entered.resolve();
      await resume.promise;
    },
    getattr: async () => ({ kind: 'directory', size: 0, mtime: 0 }),
    readdir: async () => [],
  };
  const mounting = k.mount(
    inProcessMount({ type: 'delayed', source: 'none', target: '/tree-link/disk' }, { handlers })
  );
  try {
    await entered.promise;
    assert.deepEqual(await k.run(['rm', '-rf', '/no/such/x']), {
      status: 0,
      stdout: '',
      stderr: '',
    });
    for (const path of ['/tree/disk', '/tree-link/disk', '/tree']) {
      const r = await k.run(['remove', path]);
      assert.deepEqual(r, { status: 0, stdout: 'EBUSY', stderr: '' }, path);
    }
    for (const [from, to] of [
      ['/tree-link/disk', '/moved-disk'],
      ['/tree', '/moved-tree'],
      ['/empty', '/tree-link/disk'],
    ]) {
      const r = await k.run(['remove', from, to]);
      assert.deepEqual(r, { status: 0, stdout: 'EBUSY', stderr: '' }, from + ' -> ' + to);
    }
  } finally {
    resume.resolve();
    await mounting;
  }
  assert.equal((await k.run(['ln', '-s', '/', '/r'])).status, 0);
  assert.deepEqual(await k.run(['remove', '/r/tree']), { status: 0, stdout: 'EBUSY', stderr: '' });
  for (const [from, to] of [
    ['/tree', '/moved-tree'],
    ['/tree-link/disk', '/moved-disk'],
    ['/empty', '/r/tree'],
  ]) {
    assert.deepEqual(await k.run(['remove', from, to]), { status: 0, stdout: 'EBUSY', stderr: '' });
  }
  assert.ok((await k.mounts()).some((entry) => entry.target === '/tree/disk'));
  await k.umount('/tree-link/disk');
  assert.equal((await k.run(['rmdir', '/tree/disk'])).status, 0);
});

test('recursive JS removal through a linked parent removes ordinary siblings but preserves the mount', async (t) => {
  const k = await createNodeKernel();
  t.after(() => k.terminate());
  await install(k, 'wasm-coreutils');
  await k.writeFile('/tree/branch/disk/underlying', 'kept');
  await k.writeFile('/tree/branch/sibling/data', 'remove me');
  await k.writeFile('/other/marker', 'kept');
  assert.equal((await k.run(['ln', '-s', '/other', '/tree/branch/other'])).status, 0);
  assert.equal((await k.run(['ln', '-s', '/tree', '/link'])).status, 0);
  await k.mount({ type: 'tmpfs', source: 'none', target: '/tree/branch/disk' });
  await k.writeFile(
    '/node_modules/rmtree/package.json',
    JSON.stringify({ slicc: { commands: { rmtree: { abi: 'js', module: 'main.mjs' } } } })
  );
  await k.writeFile(
    '/node_modules/rmtree/main.mjs',
    `export default async ctx=>{try{await ctx.fs.rm('/link/branch');await ctx.write(1,'removed')}catch(e){await ctx.write(1,e.code)}}`
  );
  const r = await k.run(['rmtree']);
  assert.deepEqual(r, { status: 0, stdout: 'EBUSY', stderr: '' });
  assert.equal((await k.run(['test', '!', '-e', '/tree/branch/sibling'])).status, 0);
  assert.equal(new TextDecoder().decode(await k.readFile('/other/marker')), 'kept');
  await k.writeFile('/tree/branch/disk/still-mounted', 'visible');
  await k.umount('/tree/branch/disk');
  assert.equal(new TextDecoder().decode(await k.readFile('/tree/branch/disk/underlying')), 'kept');
  assert.equal((await k.run(['test', '!', '-e', '/tree/branch/disk/still-mounted'])).status, 0);
});

const WRITER = `export default async function main(ctx) {
  try {
    await ctx.fs.writeFile(ctx.argv[1], ctx.argv[2]);
    return 0;
  } catch (err) {
    await ctx.write(2, (err.code ?? err.message) + '\\n');
    return 1;
  }
}
`;

const SHAPES = [
  ['mount -> root', '/mnt/t/todir', '/srv/dir'],
  ['mount -> root -> mount', '/mnt/t/back/u', '/mnt/u'],
  ['root -> mount -> root', '/srv/tm/end', '/srv/end'],
  ['inside one mount', '/mnt/t/inner', '/mnt/t/real'],
];

test('WASIX and JS programs write through every symlink shape between the root and mounts (#623)', async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils', 'wasix-python']) await install(kernel, name);
  await kernel.writeFile(
    '/node_modules/linkwriter/package.json',
    JSON.stringify({
      name: 'linkwriter',
      slicc: { commands: { linkwriter: { abi: 'js', module: 'main.mjs' } } },
    })
  );
  await kernel.writeFile('/node_modules/linkwriter/main.mjs', WRITER);
  const bash = (script) => kernel.run(['bash', '-c', script], { cwd: '/' });
  await bash('mkdir -p /mnt/t /mnt/u');
  await kernel.mount({ type: 'tmpfs', source: 'tmpfs', target: '/mnt/t' });
  await kernel.mount({ type: 'tmpfs', source: 'tmpfs', target: '/mnt/u' });
  const setup = [
    'mkdir -p /srv/dir /srv/end /srv/mid /mnt/t/real',
    'ln -s /srv/dir /mnt/t/todir',
    'ln -s /srv/mid /mnt/t/back',
    'ln -s /mnt/u /srv/mid/u',
    'ln -s /mnt/t /srv/tm',
    'ln -s /srv/end /mnt/t/end',
    'ln -s real /mnt/t/inner',
  ].join(' && ');
  assert.equal((await bash(setup)).status, 0);
  for (const [shape, link, target] of SHAPES) {
    const py = await kernel.run(['python3', '-c', `open("${link}/py", "w").write("python")`], {
      cwd: '/',
    });
    assert.equal(py.status, 0, `${shape}, python: ${py.stderr}`);
    const js = await kernel.run(['linkwriter', `${link}/js`, 'js'], { cwd: '/' });
    assert.equal(js.status, 0, `${shape}, js: ${js.stderr}`);
    const landed = await bash(`cat ${target}/py; echo; cat ${target}/js`);
    assert.deepEqual(landed, { status: 0, stdout: 'python\njs', stderr: '' }, shape);
  }
});
