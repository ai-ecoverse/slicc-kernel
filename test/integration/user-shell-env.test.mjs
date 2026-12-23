import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { attachKernel } from '../../dist/index.js';
import { createNodeKernel } from '../../dist/node.js';

const coreutils = new URL('../../node_modules/@ai-ecoverse/wasm-coreutils/', import.meta.url);

async function boot(t, options = {}) {
  const kernel = await createNodeKernel(options);
  t.after(() => kernel.terminate());
  const entries = await readdir(coreutils, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(
      `/node_modules/@ai-ecoverse/wasm-coreutils/${relative(fileURLToPath(coreutils), file)}`,
      await readFile(file)
    );
  }
  for (const name of ['cone', 'dot']) await kernel.users.add({ name });
  const passwd = new TextDecoder().decode(await kernel.readFile('/etc/passwd'));
  await kernel.writeFile(
    '/etc/passwd',
    passwd.replace(/^(cone:.*:)[^:]*$/m, '$1/usr/bin/zsh').replace(/^(dot:.*:)[^:]*$/m, '$1')
  );
  return kernel;
}

const ARGV = ['printenv', 'SHELL'];

async function shown(on, options) {
  let text = '';
  const onData = (bytes) => {
    text += new TextDecoder().decode(bytes);
  };
  const terminal = await on.openTerminal(ARGV, { cwd: '/', onData, ...options });
  await terminal.exited;
  return text.trim();
}

const ran = async (on, options) => (await on.run(ARGV, { cwd: '/', ...options })).stdout.trim();

for (const [how, shell] of [
  ['run', ran],
  ['openTerminal', shown],
]) {
  test(`${how}: SHELL is the shell /etc/passwd gives the user, unless the caller sets its own`, async (t) => {
    const kernel = await boot(t);
    assert.equal(await shell(kernel, {}), '/bin/bash');
    assert.equal(await shell(kernel, { user: 'root' }), '/bin/bash');
    assert.equal(await shell(kernel, { user: 'cone' }), '/usr/bin/zsh');
    assert.equal(await shell(kernel, { user: 'dot' }), '/bin/sh');
    const env = { SHELL: '/bin/dash' };
    for (const user of ['root', 'cone'])
      assert.equal(await shell(kernel, { user, env }), '/bin/dash');
    const client = await attachKernel(await kernel.connect({ user: 'cone' }));
    t.after(() => client.close());
    assert.equal(await shell(client, {}), '/usr/bin/zsh');
    assert.equal(await shell(client, { env }), '/bin/dash');
  });
}
