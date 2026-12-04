import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';

const fixture = new URL('fixtures/linkreopen/', import.meta.url);
const MODES = [
  ['glue', {}],
  ['kernel', { emscripten: 'kernel' }],
  ['JSPI', { emscripten: 'kernel', blocking: 'async' }],
];
const jspi = typeof WebAssembly.Suspending === 'function';

async function install(kernel, name) {
  const base = fileURLToPath(new URL(`../../node_modules/@ai-ecoverse/${name}/`, import.meta.url));
  for (const e of await readdir(base, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const p = join(e.parentPath, e.name);
    await kernel.writeFile(
      `/node_modules/@ai-ecoverse/${name}/${relative(base, p)}`,
      await readFile(p)
    );
  }
}

async function boot(t, options) {
  const kernel = await createNodeKernel({ users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  for (const file of ['package.json', 'bin/linkreopen', 'bin/linkreopen.wasm'])
    await kernel.writeFile(
      `/node_modules/linkreopen/${file}`,
      await readFile(new URL(file, fixture))
    );
  await kernel.users.add({ name: 'cone' });
  return kernel;
}

const asCone = (kernel, argv) => kernel.run(argv, { user: 'cone', cwd: '/home/cone' });

for (const [name, options] of MODES) {
  test(`a path-only symlink descriptor in ${name} mode reopens through /proc/self/fd only with O_PATH, on the same link`, {
    timeout: 60000,
    skip: !!options.blocking && !jspi,
  }, async (t) => {
    const kernel = await boot(t, options);
    const run = await asCone(kernel, ['linkreopen', 'reopen']);
    assert.equal(run.stderr, '');
    assert.deepEqual(run.stdout.trimEnd().split('\n'), [
      'data reopen refused ok',
      'path reopen ok',
      'ordinary reopen ok',
    ]);
    assert.equal(run.status, 0);
  });
}

const wasiChild = `import errno, os
try: os.open('/proc/self/fd/50', os.O_RDONLY)
except OSError as e: print(errno.errorcode.get(e.errno, e.errno))
else: print('opened')
print(os.read(os.open('/proc/self/fd/51', os.O_RDONLY), 4).decode())`;

const jsChild = `export default async function main(ctx) {
  let seen = 'opened';
  try { await ctx.open('/proc/self/fd/50', { read: true }); }
  catch (e) { seen = e.code; }
  const plain = await ctx.open('/proc/self/fd/51', { read: true });
  await ctx.write(1, seen + ' ' + new TextDecoder().decode(await ctx.read(plain.fd, 4)));
}`;

for (const [name, options] of MODES.slice(1)) {
  test(`a WASI child of an Emscripten program in ${name} mode gets ELOOP reopening an inherited path-only symlink descriptor`, {
    timeout: 90000,
    skip: !!options.blocking && !jspi,
  }, async (t) => {
    const kernel = await boot(t, options);
    await install(kernel, 'wasix-python');
    const run = await asCone(kernel, ['linkreopen', 'inherit', 'python3', '-c', wasiChild]);
    assert.deepEqual(run, { status: 0, stdout: 'ELOOP\naaaa\n', stderr: '' });
    assert.equal(new TextDecoder().decode(await kernel.readFile('/home/cone/tb')), 'bbbb');
  });
}

test('a JS child of an Emscripten program gets ELOOP reopening an inherited path-only symlink descriptor', {
  timeout: 60000,
}, async (t) => {
  const kernel = await boot(t, { emscripten: 'kernel' });
  await kernel.writeFile(
    '/node_modules/linkchild/package.json',
    JSON.stringify({ slicc: { commands: { linkchild: { abi: 'js', module: 'child.mjs' } } } })
  );
  await kernel.writeFile('/node_modules/linkchild/child.mjs', jsChild);
  const run = await asCone(kernel, ['linkreopen', 'inherit', 'linkchild']);
  assert.deepEqual(run, { status: 0, stdout: 'ELOOP aaaa', stderr: '' });
  assert.equal(new TextDecoder().decode(await kernel.readFile('/home/cone/tb')), 'bbbb');
});
