import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';

async function install(kernel, name) {
  const at = `node_modules/@ai-ecoverse/${name}`;
  const base = fileURLToPath(new URL(`../../${at}/`, import.meta.url));
  for (const entry of await readdir(base, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(`/${at}/${relative(base, file)}`, await readFile(file));
  }
}

async function booted(t, options) {
  const kernel = await createNodeKernel(options);
  t.after(() => kernel.terminate());
  for (const file of ['package.json', 'bin/startcwd', 'bin/startcwd.wasm'])
    await kernel.writeFile(
      `/node_modules/startcwd/${file}`,
      await readFile(new URL(`fixtures/startcwd/${file}`, import.meta.url))
    );
  return kernel;
}

const saw = (cwd) => `constructor ${cwd}\nmain ${cwd}\ndirectory 1\n`;

for (const users of ['off', 'enforce']) {
  for (const emscripten of ['glue', 'kernel']) {
    const mode = `${emscripten}, users ${users}`;

    for (const cwd of ['/', '/tmp', '/project', '/home/web_user/a/b', '/project/src/deep', '/dev'])
      test(`constructors and main see ${cwd} as the working directory, ${mode}`, async (t) => {
        const kernel = await booted(t, { users, emscripten });
        const r = await kernel.run(['startcwd'], { cwd });
        assert.deepEqual([r.status, r.stdout, r.stderr], [0, saw(cwd), '']);
      });

    test(`main creates in the directory its constructors saw, ${mode}`, async (t) => {
      const kernel = await booted(t, { users, emscripten });
      const r = await kernel.run(['startcwd', 'create', 'made'], { cwd: '/project/src' });
      assert.deepEqual([r.status, r.stdout, r.stderr], [0, saw('/project/src'), '']);
      assert.equal((await kernel.readFile('/project/src/made')).length, 0);
    });

    test(`the directory constructors saw is gone once main removes it, ${mode}`, async (t) => {
      const kernel = await booted(t, { users, emscripten });
      const r = await kernel.run(['startcwd', 'remove', '/project'], { cwd: '/project' });
      assert.deepEqual([r.status, r.stdout, r.stderr], [0, `${saw('/project')}removed 1\n`, '']);
    });

    test(`constructors and main see that a shell's directory was removed or entered through a link, ${mode}`, async (t) => {
      const kernel = await booted(t, { users, emscripten });
      for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
      const sh = (script) => kernel.run(['bash', '-c', script], { cwd: '/' });
      const gone = await sh('mkdir /gone && cd /gone && rmdir /gone && startcwd');
      const none = 'No such file or directory';
      assert.equal(gone.stdout, `constructor ${none}\nmain ${none}\ndirectory 0\n`, gone.stderr);
      const linked = await sh('mkdir /real && ln -s real /link && cd /link && startcwd');
      assert.equal(linked.stdout, saw('/real'), linked.stderr);
    });
  }
}

test('constructors see a private working directory main may enter with users off', async (t) => {
  const kernel = await booted(t, { users: 'off' });
  await kernel.writeFile('/private/file', 'x');
  await kernel.chmod('/private', 0);
  const r = await kernel.run(['startcwd'], { cwd: '/private' });
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, saw('/private'), '']);
});
