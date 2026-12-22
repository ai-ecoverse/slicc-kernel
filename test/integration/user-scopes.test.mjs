import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const OWN = '/home/cone/.local/share/pnpm/global/5/g1/node_modules/own-tool';

async function install(kernel, name) {
  const base = fileURLToPath(new URL(`${name}/`, modules));
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(
      `/node_modules/@ai-ecoverse/${name}/${relative(base, file)}`,
      await readFile(file)
    );
  }
}

test("a user's own commands run again once the account tables read back after a failed read", async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  await kernel.users.add({ name: 'cone' });
  await kernel.writeFile(
    `${OWN}/package.json`,
    JSON.stringify({
      name: 'own-tool',
      version: '1.0.0',
      slicc: { abi: 'js', commands: { owntool: { module: 'bin/tool.mjs' } } },
    })
  );
  await kernel.writeFile(
    `${OWN}/bin/tool.mjs`,
    'export default async function main(ctx) { await ctx.write(1, "own ran\\n"); return 0; }\n'
  );
  const unread = [
    'mv /etc/group /etc/group.kept && mkdir /etc/group',
    'cp /etc/passwd /tmp/passwd && cat /tmp/passwd > /etc/passwd',
    'for n in 1 2 3; do true; done',
    'rmdir /etc/group && mv /etc/group.kept /etc/group && echo restored',
  ].join('\n');
  const root = await kernel.run(['bash', '-c', unread], { cwd: '/' });
  assert.equal(root.stdout, 'restored\n', root.stderr);
  const shell = await kernel.run(['bash', '-c', 'owntool; command -v owntool'], {
    cwd: '/home/cone',
    user: 'cone',
  });
  assert.equal(shell.stdout, 'own ran\n/home/cone/.local/share/pnpm/bin/owntool\n', shell.stderr);
  const direct = await kernel.run(['owntool'], { cwd: '/home/cone', user: 'cone' });
  assert.equal(direct.stdout, 'own ran\n', direct.stderr);
});

test('a new user gets a pnpm config that waits a day except for @ai-ecoverse packages, and an existing config stays as it is', async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils', 'wasi-pnpm']) await install(kernel, name);
  const config = '/home/cone/.config/pnpm/config.yaml';
  const text = async () => Buffer.from(await kernel.readFile(config)).toString('utf8');
  const fresh = "minimumReleaseAge: 1440\nminimumReleaseAgeExclude:\n  - '@ai-ecoverse/*'\n";
  await kernel.users.add({ name: 'cone' });
  assert.equal(await text(), fresh);
  const list = await kernel.run(['pnpm', 'config', 'list'], { cwd: '/home/cone', user: 'cone' });
  assert.equal(list.status, 0, list.stderr);
  const { minimumReleaseAge, minimumReleaseAgeExclude } = JSON.parse(list.stdout);
  assert.deepEqual(
    { minimumReleaseAge, minimumReleaseAgeExclude },
    { minimumReleaseAge: 1440, minimumReleaseAgeExclude: ['@ai-ecoverse/*'] }
  );
  await kernel.users.add({ name: 'cone' });
  assert.equal(await text(), fresh);
  for (const kept of ['minimumReleaseAge: 1440\n', '# mine\r\nminimumReleaseAge: 60']) {
    await kernel.writeFile(config, kept);
    await kernel.users.add({ name: 'cone' });
    assert.equal(await text(), kept);
  }
});
