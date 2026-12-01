import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';

async function install(k, pkg) {
  const base = fileURLToPath(new URL(`../../node_modules/@ai-ecoverse/${pkg}/`, import.meta.url));
  for (const entry of await readdir(base, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    await k.writeFile(
      `/node_modules/@ai-ecoverse/${pkg}/${relative(base, path)}`,
      await readFile(path)
    );
  }
}

const js = `export default async function main(ctx) {
  const row = async (label, fn) => {
    try { await fn(); await ctx.write(1, label + ' ok\\n'); }
    catch (err) { await ctx.write(1, label + ' ' + err.code + '\\n'); }
  };
  for (const [label, fs] of [['async', ctx.fs], ['sync', ctx.sync.fs]]) {
    await row(label+' boundary', () => fs.stat('/'.repeat(4095)));
    await row(label+' slashes', () => fs.stat('/'.repeat(4096)));
    await row(label+' component', () => fs.mkdir('/tmp/'+'é'.repeat(128)));
    await row(label+' missing prefix', () => fs.stat('/missing/'+'x'.repeat(256)));
  }
  await row('make link', () => ctx.fs.symlink('x'.repeat(256), '/tmp/link'));
  await row('lstat link', () => ctx.fs.lstat('/tmp/link'));
  await row('follow link', () => ctx.fs.stat('/tmp/link'));
  await row('target', () => ctx.fs.symlink('/'.repeat(4096), '/tmp/large'));
}`;

test('JS async and sync paths enforce storage limits; an overlong symlink component fails only when followed', async (t) => {
  const kernel = await createNodeKernel({ users: 'off' });
  t.after(() => kernel.terminate());
  await kernel.writeFile(
    '/node_modules/limits/package.json',
    JSON.stringify({ slicc: { commands: { limits: { abi: 'js', module: 'main.mjs' } } } })
  );
  await kernel.writeFile('/node_modules/limits/main.mjs', js);
  const r = await kernel.run(['limits'], { cwd: '/tmp' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.trim().split('\n'), [
    ...['async', 'sync'].flatMap((k) => [
      `${k} boundary ok`,
      `${k} slashes ENAMETOOLONG`,
      `${k} component ENAMETOOLONG`,
      `${k} missing prefix ENOENT`,
    ]),
    'make link ok',
    'lstat link ok',
    'follow link ENAMETOOLONG',
    'target ENAMETOOLONG',
  ]);
});

for (const [mode, options] of [
  ['glue', {}],
  ['kernel', { emscripten: 'kernel' }],
  ['JSPI', { emscripten: 'kernel', blocking: 'async' }],
]) {
  test(`Emscripten and kernel.run check the program's stored pathname before removing slash padding (${mode})`, {
    skip: options.blocking && typeof WebAssembly.Suspending !== 'function',
  }, async (t) => {
    const kernel = await createNodeKernel({ users: 'off', ...options });
    t.after(() => kernel.terminate());
    const dir = new URL('fixtures/dotaccess/', import.meta.url);
    for (const file of ['package.json', 'bin/dotaccess', 'bin/dotaccess.wasm'])
      await kernel.writeFile(`/node_modules/dotaccess/${file}`, await readFile(new URL(file, dir)));
    const path = '/'.repeat(4096);
    const r = await kernel.run(['dotaccess', path], { cwd: '/tmp' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(
      r.stdout
        .trim()
        .split('\n')
        .map((s) => s.slice(path.length)),
      [' access Filename too long', ' eaccess Filename too long']
    );
    await install(kernel, 'wasm-coreutils');
    const tooLong = await kernel.run([path + 'usr/bin/true'], { cwd: '/' });
    assert.equal(tooLong.status, 126);
    assert.match(tooLong.stderr, /File name too long/);
  });
}
