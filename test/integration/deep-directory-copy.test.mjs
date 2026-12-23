import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const JSPI =
  typeof WebAssembly.Suspending === 'function' && typeof WebAssembly.promising === 'function';
const MODES = [
  ['glue', {}],
  ['kernel', { emscripten: 'kernel' }],
  ['JSPI', { emscripten: 'kernel', blocking: 'async' }],
];

async function boot(t, name, options) {
  const kernel = await createNodeKernel(options);
  t.after(() => kernel.terminate());
  const base = new URL(`${name}/`, modules);
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(
      `/node_modules/@ai-ecoverse/${name}/${relative(fileURLToPath(base), file)}`,
      await readFile(file)
    );
  }
  return kernel;
}

for (const [mode, options] of MODES) {
  const skip = options.blocking && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false;

  test(`a directory reopened through its descriptor finds its files after the descriptors it came from close (${mode})`, {
    skip,
  }, async (t) => {
    const kernel = await boot(t, 'wasm-bash', options);
    await kernel.writeFile('/tmp/a/b/leaf', 'leaf\n');
    const run = await kernel.run(
      [
        'bash',
        '-c',
        'exec 3<a 4</proc/self/fd/3/b 5</proc/self/fd/4/. 4<&- 3<&-; read -r x </proc/self/fd/5/leaf; echo "$x"',
      ],
      { cwd: '/tmp' }
    );
    assert.equal(run.stdout, 'leaf\n', run.stderr);
    assert.equal(run.status, 0, run.stderr);
  });
}

for (const depth of [62, 70]) {
  test(`rsync -a copies a chain of ${depth} directories`, async (t) => {
    const kernel = await boot(t, 'wasm-rsync', {});
    const leaf = `${'d/'.repeat(depth)}leaf`;
    await kernel.writeFile(`/tmp/src/${leaf}`, 'leaf\n');
    const run = await kernel.run(['rsync', '-a', '/tmp/src/', '/tmp/dst/'], { cwd: '/tmp' });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(new TextDecoder().decode(await kernel.readFile(`/tmp/dst/${leaf}`)), 'leaf\n');
  });
}
